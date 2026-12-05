import { promises as fs } from "node:fs"
import type {
  AgentModelOption,
  AgentModelRef,
  AgentModelStatus,
  AgentProviderSummary,
} from "../../shared/domain-types.js"
import type { RawRuntimeModel, RawRuntimeProvider } from "./agent-runtime.js"
import { atomicWriteJsonFile, resolveUserConfigPath } from "../lib/atomic-fs.js"

const MODELS_DEV_API_URL = "https://models.dev/api.json"
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 8_000
const CACHE_SCHEMA_VERSION = 1

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const VALID_STATUS_SET = new Set<AgentModelStatus>(["active", "beta", "alpha", "deprecated"])

/**
 * Aggregator / gateway provider IDs whose copies of third-party models should yield
 * to direct lab entries when building the fallback model-ID index.
 */
const AGGREGATOR_PROVIDERS = new Set([
  "openrouter",
  "opencode",
  "opencode-go",
  "vercel",
  "cloudflare-workers-ai",
  "amazon-bedrock",
  "google-vertex",
  "google-vertex-anthropic",
  "azure",
  "github-models",
  "github-copilot",
  "fireworks-ai",
  "togetherai",
  "deepinfra",
  "groq",
  "cerebras",
])

/** Normalized catalog metadata extracted from a `models.dev` entry. */
export interface ModelCatalogMetadata {
  releaseDate: string | null
  rawFamily: string | null
  status?: AgentModelStatus
  reasoning?: boolean
  supportsTools?: boolean
  contextLimit?: number | null
  inputCost?: number | null
  outputCost?: number | null
}

/** In-memory lookup interface built from `models.dev/api.json`. */
export interface ModelCatalogLookup {
  readonly size: number
  lookup: (providerID: string, modelID: string) => ModelCatalogMetadata | null
}

/** Options controlling whether `ModelCatalogService` may contact `https://models.dev/api.json`. */
export interface GetCatalogOptions {
  /**
   * Explicitly allows fetching `https://models.dev/api.json` when the local cache is missing or stale.
   * Defaults to `false` so Loreloom never performs unsolicited outbound network requests.
   */
  allowRemoteFetch?: boolean
}

/** Constructor options for `ModelCatalogService`. */
export interface ModelCatalogServiceOptions {
  /** Disk cache file path (defaults to `~/.config/loreloom/models-dev-cache.json`). */
  cachePath?: string
  /** Cache TTL in milliseconds (defaults to 24 hours). */
  cacheTtlMs?: number
  /** HTTP request timeout in milliseconds (defaults to 8000ms). */
  timeoutMs?: number
  /** Custom fetch implementation for tests. */
  fetchImpl?: typeof fetch
  /** Clock source for deterministic TTL tests. */
  now?: () => number
  /** Override catalog JSON URL for tests. */
  catalogUrl?: string
}

interface RawModelsDevModel {
  id?: unknown
  name?: unknown
  family?: unknown
  release_date?: unknown
  status?: unknown
  reasoning?: unknown
  tool_call?: unknown
  cost?: {
    input?: unknown
    output?: unknown
  }
  limit?: {
    context?: unknown
  }
}

interface RawModelsDevProvider {
  id?: unknown
  name?: unknown
  models?: Record<string, RawModelsDevModel>
}

interface SerializedCacheEntry {
  providerID: string
  modelID: string
  metadata: ModelCatalogMetadata
}

interface DiskCachePayload {
  version: number
  fetchedAtMs: number
  entries: SerializedCacheEntry[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeReleaseDate(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null
  }
  const trimmed = raw.trim()
  return ISO_DATE_PATTERN.test(trimmed) ? trimmed : null
}

function normalizeRawFamily(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null
  }
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeStatus(raw: unknown): AgentModelStatus | undefined {
  if (typeof raw !== "string") {
    return undefined
  }
  const lower = raw.trim().toLowerCase() as AgentModelStatus
  return VALID_STATUS_SET.has(lower) ? lower : undefined
}

function normalizeFiniteNumber(raw: unknown, allowZero: boolean): number | null | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return undefined
  }
  if (allowZero ? raw < 0 : raw <= 0) {
    return undefined
  }
  return raw
}

/** Strips OpenRouter/OpenCode routing suffixes such as `:free`, `:thinking`, or `@20250514`. */
function stripModelSuffixes(rawId: string): string {
  return rawId
    .trim()
    .toLowerCase()
    .replace(/(?::[a-z0-9._-]+|@[a-z0-9._-]+)+$/i, "")
}

