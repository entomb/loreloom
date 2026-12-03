import crypto from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  ResetSettingsRequest,
  SettingsResponse,
  SettingsScope,
  UpdateSettingsRequest,
} from "../shared/api-contracts.js"
import type {
  AgentModelRef,
  AgentSettingsPatch,
  AutosaveDelayMs,
  DefaultCenterView,
  DefaultDiffLayout,
  EditorFontFamily,
  EditorSettings,
  ProseWidth,
  StudioSettings,
  StudioSettingsPatch,
  ThemeId,
  UiDensity,
  UpdateSettingsPatch,
} from "../shared/domain-types.js"
import { THEME_IDS } from "../shared/domain-types.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

const WORKSPACE_SETTINGS_REL = ".loreloom/settings.json"
const MIN_FONT_SIZE = 14
const MAX_FONT_SIZE = 20
const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 10_000
const MAX_PINNED_MODELS = 50
const MAX_RECENT_MODELS = 5
const MAX_DISABLED_PROVIDERS = 100
const MAX_ENABLED_SKILL_IDS = 100

const VALID_THEMES = new Set<ThemeId>(THEME_IDS)

const VALID_FONT_FAMILIES = new Set<EditorFontFamily>(["serif", "sans", "mono"])
const VALID_PROSE_WIDTHS = new Set<ProseWidth>(["narrow", "comfortable", "wide", "full"])
const VALID_UI_DENSITIES = new Set<UiDensity>(["compact", "comfortable"])
const VALID_AUTOSAVE_DELAYS = new Set<AutosaveDelayMs>([800, 1200, 3000])
const VALID_DEFAULT_VIEWS = new Set<DefaultCenterView>(["blueprint", "split", "draft"])
const VALID_DIFF_LAYOUTS = new Set<DefaultDiffLayout>(["unified", "split"])

export interface SettingsServiceOptions {
  workspaceService: WorkspaceService
  sseHub?: SseHub
  /** Injectable global settings file path (defaults to `~/.config/loreloom/settings.json`). */
  globalSettingsPath?: string
}

/** Returns a fresh deep copy of Loreloom's default StudioSettings. */
export function createDefaultStudioSettings(): StudioSettings {
  return {
    theme: "nord",
    editor: {
      fontFamily: "serif",
      fontSize: 16,
      proseWidth: "comfortable",
      uiDensity: "comfortable",
      showSourceLineNumbers: true,
      autosaveEnabled: true,
      autosaveDelayMs: 1200,
      defaultView: "blueprint",
      defaultDiffLayout: "unified",
      autoCheckpointOnSave: false,
    },
    agent: {
      defaultModel: null,
      pinnedModels: [],
      recentModels: [],
      disabledProviders: [],
      enabledSkillIds: [],
      customSystemInstructions: "",
      opencodeBinaryOverride: "",
      opencodeUrlOverride: "",
    },
    updates: {
      checkOnStartup: true,
      includePrereleases: false,
      dismissedVersion: null,
    },
  }
}

function getDefaultGlobalSettingsPath(): string {
  const configBase = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config")
  return path.join(configBase, "loreloom", "settings.json")
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clampFontSize(value: number): number {
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(value)))
}

function normalizeModelRef(raw: unknown, fieldName: string, strict: boolean): AgentModelRef | null {
  if (!isPlainRecord(raw)) {
    if (strict) {
      throw new WorkspaceError(`Invalid ${fieldName}: expected { providerID, modelID }.`, 400)
    }
    return null
  }
  const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : ""
  const modelID = typeof raw.modelID === "string" ? raw.modelID.trim() : ""
  if (!providerID || !modelID) {
    if (strict) {
      throw new WorkspaceError(`Invalid ${fieldName}: providerID and modelID must be non-empty strings.`, 400)
    }
    return null
  }
  return { providerID, modelID }
}

