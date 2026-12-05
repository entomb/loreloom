import { z } from "zod"
import type {
  AgentModelRef,
  AgentSettingsPatch,
  AutosaveDelayMs,
  DefaultCenterView,
  DefaultDiffLayout,
  DiffReviewDisplay,
  EditorContentFontSize,
  EditorFontFamily,
  EditorMonoFontFamily,
  EditorSettings,
  ProseWidth,
  StudioSettings,
  StudioSettingsPatch,
  ThemeId,
  UiFontFamily,
  UiScale,
  UpdateSettings,
  UpdateSettingsPatch,
} from "./domain-types.js"
import { THEME_IDS } from "./domain-types.js"

/** Canonical default dark theme across server, client, CSS, and boot script. */
export const DEFAULT_THEME_ID: ThemeId = "nord"

/** Canonical default light theme across server, client, CSS, and boot script. */
export const DEFAULT_LIGHT_THEME_ID: ThemeId = "loreloom-light"

/** Canonical list of light appearance ThemeIds. */
export const LIGHT_THEME_IDS = [
  "loreloom-light",
  "warm-paper",
  "catppuccin-latte",
  "rose-pine-dawn",
  "github-light",
  "solarized-light",
  "gruvbox-light-medium",
  "everforest-light",
] as const satisfies readonly ThemeId[]

/** Canonical browser localStorage keys shared between `index.html` boot script and client hooks. */
export const SETTINGS_CACHE_STORAGE_KEY = "loreloom-settings-cache"
export const THEME_VARS_CACHE_STORAGE_KEY = "loreloom-theme-vars-cache"
export const LEGACY_THEME_STORAGE_KEY = "loreloom-theme"

/** Canonical legacy theme alias mapping for pre-multi-theme localStorage entries. */
export const LEGACY_THEME_ALIASES: Readonly<Record<string, ThemeId>> = {
  light: DEFAULT_LIGHT_THEME_ID,
  dark: DEFAULT_THEME_ID,
}

export const MIN_EDITOR_FONT_SIZE = 14
export const MAX_EDITOR_FONT_SIZE = 20
export const DEFAULT_UI_SCALE: UiScale = 100
export const MIN_UI_SCALE: UiScale = 50
export const MAX_UI_SCALE: UiScale = 200
export const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 10_000
export const MAX_PINNED_MODELS = 50
export const MAX_RECENT_MODELS = 5
export const MAX_DISABLED_PROVIDERS = 100
export const MAX_ENABLED_SKILL_IDS = 100
export const MAX_DISMISSED_VERSION_LENGTH = 64

export const UI_FONT_FAMILIES = ["inter", "system", "mono"] as const satisfies readonly UiFontFamily[]
export const EDITOR_FONT_FAMILIES = ["serif", "sans", "mono"] as const satisfies readonly EditorFontFamily[]
export const EDITOR_MONO_FONT_FAMILIES = [
  "jetbrains",
  "system",
  "typewriter",
] as const satisfies readonly EditorMonoFontFamily[]
export const EDITOR_CONTENT_FONT_SIZES = [
  "small",
  "medium",
  "large",
] as const satisfies readonly EditorContentFontSize[]
export const UI_SCALE_STEPS = [50, 67, 75, 90, 100, 110, 125, 133, 150, 167, 200] as const satisfies readonly UiScale[]
export const PROSE_WIDTHS = ["comfortable", "full"] as const satisfies readonly ProseWidth[]
export const AUTOSAVE_DELAYS_MS = [800, 1200, 3000] as const satisfies readonly AutosaveDelayMs[]
export const DEFAULT_CENTER_VIEWS = ["blueprint", "split", "draft"] as const satisfies readonly DefaultCenterView[]
export const DEFAULT_DIFF_LAYOUTS = ["unified", "split"] as const satisfies readonly DefaultDiffLayout[]
export const DIFF_REVIEW_DISPLAYS = ["bottom", "modal", "drawer"] as const satisfies readonly DiffReviewDisplay[]

