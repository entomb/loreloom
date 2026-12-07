import fs from "node:fs/promises"
import path from "node:path"
import type {
  AgentModelRef,
  AgentModelStatus,
  ChatMessage,
  ChatTokenUsage,
  ChatToolActivity,
} from "../../../../shared/domain-types.js"
import { extractUserPromptAndAction } from "../../agent-prompt-builder.js"
import type {
  AgentRuntime,
  AgentRuntimeEvent,
  McpEndpointInfo,
  RawRuntimeModel,
  RawRuntimeProvider,
} from "../../agent-runtime.js"
import { formatAgentErrorMessage, isLoopbackHttpUrl } from "../../agent-runtime.js"

const DEFAULT_MODEL_POLL_ATTEMPTS = 15
const DEFAULT_MODEL_POLL_INTERVAL_MS = 200
const DEFAULT_MCP_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_MESSAGE_PAGES = 10

/** Actions statically denied at OpenCode v2 session creation time to uphold Loreloom's proposal-only and non-interactive-UI invariants. */
export const STATIC_DENIED_ACTIONS = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "bash",
  "shell",
  "external_directory",
  "webfetch",
  "task",
  "question",
  "todowrite",
  "todoread",
  "plan_enter",
  "plan_exit",
  "skill",
] as const

const LORELOOM_MCP_ALLOWED_TOOLS = new Set([
  "get_blueprint",
  "update_blueprint",
  "get_section",
  "propose_section_edit",
  "propose_selection_edit",
  "read_skill",
  "search_help",
  "read_help",
])

const VALID_MODEL_STATUSES = new Set<AgentModelStatus>(["alpha", "beta", "deprecated", "active"])

/** Constructor options for `OpencodeV2Adapter`. */
export interface OpencodeV2AdapterOptions {
  baseUrl: string
  runtimeVersion?: string | null
  password?: string | null
  username?: string
  mcpEndpoint?: McpEndpointInfo | null
  mcpTimeoutMs?: number
  requestTimeoutMs?: number
  modelPollAttempts?: number
  modelPollIntervalMs?: number
  fetchImpl?: typeof fetch
  onClose?: () => Promise<void> | void
}

interface V2ProviderInfo {
  id: string
  name: string
  activation?: string
}

interface V2ModelCostTier {
  input: number
  output: number
  cache?: {
    read: number
    write: number
  }
}

interface V2ModelInfo {
  id: string
  modelID?: string
  providerID: string
  name: string
  enabled?: boolean
  status?: string
  family?: string
  release_date?: string
  cost?: V2ModelCostTier[]
  capabilities?: {
    temperature?: boolean
    reasoning?: boolean
    tools?: boolean
    input?: string[]
    output?: string[]
  }
  limit?: {
    context?: number
    input?: number
    output?: number
  }
}

interface V2ToolContentText {
  type: "text"
  text: string
}

interface V2ToolContentFile {
  type: "file"
  mime?: string
  filename?: string
}

type V2ToolContent = V2ToolContentText | V2ToolContentFile

interface V2StructuredError {
  type?: string
  message?: string
  status?: number
  response?: { body?: string }
}

interface V2AssistantTextPart {
  type: "text"
  text: string
}

interface V2AssistantToolPart {
  type: "tool"
  id: string
  name: string
  executed?: boolean
  state:
    | { status: "streaming"; input: string }
    | { status: "running"; input: Record<string, unknown>; metadata?: Record<string, unknown> }
    | {
        status: "completed"
        input: Record<string, unknown>
        content: V2ToolContent[]
        metadata?: Record<string, unknown>
      }
    | {
        status: "error"
        input: Record<string, unknown>
        error: V2StructuredError
        content?: V2ToolContent[]
        metadata?: Record<string, unknown>
      }
  time: {
    created: number
    ran?: number
    completed?: number
  }
}

type V2AssistantContentPart = V2AssistantTextPart | V2AssistantToolPart | { type: "reasoning"; text?: string }

interface V2UserMessage {
  id: string
  type: "user"
  text: string
  time: { created: number }
}

interface V2AssistantMessage {
  id: string
  type: "assistant"
  agent?: string
  model: { id: string; providerID: string }
  content: V2AssistantContentPart[]
  time: { created: number; completed?: number }
  tokens?: Record<string, unknown>
  usage?: Record<string, unknown>
  error?: V2StructuredError
}

type V2SessionMessage = V2UserMessage | V2AssistantMessage | { id: string; type: string; time?: { created?: number } }

interface V2SseEnvelope {
  type: string
  data?: Record<string, unknown>
}

interface TrackedV2ToolCall {
  sessionId: string
  assistantMessageId: string
  name: string
  input: Record<string, unknown>
  startedAt: number
  title?: string
}

function isAllowedLoreloomMcpAction(action: string): boolean {
  const normalized = action.trim().toLowerCase()
  const match = /^loreloom[_:-](.+)$/.exec(normalized)
  if (!match?.[1]) {
    return false
  }
  return LORELOOM_MCP_ALLOWED_TOOLS.has(match[1])
}

