import http from "node:http"
import type { AddressInfo } from "node:net"
import type { AgentModelRef, ChatMessage } from "../../shared/domain-types.js"
import type { AgentRuntime, AgentRuntimeEvent, RawRuntimeModel, RawRuntimeProvider } from "../agent/agent-runtime.js"

/** Abort-aware async queue used by stubbed `AgentRuntime` implementations in tests. */
export class MockEventQueue<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(item: T): void {
    if (this.closed) {
      return
    }
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined, done: true })
    }
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<T, void, unknown> {
    if (signal) {
      signal.addEventListener("abort", () => this.close(), { once: true })
    }
    while (true) {
      if (this.items.length > 0) {
        const next = this.items.shift()
        if (next !== undefined) {
          yield next
        }
        continue
      }
      if (this.closed || signal?.aborted) {
        return
      }
      const next = await new Promise<IteratorResult<T>>(resolve => {
        this.waiters.push(resolve)
      })
      if (next.done) {
        return
      }
      yield next.value
    }
  }
}

/** Builds a `RawRuntimeProvider` fixture with sensible defaults. */
export function makeRawProvider(overrides: Partial<RawRuntimeProvider> = {}): RawRuntimeProvider {
  return {
    id: overrides.id ?? "opencode-go",
    name: overrides.name ?? "OpenCode Go",
  }
}

/** Builds a `RawRuntimeModel` fixture with sensible defaults. */
export function makeRawModel(overrides: Partial<RawRuntimeModel> = {}): RawRuntimeModel {
  return {
    id: overrides.id ?? "glm-5.3-flash",
    providerID: overrides.providerID ?? "opencode-go",
    name: overrides.name ?? "GLM 5.3 Flash",
    inputCost: 0,
    outputCost: 0,
    contextLimit: 128_000,
    status: "active",
    ...overrides,
  }
}

/** Returns a standard multi-provider catalog (1 paid OpenAI + 2 free OpenCode Go flash models). */
export function createDefaultMockCatalog(): {
  providers: RawRuntimeProvider[]
  models: RawRuntimeModel[]
} {
  return {
    providers: [
      makeRawProvider({ id: "openai", name: "OpenAI" }),
      makeRawProvider({ id: "opencode-go", name: "OpenCode Go" }),
    ],
    models: [
      makeRawModel({
        id: "gpt-6-luna",
        providerID: "openai",
        name: "GPT-6 Luna",
        inputCost: 5,
        outputCost: 15,
      }),
      makeRawModel({
        id: "glm-5.3-flash",
        providerID: "opencode-go",
        name: "GLM 5.3 Flash",
      }),
      makeRawModel({
        id: "deepseek-v4.1-flash",
        providerID: "opencode-go",
        name: "DeepSeek v4.1 Flash",
      }),
    ],
  }
}

/** Options for `createStubAgentRuntime()`. */
export interface StubAgentRuntimeOptions {
  serverUrl?: string
  runtimeVersion?: string | null
  mcpRegistered?: boolean
  providers?: RawRuntimeProvider[]
  models?: RawRuntimeModel[]
  defaults?: Record<string, string>
  eventQueue?: MockEventQueue<AgentRuntimeEvent>
  sessionIdPrefix?: string
  createSession?: AgentRuntime["createSession"]
  listMessages?: AgentRuntime["listMessages"]
  sendPrompt?: AgentRuntime["sendPrompt"]
  abortSession?: AgentRuntime["abortSession"]
  subscribeEvents?: AgentRuntime["subscribeEvents"]
  isOwnedSession?: AgentRuntime["isOwnedSession"]
  onClose?: () => Promise<void> | void
}

