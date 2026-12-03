import { promises as fs } from "node:fs"
import path from "node:path"
import type {
  ResetSettingsRequest,
  SettingsResponse,
  SettingsScope,
  UpdateSettingsRequest,
} from "../shared/api-contracts.js"
import type { StudioSettingsPatch } from "../shared/domain-types.js"
import type { ParseSettingsPatchOptions } from "../shared/settings-schema.js"
import {
  createDefaultStudioSettings,
  hasAnySettingsPatchKeys,
  mergeSettingsPatches,
  mergeStudioSettings,
  parseSettingsPatch as parseSchemaSettingsPatch,
  SettingsValidationError,
} from "../shared/settings-schema.js"
import { AppError } from "./lib/app-error.js"
import { atomicWriteJsonFile, resolveUserConfigPath } from "./lib/atomic-fs.js"
import { SerialQueue } from "./lib/serial-queue.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceService } from "./workspace-service.js"

const WORKSPACE_SETTINGS_REL = ".loreloom/settings.json"

export interface SettingsServiceOptions {
  workspaceService: WorkspaceService
  sseHub?: SseHub
  /** Injectable global settings file path (defaults to `~/.config/loreloom/settings.json`). */
  globalSettingsPath?: string
}

export { createDefaultStudioSettings } from "../shared/settings-schema.js"

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Validates and sanitizes an incoming or on-disk `StudioSettingsPatch`, mapping
 * schema validation failures into HTTP 400 `AppError` instances.
 */
export function parseSettingsPatch(
  raw: unknown,
  strictOrOptions: boolean | ParseSettingsPatchOptions
): StudioSettingsPatch {
  const options: ParseSettingsPatchOptions =
    typeof strictOrOptions === "boolean" ? { strict: strictOrOptions, scope: "global" } : strictOrOptions

  try {
    return parseSchemaSettingsPatch(raw, options)
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      throw new AppError(error.message, 400, "VALIDATION_ERROR")
    }
    throw error
  }
}

function syncOverlappingOverrides(
  existing: StudioSettingsPatch,
  updated: StudioSettingsPatch
): StudioSettingsPatch | null {
  let changed = false
  const next: StudioSettingsPatch = {
    ...(existing.theme !== undefined ? { theme: existing.theme } : {}),
    ...(existing.editor ? { editor: { ...existing.editor } } : {}),
  }

  if (updated.theme !== undefined && existing.theme !== undefined) {
    next.theme = updated.theme
    changed = true
  }

  if (updated.editor && existing.editor && next.editor) {
    for (const [key, value] of Object.entries(updated.editor)) {
      if (key in existing.editor && value !== undefined) {
        ;(next.editor as Record<string, unknown>)[key] = value
        changed = true
      }
    }
  }

  return changed ? next : null
}

/**
 * Persists non-secret Loreloom studio settings atomically in a user-global config file
 * (`~/.config/loreloom/settings.json`) and merges optional workspace-overridable preferences
 * from `<workspace>/.loreloom/settings.json` cleanly on top of global defaults.
 */
export class SettingsService {
  private readonly workspaceService: WorkspaceService
  private readonly sseHub: SseHub | null
  private readonly globalSettingsPath: string
  private readonly writeQueue = new SerialQueue()

  constructor(options: SettingsServiceOptions) {
    this.workspaceService = options.workspaceService
    this.sseHub = options.sseHub ?? null
    this.globalSettingsPath = options.globalSettingsPath ?? resolveUserConfigPath("settings.json")
  }

  /** Returns the configured user-global settings file path. */
  getGlobalSettingsPath(): string {
    return this.globalSettingsPath
  }

  /** Reads effective studio settings (defaults <- global <- active workspace overrides). */
  async getSettings(): Promise<SettingsResponse> {
    const [globalPatch, workspaceInfo] = await Promise.all([this.readGlobalPatch(), this.readWorkspaceOverrides()])
    const effective = mergeStudioSettings(createDefaultStudioSettings(), globalPatch, workspaceInfo.patch)
    const activeWorkspace = this.workspaceService.getCurrentWorkspace()

    return {
      settings: effective,
      globalSettingsPath: this.globalSettingsPath,
      workspaceSettingsPath: activeWorkspace ? path.join(activeWorkspace.path, WORKSPACE_SETTINGS_REL) : null,
      hasWorkspaceOverrides: hasAnySettingsPatchKeys(workspaceInfo.patch),
      updatedAt: new Date().toISOString(),
    }
  }