/** Canonical CSS font-family stack map for studio UI chrome typography presets. */
export const UI_FONT_CSS: Readonly<Record<UiFontFamily, string>> = {
  inter: "var(--font-sans)",
  system: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  mono: "var(--editor-mono-font-family)",
}

/** Canonical CSS font-family stack variable map for editor prose typography presets. */
export const EDITOR_FONT_CSS: Readonly<Record<EditorFontFamily, string>> = {
  serif: "var(--font-serif)",
  sans: "var(--font-sans)",
  mono: "var(--editor-mono-font-family)",
}

/** Canonical CSS font-family stack map for inner IDE monospace content (Source, code blocks, diffs). */
export const EDITOR_MONO_FONT_CSS: Readonly<Record<EditorMonoFontFamily, string>> = {
  jetbrains: "var(--font-mono)",
  system: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  typewriter: '"Courier Prime", "Courier New", Courier, ui-monospace, monospace',
}

/** Canonical numeric px values behind the Small / Medium / Large inner IDE content size presets. */
export const EDITOR_FONT_SIZE_PRESETS: Readonly<Record<EditorContentFontSize, number>> = {
  small: 14,
  medium: 16,
  large: 18,
}

/** Canonical CSS max-width map for Draft editor width presets. */
export const PROSE_WIDTH_CSS: Readonly<Record<ProseWidth, string>> = {
  comfortable: "72ch",
  full: "100%",
}

const VALID_THEME_SET = new Set<string>(THEME_IDS)
const LIGHT_THEME_SET = new Set<string>(LIGHT_THEME_IDS)

/** Validation error thrown by strict settings parsing in `src/shared/settings-schema.ts`. */
export class SettingsValidationError extends Error {
  readonly statusCode = 400
  readonly code = "VALIDATION_ERROR" as const

  constructor(message: string) {
    super(message)
    this.name = "SettingsValidationError"
  }
}

/** Type guard verifying that a value is a canonical Loreloom `ThemeId`. */
export function isValidThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && VALID_THEME_SET.has(value)
}

/** Returns true when `themeId` belongs to the light appearance palette group. */
export function isLightThemeId(themeId: ThemeId): boolean {
  return LIGHT_THEME_SET.has(themeId)
}

/** Resolves a legacy theme storage token (`"light"`, `"dark"`, or a valid `ThemeId`) to a canonical `ThemeId`. */
export function resolveLegacyThemeId(raw: unknown): ThemeId | null {
  if (typeof raw !== "string") {
    return null
  }
  const aliased = LEGACY_THEME_ALIASES[raw]
  if (aliased) {
    return aliased
  }
  return isValidThemeId(raw) ? raw : null
}

/** Clamps and rounds an editor font size into the supported `[14, 20]` px range. */
export function clampEditorFontSize(value: number): number {
  return Math.max(MIN_EDITOR_FONT_SIZE, Math.min(MAX_EDITOR_FONT_SIZE, Math.round(value)))
}

/** Maps a numeric editor font size to the nearest Small / Medium / Large content preset. */
export function resolveContentFontSizePreset(fontSize: number): EditorContentFontSize {
  const clamped = clampEditorFontSize(fontSize)
  if (clamped <= 14) {
    return "small"
  }
  if (clamped >= 18) {
    return "large"
  }
  return "medium"
}

/** Snaps any finite zoom percentage to the nearest canonical step in `UI_SCALE_STEPS`. */
export function normalizeUiScale(value: number): UiScale {
  if (!Number.isFinite(value)) {
    return DEFAULT_UI_SCALE
  }
  let closest: UiScale = UI_SCALE_STEPS[0]
  let smallestDelta = Math.abs(value - closest)
  for (const candidate of UI_SCALE_STEPS) {
    const delta = Math.abs(value - candidate)
    if (delta < smallestDelta) {
      closest = candidate
      smallestDelta = delta
    }
  }
  return closest
}