/** Creates an in-memory `AgentRuntime` stub with an abort-safe event queue and call tracking. */
export function createStubAgentRuntime(options: StubAgentRuntimeOptions = {}): {
  runtime: AgentRuntime
  eventQueue: MockEventQueue<AgentRuntimeEvent>
  capturedPrompts: Array<{ sessionId: string; system: string; prompt: string; model?: AgentModelRef }>
  abortedSessions: string[]
} {
  const catalog = createDefaultMockCatalog()
  const eventQueue = options.eventQueue ?? new MockEventQueue<AgentRuntimeEvent>()
  const capturedPrompts: Array<{ sessionId: string; system: string; prompt: string; model?: AgentModelRef }> = []
  const abortedSessions: string[] = []
  const prefix = options.sessionIdPrefix ?? "ses_stub"
  let sessionCounter = 0

  const runtime: AgentRuntime = {
    serverUrl: options.serverUrl ?? "http://127.0.0.1:49999",
    runtimeVersion: options.runtimeVersion === undefined ? "2.4.2" : options.runtimeVersion,
    isMcpRegistered: () => options.mcpRegistered ?? false,
    ...(options.isOwnedSession ? { isOwnedSession: options.isOwnedSession } : {}),
    listProvidersAndModels: async () => ({
      providers: options.providers ?? catalog.providers,
      models: options.models ?? catalog.models,
      defaults: options.defaults ?? { openai: "gpt-6-luna" },
    }),
    createSession:
      options.createSession ??
      (async () => ({
        sessionId: `${prefix}_${++sessionCounter}`,
      })),
    listMessages: options.listMessages ?? (async (): Promise<ChatMessage[]> => []),
    sendPrompt: async input => {
      capturedPrompts.push({
        sessionId: input.sessionId,
        system: input.system,
        prompt: input.prompt,
        ...(input.model ? { model: input.model } : {}),
      })
      if (options.sendPrompt) {
        await options.sendPrompt(input)
      }
    },
    abortSession: async (sessionId, directory) => {
      abortedSessions.push(sessionId)
      if (options.abortSession) {
        return options.abortSession(sessionId, directory)
      }
      return true
    },
    subscribeEvents: options.subscribeEvents ?? (signal => eventQueue.stream(signal)),
    close: async () => {
      eventQueue.close()
      if (options.onClose) {
        await options.onClose()
      }
    },
  }

  return { runtime, eventQueue, capturedPrompts, abortedSessions }
}

/** Programmable route failure injection for `createFakeOpencodeV2Server()`. */
export interface FakeV2RouteError {
  status: number
  body: Record<string, unknown>
}

/** Message page entry served by `GET /api/session/:id/message` on the fake v2 server. */
export interface FakeV2MessagePage {
  data: Array<Record<string, unknown>>
  nextCursor: string | null
}

/** Options configuring `createFakeOpencodeV2Server()`. */
export interface FakeOpencodeV2ServerOptions {
  username?: string
  password?: string
  /** Number of initial `GET /api/model` calls returning an empty `[]` catalog before serving `models`. */
  emptyModelPollCount?: number
  providers?: Array<{ id: string; name: string; activation?: string }>
  models?: Array<Record<string, unknown>>
  defaultModel?: Record<string, unknown> | null
  /** Multi-page message fixtures keyed by `sessionId` (or `"*"` fallback). */
  messagePagesBySession?: Record<string, FakeV2MessagePage[]>
  /** Map of `"METHOD /path"` keys to deterministic HTTP error responses. */
  routeErrors?: Record<string, FakeV2RouteError>
  /** Optional delay before `PUT /api/experimental/mcp/loreloom` responds (for dedup concurrency tests). */
  mcpRegistrationDelayMs?: number
  /** Deterministic hook invoked synchronously right after `POST /api/session/:id/prompt` responds. */
  onPrompt?: (info: { sessionId: string; text: string; server: FakeOpencodeV2ServerHandle }) => void
}