function normalizeModelRefList(
  raw: unknown,
  fieldName: string,
  options: { maxItems: number; strict: boolean }
): AgentModelRef[] | undefined {
  if (!Array.isArray(raw)) {
    if (options.strict) {
      throw new WorkspaceError(`Invalid ${fieldName}: expected an array.`, 400)
    }
    return undefined
  }

  const deduped: AgentModelRef[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const normalized = normalizeModelRef(item, `${fieldName}[]`, options.strict)
    if (!normalized) {
      continue
    }
    const key = `${normalized.providerID}::${normalized.modelID}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(normalized)
      if (deduped.length >= options.maxItems) {
        break
      }
    }
  }
  return deduped
}

function normalizeDisabledProviders(raw: unknown, strict: boolean): string[] | undefined {
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid agent.disabledProviders: expected an array.", 400)
    }
    return undefined
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      if (strict) {
        throw new WorkspaceError("Invalid agent.disabledProviders[]: expected a non-empty string.", 400)
      }
      continue
    }
    const normalized = item.trim().toLowerCase()
    if (!normalized) {
      if (strict) {
        throw new WorkspaceError("Invalid agent.disabledProviders[]: expected a non-empty string.", 400)
      }
      continue
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      deduped.push(normalized)
      if (deduped.length >= MAX_DISABLED_PROVIDERS) {
        break
      }
    }
  }
  return deduped
}

function normalizeEnabledSkillIds(raw: unknown, strict: boolean): string[] | undefined {
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid agent.enabledSkillIds: expected an array.", 400)
    }
    return undefined
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      if (strict) {
        throw new WorkspaceError("Invalid agent.enabledSkillIds[]: expected a non-empty string.", 400)
      }
      continue
    }
    const normalized = item.trim()
    if (!normalized) {
      if (strict) {
        throw new WorkspaceError("Invalid agent.enabledSkillIds[]: expected a non-empty string.", 400)
      }
      continue
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      deduped.push(normalized)
      if (deduped.length >= MAX_ENABLED_SKILL_IDS) {
        break
      }
    }
  }
  return deduped
}

function normalizeOpencodeUrlOverride(raw: unknown, strict: boolean): string | undefined {
  if (typeof raw !== "string") {
    if (strict) {
      throw new WorkspaceError("Invalid agent.opencodeUrlOverride: expected a string.", 400)
    }
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ""
  }

  let parsed: URL | null = null
  try {
    parsed = new URL(trimmed)
  } catch {
    if (strict) {
      throw new WorkspaceError("Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL.", 400)
    }
    return undefined
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    if (strict) {
      throw new WorkspaceError("Invalid agent.opencodeUrlOverride: only http:// and https:// URLs are allowed.", 400)
    }
    return undefined
  }

  // Never persist credentials embedded inside override URLs.
  if (parsed.username || parsed.password) {
    if (strict) {
      throw new WorkspaceError("Credentials are not allowed inside agent.opencodeUrlOverride.", 400)
    }
    return undefined
  }

  return trimmed.replace(/\/+$/, "")
}

function validateEditorPatch(raw: unknown, strict: boolean): Partial<EditorSettings> {
  if (!isPlainRecord(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid editor settings payload: expected an object.", 400)
    }
    return {}
  }

  const result: Partial<EditorSettings> = {}

  if (raw.fontFamily !== undefined) {
    if (typeof raw.fontFamily === "string" && VALID_FONT_FAMILIES.has(raw.fontFamily as EditorFontFamily)) {
      result.fontFamily = raw.fontFamily as EditorFontFamily
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.fontFamily: ${String(raw.fontFamily)}`, 400)
    }
  }

  if (raw.fontSize !== undefined) {
    if (typeof raw.fontSize === "number" && Number.isFinite(raw.fontSize)) {
      result.fontSize = clampFontSize(raw.fontSize)
    } else if (strict) {
      throw new WorkspaceError("Invalid editor.fontSize: expected a finite number.", 400)
    }
  }

  if (raw.proseWidth !== undefined) {
    if (typeof raw.proseWidth === "string" && VALID_PROSE_WIDTHS.has(raw.proseWidth as ProseWidth)) {
      result.proseWidth = raw.proseWidth as ProseWidth
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.proseWidth: ${String(raw.proseWidth)}`, 400)
    }
  }

  if (raw.uiDensity !== undefined) {
    if (typeof raw.uiDensity === "string" && VALID_UI_DENSITIES.has(raw.uiDensity as UiDensity)) {
      result.uiDensity = raw.uiDensity as UiDensity
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.uiDensity: ${String(raw.uiDensity)}`, 400)
    }
  }

  if (raw.showSourceLineNumbers !== undefined) {
    if (typeof raw.showSourceLineNumbers === "boolean") {
      result.showSourceLineNumbers = raw.showSourceLineNumbers
    } else if (strict) {
      throw new WorkspaceError("Invalid editor.showSourceLineNumbers: expected a boolean.", 400)
    }
  }

  if (raw.autosaveEnabled !== undefined) {
    if (typeof raw.autosaveEnabled === "boolean") {
      result.autosaveEnabled = raw.autosaveEnabled
    } else if (strict) {
      throw new WorkspaceError("Invalid editor.autosaveEnabled: expected a boolean.", 400)
    }
  }

  if (raw.autosaveDelayMs !== undefined) {
    if (typeof raw.autosaveDelayMs === "number" && VALID_AUTOSAVE_DELAYS.has(raw.autosaveDelayMs as AutosaveDelayMs)) {
      result.autosaveDelayMs = raw.autosaveDelayMs as AutosaveDelayMs
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.autosaveDelayMs: expected 800, 1200, or 3000.`, 400)
    }
  }

  if (raw.defaultView !== undefined) {
    if (typeof raw.defaultView === "string" && VALID_DEFAULT_VIEWS.has(raw.defaultView as DefaultCenterView)) {
      result.defaultView = raw.defaultView as DefaultCenterView
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.defaultView: ${String(raw.defaultView)}`, 400)
    }
  }

  if (raw.defaultDiffLayout !== undefined) {
    if (
      typeof raw.defaultDiffLayout === "string" &&
      VALID_DIFF_LAYOUTS.has(raw.defaultDiffLayout as DefaultDiffLayout)
    ) {
      result.defaultDiffLayout = raw.defaultDiffLayout as DefaultDiffLayout
    } else if (strict) {
      throw new WorkspaceError(`Invalid editor.defaultDiffLayout: ${String(raw.defaultDiffLayout)}`, 400)
    }
  }

  if (raw.autoCheckpointOnSave !== undefined) {
    if (typeof raw.autoCheckpointOnSave === "boolean") {
      result.autoCheckpointOnSave = raw.autoCheckpointOnSave
    } else if (strict) {
      throw new WorkspaceError("Invalid editor.autoCheckpointOnSave: expected a boolean.", 400)
    }
  }

  return result
}

