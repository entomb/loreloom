import fs from "node:fs/promises"
import path from "node:path"
import type { Event, McpEndpointInfo, Message, OpencodeClientLike, Part, Provider, ToolPart } from "./opencode-types.js"

const DEFAULT_MODEL_POLL_ATTEMPTS = 15
const DEFAULT_MODEL_POLL_INTERVAL_MS = 200
const DEFAULT_MCP_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_MESSAGE_PAGES = 10

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

/** Actions statically denied at OpenCode v2 session creation time to uphold Loreloom's proposal-only security invariant. */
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
] as const

const LORELOOM_MCP_ALLOWED_TOOLS = new Set([
  "get_blueprint",
  "update_blueprint",
  "get_section",
  "propose_section_edit",
  "propose_selection_edit",
  "read_skill",
])

/** Validates that a URL targets a local loopback HTTP/HTTPS endpoint without embedded credentials. */
export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false
    }
    if (parsed.username || parsed.password) {
      return false
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function isAllowedLoreloomMcpAction(action: string): boolean {
  const normalized = action.trim().toLowerCase()
  const match = /^loreloom[_:-](.+)$/.exec(normalized)
  if (!match?.[1]) {
    return false
  }
  return LORELOOM_MCP_ALLOWED_TOOLS.has(match[1])
}

export interface OpencodeV2ClientOptions {
  baseUrl: string
  password?: string | null
  username?: string
  mcpEndpoint?: McpEndpointInfo | null
  mcpTimeoutMs?: number
  requestTimeoutMs?: number
  modelPollAttempts?: number
  modelPollIntervalMs?: number
  fetchImpl?: typeof fetch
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

function buildLocationQuery(directory?: string | null): string {
  if (!directory) {
    return ""
  }
  return `?location[directory]=${encodeURIComponent(directory)}`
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

function mapV2ToolContentToToolPart(sessionId: string, messageId: string, part: V2AssistantToolPart): ToolPart {
  const startMs = part.time.ran ?? part.time.created ?? Date.now()
  const endMs = part.time.completed ?? Date.now()

  if (part.state.status === "streaming") {
    return {
      id: `v2tool:${messageId}:${part.id}`,
      sessionID: sessionId,
      messageID: messageId,
      type: "tool",
      callID: part.id,
      tool: part.name,
      state: {
        status: "pending",
        input: part.state.input ? { raw: part.state.input } : {},
        raw: part.state.input ?? "",
      },
    }
  }

  if (part.state.status === "running") {
    const title = typeof part.state.metadata?.title === "string" ? part.state.metadata.title : undefined
    return {
      id: `v2tool:${messageId}:${part.id}`,
      sessionID: sessionId,
      messageID: messageId,
      type: "tool",
      callID: part.id,
      tool: part.name,
      state: {
        status: "running",
        input: part.state.input ?? {},
        ...(title ? { title } : {}),
        time: { start: startMs },
      },
    }
  }

  if (part.state.status === "completed") {
    const title = typeof part.state.metadata?.title === "string" ? part.state.metadata.title : ""
    return {
      id: `v2tool:${messageId}:${part.id}`,
      sessionID: sessionId,
      messageID: messageId,
      type: "tool",
      callID: part.id,
      tool: part.name,
      state: {
        status: "completed",
        input: part.state.input ?? {},
        output: extractToolContentText(part.state.content),
        title,
        metadata: part.state.metadata ?? {},
        time: { start: startMs, end: endMs },
      },
    }
  }

  return {
    id: `v2tool:${messageId}:${part.id}`,
    sessionID: sessionId,
    messageID: messageId,
    type: "tool",
    callID: part.id,
    tool: part.name,
    state: {
      status: "error",
      input: part.state.input ?? {},
      error: extractV2StructuredErrorText(part.state.error),
      time: { start: startMs, end: endMs },
    },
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

/**
 * Adapter translating OpenCode v2 (`2.x` `/api/*` + Basic Auth + `V2Event` SSE)
 * to Loreloom's narrow `OpencodeClientLike` contract while registering Loreloom's
 * `/api/mcp` server dynamically in memory without writing files into the user workspace.
 */
export class OpencodeV2Client implements OpencodeClientLike {
  private readonly baseUrl: string
  private readonly authHeader: string | null
  private readonly mcpEndpoint: McpEndpointInfo | null
  private readonly mcpTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly modelPollAttempts: number
  private readonly modelPollIntervalMs: number
  private readonly fetchImpl: typeof fetch

  private readonly registeredMcpDirs = new Set<string>()
  private readonly pendingMcpRegistrations = new Map<string, Promise<void>>()
  private readonly ownedSessionIds = new Set<string>()

  readonly config: OpencodeClientLike["config"]
  readonly session: OpencodeClientLike["session"]
  readonly event: OpencodeClientLike["event"]

  constructor(options: OpencodeV2ClientOptions) {
    const normalizedBaseUrl = options.baseUrl.replace(/\/+$/, "")
    if (!isLoopbackHttpUrl(normalizedBaseUrl)) {
      throw new Error(
        `Refusing to connect to non-loopback OpenCode URL "${options.baseUrl}". Only localhost, 127.0.0.1, and ::1 are allowed.`
      )
    }
    this.baseUrl = normalizedBaseUrl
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

    this.config = {
      providers: async opts => this.listProviders(opts?.query?.directory),
    }

    this.session = {
      create: async opts => this.createSession(opts?.body?.title, opts?.query?.directory),
      messages: async opts => this.listSessionMessages(opts.path.id),
      promptAsync: async opts => this.sendPromptAsync(opts),
      abort: async opts => this.interruptSession(opts.path.id),
    }

    this.event = {
      subscribe: async opts => ({
        stream: this.subscribeEvents(opts?.signal),
      }),
    }
  }

  /** Returns true once Loreloom's MCP server has been registered with OpenCode v2 for at least one location. */
  isMcpRegistered(): boolean {
    return this.registeredMcpDirs.size > 0
  }

  /** Returns true if `sessionId` was created by this client with Loreloom's hardened permission policy. */
  isOwnedSession(sessionId: string): boolean {
    return this.ownedSessionIds.has(sessionId)
  }

  /** Removes a session ID from the owned-session set (e.g., on reset). */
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
        reason: `External OpenCode server at ${this.baseUrl} is not OpenCode v2 compatible (GET /api/provider returned HTTP ${response.status}). Upgrade to OpenCode v2.x.`,
      }
    }
    const payload = (await response.json().catch(() => null)) as { data?: unknown } | null
    if (!payload || !Array.isArray(payload.data)) {
      return {
        ok: false,
        status: response.status,
        reason: `External OpenCode server at ${this.baseUrl} did not return a valid OpenCode v2 provider payload. Upgrade to OpenCode v2.x.`,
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
        throw new Error(`Failed to register Loreloom MCP server in OpenCode v2: ${JSON.stringify(err)}`)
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
    return this.fetchImpl(`${this.baseUrl}${routePath}`, {
      method,
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }

  private async listProviders(directory?: string): Promise<{
    data?: { providers: Array<Provider>; default: Record<string, string> }
    error?: unknown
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
      return { error: await parseErrorResponse(providerRes) }
    }
    const providerPayload = (await providerRes.json()) as { data?: V2ProviderInfo[] }
    const v2Providers = Array.isArray(providerPayload.data) ? providerPayload.data : []

    // OpenCode v2 populates its model catalog asynchronously right after server startup.
    let v2Models: V2ModelInfo[] = []
    for (let attempt = 0; attempt < Math.max(1, this.modelPollAttempts); attempt += 1) {
      const modelRes = await this.requestJson("GET", `/api/model${locationQuery}`)
      if (!modelRes.ok) {
        return { error: await parseErrorResponse(modelRes) }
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
      // Optional default hint; AgentService falls back to selectDefaultModel().
    }

    const providersById = new Map<string, Provider>()
    for (const provider of v2Providers) {
      providersById.set(provider.id, {
        id: provider.id,
        name: provider.name || provider.id,
        source: "api",
        env: [],
        options: {},
        models: {},
      })
    }

    for (const model of v2Models) {
      if (model.enabled === false) {
        continue
      }
      const modelId = model.modelID || model.id
      if (!modelId || !model.providerID) {
        continue
      }
      let provider = providersById.get(model.providerID)
      if (!provider) {
        provider = {
          id: model.providerID,
          name: model.providerID,
          source: "api",
          env: [],
          options: {},
          models: {},
        }
        providersById.set(model.providerID, provider)
      }

      const firstCostTier = Array.isArray(model.cost) && model.cost.length > 0 ? model.cost[0] : undefined
      const inputCaps = new Set(model.capabilities?.input ?? ["text"])
      const outputCaps = new Set(model.capabilities?.output ?? ["text"])
      const hasExplicitStatus =
        model.status === "alpha" ||
        model.status === "beta" ||
        model.status === "deprecated" ||
        model.status === "active"
      const hasExplicitReasoning = typeof model.capabilities?.reasoning === "boolean"
      const hasExplicitTools = typeof model.capabilities?.tools === "boolean"
      const hasExplicitContext = typeof model.limit?.context === "number" && Number.isFinite(model.limit.context)

      const mappedModel: Provider["models"][string] & { family?: string; release_date?: string } = {
        id: modelId,
        providerID: model.providerID,
        api: { id: modelId, url: "", npm: "" },
        name: model.name || modelId,
        ...(typeof model.family === "string" && model.family.trim().length > 0 ? { family: model.family.trim() } : {}),
        ...(typeof model.release_date === "string" && model.release_date.trim().length > 0
          ? { release_date: model.release_date.trim() }
          : {}),
        capabilities: {
          temperature: Boolean(model.capabilities?.temperature ?? true),
          reasoning: Boolean(model.capabilities?.reasoning ?? false),
          attachment: inputCaps.has("image") || inputCaps.has("pdf"),
          toolcall: Boolean(model.capabilities?.tools ?? true),
          input: {
            text: inputCaps.has("text"),
            audio: inputCaps.has("audio"),
            image: inputCaps.has("image"),
            video: inputCaps.has("video"),
            pdf: inputCaps.has("pdf"),
          },
          output: {
            text: outputCaps.has("text"),
            audio: outputCaps.has("audio"),
            image: outputCaps.has("image"),
            video: outputCaps.has("video"),
            pdf: outputCaps.has("pdf"),
          },
        },
        // Only populate zero cost when v2 explicitly reports a cost tier so unknown costs aren't marked free.
        cost: firstCostTier
          ? {
              input: firstCostTier.input,
              output: firstCostTier.output,
              cache: {
                read: firstCostTier.cache?.read ?? 0,
                write: firstCostTier.cache?.write ?? 0,
              },
            }
          : { input: 1, output: 1, cache: { read: 0, write: 0 } },
        limit: {
          context: model.limit?.context ?? 128_000,
          output: model.limit?.output ?? 8_192,
        },
        status:
          model.status === "alpha" || model.status === "beta" || model.status === "deprecated"
            ? model.status
            : "active",
        options: {
          loreloomHasStatus: hasExplicitStatus,
          loreloomHasReasoning: hasExplicitReasoning,
          loreloomHasTools: hasExplicitTools,
          loreloomHasContextLimit: hasExplicitContext,
          loreloomHasCost: Boolean(firstCostTier),
        },
        headers: {},
      }
      provider.models[modelId] = mappedModel
    }

    return {
      data: {
        providers: [...providersById.values()],
        default: defaults,
      },
    }
  }

  private async createSession(title?: string, directory?: string): Promise<{ data?: { id: string }; error?: unknown }> {
    await this.ensureMcpRegistered(directory)

    const response = await this.requestJson("POST", "/api/session", {
      title: title ?? null,
      ...(directory ? { location: { directory } } : {}),
      // Enforce Loreloom's invariant at the session boundary: prose changes go via MCP proposals, not direct writes or external access.
      permissions: STATIC_DENIED_ACTIONS.map(action => ({
        action,
        resource: "*",
        effect: "deny",
      })),
    })

    if (!response.ok) {
      return { error: await parseErrorResponse(response) }
    }

    const payload = (await response.json()) as { data?: { id?: string } }
    if (!payload.data?.id) {
      return { error: { message: "OpenCode v2 returned an empty session response." } }
    }
    this.ownedSessionIds.add(payload.data.id)
    return { data: { id: payload.data.id } }
  }

  private async listSessionMessages(
    sessionId: string
  ): Promise<{ data?: Array<{ info: Message; parts: Array<Part> }>; error?: unknown }> {
    const rawMessages: V2SessionMessage[] = []
    let nextCursor: string | null = null

    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const query = nextCursor ? `?cursor=${encodeURIComponent(nextCursor)}&limit=200` : "?order=asc&limit=200"
      const response = await this.requestJson("GET", `/api/session/${encodeURIComponent(sessionId)}/message${query}`)
      if (!response.ok) {
        return { error: await parseErrorResponse(response) }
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

    const mapped: Array<{ info: Message; parts: Array<Part> }> = []
    for (const msg of rawMessages) {
      if (msg.type === "user" && "text" in msg) {
        const userMsg = msg as V2UserMessage
        const created = userMsg.time?.created ?? Date.now()
        const info: Message = {
          id: userMsg.id,
          sessionID: sessionId,
          role: "user",
          time: { created },
          agent: "build",
          model: { providerID: "", modelID: "" },
        }
        const parts: Part[] = [
          {
            id: `v2txt:${userMsg.id}:0`,
            sessionID: sessionId,
            messageID: userMsg.id,
            type: "text",
            text: userMsg.text,
          },
        ]
        mapped.push({ info, parts })
      } else if (msg.type === "assistant" && "content" in msg) {
        const assistantMsg = msg as V2AssistantMessage
        const created = assistantMsg.time?.created ?? Date.now()
        const parts: Part[] = []
        let textIdx = 0
        for (const item of assistantMsg.content ?? []) {
          if (item.type === "text" && typeof item.text === "string") {
            parts.push({
              id: `v2txt:${assistantMsg.id}:${textIdx}`,
              sessionID: sessionId,
              messageID: assistantMsg.id,
              type: "text",
              text: item.text,
            })
            textIdx += 1
          } else if (item.type === "tool") {
            parts.push(mapV2ToolContentToToolPart(sessionId, assistantMsg.id, item as V2AssistantToolPart))
          }
        }
        const info = {
          id: assistantMsg.id,
          sessionID: sessionId,
          role: "assistant" as const,
          time: {
            created,
            ...(assistantMsg.time?.completed ? { completed: assistantMsg.time.completed } : {}),
          },
          parentID: "",
          modelID: assistantMsg.model?.id ?? "",
          providerID: assistantMsg.model?.providerID ?? "",
          mode: assistantMsg.agent ?? "build",
          path: { cwd: "", root: "" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          ...(assistantMsg.error ? { error: assistantMsg.error } : {}),
        } as unknown as Message
        mapped.push({ info, parts })
      }
    }

    return { data: mapped }
  }

  private async sendPromptAsync(options: {
    path: { id: string }
    query?: { directory?: string }
    body?: {
      model?: { providerID: string; modelID: string }
      system?: string
      parts: Array<{ type: "text"; text: string }>
    }
  }): Promise<{ data?: unknown; error?: unknown }> {
    const sessionId = options.path.id
    const encodedId = encodeURIComponent(sessionId)

    await this.ensureMcpRegistered(options.query?.directory)

    const systemPrompt = options.body?.system?.trim()
    if (systemPrompt) {
      const instrRes = await this.requestJson(
        "PUT",
        `/api/experimental/session/${encodedId}/instructions/entries/loreloom`,
        { value: systemPrompt }
      )
      if (!instrRes.ok) {
        return { error: await parseErrorResponse(instrRes) }
      }
    }

    if (options.body?.model) {
      const modelRes = await this.requestJson("POST", `/api/session/${encodedId}/model`, {
        model: {
          providerID: options.body.model.providerID,
          id: options.body.model.modelID,
        },
      })
      if (!modelRes.ok) {
        return { error: await parseErrorResponse(modelRes) }
      }
    }

    const promptText = (options.body?.parts ?? [])
      .filter(part => part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n\n")

    const promptRes = await this.requestJson("POST", `/api/session/${encodedId}/prompt`, {
      text: promptText,
    })
    if (!promptRes.ok) {
      return { error: await parseErrorResponse(promptRes) }
    }

    const data = await promptRes.json().catch(() => undefined)
    return { data }
  }

  private async interruptSession(sessionId: string): Promise<{ data?: boolean; error?: unknown }> {
    const response = await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`)
    if (!response.ok) {
      return { error: await parseErrorResponse(response) }
    }
    const payload = (await response.json().catch(() => ({}))) as { interrupted?: boolean }
    return { data: Boolean(payload.interrupted) }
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

  private async *subscribeEvents(signal?: AbortSignal): AsyncGenerator<Event, unknown, unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/event`, {
      method: "GET",
      headers: this.buildHeaders({ Accept: "text/event-stream" }),
      ...(signal ? { signal } : {}),
    })

    if (!response.ok) {
      const err = await parseErrorResponse(response)
      throw new Error(`OpenCode v2 event stream failed: ${JSON.stringify(err)}`)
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

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""

    try {
      while (true) {
        if (signal?.aborted) {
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

          const translated = this.translateV2Event(envelope, {
            textParts,
            toolCalls,
            trackTextKey,
            cleanupSessionState,
          })
          for (const mappedEvent of translated) {
            yield mappedEvent
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  private translateV2Event(
    envelope: V2SseEnvelope,
    state: {
      textParts: Map<string, string>
      toolCalls: Map<string, TrackedV2ToolCall>
      trackTextKey: (sessionId: string, partKey: string) => void
      cleanupSessionState: (sessionId: string) => void
    }
  ): Event[] {
    const { textParts, toolCalls, trackTextKey, cleanupSessionState } = state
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

    if (!sessionId) {
      return []
    }

    if (envelope.type === "session.step.started") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      if (!assistantMessageId) {
        return []
      }
      const model = (data.model ?? {}) as { id?: string; providerID?: string }
      const started = typeof data.started === "number" ? data.started : Date.now()
      return [
        {
          type: "message.updated",
          properties: {
            info: {
              id: assistantMessageId,
              sessionID: sessionId,
              role: "assistant",
              time: { created: started },
              parentID: "",
              modelID: model.id ?? "",
              providerID: model.providerID ?? "",
              mode: typeof data.agent === "string" ? data.agent : "build",
              path: { cwd: "", root: "" },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        } as unknown as Event,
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
          type: "message.part.updated",
          properties: {
            part: {
              id: partKey,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "text",
              text: nextText,
            },
            delta,
          },
        } as Event,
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
      trackTextKey(sessionId, partKey)
      textParts.set(partKey, text)
      return [
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: partKey,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "text",
              text,
            },
          },
        } as Event,
      ]
    }

    if (envelope.type === "session.tool.input.started") {
      const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
      const callId = typeof data.id === "string" ? data.id : null
      const name = typeof data.name === "string" ? data.name : "tool"
      if (!assistantMessageId || !callId) {
        return []
      }
      const tracked: TrackedV2ToolCall = {
        sessionId,
        assistantMessageId,
        name,
        input: {},
        startedAt: Date.now(),
      }
      toolCalls.set(callId, tracked)
      return [
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: `v2tool:${assistantMessageId}:${callId}`,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "tool",
              callID: callId,
              tool: name,
              state: {
                status: "pending",
                input: {},
                raw: "",
              },
            },
          },
        } as Event,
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
          type: "message.part.updated",
          properties: {
            part: {
              id: `v2tool:${assistantMessageId}:${callId}`,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "tool",
              callID: callId,
              tool: tracked.name,
              state: {
                status: "running",
                input: tracked.input,
                ...(tracked.title ? { title: tracked.title } : {}),
                time: { start: tracked.startedAt },
              },
            },
          },
        } as Event,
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
          type: "message.part.updated",
          properties: {
            part: {
              id: `v2tool:${assistantMessageId}:${callId}`,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "tool",
              callID: callId,
              tool: tracked.name,
              state: {
                status: "running",
                input: tracked.input,
                ...(tracked.title ? { title: tracked.title } : {}),
                time: { start: tracked.startedAt },
              },
            },
          },
        } as Event,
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
      const title = typeof metadata.title === "string" ? metadata.title : (existing?.title ?? "")
      const content = Array.isArray(data.content) ? (data.content as V2ToolContent[]) : undefined
      return [
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: `v2tool:${assistantMessageId}:${callId}`,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "tool",
              callID: callId,
              tool: existing?.name ?? "tool",
              state: {
                status: "completed",
                input: existing?.input ?? {},
                output: extractToolContentText(content),
                title,
                metadata,
                time: { start: existing?.startedAt ?? Date.now(), end: Date.now() },
              },
            },
          },
        } as Event,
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
      return [
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: `v2tool:${assistantMessageId}:${callId}`,
              sessionID: sessionId,
              messageID: assistantMessageId,
              type: "tool",
              callID: callId,
              tool: existing?.name ?? "tool",
              state: {
                status: "error",
                input: existing?.input ?? {},
                error: extractV2StructuredErrorText(errorObj),
                time: { start: existing?.startedAt ?? Date.now(), end: Date.now() },
              },
            },
          },
        } as Event,
      ]
    }

    if (
      envelope.type === "session.idle" ||
      envelope.type === "session.execution.succeeded" ||
      envelope.type === "session.execution.interrupted"
    ) {
      cleanupSessionState(sessionId)
      return [
        {
          type: "session.idle",
          properties: { sessionID: sessionId },
        } as Event,
      ]
    }

    if (envelope.type === "session.status") {
      const status = data.status as { type?: string } | undefined
      if (status?.type === "idle") {
        cleanupSessionState(sessionId)
      }
      if (status && typeof status.type === "string") {
        return [
          {
            type: "session.status",
            properties: {
              sessionID: sessionId,
              status,
            },
          } as unknown as Event,
        ]
      }
      return []
    }

    if (envelope.type === "session.execution.failed" || envelope.type === "session.step.failed") {
      cleanupSessionState(sessionId)
      return [
        {
          type: "session.error",
          properties: {
            sessionID: sessionId,
            error: data.error,
          },
        } as unknown as Event,
      ]
    }

    return []
  }
}