/** Steps `current` one notch down (`-1`) or up (`1`) along `UI_SCALE_STEPS`, clamping at the bounds. */
export function stepUiScale(current: number, direction: -1 | 1): UiScale {
  const normalized = normalizeUiScale(current)
  const currentIndex = UI_SCALE_STEPS.indexOf(normalized)
  const nextIndex = Math.max(0, Math.min(UI_SCALE_STEPS.length - 1, currentIndex + direction))
  return UI_SCALE_STEPS[nextIndex] ?? DEFAULT_UI_SCALE
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function dedupeModelRefs(items: readonly AgentModelRef[], maxItems: number): AgentModelRef[] {
  const deduped: AgentModelRef[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const key = `${item.providerID}::${item.modelID}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push({ providerID: item.providerID, modelID: item.modelID })
      if (deduped.length >= maxItems) {
        break
      }
    }
  }
  return deduped
}

function dedupeStrings(items: readonly string[], maxItems: number): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item)
      deduped.push(item)
      if (deduped.length >= maxItems) {
        break
      }
    }
  }
  return deduped
}

/**
 * Pure platform-neutral parser validating http(s) URLs without embedded credentials
 * (keeps `src/shared/` free of Node and DOM globals).
 */
function parseHttpUrlWithoutCredentials(trimmed: string): { ok: true; value: string } | { ok: false; reason: string } {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed)
  if (!schemeMatch?.[1]) {
    return { ok: false, reason: "Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL." }
  }

  const protocol = schemeMatch[1].toLowerCase()
  if (protocol !== "http" && protocol !== "https") {
    return { ok: false, reason: "Invalid agent.opencodeUrlOverride: only http:// and https:// URLs are allowed." }
  }

  const rest = trimmed.slice(schemeMatch[0].length)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  if (!authority) {
    return { ok: false, reason: "Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL." }
  }

  // Never persist credentials embedded inside override URLs (`user:pass@host`).
  if (authority.includes("@")) {
    return { ok: false, reason: "Credentials are not allowed inside agent.opencodeUrlOverride." }
  }

  // Reject whitespace or ASCII control characters in URLs.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 32 || code === 127) {
      return { ok: false, reason: "Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL." }
    }
  }

  // Validate host[:port] shape (IPv6 bracketed host or hostname/IPv4 with optional numeric port).
  const hostPortValid = authority.startsWith("[")
    ? /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(authority)
    : /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(authority)
  if (!hostPortValid) {
    return { ok: false, reason: "Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL." }
  }

  const portMatch = /:(\d+)$/.exec(authority)
  if (portMatch?.[1]) {
    const port = Number(portMatch[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: "Invalid agent.opencodeUrlOverride: expected a valid http:// or https:// URL." }
    }
  }

  return { ok: true, value: trimmed.replace(/\/+$/, "") }
}

const NoNullBytesStringSchema = z.string().refine(value => !value.includes("\0"), {
  message: "Null bytes are not allowed.",
})

/** Canonical Zod schema for `ThemeId`. */
export const ThemeIdSchema = z.enum(THEME_IDS)

/** Canonical Zod schema for `UiFontFamily`. */
export const UiFontFamilySchema = z.enum(UI_FONT_FAMILIES)

/** Canonical Zod schema for `EditorFontFamily`. */
export const EditorFontFamilySchema = z.enum(EDITOR_FONT_FAMILIES)

/** Canonical Zod schema for `EditorMonoFontFamily`. */
export const EditorMonoFontFamilySchema = z.enum(EDITOR_MONO_FONT_FAMILIES)

/** Canonical Zod schema for `ProseWidth` (coerces legacy `narrow` and `wide` presets to `comfortable`). */
export const ProseWidthSchema = z.preprocess(
  value => (value === "narrow" || value === "wide" ? "comfortable" : value),
  z.enum(PROSE_WIDTHS)
)

/** Canonical Zod schema for `UiScale` (snaps any finite percentage to the nearest canonical step). */
export const UiScaleSchema = z.number().finite().transform(normalizeUiScale)

/** Canonical Zod schema for `AutosaveDelayMs`. */
export const AutosaveDelayMsSchema = z.union([z.literal(800), z.literal(1200), z.literal(3000)])

/** Canonical Zod schema for `DefaultCenterView`. */
export const DefaultCenterViewSchema = z.enum(DEFAULT_CENTER_VIEWS)

/** Canonical Zod schema for `DefaultDiffLayout`. */
export const DefaultDiffLayoutSchema = z.enum(DEFAULT_DIFF_LAYOUTS)

/** Canonical Zod schema for `DiffReviewDisplay`. */
export const DiffReviewDisplaySchema = z.enum(DIFF_REVIEW_DISPLAYS)

/** Canonical Zod schema for `AgentModelRef` (trims and requires non-empty IDs). */
export const AgentModelRefSchema = z.object({
  providerID: z.string().trim().min(1, "providerID must be a non-empty string."),
  modelID: z.string().trim().min(1, "modelID must be a non-empty string."),
})

const DisabledProviderItemSchema = NoNullBytesStringSchema.transform(value => value.trim().toLowerCase()).refine(
  value => value.length > 0,
  { message: "Expected a non-empty provider ID." }
)

const EnabledSkillIdItemSchema = NoNullBytesStringSchema.transform(value => value.trim()).refine(
  value => value.length > 0,
  { message: "Expected a non-empty skill ID." }
)

const OpencodeUrlOverrideSchema = z.string().transform((raw, ctx) => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ""
  }
  const parsed = parseHttpUrlWithoutCredentials(trimmed)
  if (!parsed.ok) {
    ctx.addIssue({ code: "custom", message: parsed.reason })
    return z.NEVER
  }
  return parsed.value
})

const DismissedVersionSchema = z.union([
  z.null(),
  NoNullBytesStringSchema.transform(raw => {
    const normalized = raw.trim().replace(/^v/i, "").slice(0, MAX_DISMISSED_VERSION_LENGTH)
    return normalized.length > 0 ? normalized : null
  }),
])

/** Canonical Zod schema for `EditorSettings`. */
export const EditorSettingsSchema = z.object({
  uiFontFamily: UiFontFamilySchema,
  fontFamily: EditorFontFamilySchema,
  monoFontFamily: EditorMonoFontFamilySchema,
  fontSize: z.number().finite().transform(clampEditorFontSize),
  proseWidth: ProseWidthSchema,
  uiScale: UiScaleSchema,
  showSourceLineNumbers: z.boolean(),
  sourceWordWrap: z.boolean(),
  autosaveEnabled: z.boolean(),
  autosaveDelayMs: AutosaveDelayMsSchema,
  defaultView: DefaultCenterViewSchema,
  defaultDiffLayout: DefaultDiffLayoutSchema,
  diffReviewDisplay: DiffReviewDisplaySchema,
  autoCheckpointOnSave: z.boolean(),
})

/** Canonical Zod schema for `AgentSettings`. */
export const AgentSettingsSchema = z.object({
  defaultModel: AgentModelRefSchema.nullable(),
  pinnedModels: z.array(AgentModelRefSchema).transform(items => dedupeModelRefs(items, MAX_PINNED_MODELS)),
  recentModels: z.array(AgentModelRefSchema).transform(items => dedupeModelRefs(items, MAX_RECENT_MODELS)),
  disabledProviders: z
    .array(DisabledProviderItemSchema)
    .transform(items => dedupeStrings(items, MAX_DISABLED_PROVIDERS)),
  enabledSkillIds: z.array(EnabledSkillIdItemSchema).transform(items => dedupeStrings(items, MAX_ENABLED_SKILL_IDS)),
  customSystemInstructions: z.string().transform(value => value.trim().slice(0, MAX_CUSTOM_INSTRUCTIONS_LENGTH)),
  opencodeBinaryOverride: NoNullBytesStringSchema.transform(value => value.trim()),
  opencodeUrlOverride: OpencodeUrlOverrideSchema,
  enrichModelsFromCatalog: z.boolean(),
})

/** Canonical Zod schema for `UpdateSettings`. */
export const UpdateSettingsSchema = z.object({
  checkOnStartup: z.boolean(),
  includePrereleases: z.boolean(),
  dismissedVersion: DismissedVersionSchema,
})

/** Canonical Zod schema for complete `StudioSettings`. */
export const StudioSettingsSchema = z.object({
  theme: ThemeIdSchema,
  editor: EditorSettingsSchema,
  agent: AgentSettingsSchema,
  updates: UpdateSettingsSchema,
})

/** Canonical Zod schema for partial `StudioSettingsPatch`. */
export const StudioSettingsPatchSchema = z.object({
  theme: ThemeIdSchema.optional(),
  editor: EditorSettingsSchema.partial().optional(),
  agent: AgentSettingsSchema.partial().optional(),
  updates: UpdateSettingsSchema.partial().optional(),
})

/** Returns a fresh deep copy of Loreloom's canonical default `StudioSettings`. */
export function createDefaultStudioSettings(): StudioSettings {
  return {
    theme: DEFAULT_THEME_ID,
    editor: {
      uiFontFamily: "inter",
      fontFamily: "serif",
      monoFontFamily: "jetbrains",
      fontSize: 16,
      proseWidth: "comfortable",
      uiScale: DEFAULT_UI_SCALE,
      showSourceLineNumbers: true,
      sourceWordWrap: true,
      autosaveEnabled: true,
      autosaveDelayMs: 1200,
      defaultView: "blueprint",
      defaultDiffLayout: "unified",
      diffReviewDisplay: "drawer",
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
      enrichModelsFromCatalog: false,
    },
    updates: {
      checkOnStartup: false,
      includePrereleases: false,
      dismissedVersion: null,
    },
  }
}

/** Shared canonical default `StudioSettings` snapshot (do not mutate in place). */
export const DEFAULT_STUDIO_SETTINGS: StudioSettings = createDefaultStudioSettings()

/** Options controlling validation strictness for `parseSettingsPatch`. */
export interface ParseSettingsPatchOptions {
  /** When true, throws `SettingsValidationError` on invalid values. */
  strict: boolean
}

function formatZodIssueMessage(error: z.ZodError): string {
  const first = error.issues[0]
  if (!first) {
    return "Invalid settings payload."
  }
  const pathLabel = first.path.length > 0 ? first.path.join(".") : "settings"
  return `Invalid ${pathLabel}: ${first.message}`
}

function parseLenientEditorPatch(raw: unknown): Partial<EditorSettings> {
  if (!isPlainRecord(raw)) {
    return {}
  }
  const result: Partial<EditorSettings> = {}
  const shape = EditorSettingsSchema.shape

  for (const key of Object.keys(shape) as Array<keyof EditorSettings>) {
    if (raw[key] === undefined) {
      continue
    }
    const parsed = shape[key].safeParse(raw[key])
    if (parsed.success) {
      ;(result as Record<string, unknown>)[key] = parsed.data
    }
  }
  return result
}

function parseLenientModelRefList(raw: unknown, maxItems: number): AgentModelRef[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const validItems: AgentModelRef[] = []
  for (const item of raw) {
    const parsed = AgentModelRefSchema.safeParse(item)
    if (parsed.success) {
      validItems.push(parsed.data)
    }
  }
  return dedupeModelRefs(validItems, maxItems)
}

function parseLenientStringList(raw: unknown, itemSchema: z.ZodType<string>, maxItems: number): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const validItems: string[] = []
  for (const item of raw) {
    const parsed = itemSchema.safeParse(item)
    if (parsed.success) {
      validItems.push(parsed.data)
    }
  }
  return dedupeStrings(validItems, maxItems)
}

function parseLenientAgentPatch(raw: unknown): AgentSettingsPatch {
  if (!isPlainRecord(raw)) {
    return {}
  }
  const result: AgentSettingsPatch = {}
  const shape = AgentSettingsSchema.shape

  if (raw.defaultModel !== undefined) {
    const parsed = shape.defaultModel.safeParse(raw.defaultModel)
    if (parsed.success) {
      result.defaultModel = parsed.data
    }
  }
  if (raw.pinnedModels !== undefined) {
    const parsed = parseLenientModelRefList(raw.pinnedModels, MAX_PINNED_MODELS)
    if (parsed !== undefined) {
      result.pinnedModels = parsed
    }
  }
  if (raw.recentModels !== undefined) {
    const parsed = parseLenientModelRefList(raw.recentModels, MAX_RECENT_MODELS)
    if (parsed !== undefined) {
      result.recentModels = parsed
    }
  }
  if (raw.disabledProviders !== undefined) {
    const parsed = parseLenientStringList(raw.disabledProviders, DisabledProviderItemSchema, MAX_DISABLED_PROVIDERS)
    if (parsed !== undefined) {
      result.disabledProviders = parsed
    }
  }
  if (raw.enabledSkillIds !== undefined) {
    const parsed = parseLenientStringList(raw.enabledSkillIds, EnabledSkillIdItemSchema, MAX_ENABLED_SKILL_IDS)
    if (parsed !== undefined) {
      result.enabledSkillIds = parsed
    }
  }
  if (raw.customSystemInstructions !== undefined) {
    const parsed = shape.customSystemInstructions.safeParse(raw.customSystemInstructions)
    if (parsed.success) {
      result.customSystemInstructions = parsed.data
    }
  }
  if (raw.opencodeBinaryOverride !== undefined) {
    const parsed = shape.opencodeBinaryOverride.safeParse(raw.opencodeBinaryOverride)
    if (parsed.success) {
      result.opencodeBinaryOverride = parsed.data
    }
  }
  if (raw.opencodeUrlOverride !== undefined) {
    const parsed = shape.opencodeUrlOverride.safeParse(raw.opencodeUrlOverride)
    if (parsed.success) {
      result.opencodeUrlOverride = parsed.data
    }
  }
  if (raw.enrichModelsFromCatalog !== undefined) {
    const parsed = shape.enrichModelsFromCatalog.safeParse(raw.enrichModelsFromCatalog)
    if (parsed.success) {
      result.enrichModelsFromCatalog = parsed.data
    }
  }

  return result
}

function parseLenientUpdatesPatch(raw: unknown): UpdateSettingsPatch {
  if (!isPlainRecord(raw)) {
    return {}
  }
  const result: UpdateSettingsPatch = {}
  const shape = UpdateSettingsSchema.shape

  for (const key of Object.keys(shape) as Array<keyof UpdateSettings>) {
    if (raw[key] === undefined) {
      continue
    }
    const parsed = shape[key].safeParse(raw[key])
    if (parsed.success) {
      ;(result as Record<string, unknown>)[key] = parsed.data
    }
  }
  return result
}

function pruneEmptySections(patch: StudioSettingsPatch): StudioSettingsPatch {
  const cleaned: StudioSettingsPatch = {}
  if (patch.theme !== undefined) {
    cleaned.theme = patch.theme
  }
  if (patch.editor && Object.keys(patch.editor).length > 0) {
    cleaned.editor = patch.editor
  }
  if (patch.agent && Object.keys(patch.agent).length > 0) {
    cleaned.agent = patch.agent
  }
  if (patch.updates && Object.keys(patch.updates).length > 0) {
    cleaned.updates = patch.updates
  }
  return cleaned
}

/** Validates and sanitizes an incoming or persisted `StudioSettingsPatch`. */
export function parseSettingsPatch(raw: unknown, options: ParseSettingsPatchOptions): StudioSettingsPatch {
  if (!isPlainRecord(raw)) {
    if (options.strict) {
      throw new SettingsValidationError("Invalid settings payload: expected a JSON object.")
    }
    return {}
  }

  if (options.strict) {
    const parsed = StudioSettingsPatchSchema.safeParse(raw)
    if (!parsed.success) {
      throw new SettingsValidationError(formatZodIssueMessage(parsed.error))
    }
    return pruneEmptySections(parsed.data)
  }

  // Lenient mode recovers valid individual fields from disk/cache while dropping malformed or retired entries.
  const patch: StudioSettingsPatch = {}
  if (raw.theme !== undefined) {
    const parsedTheme = ThemeIdSchema.safeParse(raw.theme)
    if (parsedTheme.success) {
      patch.theme = parsedTheme.data
    }
  }
  if (raw.editor !== undefined) {
    patch.editor = parseLenientEditorPatch(raw.editor)
  }
  if (raw.agent !== undefined) {
    patch.agent = parseLenientAgentPatch(raw.agent)
  }
  if (raw.updates !== undefined) {
    patch.updates = parseLenientUpdatesPatch(raw.updates)
  }

  return pruneEmptySections(patch)
}

/** Deep-merges one or more `StudioSettingsPatch` layers onto a base `StudioSettings` without mutating inputs. */
export function mergeStudioSettings(base: StudioSettings, ...patches: StudioSettingsPatch[]): StudioSettings {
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

/** Boot-time theme and typography configuration injected into `index.html` by Vite for zero-flash first paint. */
export interface BootThemeConfig {
  defaultTheme: ThemeId
  defaultLightTheme: ThemeId
  lightThemes: readonly ThemeId[]
  validThemes: readonly ThemeId[]
  legacyThemeAliases: Readonly<Record<string, ThemeId>>
  uiFontMap: Readonly<Record<UiFontFamily, string>>
  fontMap: Readonly<Record<EditorFontFamily, string>>
  monoFontMap: Readonly<Record<EditorMonoFontFamily, string>>
  widthMap: Readonly<Record<ProseWidth, string>>
  uiScaleSteps: readonly UiScale[]
  defaults: {
    uiScale: UiScale
    uiFontFamily: UiFontFamily
    fontFamily: EditorFontFamily
    monoFontFamily: EditorMonoFontFamily
    fontSize: number
    minFontSize: number
    maxFontSize: number
    proseWidth: ProseWidth
  }
  storageKeys: {
    settingsCache: string
    themeVarsCache: string
    legacyTheme: string
  }
}

/** Returns the canonical zero-flash first-paint configuration consumed by Vite's `transformIndexHtml` plugin. */
export function getBootThemeConfig(): BootThemeConfig {
  const defaults = DEFAULT_STUDIO_SETTINGS
  return {
    defaultTheme: DEFAULT_THEME_ID,
    defaultLightTheme: DEFAULT_LIGHT_THEME_ID,
    lightThemes: [...LIGHT_THEME_IDS],
    validThemes: [...THEME_IDS],
    legacyThemeAliases: { ...LEGACY_THEME_ALIASES },
    uiFontMap: { ...UI_FONT_CSS },
    fontMap: { ...EDITOR_FONT_CSS },
    monoFontMap: { ...EDITOR_MONO_FONT_CSS },
    widthMap: { ...PROSE_WIDTH_CSS },
    uiScaleSteps: [...UI_SCALE_STEPS],
    defaults: {
      uiScale: defaults.editor.uiScale,
      uiFontFamily: defaults.editor.uiFontFamily,
      fontFamily: defaults.editor.fontFamily,
      monoFontFamily: defaults.editor.monoFontFamily,
      fontSize: defaults.editor.fontSize,
      minFontSize: MIN_EDITOR_FONT_SIZE,
      maxFontSize: MAX_EDITOR_FONT_SIZE,
      proseWidth: defaults.editor.proseWidth,
    },
    storageKeys: {
      settingsCache: SETTINGS_CACHE_STORAGE_KEY,
      themeVarsCache: THEME_VARS_CACHE_STORAGE_KEY,
      legacyTheme: LEGACY_THEME_STORAGE_KEY,
    },
  }
}