function validateAgentPatch(raw: unknown, strict: boolean): AgentSettingsPatch {
  if (!isPlainRecord(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid agent settings payload: expected an object.", 400)
    }
    return {}
  }

  const result: AgentSettingsPatch = {}

  if (raw.defaultModel !== undefined) {
    if (raw.defaultModel === null) {
      result.defaultModel = null
    } else {
      const normalized = normalizeModelRef(raw.defaultModel, "agent.defaultModel", strict)
      if (normalized) {
        result.defaultModel = normalized
      }
    }
  }

  if (raw.pinnedModels !== undefined) {
    const normalized = normalizeModelRefList(raw.pinnedModels, "agent.pinnedModels", {
      maxItems: MAX_PINNED_MODELS,
      strict,
    })
    if (normalized !== undefined) {
      result.pinnedModels = normalized
    }
  }

  if (raw.recentModels !== undefined) {
    const normalized = normalizeModelRefList(raw.recentModels, "agent.recentModels", {
      maxItems: MAX_RECENT_MODELS,
      strict,
    })
    if (normalized !== undefined) {
      result.recentModels = normalized
    }
  }

  if (raw.disabledProviders !== undefined) {
    const normalized = normalizeDisabledProviders(raw.disabledProviders, strict)
    if (normalized !== undefined) {
      result.disabledProviders = normalized
    }
  }

  if (raw.enabledSkillIds !== undefined) {
    const normalized = normalizeEnabledSkillIds(raw.enabledSkillIds, strict)
    if (normalized !== undefined) {
      result.enabledSkillIds = normalized
    }
  }

  if (raw.customSystemInstructions !== undefined) {
    if (typeof raw.customSystemInstructions === "string") {
      result.customSystemInstructions = raw.customSystemInstructions.trim().slice(0, MAX_CUSTOM_INSTRUCTIONS_LENGTH)
    } else if (strict) {
      throw new WorkspaceError("Invalid agent.customSystemInstructions: expected a string.", 400)
    }
  }

  if (raw.opencodeBinaryOverride !== undefined) {
    if (typeof raw.opencodeBinaryOverride === "string") {
      if (raw.opencodeBinaryOverride.includes("\0")) {
        if (strict) {
          throw new WorkspaceError("Invalid agent.opencodeBinaryOverride: null bytes are not allowed.", 400)
        }
      } else {
        result.opencodeBinaryOverride = raw.opencodeBinaryOverride.trim()
      }
    } else if (strict) {
      throw new WorkspaceError("Invalid agent.opencodeBinaryOverride: expected a string.", 400)
    }
  }

  if (raw.opencodeUrlOverride !== undefined) {
    const normalizedUrl = normalizeOpencodeUrlOverride(raw.opencodeUrlOverride, strict)
    if (normalizedUrl !== undefined) {
      result.opencodeUrlOverride = normalizedUrl
    }
  }

  return result
}