function buildLocationQuery(directory?: string | null): string {
  if (!directory) {
    return ""
  }
  return `?location[directory]=${encodeURIComponent(directory)}`
}

function formatToolTitle(toolName: string, stateTitle?: string): string {
  if (stateTitle && stateTitle.trim().length > 0) {
    return stateTitle.trim()
  }
  const cleanName = toolName.replace(/^loreloom[_:-]/i, "")
  switch (cleanName) {
    case "get_blueprint": {
      return "Read blueprint"
    }
    case "update_blueprint": {
      return "Update blueprint"
    }
    case "get_section": {
      return "Read section"
    }
    case "propose_section_edit": {
      return "Propose section edit"
    }
    case "propose_selection_edit": {
      return "Propose selection edit"
    }
    case "read_skill": {
      return "Read skill"
    }
    case "search_help": {
      return "Search help"
    }
    case "read_help": {
      return "Read help"
    }
    case "websearch":
    case "web_search":
    case "webfetch": {
      return "Search web"
    }
    case "read": {
      return "Read file"
    }
    case "glob":
    case "grep": {
      return "Search workspace"
    }
    default: {
      return cleanName.replace(/[_-]+/g, " ")
    }
  }
}

function readNonNegativeTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/** Extracts normalized token accounting from an OpenCode v2 `tokens` or `usage` payload. */
export function extractV2TokenUsage(raw: unknown): ChatTokenUsage | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined
  }
  const source = raw as Record<string, unknown>
  const input = readNonNegativeTokenCount(source.input ?? source.inputTokens ?? source.promptTokens)
  const output = readNonNegativeTokenCount(source.output ?? source.outputTokens ?? source.completionTokens)
  const cacheObj =
    typeof source.cache === "object" && source.cache !== null ? (source.cache as Record<string, unknown>) : null
  const cacheRead = readNonNegativeTokenCount(cacheObj?.read ?? source.cacheRead ?? source.cache_read)
  const cacheWrite = readNonNegativeTokenCount(cacheObj?.write ?? source.cacheWrite ?? source.cache_write)
  const reasoning = readNonNegativeTokenCount(source.reasoning ?? source.reasoningTokens)

  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined
  }

  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  }
}

function summarizeUnknown(value: unknown, maxLength = 240): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  let text = ""
  if (typeof value === "string") {
    text = value.trim()
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      return undefined
    }
  }
  if (!text) {
    return undefined
  }
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function extractToolContentText(content: readonly V2ToolContent[] | undefined): string {
  if (!content || content.length === 0) {
    return ""
  }
  const chunks: string[] = []
  for (const item of content) {
    if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
      chunks.push(item.text)
    } else if (item.type === "file") {
      chunks.push(item.filename ? `[file: ${item.filename}]` : "[file attachment]")
    }
  }
  return chunks.join("\n")
}

function extractV2StructuredErrorText(error: V2StructuredError | undefined): string {
  if (!error) {
    return "Tool execution failed"
  }
  if (typeof error.message === "string" && error.message.trim().length > 0) {
    return error.message.trim()
  }
  if (typeof error.response?.body === "string" && error.response.body.trim().length > 0) {
    return error.response.body.trim()
  }
  if (typeof error.type === "string" && error.type.trim().length > 0) {
    return error.status ? `${error.type} (${error.status})` : error.type
  }
  return "Tool execution failed"
}

function mapV2ToolContentToActivity(part: V2AssistantToolPart): ChatToolActivity {
  const startIso = new Date(part.time.ran ?? part.time.created ?? Date.now()).toISOString()
  const endIso = new Date(part.time.completed ?? Date.now()).toISOString()

  if (part.state.status === "streaming") {
    return {
      callId: part.id,
      tool: part.name,
      title: formatToolTitle(part.name),
      status: "pending",
      inputSummary: summarizeUnknown(part.state.input ? { raw: part.state.input } : {}),
      startedAt: startIso,
    }
  }

  if (part.state.status === "running") {
    const title = typeof part.state.metadata?.title === "string" ? part.state.metadata.title : undefined
    return {
      callId: part.id,
      tool: part.name,
      title: formatToolTitle(part.name, title),
      status: "running",
      inputSummary: summarizeUnknown(part.state.input ?? {}),
      startedAt: startIso,
    }
  }

  if (part.state.status === "completed") {
    const title = typeof part.state.metadata?.title === "string" ? part.state.metadata.title : undefined
    return {
      callId: part.id,
      tool: part.name,
      title: formatToolTitle(part.name, title),
      status: "completed",
      inputSummary: summarizeUnknown(part.state.input ?? {}),
      outputSummary: summarizeUnknown(extractToolContentText(part.state.content)),
      startedAt: startIso,
      completedAt: endIso,
    }
  }

  return {
    callId: part.id,
    tool: part.name,
    title: formatToolTitle(part.name),
    status: "error",
    inputSummary: summarizeUnknown(part.state.input ?? {}),
    error: extractV2StructuredErrorText(part.state.error),
    startedAt: startIso,
    completedAt: endIso,
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

async function parseErrorResponse(response: Response): Promise<unknown> {
  const status = response.status
  const rawText = await response.text().catch(() => "")
  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText) as unknown
      if (typeof parsed === "object" && parsed !== null) {
        return { status, ...parsed }
      }
      return { status, message: String(parsed) }
    } catch {
      return { status, message: rawText.trim() }
    }
  }
  return { status, message: response.statusText || `HTTP ${status}` }
}

function isAbortTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  return error.name === "TimeoutError" || error.name === "AbortError"
}

/**
 * Direct OpenCode v2 HTTP/SSE implementation of Loreloom's `AgentRuntime` seam.
 * Registers Loreloom's `/api/mcp` server dynamically in memory, enforces session-scoped
 * default-deny permissions, bounds JSON request latency, and streams native `AgentRuntimeEvent`s.
 */
export class OpencodeV2Adapter implements AgentRuntime {
  readonly serverUrl: string
  readonly runtimeVersion: string | null

  private readonly authHeader: string | null
  private readonly mcpEndpoint: McpEndpointInfo | null
  private readonly mcpTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly modelPollAttempts: number
  private readonly modelPollIntervalMs: number
  private readonly fetchImpl: typeof fetch
  private readonly onClose: (() => Promise<void> | void) | null

  private readonly registeredMcpDirs = new Set<string>()
  private readonly pendingMcpRegistrations = new Map<string, Promise<void>>()
  private readonly ownedSessionIds = new Set<string>()

  constructor(options: OpencodeV2AdapterOptions) {
    const normalizedBaseUrl = options.baseUrl.replace(/\/+$/, "")
    if (!isLoopbackHttpUrl(normalizedBaseUrl)) {
      throw new Error(
        `Refusing to connect to non-loopback OpenCode URL "${options.baseUrl}". Only localhost, 127.0.0.1, and ::1 are allowed.`
      )
    }
    this.serverUrl = normalizedBaseUrl
    this.runtimeVersion = options.runtimeVersion ?? null
    const username = options.username ?? "opencode"
    this.authHeader = options.password
      ? `Basic ${Buffer.from(`${username}:${options.password}`).toString("base64")}`
      : null
    this.mcpEndpoint = options.mcpEndpoint ?? null
    this.mcpTimeoutMs = options.mcpTimeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.modelPollAttempts = options.modelPollAttempts ?? DEFAULT_MODEL_POLL_ATTEMPTS
    this.modelPollIntervalMs = options.modelPollIntervalMs ?? DEFAULT_MODEL_POLL_INTERVAL_MS
    this.fetchImpl = options.fetchImpl ?? fetch
    this.onClose = options.onClose ?? null
  }

  /** Returns true once Loreloom's MCP server has been registered with OpenCode v2 for at least one location. */
  isMcpRegistered(): boolean {
    return this.registeredMcpDirs.size > 0
  }

  /** Clears cached MCP registrations so the next prompt re-registers tools (e.g., after initializing a workspace). */
  invalidateMcpRegistration(): void {
    this.registeredMcpDirs.clear()
  }

  /** Returns true if `sessionId` was created by this adapter with Loreloom's hardened permission policy. */
  isOwnedSession(sessionId: string): boolean {
    return this.ownedSessionIds.has(sessionId)
  }

  /** Removes a session ID from the owned-session set (e.g., on reset or delete). */
  unregisterOwnedSession(sessionId: string): void {
    this.ownedSessionIds.delete(sessionId)
  }

  /** Clears all tracked owned sessions (e.g., on workspace switch). */
  clearOwnedSessions(): void {
    this.ownedSessionIds.clear()
  }