/**
 * Normalizes a model identifier across provider namespaces and aggregator wrappers
 * (e.g. `openrouter/anthropic/claude-sonnet-4.5:free` -> `claude-sonnet-4.5`).
 */
function stripAggregatorPrefixes(rawId: string): { prefixProvider: string | null; baseId: string } {
  const withoutSuffix = stripModelSuffixes(rawId)
  if (!withoutSuffix.includes("/")) {
    return { prefixProvider: null, baseId: withoutSuffix }
  }

  const segments = withoutSuffix.split("/").filter(Boolean)
  if (segments.length === 0) {
    return { prefixProvider: null, baseId: withoutSuffix }
  }

  // Handle `accounts/<org>/models/<model>` and `provider/model` or `gateway/provider/model`.
  const baseId = segments[segments.length - 1] ?? withoutSuffix
  const prefixProvider = segments.length >= 2 ? (segments[segments.length - 2] ?? null) : null
  return { prefixProvider, baseId }
}

/** Normalizes `4.5` <-> `4-5` so OpenRouter dotted versions match Anthropic dashed IDs. */
function canonicalizeVersionSeparators(id: string): string {
  return id.replace(/(\d)\.(\d)/g, "$1-$2")
}

/** Strips trailing release snapshots (`-20250929`, `-2024-11-20`, `-v1:0`) for last-resort lookup. */
function stripDateSnapshot(id: string): string {
  return id.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|20\d{6})$/, "")
}

function parseRawModelsDevEntry(raw: unknown): ModelCatalogMetadata | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const model = raw as RawModelsDevModel
  const releaseDate = normalizeReleaseDate(model.release_date)
  const rawFamily = normalizeRawFamily(model.family)
  const status = normalizeStatus(model.status)
  const reasoning = typeof model.reasoning === "boolean" ? model.reasoning : undefined
  const supportsTools = typeof model.tool_call === "boolean" ? model.tool_call : undefined
  const contextLimit = isPlainRecord(model.limit) ? normalizeFiniteNumber(model.limit.context, false) : undefined
  const inputCost = isPlainRecord(model.cost) ? normalizeFiniteNumber(model.cost.input, true) : undefined
  const outputCost = isPlainRecord(model.cost) ? normalizeFiniteNumber(model.cost.output, true) : undefined

  if (
    releaseDate === null &&
    rawFamily === null &&
    status === undefined &&
    reasoning === undefined &&
    supportsTools === undefined &&
    contextLimit === undefined &&
    inputCost === undefined &&
    outputCost === undefined
  ) {
    return null
  }

  return {
    releaseDate,
    rawFamily,
    ...(status !== undefined ? { status } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(inputCost !== undefined ? { inputCost } : {}),
    ...(outputCost !== undefined ? { outputCost } : {}),
  }
}

function parseModelsDevPayload(payload: unknown): SerializedCacheEntry[] {
  if (!isPlainRecord(payload)) {
    return []
  }

  const entries: SerializedCacheEntry[] = []
  for (const [providerKey, rawProvider] of Object.entries(payload)) {
    if (!isPlainRecord(rawProvider)) {
      continue
    }
    const provider = rawProvider as RawModelsDevProvider
    const providerID =
      typeof provider.id === "string" && provider.id.trim().length > 0 ? provider.id.trim() : providerKey.trim()
    if (!providerID || !isPlainRecord(provider.models)) {
      continue
    }

    for (const [modelKey, rawModel] of Object.entries(provider.models)) {
      const metadata = parseRawModelsDevEntry(rawModel)
      if (!metadata) {
        continue
      }
      const modelId =
        isPlainRecord(rawModel) && typeof rawModel.id === "string" && rawModel.id.trim().length > 0
          ? rawModel.id.trim()
          : modelKey.trim()
      if (!modelId) {
        continue
      }
      entries.push({ providerID, modelID: modelId, metadata })
    }
  }
  return entries
}