/** Running loopback fake OpenCode v2 HTTP + SSE server handle. */
export interface FakeOpencodeV2ServerHandle {
  baseUrl: string
  port: number
  mcpRegistrations: Array<{ location: string | null; body: Record<string, unknown> }>
  createdSessions: Array<{ id: string; body: Record<string, unknown> }>
  instructionPuts: Array<{ sessionId: string; value: unknown }>
  modelSwitches: Array<{ sessionId: string; model: unknown }>
  promptsSent: Array<{ sessionId: string; text: string }>
  permissionReplies: Array<{ sessionId: string; requestId: string; body: Record<string, unknown> }>
  questionRejections: Array<{ sessionId: string | null; requestId: string }>
  interruptedSessions: string[]
  getModelListAttempts: () => number
  getSseClientCount: () => number
  waitForSseClient: () => Promise<void>
  emitSse: (payload: Record<string, unknown>) => void
  writeRawSse: (chunk: string) => void
  endSse: () => void
  setRouteError: (key: string, error: FakeV2RouteError | null) => void
  close: () => Promise<void>
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString("utf8")
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

/**
 * Starts a deterministic, programmable loopback HTTP + SSE fake OpenCode v2 server with
 * explicit SSE frame emission (`emitSse` / `writeRawSse`) and zero hardcoded `setTimeout` races.
 */
export async function createFakeOpencodeV2Server(
  options: FakeOpencodeV2ServerOptions = {}
): Promise<FakeOpencodeV2ServerHandle> {
  const expectedAuth = options.password
    ? `Basic ${Buffer.from(`${options.username ?? "opencode"}:${options.password}`).toString("base64")}`
    : null

  const providers = options.providers ?? [
    { id: "opencode", name: "OpenCode", activation: "auto" },
    { id: "opencode-go", name: "OpenCode Go", activation: "auto" },
  ]
  const models = options.models ?? [
    {
      id: "deepseek-v4.1-flash-free",
      modelID: "deepseek-v4.1-flash-free",
      providerID: "opencode",
      name: "DeepSeek V4.1 Flash Free",
      enabled: true,
      status: "active",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
      limit: { context: 128_000, output: 8_192 },
    },
    {
      id: "glm-5.3-flash",
      modelID: "glm-5.3-flash",
      providerID: "opencode-go",
      name: "GLM 5.3 Flash",
      enabled: true,
      status: "active",
      cost: [{ input: 0.1, output: 0.2, cache: { read: 0, write: 0 } }],
      capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
      limit: { context: 128_000, output: 8_192 },
    },
  ]
  const defaultModel =
    options.defaultModel === undefined
      ? { id: "glm-5.3-flash", modelID: "glm-5.3-flash", providerID: "opencode-go" }
      : options.defaultModel

  const routeErrors = new Map<string, FakeV2RouteError>(Object.entries(options.routeErrors ?? {}))
  const mcpRegistrations: Array<{ location: string | null; body: Record<string, unknown> }> = []
  const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = []
  const instructionPuts: Array<{ sessionId: string; value: unknown }> = []
  const modelSwitches: Array<{ sessionId: string; model: unknown }> = []
  const promptsSent: Array<{ sessionId: string; text: string }> = []
  const permissionReplies: Array<{ sessionId: string; requestId: string; body: Record<string, unknown> }> = []
  const questionRejections: Array<{ sessionId: string | null; requestId: string }> = []
  const interruptedSessions: string[] = []

  const sseResponses = new Set<http.ServerResponse>()
  const sseWaiters: Array<() => void> = []
  let modelListAttempts = 0
  let sessionSeq = 0

  const writeRawSse = (chunk: string): void => {
    for (const res of sseResponses) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(chunk)
      }
    }
  }

  const emitSse = (payload: Record<string, unknown>): void => {
    writeRawSse(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
  }

  const endSse = (): void => {
    for (const res of sseResponses) {
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    }
    sseResponses.clear()
  }

  let handleRef: FakeOpencodeV2ServerHandle | null = null

  const server = http.createServer((req, res) => {
    void (async () => {
      if (expectedAuth && req.headers.authorization !== expectedAuth) {
        res.statusCode = 401
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }))
        return
      }

      const method = req.method ?? "GET"
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const pathname = url.pathname

      const injectedError = routeErrors.get(`${method} ${pathname}`)
      if (injectedError) {
        res.statusCode = injectedError.status
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify(injectedError.body))
        return
      }

      if (method === "PUT" && pathname === "/api/experimental/mcp/loreloom") {
        const body = await readJsonBody(req)
        if (options.mcpRegistrationDelayMs && options.mcpRegistrationDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, options.mcpRegistrationDelayMs))
        }
        mcpRegistrations.push({ location: url.searchParams.get("location[directory]"), body })
        res.statusCode = 204
        res.end()
        return
      }

      if (method === "GET" && pathname === "/api/provider") {
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ data: providers }))
        return
      }

      if (method === "GET" && pathname === "/api/model") {
        modelListAttempts += 1
        res.setHeader("Content-Type", "application/json")
        if (modelListAttempts <= (options.emptyModelPollCount ?? 0)) {
          res.end(JSON.stringify({ data: [] }))
          return
        }
        res.end(JSON.stringify({ data: models }))
        return
      }

      if (method === "GET" && pathname === "/api/model/default") {
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ data: defaultModel }))
        return
      }

      if (method === "POST" && pathname === "/api/session") {
        const body = await readJsonBody(req)
        const id = `ses_v2_${++sessionSeq}`
        createdSessions.push({ id, body })
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ data: { id } }))
        return
      }

      const instrMatch = /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/loreloom$/.exec(pathname)
      if (method === "PUT" && instrMatch?.[1]) {
        const sessionId = decodeURIComponent(instrMatch[1])
        const body = await readJsonBody(req)
        instructionPuts.push({ sessionId, value: body.value })
        res.statusCode = 204
        res.end()
        return
      }

      const modelMatch = /^\/api\/session\/([^/]+)\/model$/.exec(pathname)
      if (method === "POST" && modelMatch?.[1]) {
        const sessionId = decodeURIComponent(modelMatch[1])
        const body = await readJsonBody(req)
        modelSwitches.push({ sessionId, model: body.model })
        res.statusCode = 204
        res.end()
        return
      }

      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(pathname)
      if (method === "POST" && promptMatch?.[1]) {
        const sessionId = decodeURIComponent(promptMatch[1])
        const body = await readJsonBody(req)
        const text = String(body.text ?? "")
        promptsSent.push({ sessionId, text })
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ data: { id: `msg_u_${promptsSent.length}` } }))
        if (options.onPrompt && handleRef) {
          options.onPrompt({ sessionId, text, server: handleRef })
        }
        return
      }

      const permMatch = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(pathname)
      if (method === "POST" && permMatch?.[1] && permMatch[2]) {
        const sessionId = decodeURIComponent(permMatch[1])
        const requestId = decodeURIComponent(permMatch[2])
        const body = await readJsonBody(req)
        permissionReplies.push({ sessionId, requestId, body })
        res.statusCode = 204
        res.end()
        return
      }

      const sessionQuestionRejectMatch = /^\/api\/session\/([^/]+)\/question\/([^/]+)\/reject$/.exec(pathname)
      if (method === "POST" && sessionQuestionRejectMatch?.[1] && sessionQuestionRejectMatch[2]) {
        const sessionId = decodeURIComponent(sessionQuestionRejectMatch[1])
        const requestId = decodeURIComponent(sessionQuestionRejectMatch[2])
        questionRejections.push({ sessionId, requestId })
        res.statusCode = 204
        res.end()
        return
      }

      const globalQuestionRejectMatch = /^\/api\/question\/([^/]+)\/reject$/.exec(pathname)
      if (method === "POST" && globalQuestionRejectMatch?.[1]) {
        const requestId = decodeURIComponent(globalQuestionRejectMatch[1])
        questionRejections.push({ sessionId: null, requestId })
        res.statusCode = 204
        res.end()
        return
      }

      const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(pathname)
      if (method === "POST" && interruptMatch?.[1]) {
        const sessionId = decodeURIComponent(interruptMatch[1])
        interruptedSessions.push(sessionId)
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ interrupted: true }))
        return
      }

      const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(pathname)
      if (method === "GET" && msgMatch?.[1]) {
        const sessionId = decodeURIComponent(msgMatch[1])
        const pages = options.messagePagesBySession?.[sessionId] ?? options.messagePagesBySession?.["*"] ?? []
        const cursorParam = url.searchParams.get("cursor")
        let pageIndex = 0
        if (cursorParam) {
          const prevIdx = pages.findIndex(page => page.nextCursor === cursorParam)
          pageIndex = prevIdx !== -1 ? prevIdx + 1 : pages.length
        }
        const page = pages[pageIndex]
        res.setHeader("Content-Type", "application/json")
        res.end(
          JSON.stringify({
            data: page?.data ?? [],
            cursor: { previous: null, next: page?.nextCursor ?? null },
          })
        )
        return
      }

      if (method === "GET" && pathname === "/api/event") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        sseResponses.add(res)
        res.once("close", () => {
          sseResponses.delete(res)
        })
        res.write(`event: message\ndata: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`)
        while (sseWaiters.length > 0) {
          sseWaiters.shift()?.()
        }
        return
      }

      res.statusCode = 404
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ message: `Unexpected route ${method} ${pathname}` }))
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const { port } = server.address() as AddressInfo
  let closed = false

  const handle: FakeOpencodeV2ServerHandle = {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    mcpRegistrations,
    createdSessions,
    instructionPuts,
    modelSwitches,
    promptsSent,
    permissionReplies,
    questionRejections,
    interruptedSessions,
    getModelListAttempts: () => modelListAttempts,
    getSseClientCount: () => sseResponses.size,
    waitForSseClient: () => {
      if (sseResponses.size > 0) {
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        sseWaiters.push(resolve)
      })
    },
    emitSse,
    writeRawSse,
    endSse,
    setRouteError: (key, error) => {
      if (error === null) {
        routeErrors.delete(key)
      } else {
        routeErrors.set(key, error)
      }
    },
    close: async () => {
      if (closed) {
        return
      }
      closed = true
      endSse()
      await new Promise<void>((resolve, reject) => {
        server.close(err => {
          if (err) {
            reject(err)
            return
          }
          resolve()
        })
        server.closeIdleConnections()
        server.closeAllConnections()
      })
    },
  }

  handleRef = handle
  return handle
}