  /**
   * Probes `/api/provider` without registering MCP credentials to confirm that an external
   * loopback OpenCode endpoint supports the v2 HTTP contract and accepts our credentials.
   */
  async verifyV2Compatibility(
    directory?: string | null
  ): Promise<{ ok: true } | { ok: false; status: number; reason: string }> {
    const response = await this.requestJson("GET", `/api/provider${buildLocationQuery(directory)}`)
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: response.status,
        reason:
          "OpenCode v2 server requires authentication. Set OPENCODE_SERVER_PASSWORD or clear the external URL override so Loreloom can manage a local OpenCode v2 server.",
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        reason: `External OpenCode server at ${this.serverUrl} is not OpenCode v2 compatible (GET /api/provider returned HTTP ${response.status}). Upgrade to OpenCode v2.x.`,
      }
    }
    const payload = (await response.json().catch(() => null)) as { data?: unknown } | null
    if (!payload || !Array.isArray(payload.data)) {
      return {
        ok: false,
        status: response.status,
        reason: `External OpenCode server at ${this.serverUrl} did not return a valid OpenCode v2 provider payload. Upgrade to OpenCode v2.x.`,
      }
    }
    return { ok: true }
  }

  /**
   * Registers Loreloom's Streamable HTTP MCP endpoint for the given workspace location
   * using OpenCode v2's runtime API (`PUT /api/experimental/mcp/loreloom`).
   * Runs purely in memory inside `opencode serve` and writes zero files to disk.
   */
  async ensureMcpRegistered(directory?: string | null): Promise<void> {
    const mcpEndpoint = this.mcpEndpoint
    if (!mcpEndpoint || !directory) {
      return
    }
    const canonicalWorkspace = await fs.realpath(directory).catch(() => path.resolve(directory))
    const cacheKey = `${directory}\0${canonicalWorkspace}`
    if (this.registeredMcpDirs.has(cacheKey)) {
      return
    }

    const existingPromise = this.pendingMcpRegistrations.get(cacheKey)
    if (existingPromise) {
      await existingPromise
      return
    }

    const registration = (async () => {
      const response = await this.requestJson("PUT", `/api/experimental/mcp/loreloom${buildLocationQuery(directory)}`, {
        config: {
          type: "remote",
          url: mcpEndpoint.url,
          oauth: false,
          disabled: false,
          codemode: false,
          protocol: "legacy",
          timeout: {
            startup: this.mcpTimeoutMs,
            catalog: this.mcpTimeoutMs,
            execution: this.mcpTimeoutMs,
          },
          headers: {
            Authorization: `Bearer ${mcpEndpoint.token}`,
            "X-Loreloom-Workspace": canonicalWorkspace,
          },
        },
      })

      if (!response.ok) {
        const err = await parseErrorResponse(response)
        throw new Error(`Failed to register Loreloom MCP server in OpenCode v2: ${formatAgentErrorMessage(err)}`)
      }
      this.registeredMcpDirs.add(cacheKey)
    })()

    this.pendingMcpRegistrations.set(cacheKey, registration)
    try {
      await registration
    } finally {
      this.pendingMcpRegistrations.delete(cacheKey)
    }
  }

  async listProvidersAndModels(directory?: string): Promise<{
    providers: RawRuntimeProvider[]
    models: RawRuntimeModel[]
    defaults: Record<string, string>
  }> {
    // Register Loreloom MCP for this workspace location as soon as the runtime initializes.
    try {
      await this.ensureMcpRegistered(directory)
    } catch (error) {
      console.warn("Unable to register Loreloom MCP server during status check:", error)
    }

    const locationQuery = buildLocationQuery(directory)
    const providerRes = await this.requestJson("GET", `/api/provider${locationQuery}`)
    if (!providerRes.ok) {
      throw new Error(formatAgentErrorMessage(await parseErrorResponse(providerRes)))
    }
    const providerPayload = (await providerRes.json()) as { data?: V2ProviderInfo[] }
    const v2Providers = Array.isArray(providerPayload.data) ? providerPayload.data : []

    // OpenCode v2 populates its model catalog asynchronously right after server startup.
    let v2Models: V2ModelInfo[] = []
    for (let attempt = 0; attempt < Math.max(1, this.modelPollAttempts); attempt += 1) {
      const modelRes = await this.requestJson("GET", `/api/model${locationQuery}`)
      if (!modelRes.ok) {
        throw new Error(formatAgentErrorMessage(await parseErrorResponse(modelRes)))
      }
      const modelPayload = (await modelRes.json()) as { data?: V2ModelInfo[] }
      v2Models = Array.isArray(modelPayload.data) ? modelPayload.data : []
      if (v2Models.length > 0 || attempt + 1 >= this.modelPollAttempts) {
        break
      }
      await delay(this.modelPollIntervalMs)
    }

    const defaults: Record<string, string> = {}
    try {
      const defaultRes = await this.requestJson("GET", `/api/model/default${locationQuery}`)
      if (defaultRes.ok) {
        const defaultPayload = (await defaultRes.json()) as { data?: V2ModelInfo | null }
        const def = defaultPayload.data
        if (def?.providerID && (def.modelID || def.id)) {
          defaults[def.providerID] = def.modelID || def.id
        }
      }
    } catch {
      // Optional default hint; ModelCatalogService.selectDefaultModel() chooses a fallback.
    }

    const providers: RawRuntimeProvider[] = v2Providers.map(provider => ({
      id: provider.id,
      name: provider.name || provider.id,
    }))

    const models: RawRuntimeModel[] = []
    for (const model of v2Models) {
      if (model.enabled === false) {
        continue
      }
      const modelId = model.modelID || model.id
      if (!modelId || !model.providerID) {
        continue
      }

      const firstCostTier = Array.isArray(model.cost) && model.cost.length > 0 ? model.cost[0] : undefined
      const rawStatus =
        typeof model.status === "string" && VALID_MODEL_STATUSES.has(model.status as AgentModelStatus)
          ? (model.status as AgentModelStatus)
          : undefined
      const family =
        typeof model.family === "string" && model.family.trim().length > 0 ? model.family.trim() : undefined
      const releaseDate =
        typeof model.release_date === "string" && model.release_date.trim().length > 0
          ? model.release_date.trim()
          : undefined
      const reasoning = typeof model.capabilities?.reasoning === "boolean" ? model.capabilities.reasoning : undefined
      const supportsTools = typeof model.capabilities?.tools === "boolean" ? model.capabilities.tools : undefined
      const contextLimit =
        typeof model.limit?.context === "number" && Number.isFinite(model.limit.context) && model.limit.context > 0
          ? model.limit.context
          : undefined
      const inputCost =
        firstCostTier && typeof firstCostTier.input === "number" && Number.isFinite(firstCostTier.input)
          ? firstCostTier.input
          : undefined
      const outputCost =
        firstCostTier && typeof firstCostTier.output === "number" && Number.isFinite(firstCostTier.output)
          ? firstCostTier.output
          : undefined

      models.push({
        id: modelId,
        providerID: model.providerID,
        name: model.name || modelId,
        ...(family !== undefined ? { family } : {}),
        ...(releaseDate !== undefined ? { releaseDate } : {}),
        ...(rawStatus !== undefined ? { status: rawStatus } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(contextLimit !== undefined ? { contextLimit } : {}),
        ...(inputCost !== undefined ? { inputCost } : {}),
        ...(outputCost !== undefined ? { outputCost } : {}),
      })
    }

    return { providers, models, defaults }
  }

  async createSession(input: { title: string; directory?: string }): Promise<{ sessionId: string }> {
    await this.ensureMcpRegistered(input.directory)

    const response = await this.requestJson("POST", "/api/session", {
      title: input.title ?? null,
      ...(input.directory ? { location: { directory: input.directory } } : {}),
      // Enforce Loreloom's invariant at the session boundary: prose changes go via MCP proposals, not direct writes or external access.
      permissions: STATIC_DENIED_ACTIONS.map(action => ({
        action,
        resource: "*",
        effect: "deny",
      })),
    })

    if (!response.ok) {
      throw new Error(formatAgentErrorMessage(await parseErrorResponse(response)))
    }

    const payload = (await response.json()) as { data?: { id?: string } }
    if (!payload.data?.id) {
      throw new Error("OpenCode v2 returned an empty session response.")
    }
    this.ownedSessionIds.add(payload.data.id)
    return { sessionId: payload.data.id }
  }

  async listMessages(sessionId: string): Promise<ChatMessage[]> {
    const rawMessages: V2SessionMessage[] = []
    let nextCursor: string | null = null

    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const query = nextCursor ? `?cursor=${encodeURIComponent(nextCursor)}&limit=200` : "?order=asc&limit=200"
      const response = await this.requestJson("GET", `/api/session/${encodeURIComponent(sessionId)}/message${query}`)
      if (!response.ok) {
        throw new Error(formatAgentErrorMessage(await parseErrorResponse(response)))
      }
      const payload = (await response.json()) as {
        data?: V2SessionMessage[]
        cursor?: { next?: string | null }
      }
      if (Array.isArray(payload.data)) {
        rawMessages.push(...payload.data)
      }
      nextCursor = payload.cursor?.next ?? null
      if (!nextCursor) {
        break
      }
    }

    const hydrated: ChatMessage[] = []
    for (const msg of rawMessages) {
      if (msg.type === "user" && "text" in msg) {
        const userMsg = msg as V2UserMessage
        const createdIso = new Date(userMsg.time?.created ?? Date.now()).toISOString()
        const parsedUser = extractUserPromptAndAction(userMsg.text)
        hydrated.push({
          id: userMsg.id,
          role: "user",
          text: parsedUser.text,
          createdAt: createdIso,
          completedAt: createdIso,
          status: "completed",
          ...(parsedUser.action ? { action: parsedUser.action } : {}),
          tools: [],
        })
      } else if (msg.type === "assistant" && "content" in msg) {
        const assistantMsg = msg as V2AssistantMessage
        const createdIso = new Date(assistantMsg.time?.created ?? Date.now()).toISOString()
        const completedIso = assistantMsg.time?.completed
          ? new Date(assistantMsg.time.completed).toISOString()
          : undefined
        const textChunks: string[] = []
        const tools: ChatToolActivity[] = []

        for (const item of assistantMsg.content ?? []) {
          if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
            textChunks.push(item.text)
          } else if (item.type === "tool") {
            tools.push(mapV2ToolContentToActivity(item))
          }
        }

        const errorMessage = assistantMsg.error ? formatAgentErrorMessage(assistantMsg.error) : undefined
        const tokenUsage = extractV2TokenUsage(assistantMsg.tokens ?? assistantMsg.usage)
        hydrated.push({
          id: assistantMsg.id,
          role: "assistant",
          text: textChunks.join("\n\n"),
          createdAt: createdIso,
          ...(completedIso ? { completedAt: completedIso } : {}),
          status: errorMessage ? "error" : "completed",
          ...(errorMessage ? { error: errorMessage } : {}),
          model: {
            providerID: assistantMsg.model?.providerID ?? "",
            modelID: assistantMsg.model?.id ?? "",
          },
          ...(tokenUsage ? { tokenUsage } : {}),
          tools,
        })
      }
    }

    return hydrated
  }

  async sendPrompt(input: {
    sessionId: string
    directory?: string
    system: string
    prompt: string
    model?: AgentModelRef
  }): Promise<void> {
    // Track resumed sessions persisted in article sidecars so permission and question guards apply after restarts.
    this.ownedSessionIds.add(input.sessionId)
    const encodedId = encodeURIComponent(input.sessionId)
    await this.ensureMcpRegistered(input.directory)

    const systemPrompt = input.system.trim()
    if (systemPrompt) {
      const instrRes = await this.requestJson(
        "PUT",
        `/api/experimental/session/${encodedId}/instructions/entries/loreloom`,
        { value: systemPrompt }
      )
      if (!instrRes.ok) {
        throw new Error(formatAgentErrorMessage(await parseErrorResponse(instrRes)))
      }
    }

    if (input.model) {
      const modelRes = await this.requestJson("POST", `/api/session/${encodedId}/model`, {
        model: {
          providerID: input.model.providerID,
          id: input.model.modelID,
        },
      })
      if (!modelRes.ok) {
        throw new Error(formatAgentErrorMessage(await parseErrorResponse(modelRes)))
      }
    }

    const promptRes = await this.requestJson("POST", `/api/session/${encodedId}/prompt`, {
      text: input.prompt,
    })
    if (!promptRes.ok) {
      throw new Error(formatAgentErrorMessage(await parseErrorResponse(promptRes)))
    }
  }

  async abortSession(sessionId: string): Promise<boolean> {
    const response = await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`)
    if (!response.ok) {
      throw new Error(formatAgentErrorMessage(await parseErrorResponse(response)))
    }
    const payload = (await response.json().catch(() => ({}))) as { interrupted?: boolean }
    return Boolean(payload.interrupted)
  }

  async *subscribeEvents(signal: AbortSignal): AsyncGenerator<AgentRuntimeEvent, void, unknown> {
    const response = await this.fetchImpl(`${this.serverUrl}/api/event`, {
      method: "GET",
      headers: this.buildHeaders({ Accept: "text/event-stream" }),
      signal,
    })

    if (!response.ok) {
      const err = await parseErrorResponse(response)
      throw new Error(`OpenCode v2 event stream failed: ${formatAgentErrorMessage(err)}`)
    }
    if (!response.body) {
      return
    }

    const textParts = new Map<string, string>()
    const sessionTextKeys = new Map<string, Set<string>>()
    const toolCalls = new Map<string, TrackedV2ToolCall>()

    const cleanupSessionState = (sessionId: string): void => {
      const keys = sessionTextKeys.get(sessionId)
      if (keys) {
        for (const key of keys) {
          textParts.delete(key)
        }
        sessionTextKeys.delete(sessionId)
      }
      for (const [toolId, tracked] of toolCalls.entries()) {
        if (tracked.sessionId === sessionId) {
          toolCalls.delete(toolId)
        }
      }
    }

    const trackTextKey = (sessionId: string, partKey: string): void => {
      let keys = sessionTextKeys.get(sessionId)
      if (!keys) {
        keys = new Set()
        sessionTextKeys.set(sessionId, keys)
      }
      keys.add(partKey)
    }

    const releaseTextKey = (sessionId: string, partKey: string): void => {
      textParts.delete(partKey)
      const keys = sessionTextKeys.get(sessionId)
      if (keys) {
        keys.delete(partKey)
        if (keys.size === 0) {
          sessionTextKeys.delete(sessionId)
        }
      }
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""

    try {
      while (true) {
        if (signal.aborted) {
          break
        }
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        buffer += decoder.decode(value, { stream: true })
        // Normalize CRLF so frame splitting handles both LF and CRLF SSE streams consistently.
        if (buffer.includes("\r")) {
          buffer = buffer.replace(/\r\n/g, "\n")
        }

        let boundary = buffer.indexOf("\n\n")
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          boundary = buffer.indexOf("\n\n")

          const dataLines = frame
            .split("\n")
            .filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart())
          if (dataLines.length === 0) {
            continue
          }

          let envelope: V2SseEnvelope | null = null
          try {
            envelope = JSON.parse(dataLines.join("\n")) as V2SseEnvelope
          } catch {
            continue
          }
          if (!envelope) {
            continue
          }

          const mapped = this.translateV2Event(envelope, {
            textParts,
            toolCalls,
            trackTextKey,
            releaseTextKey,
            cleanupSessionState,
          })
          for (const event of mapped) {
            yield event
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  async close(): Promise<void> {
    if (this.onClose) {
      await this.onClose()
    }
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra }
    if (this.authHeader) {
      headers.Authorization = this.authHeader
    }
    return headers
  }

  private async requestJson(
    method: "GET" | "POST" | "PUT" | "DELETE",
    routePath: string,
    body?: unknown
  ): Promise<Response> {
    const headers = this.buildHeaders(body !== undefined ? { "Content-Type": "application/json" } : undefined)
    try {
      return await this.fetchImpl(`${this.serverUrl}${routePath}`, {
        method,
        headers,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch (error) {
      if (isAbortTimeoutError(error)) {
        throw new Error(`OpenCode request timed out after ${this.requestTimeoutMs}ms (${method} ${routePath})`, {
          cause: error,
        })
      }
      throw error
    }
  }

  private async replyToPermission(sessionId: string, permissionId: string, action: string): Promise<void> {
    // Never respond to permission prompts belonging to unrelated OpenCode sessions.
    if (!this.ownedSessionIds.has(sessionId)) {
      return
    }
    const isAllowed = isAllowedLoreloomMcpAction(action)
    try {
      await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`,
        isAllowed
          ? { decision: "once" }
          : {
              decision: "reject",
              message:
                "Only Loreloom MCP editorial tools are permitted in Loreloom sessions. Direct file writes, shell commands, external directory access, and web fetches are denied.",
            }
      )
    } catch (error) {
      console.warn(`Failed to reply to OpenCode v2 permission ${permissionId}:`, error)
    }
  }

  private async rejectQuestion(sessionId: string, questionId: string): Promise<void> {
    // Never respond to interactive question prompts belonging to unrelated OpenCode sessions.
    if (!this.ownedSessionIds.has(sessionId)) {
      return
    }
    const encodedSession = encodeURIComponent(sessionId)
    const encodedQuestion = encodeURIComponent(questionId)
    try {
      const response = await this.requestJson(
        "POST",
        `/api/session/${encodedSession}/question/${encodedQuestion}/reject`
      )
      if (response.status === 404) {
        await this.requestJson("POST", `/api/question/${encodedQuestion}/reject`)
      }
    } catch (error) {
      console.warn(`Failed to reject OpenCode v2 question ${questionId}:`, error)
    }
  }

  private translateV2Event(
    envelope: V2SseEnvelope,
    state: {
      textParts: Map<string, string>
      toolCalls: Map<string, TrackedV2ToolCall>
      trackTextKey: (sessionId: string, partKey: string) => void
      releaseTextKey: (sessionId: string, partKey: string) => void
      cleanupSessionState: (sessionId: string) => void
    }
  ): AgentRuntimeEvent[] {
    const { textParts, toolCalls, trackTextKey, releaseTextKey, cleanupSessionState } = state
    const data = envelope.data ?? {}
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : null

    if (envelope.type === "permission.asked") {
      const permissionId = typeof data.id === "string" ? data.id : null
      const action = typeof data.action === "string" ? data.action : ""
      if (sessionId && permissionId && this.ownedSessionIds.has(sessionId)) {
        void this.replyToPermission(sessionId, permissionId, action)
      }
      return []
    }

    if (envelope.type === "question.asked") {
      const questionId =
        typeof data.id === "string" ? data.id : typeof data.requestID === "string" ? data.requestID : null
      if (sessionId && questionId && this.ownedSessionIds.has(sessionId)) {
        void this.rejectQuestion(sessionId, questionId)
      }
      return []
    }

    if (!sessionId) {
      return []
    }

    if (envelope.type === "session.step.started") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      if (!assistantMessageId) {
        return []
      }
      return [
        {
          type: "message.started",
          sessionId,
          messageId: assistantMessageId,
          role: "assistant",
        },
      ]
    }

    if (envelope.type === "session.text.started") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
      if (assistantMessageId) {
        const partKey = `v2txt:${assistantMessageId}:${ordinal}`
        trackTextKey(sessionId, partKey)
        textParts.set(partKey, "")
      }
      return []
    }

    if (envelope.type === "session.text.delta") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
      const delta = typeof data.delta === "string" ? data.delta : ""
      if (!assistantMessageId || delta.length === 0) {
        return []
      }
      const partKey = `v2txt:${assistantMessageId}:${ordinal}`
      trackTextKey(sessionId, partKey)
      const nextText = `${textParts.get(partKey) ?? ""}${delta}`
      textParts.set(partKey, nextText)
      return [
        {
          type: "text.delta",
          sessionId,
          messageId: assistantMessageId,
          partId: partKey,
          delta,
          text: nextText,
        },
      ]
    }

    if (envelope.type === "session.text.ended") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
      const text = typeof data.text === "string" ? data.text : ""
      if (!assistantMessageId) {
        return []
      }
      const partKey = `v2txt:${assistantMessageId}:${ordinal}`
      releaseTextKey(sessionId, partKey)
      return [
        {
          type: "text.completed",
          sessionId,
          messageId: assistantMessageId,
          partId: partKey,
          text,
        },
      ]
    }

    if (envelope.type === "session.tool.input.started") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      const name = typeof data.name === "string" ? data.name : "tool"
      if (!assistantMessageId || !callId) {
        return []
      }
      const startedAt = Date.now()
      toolCalls.set(callId, {
        sessionId,
        assistantMessageId,
        name,
        input: {},
        startedAt,
      })
      return [
        {
          type: "tool.updated",
          sessionId,
          messageId: assistantMessageId,
          activity: {
            callId,
            tool: name,
            title: formatToolTitle(name),
            status: "pending",
            inputSummary: summarizeUnknown({}),
            startedAt: new Date(startedAt).toISOString(),
          },
        },
      ]
    }

    if (envelope.type === "session.tool.called") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      if (!assistantMessageId || !callId) {
        return []
      }
      const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {}
      const existing = toolCalls.get(callId)
      const tracked: TrackedV2ToolCall = {
        sessionId,
        assistantMessageId,
        name: existing?.name ?? "tool",
        input,
        startedAt: existing?.startedAt ?? Date.now(),
        title: existing?.title,
      }
      toolCalls.set(callId, tracked)
      return [
        {
          type: "tool.updated",
          sessionId,
          messageId: assistantMessageId,
          activity: {
            callId,
            tool: tracked.name,
            title: formatToolTitle(tracked.name, tracked.title),
            status: "running",
            inputSummary: summarizeUnknown(tracked.input),
            startedAt: new Date(tracked.startedAt).toISOString(),
          },
        },
      ]
    }

    if (envelope.type === "session.tool.progress") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      if (!assistantMessageId || !callId) {
        return []
      }
      const metadata =
        typeof data.metadata === "object" && data.metadata !== null ? (data.metadata as Record<string, unknown>) : {}
      const existing = toolCalls.get(callId)
      const title = typeof metadata.title === "string" ? metadata.title : existing?.title
      const tracked: TrackedV2ToolCall = {
        sessionId,
        assistantMessageId,
        name: existing?.name ?? "tool",
        input: existing?.input ?? {},
        startedAt: existing?.startedAt ?? Date.now(),
        title,
      }
      toolCalls.set(callId, tracked)
      return [
        {
          type: "tool.updated",
          sessionId,
          messageId: assistantMessageId,
          activity: {
            callId,
            tool: tracked.name,
            title: formatToolTitle(tracked.name, tracked.title),
            status: "running",
            inputSummary: summarizeUnknown(tracked.input),
            startedAt: new Date(tracked.startedAt).toISOString(),
          },
        },
      ]
    }

    if (envelope.type === "session.tool.success") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      if (!assistantMessageId || !callId) {
        return []
      }
      const existing = toolCalls.get(callId)
      toolCalls.delete(callId)
      const metadata =
        typeof data.metadata === "object" && data.metadata !== null ? (data.metadata as Record<string, unknown>) : {}
      const title = typeof metadata.title === "string" ? metadata.title : existing?.title
      const content = Array.isArray(data.content) ? (data.content as V2ToolContent[]) : undefined
      const nowIso = new Date().toISOString()
      return [
        {
          type: "tool.updated",
          sessionId,
          messageId: assistantMessageId,
          activity: {
            callId,
            tool: existing?.name ?? "tool",
            title: formatToolTitle(existing?.name ?? "tool", title),
            status: "completed",
            inputSummary: summarizeUnknown(existing?.input ?? {}),
            outputSummary: summarizeUnknown(extractToolContentText(content)),
            startedAt: new Date(existing?.startedAt ?? Date.now()).toISOString(),
            completedAt: nowIso,
          },
        },
      ]
    }

    if (envelope.type === "session.tool.failed") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      if (!assistantMessageId || !callId) {
        return []
      }
      const existing = toolCalls.get(callId)
      toolCalls.delete(callId)
      const errorObj =
        typeof data.error === "object" && data.error !== null ? (data.error as V2StructuredError) : undefined
      const nowIso = new Date().toISOString()
      return [
        {
          type: "tool.updated",
          sessionId,
          messageId: assistantMessageId,
          activity: {
            callId,
            tool: existing?.name ?? "tool",
            title: formatToolTitle(existing?.name ?? "tool"),
            status: "error",
            inputSummary: summarizeUnknown(existing?.input ?? {}),
            error: extractV2StructuredErrorText(errorObj),
            startedAt: new Date(existing?.startedAt ?? Date.now()).toISOString(),
            completedAt: nowIso,
          },
        },
      ]
    }

    if (envelope.type === "session.step.ended" || envelope.type === "session.usage") {
      const tokenUsage = extractV2TokenUsage(data.tokens ?? data.usage ?? data)
      if (!tokenUsage) {
        return []
      }
      const assistantMessageId =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : typeof data.messageID === "string"
            ? data.messageID
            : undefined
      return [
        {
          type: "message.usage",
          sessionId,
          ...(assistantMessageId ? { messageId: assistantMessageId } : {}),
          tokenUsage,
        },
      ]
    }

    if (
      envelope.type === "session.idle" ||
      envelope.type === "session.execution.succeeded" ||
      envelope.type === "session.execution.interrupted"
    ) {
      const events: AgentRuntimeEvent[] = []
      const tokenUsage = extractV2TokenUsage(data.tokens ?? data.usage)
      if (tokenUsage) {
        const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
        events.push({
          type: "message.usage",
          sessionId,
          ...(assistantMessageId ? { messageId: assistantMessageId } : {}),
          tokenUsage,
        })
      }
      cleanupSessionState(sessionId)
      events.push({ type: "session.idle", sessionId })
      return events
    }

    if (envelope.type === "session.status") {
      const status = data.status as { type?: string } | undefined
      if (status?.type === "idle") {
        cleanupSessionState(sessionId)
        return [{ type: "session.idle", sessionId }]
      }
      return []
    }

    if (envelope.type === "session.execution.failed" || envelope.type === "session.step.failed") {
      cleanupSessionState(sessionId)
      return [
        {
          type: "session.error",
          sessionId,
          error: data.error ? formatAgentErrorMessage(data.error) : "Agent session error",
        },
      ]
    }

    return []
  }
}