function isPreferredEntry(
  candidate: { providerID: string; metadata: ModelCatalogMetadata },
  existing: { providerID: string; metadata: ModelCatalogMetadata } | undefined
): boolean {
  if (!existing) {
    return true
  }

  const candidateIsDirect = !AGGREGATOR_PROVIDERS.has(candidate.providerID.toLowerCase())
  const existingIsDirect = !AGGREGATOR_PROVIDERS.has(existing.providerID.toLowerCase())
  if (candidateIsDirect !== existingIsDirect) {
    return candidateIsDirect
  }

  const candidateHasDate = candidate.metadata.releaseDate !== null
  const existingHasDate = existing.metadata.releaseDate !== null
  if (candidateHasDate !== existingHasDate) {
    return candidateHasDate
  }

  if (candidate.metadata.releaseDate && existing.metadata.releaseDate) {
    return candidate.metadata.releaseDate > existing.metadata.releaseDate
  }

  return false
}

function buildCatalogIndex(entries: readonly SerializedCacheEntry[]): ModelCatalogLookup {
  const byExact = new Map<string, ModelCatalogMetadata>()
  const byModelId = new Map<string, { providerID: string; metadata: ModelCatalogMetadata }>()
  const byNormalized = new Map<string, { providerID: string; metadata: ModelCatalogMetadata }>()
  const byUndated = new Map<string, { providerID: string; metadata: ModelCatalogMetadata }>()

  const setIfBetter = (
    map: Map<string, { providerID: string; metadata: ModelCatalogMetadata }>,
    key: string,
    candidate: { providerID: string; metadata: ModelCatalogMetadata }
  ): void => {
    if (!key) {
      return
    }
    const existing = map.get(key)
    if (isPreferredEntry(candidate, existing)) {
      map.set(key, candidate)
    }
  }

  for (const entry of entries) {
    const providerLower = entry.providerID.trim().toLowerCase()
    const modelLower = entry.modelID.trim().toLowerCase()
    if (!providerLower || !modelLower) {
      continue
    }

    const candidate = { providerID: providerLower, metadata: entry.metadata }
    byExact.set(`${providerLower}::${modelLower}`, entry.metadata)
    setIfBetter(byModelId, modelLower, candidate)

    const { baseId } = stripAggregatorPrefixes(modelLower)
    setIfBetter(byNormalized, baseId, candidate)
    setIfBetter(byNormalized, canonicalizeVersionSeparators(baseId), candidate)

    const undated = stripDateSnapshot(canonicalizeVersionSeparators(baseId))
    if (undated !== baseId) {
      setIfBetter(byUndated, undated, candidate)
    } else {
      setIfBetter(byUndated, baseId, candidate)
    }
  }

  return {
    size: byExact.size,
    lookup: (providerID: string, modelID: string): ModelCatalogMetadata | null => {
      const providerLower = providerID.trim().toLowerCase()
      const modelLower = modelID.trim().toLowerCase()
      if (!modelLower) {
        return null
      }

      // 1. Exact `(providerID, modelID)` match.
      const exactHit = byExact.get(`${providerLower}::${modelLower}`)
      if (exactHit) {
        return exactHit
      }

      // 2. Exact provider + stripped suffix (e.g. `openrouter` + `anthropic/claude-sonnet-4.5:free`).
      const suffixStripped = stripModelSuffixes(modelLower)
      if (suffixStripped !== modelLower) {
        const strippedExact = byExact.get(`${providerLower}::${suffixStripped}`)
        if (strippedExact) {
          return strippedExact
        }
      }

      // 3. Aggregator prefix -> canonical upstream provider match (e.g. `anthropic/claude-sonnet-4-5`).
      const { prefixProvider, baseId } = stripAggregatorPrefixes(modelLower)
      const canonicalBase = canonicalizeVersionSeparators(baseId)
      if (prefixProvider) {
        const upstreamHit =
          byExact.get(`${prefixProvider}::${baseId}`) ?? byExact.get(`${prefixProvider}::${canonicalBase}`)
        if (upstreamHit) {
          return upstreamHit
        }
      }

      // 4. Exact or suffix-stripped `modelID` across providers.
      const modelHit = byModelId.get(modelLower) ?? byModelId.get(suffixStripped)
      if (modelHit) {
        return modelHit.metadata
      }

      // 5. Normalized base ID (aggregator prefixes/suffixes removed, dot/dash versions normalized).
      const normalizedHit = byNormalized.get(baseId) ?? byNormalized.get(canonicalBase)
      if (normalizedHit) {
        return normalizedHit.metadata
      }

      // 6. Last-resort undated base ID fallback so dated/undated aliases still resolve release dates.
      const undatedKey = stripDateSnapshot(canonicalBase)
      const undatedHit = byUndated.get(undatedKey)
      return undatedHit ? undatedHit.metadata : null
    },
  }
}

