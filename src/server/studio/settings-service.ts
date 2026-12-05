import { promises as fs } from "node:fs"
import type { SettingsResponse, UpdateSettingsRequest } from "../../shared/api-contracts.js"
import type { StudioSettingsPatch } from "../../shared/domain-types.js"
import type { ParseSettingsPatchOptions } from "../../shared/settings-schema.js"
import {
  createDefaultStudioSettings,
  mergeStudioSettings,
  parseSettingsPatch as parseSchemaSettingsPatch,
  SettingsValidationError,
} from "../../shared/settings-schema.js"
import { AppError } from "../lib/app-error.js"
import { atomicWriteJsonFile, resolveUserConfigPath } from "../lib/atomic-fs.js"
import { SerialQueue } from "../lib/serial-queue.js"
import type { SseHub } from "../http/sse-hub.js"

export interface SettingsServiceOptions {
  sseHub?: SseHub
  /** Injectable global settings file path (defaults to `~/.config/loreloom/settings.json`). */
  globalSettingsPath?: string
}

export { createDefaultStudioSettings } from "../../shared/settings-schema.js"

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
    typeof strictOrOptions === "boolean" ? { strict: strictOrOptions } : strictOrOptions

  try {
    return parseSchemaSettingsPatch(raw, options)
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      throw new AppError(error.message, 400, "VALIDATION_ERROR")
    }
    throw error
  }
}

/**
 * Persists non-secret Loreloom studio settings atomically in a single user-global config file
 * (`~/.config/loreloom/settings.json`).
 */
export class SettingsService {
  private readonly sseHub: SseHub | null
  private readonly globalSettingsPath: string
  private readonly writeQueue = new SerialQueue()

  constructor(options: SettingsServiceOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.globalSettingsPath = options.globalSettingsPath ?? resolveUserConfigPath("settings.json")
  }

  /** Returns the configured user-global settings file path. */
  getGlobalSettingsPath(): string {
    return this.globalSettingsPath
  }

  /** Reads effective user-global studio settings merged over factory defaults. */
  async getSettings(): Promise<SettingsResponse> {
    const savedPatch = await this.readGlobalPatch()
    const effective = mergeStudioSettings(createDefaultStudioSettings(), savedPatch)

    return {
      settings: effective,
      updatedAt: new Date().toISOString(),
    }
  }

  /** Validates, sanitizes, and atomically persists a settings update, broadcasting `settings:updated`. */
  async updateSettings(request: UpdateSettingsRequest): Promise<SettingsResponse> {
    if (!isPlainRecord(request)) {
      throw new AppError("Invalid settings update payload.", 400, "VALIDATION_ERROR")
    }

    const validatedPatch = parseSettingsPatch(request, { strict: true })

    return this.writeQueue.enqueue(async () => {
      const existingGlobal = await this.readGlobalPatch()
      const nextGlobal = mergeStudioSettings(createDefaultStudioSettings(), existingGlobal, validatedPatch)
      await atomicWriteJsonFile(this.globalSettingsPath, nextGlobal)

      const response = await this.getSettings()
      this.sseHub?.broadcast("settings:updated", {
        settings: response.settings,
        timestamp: response.updatedAt,
      })
      return response
    })
  }

  /** Resets user-global studio settings back to factory defaults and broadcasts `settings:updated`. */
  async resetSettings(): Promise<SettingsResponse> {
    return this.writeQueue.enqueue(async () => {
      await atomicWriteJsonFile(this.globalSettingsPath, createDefaultStudioSettings())

      const response = await this.getSettings()
      this.sseHub?.broadcast("settings:updated", {
        settings: response.settings,
        timestamp: response.updatedAt,
      })
      return response
    })
  }

  private async readGlobalPatch(): Promise<StudioSettingsPatch> {
    try {
      const raw = await fs.readFile(this.globalSettingsPath, "utf8")
      const parsed = JSON.parse(raw) as unknown
      return parseSettingsPatch(parsed, { strict: false })
    } catch {
      return {}
    }
  }
}