  /** Validates, sanitizes, and atomically persists a settings update, broadcasting `settings:updated`. */
  async updateSettings(request: UpdateSettingsRequest): Promise<SettingsResponse> {
    if (!isPlainRecord(request)) {
      throw new AppError("Invalid settings update payload.", 400, "VALIDATION_ERROR")
    }

    const rawScope = request.scope
    if (rawScope !== undefined && rawScope !== "global" && rawScope !== "workspace") {
      throw new AppError(`Invalid settings scope: ${String(rawScope)}`, 400, "VALIDATION_ERROR")
    }

    const effectiveScope: SettingsScope = rawScope ?? "global"
    const validatedPatch = parseSettingsPatch(request, { strict: true, scope: effectiveScope })

    return this.writeQueue.enqueue(async () => {
      if (effectiveScope === "workspace") {
        if (!this.workspaceService.getCurrentWorkspace()) {
          throw new AppError("Cannot save workspace settings when no workspace is open.", 400, "VALIDATION_ERROR")
        }
        const workspaceOverrides = await this.readWorkspaceOverrides()
        const nextOverrides = mergeSettingsPatches(workspaceOverrides.patch, validatedPatch)
        await this.workspaceService.atomicWrite(WORKSPACE_SETTINGS_REL, `${JSON.stringify(nextOverrides, null, 2)}\n`, {
          allowInternal: true,
        })
      } else {
        const existingGlobal = await this.readGlobalPatch()
        const nextGlobal = mergeStudioSettings(createDefaultStudioSettings(), existingGlobal, validatedPatch)
        await atomicWriteJsonFile(this.globalSettingsPath, nextGlobal)

        // When no explicit scope was given, keep any pre-existing overlapping workspace override in sync so UI edits take effect immediately.
        if (rawScope === undefined && this.workspaceService.getCurrentWorkspace()) {
          const workspaceOverrides = await this.readWorkspaceOverrides()
          const syncedOverrides = syncOverlappingOverrides(workspaceOverrides.patch, validatedPatch)
          if (syncedOverrides) {
            await this.workspaceService.atomicWrite(
              WORKSPACE_SETTINGS_REL,
              `${JSON.stringify(syncedOverrides, null, 2)}\n`,
              { allowInternal: true }
            )
          }
        }
      }

      const response = await this.getSettings()
      this.sseHub?.broadcast("settings:updated", {
        settings: response.settings,
        scope: effectiveScope,
        timestamp: response.updatedAt,
      })
      return response
    })
  }

  /** Resets global, workspace, or all settings back to factory defaults and broadcasts `settings:updated`. */
  async resetSettings(scope: ResetSettingsRequest["scope"] = "all"): Promise<SettingsResponse> {
    if (scope !== "all" && scope !== "global" && scope !== "workspace") {
      throw new AppError(`Invalid reset scope: ${String(scope)}`, 400, "VALIDATION_ERROR")
    }

    return this.writeQueue.enqueue(async () => {
      if ((scope === "workspace" || scope === "all") && this.workspaceService.getCurrentWorkspace()) {
        await this.workspaceService.deleteInternalFile(WORKSPACE_SETTINGS_REL)
      }
      if (scope === "global" || scope === "all") {
        await atomicWriteJsonFile(this.globalSettingsPath, createDefaultStudioSettings())
      }

      const response = await this.getSettings()
      this.sseHub?.broadcast("settings:updated", {
        settings: response.settings,
        scope,
        timestamp: response.updatedAt,
      })
      return response
    })
  }

  private async readGlobalPatch(): Promise<StudioSettingsPatch> {
    try {
      const raw = await fs.readFile(this.globalSettingsPath, "utf8")
      const parsed = JSON.parse(raw) as unknown
      return parseSettingsPatch(parsed, { strict: false, scope: "global" })
    } catch {
      return {}
    }
  }

  private async readWorkspaceOverrides(): Promise<{ patch: StudioSettingsPatch }> {
    if (!this.workspaceService.getCurrentWorkspace()) {
      return { patch: {} }
    }
    try {
      const raw = await this.workspaceService.readInternalFile(WORKSPACE_SETTINGS_REL)
      if (raw === null) {
        return { patch: {} }
      }
      const parsed = JSON.parse(raw) as unknown
      return { patch: parseSettingsPatch(parsed, { strict: false, scope: "workspace" }) }
    } catch {
      return { patch: {} }
    }
  }
}