const EMPTY_CATALOG_INDEX = buildCatalogIndex([])

/**
 * Infers a clean, normalized display family group (`"Claude"`, `"GPT"`, `"Gemini"`, `"DeepSeek"`, etc.)
 * from model identifiers, display names, and optional `models.dev` family metadata.
 */
export function inferModelFamilyGroup(model: {
  modelID: string
  name: string
  rawFamily?: string | null
  providerID?: string
}): string {
  const { baseId } = stripAggregatorPrefixes(model.modelID)
  const rawFamily = model.rawFamily?.trim().toLowerCase() ?? ""
  const nameLower = model.name.trim().toLowerCase()

  /*
   * Inspect rawFamily, normalized modelID, and display name before providerID so aggregators
   * like OpenRouter or Vertex don't misclassify hosted models (e.g. Claude on Vertex -> Claude).
   */
  const primarySignals = [rawFamily, baseId, nameLower].filter(Boolean).join(" ")

  if (/\bclaude\b|claude[-_.\s]/i.test(primarySignals)) {
    return "Claude"
  }
  if (
    /(?:^|[\s/_-])(?:gpt|chatgpt)(?:$|[\s/_.-])/i.test(primarySignals) ||
    /\bo[134](?:$|[-._\s/])/.test(primarySignals)
  ) {
    return "GPT"
  }
  if (/\bgemini\b|gemini[-_.\s]/i.test(primarySignals)) {
    return "Gemini"
  }
  if (/\bdeepseek\b|deepseek[-_.\s]/i.test(primarySignals)) {
    return "DeepSeek"
  }
  if (/(?:^|[\s/_-])(?:qwen|qwq)/i.test(primarySignals)) {
    return "Qwen"
  }
  if (/\bllama\b|llama[-_.\s\d]/i.test(primarySignals)) {
    return "Llama"
  }
  if (/\bgrok\b|grok[-_.\s\d]/i.test(primarySignals)) {
    return "Grok"
  }
  if (/(?:^|[\s/_-])(?:mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)/i.test(primarySignals)) {
    return "Mistral"
  }
  if (/(?:^|[\s/_-])(?:glm|chatglm)(?:$|[-._\s\d])/i.test(primarySignals)) {
    return "GLM"
  }
  if (/\bkimi\b|kimi[-_.\s]/i.test(primarySignals)) {
    return "Kimi"
  }
  if (/\bminimax\b|minimax[-_.\s]/i.test(primarySignals)) {
    return "MiniMax"
  }
  if (/(?:^|[\s/_-])(?:hunyuan|hy(?:$|[-_.\s\d]))/i.test(primarySignals)) {
    return "HY"
  }

  // Fallback to provider hint only when model text carries no recognizable family token.
  const providerLower = model.providerID?.trim().toLowerCase() ?? ""
  if (providerLower === "anthropic") {
    return "Claude"
  }
  if (providerLower === "openai") {
    return "GPT"
  }
  if (providerLower === "google") {
    return "Gemini"
  }
  if (providerLower === "deepseek") {
    return "DeepSeek"
  }
  if (providerLower === "xai" || providerLower === "x-ai") {
    return "Grok"
  }
  if (providerLower === "mistral" || providerLower === "mistralai") {
    return "Mistral"
  }
  if (providerLower === "hunyuan") {
    return "HY"
  }

  return "Other"
}

function extractVersionTuple(model: Pick<AgentModelOption, "modelID" | "name">): number[] | null {
  const { baseId } = stripAggregatorPrefixes(model.modelID)
  const sources = [model.name, baseId]

  for (const source of sources) {
    if (!source) {
      continue
    }
    const cleaned = source
      .toLowerCase()
      // Drop YYYYMMDD and YYYY-MM-DD snapshots before scanning numeric version tokens.
      .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|20\d{6})\b/g, "")
      // Drop parameter sizes and context windows such as 70b, 1.5b, 128k, 1m.
      .replace(/\b\d+(?:\.\d+)?[bmkt]\b/g, "")

    // Match dotted versions (`4.5`, `2.0`), dashed versions (`4-5`, `3-5`), or single version ints (`o3`, `qwen3`, `hy4`).
    const match =
      /(?:^|[^a-z])(?:v|gpt[-_\s]?|claude[-_\s]?(?:sonnet|opus|haiku)?[-_\s]?|gemini[-_\s]?|qwen|llama[-_\s]?|grok[-_\s]?|glm[-_\s]?|hy[-_\s]?|kimi[-_\s]?k?|minimax[-_\s]?m?|o)(\d+(?:[.-]\d+)*)/.exec(
        cleaned
      ) ?? /\b(\d+(?:[.-]\d+)*)\b/.exec(cleaned)

    const rawVersion = match?.[1]
    if (!rawVersion) {
      continue
    }
    const parts = rawVersion
      .split(/[.-]/)
      .map(part => Number.parseInt(part, 10))
      .filter(num => Number.isFinite(num))
    if (parts.length > 0) {
      return parts
    }
  }

  return null
}