function validateUpdatesPatch(raw: unknown, strict: boolean): UpdateSettingsPatch {
  if (!isPlainRecord(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid updates settings payload: expected an object.", 400)
    }
    return {}
  }

  const result: UpdateSettingsPatch = {}

  if (raw.checkOnStartup !== undefined) {
    if (typeof raw.checkOnStartup === "boolean") {
      result.checkOnStartup = raw.checkOnStartup
    } else if (strict) {
      throw new WorkspaceError("Invalid updates.checkOnStartup: expected a boolean.", 400)
    }
  }

  if (raw.includePrereleases !== undefined) {
    if (typeof raw.includePrereleases === "boolean") {
      result.includePrereleases = raw.includePrereleases
    } else if (strict) {
      throw new WorkspaceError("Invalid updates.includePrereleases: expected a boolean.", 400)
    }
  }

  if (raw.dismissedVersion !== undefined) {
    if (raw.dismissedVersion === null) {
      result.dismissedVersion = null
    } else if (typeof raw.dismissedVersion === "string" && !raw.dismissedVersion.includes("\0")) {
      const normalized = raw.dismissedVersion.trim().replace(/^v/i, "").slice(0, 64)
      result.dismissedVersion = normalized.length > 0 ? normalized : null
    } else if (strict) {
      throw new WorkspaceError("Invalid updates.dismissedVersion: expected a string or null.", 400)
    }
  }

  return result
}

/** Validates and sanitizes an incoming or on-disk StudioSettingsPatch (strict rejects invalid API input). */
export function parseSettingsPatch(raw: unknown, strict: boolean): StudioSettingsPatch {
  if (!isPlainRecord(raw)) {
    if (strict) {
      throw new WorkspaceError("Invalid settings payload: expected a JSON object.", 400)
    }
    return {}
  }

  const patch: StudioSettingsPatch = {}

  if (raw.theme !== undefined) {
    if (typeof raw.theme === "string" && VALID_THEMES.has(raw.theme as ThemeId)) {
      patch.theme = raw.theme as ThemeId
    } else if (strict) {
      throw new WorkspaceError(`Unknown theme: ${String(raw.theme)}`, 400)
    }
  }

  if (raw.editor !== undefined) {
    const editorPatch = validateEditorPatch(raw.editor, strict)
    if (Object.keys(editorPatch).length > 0) {
      patch.editor = editorPatch
    }
  }

  if (raw.agent !== undefined) {
    const agentPatch = validateAgentPatch(raw.agent, strict)
    if (Object.keys(agentPatch).length > 0) {
      patch.agent = agentPatch
    }
  }

  if (raw.updates !== undefined) {
    const updatesPatch = validateUpdatesPatch(raw.updates, strict)
    if (Object.keys(updatesPatch).length > 0) {
      patch.updates = updatesPatch
    }
  }

  return patch
}

function mergeStudioSettings(base: StudioSettings, ...patches: StudioSettingsPatch[]): StudioSettings {
  let merged: StudioSettings = {
    theme: base.theme,
    editor: { ...base.editor },
    agent: {
      ...base.agent,
      defaultModel: base.agent.defaultModel ? { ...base.agent.defaultModel } : null,
      pinnedModels: base.agent.pinnedModels.map(item => ({ ...item })),
      recentModels: base.agent.recentModels.map(item => ({ ...item })),
      disabledProviders: [...base.agent.disabledProviders],
      enabledSkillIds: [...base.agent.enabledSkillIds],
    },
    updates: { ...base.updates },
  }

  for (const patch of patches) {
    merged = {
      theme: patch.theme ?? merged.theme,
      editor: {
        ...merged.editor,
        ...patch.editor,
      },
      agent: {
        ...merged.agent,
        ...patch.agent,
        defaultModel:
          patch.agent?.defaultModel !== undefined
            ? patch.agent.defaultModel
              ? { ...patch.agent.defaultModel }
              : null
            : merged.agent.defaultModel,
        pinnedModels:
          patch.agent?.pinnedModels !== undefined
            ? patch.agent.pinnedModels.map(item => ({ ...item }))
            : merged.agent.pinnedModels,
        recentModels:
          patch.agent?.recentModels !== undefined
            ? patch.agent.recentModels.map(item => ({ ...item }))
            : merged.agent.recentModels,
        disabledProviders:
          patch.agent?.disabledProviders !== undefined
            ? [...patch.agent.disabledProviders]
            : merged.agent.disabledProviders,
        enabledSkillIds:
          patch.agent?.enabledSkillIds !== undefined ? [...patch.agent.enabledSkillIds] : merged.agent.enabledSkillIds,
      },
      updates: {
        ...merged.updates,
        ...patch.updates,
      },
    }
  }

  return merged
}