function compareVersionTuplesDesc(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left !== right) {
      return right - left
    }
  }
  return 0
}

/**
 * Orders models newest-first:
 * 1. `active`/`beta`/`alpha` before `deprecated`
 * 2. `releaseDate` descending (`YYYY-MM-DD`, dated before undated)
 * 3. Natural numeric version descending (`4.5` > `4.0` > `3.5`)
 * 4. Display name ascending
 */
export function compareModelsNewestFirst(a: AgentModelOption, b: AgentModelOption): number {
  const aDeprecated = a.status === "deprecated"
  const bDeprecated = b.status === "deprecated"
  if (aDeprecated !== bDeprecated) {
    return aDeprecated ? 1 : -1
  }

  const aDate = a.releaseDate ?? null
  const bDate = b.releaseDate ?? null
  if (aDate !== bDate) {
    if (aDate && bDate) {
      return bDate.localeCompare(aDate)
    }
    return aDate ? -1 : 1
  }

  const aVersion = extractVersionTuple(a)
  const bVersion = extractVersionTuple(b)
  if (aVersion && bVersion) {
    const versionCmp = compareVersionTuplesDesc(aVersion, bVersion)
    if (versionCmp !== 0) {
      return versionCmp
    }
  } else if (aVersion || bVersion) {
    return aVersion ? -1 : 1
  }

  const nameCmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  if (nameCmp !== 0) {
    return nameCmp
  }

  const idCmp = a.modelID.localeCompare(b.modelID, undefined, { sensitivity: "base" })
  if (idCmp !== 0) {
    return idCmp
  }

  return a.providerName.localeCompare(b.providerName, undefined, { sensitivity: "base" })
}

const PREFERRED_FLASH_MODELS = [
  "glm-5.3-flash",
  "deepseek-v4.1-flash",
  "deepseek-4.1-flash",
  "hy4-flash",
  "mimo-v2.6-flash",
]

/**
 * Returns true when a model ID carries an explicit free tier tag or explicitly reports
 * zero input and zero output token cost. Unknown (`undefined`/`null`) costs return false.
 */
export function isFreeModel(modelId: string, cost?: { input?: number | null; output?: number | null }): boolean {
  const lower = modelId.toLowerCase()
  if (lower.includes(":free") || lower.endsWith("-free") || lower.includes("/free")) {
    return true
  }
  return Boolean(cost && cost.input === 0 && cost.output === 0)
}

function chooseDefaultModelFromPool(
  models: readonly AgentModelOption[],
  providerDefaults: Record<string, string>
): AgentModelRef | null {
  if (models.length === 0) {
    return null
  }

  // Prefer built-in free OpenCode flash models first so first-run works without extra provider billing.
  for (const preferred of PREFERRED_FLASH_MODELS) {
    const builtInFreeMatch = models.find(
      item => item.free && item.providerID === "opencode" && item.modelID.toLowerCase().includes(preferred)
    )
    if (builtInFreeMatch) {
      return { providerID: builtInFreeMatch.providerID, modelID: builtInFreeMatch.modelID }
    }
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const freeMatch = models.find(item => item.free && item.modelID.toLowerCase().includes(preferred))
    if (freeMatch) {
      return { providerID: freeMatch.providerID, modelID: freeMatch.modelID }
    }
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const match = models.find(item => item.modelID.toLowerCase().includes(preferred))
    if (match) {
      return { providerID: match.providerID, modelID: match.modelID }
    }
  }

  const freeFlash = models.find(item => item.free && item.modelID.toLowerCase().includes("flash"))
  if (freeFlash) {
    return { providerID: freeFlash.providerID, modelID: freeFlash.modelID }
  }

  const anyFree = models.find(item => item.free)
  if (anyFree) {
    return { providerID: anyFree.providerID, modelID: anyFree.modelID }
  }

  const anyFlash = models.find(item => {
    const lower = item.modelID.toLowerCase()
    return lower.includes("flash") || lower.includes("mini") || lower.includes("haiku")
  })
  if (anyFlash) {
    return { providerID: anyFlash.providerID, modelID: anyFlash.modelID }
  }

  for (const [providerID, modelID] of Object.entries(providerDefaults)) {
    const match = models.find(item => item.providerID === providerID && item.modelID === modelID)
    if (match) {
      return { providerID: match.providerID, modelID: match.modelID }
    }
  }

  const first = models[0]
  return first ? { providerID: first.providerID, modelID: first.modelID } : null
}

/**
 * Selects a cheap/free flash default model when available, skipping models belonging to
 * `disabledProviders` unless every discovered provider is disabled.
 */
export function selectDefaultModel(
  models: readonly AgentModelOption[],
  providerDefaults: Record<string, string> = {},
  disabledProviders: readonly string[] = []
): AgentModelRef | null {
  if (models.length === 0) {
    return null
  }

  const disabledSet = new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean))
  if (disabledSet.size > 0) {
    const enabledModels = models.filter(item => !disabledSet.has(item.providerID.trim().toLowerCase()))
    if (enabledModels.length > 0) {
      return chooseDefaultModelFromPool(enabledModels, providerDefaults)
    }
  }

  // Fall back to the full pool only when every provider is disabled.
  return chooseDefaultModelFromPool(models, providerDefaults)
}

/** Marks the recommended default model across `models` and returns the selected default reference. */
export function applyRecommendedModelFlag(
  models: readonly AgentModelOption[],
  providerDefaults: Record<string, string> = {},
  disabledProviders: readonly string[] = []
): { defaultModel: AgentModelRef | null; models: AgentModelOption[] } {
  const defaultModel = selectDefaultModel(models, providerDefaults, disabledProviders)
  return {
    defaultModel,
    models: models.map(item => ({
      ...item,
      recommended: Boolean(
        defaultModel && item.providerID === defaultModel.providerID && item.modelID === defaultModel.modelID
      ),
    })),
  }
}

/** Resolves the effective model for a chat turn: explicit request > enabled configured default > auto default. */
export function resolveTurnModel(input: {
  requestedModel?: AgentModelRef
  configuredDefault?: AgentModelRef | null
  models: readonly AgentModelOption[]
  providerDefaults: Record<string, string>
  fallbackDefault: AgentModelRef | null
  disabledProviders: readonly string[]
}): AgentModelRef | undefined {
  if (input.requestedModel) {
    return input.requestedModel
  }
  const disabledSet = new Set(input.disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean))
  const configured = input.configuredDefault ?? null
  const enabledConfigured =
    configured && !disabledSet.has(configured.providerID.trim().toLowerCase()) ? configured : null
  const autoDefault =
    input.models.length > 0
      ? selectDefaultModel(input.models, input.providerDefaults, input.disabledProviders)
      : input.fallbackDefault
  return enabledConfigured ?? autoDefault ?? undefined
}

/** Input to `buildModelOptions` merging raw runtime discovery with optional `models.dev` enrichment. */
export interface BuildModelOptionsInput {
  providers: readonly RawRuntimeProvider[]
  models: readonly RawRuntimeModel[]
  catalog?: ModelCatalogLookup | null
}

/**
 * Fuses raw runtime providers and models with optional `models.dev` catalog metadata into sorted
 * `AgentProviderSummary[]` and `AgentModelOption[]`. Preserves explicit optional runtime fields so
 * unknown values (such as omitted cost or status) are cleanly enriched without synthetic flags.
 */