function mergePatches(existing: StudioSettingsPatch, incoming: StudioSettingsPatch): StudioSettingsPatch {
  const next: StudioSettingsPatch = { ...existing }
  if (incoming.theme !== undefined) {
    next.theme = incoming.theme
  }
  if (incoming.editor && Object.keys(incoming.editor).length > 0) {
    next.editor = { ...existing.editor, ...incoming.editor }
  }
  if (incoming.agent && Object.keys(incoming.agent).length > 0) {
    next.agent = { ...existing.agent, ...incoming.agent }
  }
  if (incoming.updates && Object.keys(incoming.updates).length > 0) {
    next.updates = { ...existing.updates, ...incoming.updates }
  }
  return next
}

function syncOverlappingOverrides(
  existing: StudioSettingsPatch,
  updated: StudioSettingsPatch
): StudioSettingsPatch | null {
  let changed = false
  const next: StudioSettingsPatch = {
    ...(existing.theme !== undefined ? { theme: existing.theme } : {}),
    ...(existing.editor ? { editor: { ...existing.editor } } : {}),
    ...(existing.agent ? { agent: { ...existing.agent } } : {}),
    ...(existing.updates ? { updates: { ...existing.updates } } : {}),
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

  if (updated.agent && existing.agent && next.agent) {
    for (const [key, value] of Object.entries(updated.agent)) {
      if (key in existing.agent && value !== undefined) {
        ;(next.agent as Record<string, unknown>)[key] = value
        changed = true
      }
    }
  }

  if (updated.updates && existing.updates && next.updates) {
    for (const [key, value] of Object.entries(updated.updates)) {
      if (key in existing.updates && value !== undefined) {
        ;(next.updates as Record<string, unknown>)[key] = value
        changed = true
      }
    }
  }

  return changed ? next : null
}

function hasAnyPatchKeys(patch: StudioSettingsPatch): boolean {
  return (
    patch.theme !== undefined ||
    Boolean(patch.editor && Object.keys(patch.editor).length > 0) ||
    Boolean(patch.agent && Object.keys(patch.agent).length > 0) ||
    Boolean(patch.updates && Object.keys(patch.updates).length > 0)
  )
}

async function atomicWriteJsonFile(targetPath: string, payload: unknown): Promise<void> {
  const parentDir = path.dirname(targetPath)
  await fs.mkdir(parentDir, { recursive: true })
  const tempPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  )
  const serialized = `${JSON.stringify(payload, null, 2)}\n`

  try {
    await fs.writeFile(tempPath, serialized, "utf8")
    await fs.rename(tempPath, targetPath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Persists non-secret Loreloom studio settings atomically in a user-global config file
 * (`~/.config/loreloom/settings.json`) and merges optional per-workspace overrides from
 * `<workspace>/.loreloom/settings.json` cleanly on top of global defaults.
 */
export class SettingsService {
  private readonly workspaceService: WorkspaceService
  private readonly sseHub: SseHub | null
  private readonly globalSettingsPath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: SettingsServiceOptions) {
    this.workspaceService = options.workspaceService
    this.sseHub = options.sseHub ?? null
    this.globalSettingsPath = options.globalSettingsPath ?? getDefaultGlobalSettingsPath()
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
      hasWorkspaceOverrides: hasAnyPatchKeys(workspaceInfo.patch),
      updatedAt: new Date().toISOString(),
    }
  }

  /** Validates, sanitizes, and atomically persists a settings update, broadcasting `settings:updated`. */
  async updateSettings(request: UpdateSettingsRequest): Promise<SettingsResponse> {
    if (!isPlainRecord(request)) {
      throw new WorkspaceError("Invalid settings update payload.", 400)
    }

    const rawScope = request.scope
    if (rawScope !== undefined && rawScope !== "global" && rawScope !== "workspace") {
      throw new WorkspaceError(`Invalid settings scope: ${String(rawScope)}`, 400)
    }

    const validatedPatch = parseSettingsPatch(request, true)

    return this.enqueueWrite(async () => {
      const effectiveScope: SettingsScope = rawScope ?? "global"

      if (effectiveScope === "workspace") {
        if (!this.workspaceService.getCurrentWorkspace()) {
          throw new WorkspaceError("Cannot save workspace settings when no workspace is open.", 400)
        }
        const workspaceOverrides = await this.readWorkspaceOverrides()
        const nextOverrides = mergePatches(workspaceOverrides.patch, validatedPatch)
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
      throw new WorkspaceError(`Invalid reset scope: ${String(scope)}`, 400)
    }

    return this.enqueueWrite(async () => {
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
      return parseSettingsPatch(parsed, false)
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
      return { patch: parseSettingsPatch(parsed, false) }
    } catch {
      return { patch: {} }
    }
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}