export function buildModelOptions(input: BuildModelOptionsInput): {
  providers: AgentProviderSummary[]
  models: AgentModelOption[]
} {
  const providerCounts = new Map<string, { id: string; name: string; modelCount: number; freeModelCount: number }>()
  for (const provider of input.providers) {
    if (!provider.id) {
      continue
    }
    providerCounts.set(provider.id, {
      id: provider.id,
      name: provider.name || provider.id,
      modelCount: 0,
      freeModelCount: 0,
    })
  }

  const options: AgentModelOption[] = []
  for (const model of input.models) {
    if (!model.id || !model.providerID) {
      continue
    }
    let providerEntry = providerCounts.get(model.providerID)
    if (!providerEntry) {
      providerEntry = {
        id: model.providerID,
        name: model.providerID,
        modelCount: 0,
        freeModelCount: 0,
      }
      providerCounts.set(model.providerID, providerEntry)
    }

    const runtimeInputCost =
      typeof model.inputCost === "number" && Number.isFinite(model.inputCost) && model.inputCost >= 0
        ? model.inputCost
        : null
    const runtimeOutputCost =
      typeof model.outputCost === "number" && Number.isFinite(model.outputCost) && model.outputCost >= 0
        ? model.outputCost
        : null
    const isFree = isFreeModel(model.id, { input: runtimeInputCost, output: runtimeOutputCost })
    providerEntry.modelCount += 1
    if (isFree) {
      providerEntry.freeModelCount += 1
    }

    const catalogMeta = input.catalog?.lookup(model.providerID, model.id) ?? null

    const runtimeReleaseDate = normalizeReleaseDate(model.releaseDate)
    const releaseDate = runtimeReleaseDate ?? catalogMeta?.releaseDate ?? null

    const runtimeRawFamily = normalizeRawFamily(model.family)
    const rawFamily = runtimeRawFamily ?? catalogMeta?.rawFamily ?? null
    const displayName = model.name || model.id
    const family = inferModelFamilyGroup({
      modelID: model.id,
      name: displayName,
      rawFamily,
      providerID: model.providerID,
    })

    // Preserve explicit non-active runtime status; otherwise let models.dev refine defaulted "active" or omitted status.
    const runtimeStatus = normalizeStatus(model.status)
    const status: AgentModelStatus =
      runtimeStatus && runtimeStatus !== "active" ? runtimeStatus : (catalogMeta?.status ?? runtimeStatus ?? "active")

    const reasoning = typeof model.reasoning === "boolean" ? model.reasoning : (catalogMeta?.reasoning ?? false)
    const supportsTools =
      typeof model.supportsTools === "boolean" ? model.supportsTools : (catalogMeta?.supportsTools ?? true)

    const runtimeContextLimit =
      typeof model.contextLimit === "number" && Number.isFinite(model.contextLimit) && model.contextLimit > 0
        ? model.contextLimit
        : null
    const contextLimit = runtimeContextLimit ?? catalogMeta?.contextLimit ?? null

    const inputCost = runtimeInputCost ?? catalogMeta?.inputCost ?? null
    const outputCost = runtimeOutputCost ?? catalogMeta?.outputCost ?? null

    options.push({
      providerID: model.providerID,
      modelID: model.id,
      providerName: providerEntry.name,
      name: displayName,
      free: isFree,
      releaseDate,
      family,
      rawFamily,
      status,
      reasoning,
      supportsTools,
      contextLimit,
      inputCost,
      outputCost,
    })
  }

  const providers = [...providerCounts.values()].toSorted((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  )
  options.sort(compareModelsNewestFirst)

  return { providers, models: options }
}

/**
 * Lazily loads and caches `https://models.dev/api.json` once per 24h on disk when explicitly opted in,
 * enriching OpenCode models with release dates, families, reasoning flags, and lifecycle statuses offline-safely.
 */
export class ModelCatalogService {
  private readonly cachePath: string
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch | null
  private readonly now: () => number
  private readonly catalogUrl: string
  private readonly disableDiskCache: boolean

  private memoryIndex: ModelCatalogLookup | null = null
  private memoryFetchedAtMs = 0
  private diskChecked = false
  private refreshPromise: Promise<ModelCatalogLookup> | null = null

  constructor(options: ModelCatalogServiceOptions = {}) {
    const isTestEnv = Boolean(process.env.VITEST)
    this.cachePath = options.cachePath ?? resolveUserConfigPath("models-dev-cache.json")
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    // Avoid live network calls or reading ~/.config during unrelated Vitest suites unless explicitly injected.
    this.fetchImpl = options.fetchImpl ?? (isTestEnv ? null : fetch)
    this.disableDiskCache = isTestEnv && options.cachePath === undefined && options.fetchImpl === undefined
    this.now = options.now ?? (() => Date.now())
    this.catalogUrl = options.catalogUrl ?? MODELS_DEV_API_URL
  }

  /**
   * Returns the active catalog lookup index from memory or an existing local disk cache.
   * Never contacts `models.dev` unless `options.allowRemoteFetch` is `true`, and never throws.
   */
  async getCatalog(options: GetCatalogOptions = {}): Promise<ModelCatalogLookup> {
    const allowRemoteFetch = options.allowRemoteFetch === true

    if (this.disableDiskCache && (!allowRemoteFetch || !this.fetchImpl)) {
      return EMPTY_CATALOG_INDEX
    }

    const nowMs = this.now()
    if (this.memoryIndex && (!allowRemoteFetch || nowMs - this.memoryFetchedAtMs < this.cacheTtlMs)) {
      return this.memoryIndex
    }

    if (!this.diskChecked && !this.disableDiskCache) {
      this.diskChecked = true
      const diskState = await this.readDiskCacheSafe()
      if (diskState) {
        this.memoryIndex = diskState.index
        this.memoryFetchedAtMs = diskState.fetchedAtMs
        if (!allowRemoteFetch || nowMs - diskState.fetchedAtMs < this.cacheTtlMs) {
          return diskState.index
        }
      }
    }

    if (!allowRemoteFetch || !this.fetchImpl) {
      return this.memoryIndex ?? EMPTY_CATALOG_INDEX
    }

    if (!this.refreshPromise) {
      this.refreshPromise = this.refreshFromRemoteSafe().finally(() => {
        this.refreshPromise = null
      })
    }

    return this.refreshPromise
  }

  /** Convenience helper looking up metadata for a single `(providerID, modelID)` pair. */
  async lookupModel(
    providerID: string,
    modelID: string,
    options?: GetCatalogOptions
  ): Promise<ModelCatalogMetadata | null> {
    const index = await this.getCatalog(options)
    return index.lookup(providerID, modelID)
  }

  private async readDiskCacheSafe(): Promise<{ fetchedAtMs: number; index: ModelCatalogLookup } | null> {
    try {
      const raw = await fs.readFile(this.cachePath, "utf8")
      const parsed = JSON.parse(raw) as unknown
      if (!isPlainRecord(parsed)) {
        return null
      }

      if (
        parsed.version === CACHE_SCHEMA_VERSION &&
        typeof parsed.fetchedAtMs === "number" &&
        Number.isFinite(parsed.fetchedAtMs) &&
        Array.isArray(parsed.entries)
      ) {
        const entries = parsed.entries.filter(
          (item): item is SerializedCacheEntry =>
            isPlainRecord(item) &&
            typeof item.providerID === "string" &&
            typeof item.modelID === "string" &&
            isPlainRecord(item.metadata)
        )
        return {
          fetchedAtMs: parsed.fetchedAtMs,
          index: buildCatalogIndex(entries),
        }
      }

      // Also accept raw models.dev JSON if pre-populated externally on disk.
      const rawEntries = parseModelsDevPayload(parsed)
      if (rawEntries.length > 0) {
        const stat = await fs.stat(this.cachePath).catch(() => null)
        return {
          fetchedAtMs: stat?.mtimeMs ?? 0,
          index: buildCatalogIndex(rawEntries),
        }
      }
      return null
    } catch {
      return null
    }
  }

  private async refreshFromRemoteSafe(): Promise<ModelCatalogLookup> {
    if (!this.fetchImpl) {
      return this.memoryIndex ?? EMPTY_CATALOG_INDEX
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await this.fetchImpl(this.catalogUrl, {
        method: "GET",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
        },
      })
      if (!response.ok) {
        return this.memoryIndex ?? EMPTY_CATALOG_INDEX
      }

      const payload = (await response.json()) as unknown
      const entries = parseModelsDevPayload(payload)
      if (entries.length === 0) {
        return this.memoryIndex ?? EMPTY_CATALOG_INDEX
      }

      const fetchedAtMs = this.now()
      const index = buildCatalogIndex(entries)
      this.memoryIndex = index
      this.memoryFetchedAtMs = fetchedAtMs

      const cachePayload: DiskCachePayload = {
        version: CACHE_SCHEMA_VERSION,
        fetchedAtMs,
        entries,
      }
      await atomicWriteJsonFile(this.cachePath, cachePayload, { indent: 0 }).catch(() => undefined)
      return index
    } catch {
      return this.memoryIndex ?? EMPTY_CATALOG_INDEX
    } finally {
      clearTimeout(timer)
    }
  }
}
