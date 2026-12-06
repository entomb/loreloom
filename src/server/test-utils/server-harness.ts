import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import type { SseEventMap, SseEventName } from "../../shared/api-contracts.js"
import { ArticleDocumentService } from "../articles/article-document-service.js"
import { ArticleStore } from "../articles/article-store.js"
import type { HistoryServiceOptions } from "../workspace/history-service.js"
import { HistoryService } from "../workspace/history-service.js"
import { LORELOOM_CLIENT_HEADER, LORELOOM_CLIENT_HEADER_VALUE } from "../http/host-guard.js"
import type { CreateAppOptions, LoreloomAppInstance } from "../app.js"
import { createApp } from "../app.js"
import { LoreloomMcpServer } from "../agent/mcp-server.js"
import { ProposalStore } from "../articles/proposal-store.js"
import { SettingsService } from "../studio/settings-service.js"
import type { SseHubOptions } from "../http/sse-hub.js"
import { SseHub } from "../http/sse-hub.js"
import { WorkspaceService } from "../workspace/workspace-service.js"

/** Discriminated record of any SSE frame broadcast through `createRecordingSseHub()`. */
export type RecordedSseEvent = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]

/** Return shape of `createRecordingSseHub()`. */
export interface RecordingSseHub {
  sseHub: SseHub
  events: RecordedSseEvent[]
  clearEvents: () => void
}

/** LIFO async teardown stack for registering per-test resources cleaned up in `afterEach`. */
export interface CleanupStack {
  add: (fn: () => Promise<void> | void) => void
  run: () => Promise<void>
}

/** Options for `createTempWorkspaceHarness()`. */
export interface TempWorkspaceHarnessOptions {
  /** Directory prefix passed to `fs.mkdtemp`. */
  prefix?: string
  /** Whether to call `workspaceService.openWorkspace(workspaceDir)` immediately (defaults to true). */
  openWorkspace?: boolean
  /** Whether to initialize `.loreloom/workspace.json` inside `workspaceDir` (defaults to true when `openWorkspace !== false`). */
  initializeWorkspace?: boolean
  /** Relative workspace files written before opening the workspace. */
  files?: Record<string, string>
  watchDebounceMs?: number
  watchAwaitWriteFinishMs?: number
  maxFileBytes?: number
  maxTreeDepth?: number
  maxTreeNodes?: number
  historyOptions?: Partial<Omit<HistoryServiceOptions, "workspaceService" | "sseHub">>
  mcpAuthToken?: string
}

/** Isolated temp workspace paired with core Loreloom services and idempotent cleanup. */
export interface TempWorkspaceHarness {
  tempRoot: string
  workspaceDir: string
  recentsPath: string
  globalSettingsPath: string
  historyOwnersPath: string
  sseHub: SseHub
  events: RecordedSseEvent[]
  clearEvents: () => void
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
  settingsService: SettingsService
  articleDocumentService: ArticleDocumentService
  mcpServer: LoreloomMcpServer
  cleanup: () => Promise<void>
}

/** Loopback Express test server handle with `X-Loreloom-Client` fetch helper and leak-free `close()`. */
export interface TestHttpServerHandle {
  instance: LoreloomAppInstance
  server: http.Server
  port: number
  baseUrl: string
  mcpToken: string
  fetchApi: (reqPath: string, init?: RequestInit) => Promise<Response>
  close: () => Promise<void>
}

/** Standard client header object required by `HostGuard` for browser-reachable `/api/*` routes. */
export const TEST_CLIENT_HEADERS: Readonly<Record<string, string>> = {
  [LORELOOM_CLIENT_HEADER]: LORELOOM_CLIENT_HEADER_VALUE,
}

/** Creates a LIFO cleanup stack that drains every registered teardown callback even if one throws. */
export function createCleanupStack(): CleanupStack {
  const callbacks: Array<() => Promise<void> | void> = []
  return {
    add: fn => {
      callbacks.push(fn)
    },
    run: async () => {
      let firstError: unknown = null
      while (callbacks.length > 0) {
        const fn = callbacks.pop()
        if (!fn) {
          continue
        }
        try {
          await fn()
        } catch (error) {
          firstError ??= error
        }
      }
      if (firstError !== null) {
        throw firstError
      }
    },
  }
}

/** Creates an `SseHub` (defaulting `heartbeatIntervalMs: 0`) that records every broadcast event. */
export function createRecordingSseHub(options: SseHubOptions = {}): RecordingSseHub {
  const sseHub = new SseHub({ heartbeatIntervalMs: 0, ...options })
  const events: RecordedSseEvent[] = []
  const originalBroadcast = sseHub.broadcast.bind(sseHub)

  sseHub.broadcast = (<K extends SseEventName>(event: K, data: SseEventMap[K]) => {
    events.push({ event, data } as RecordedSseEvent)
    originalBroadcast(event, data)
  }) as SseHub["broadcast"]

  return {
    sseHub,
    events,
    clearEvents: () => {
      events.length = 0
    },
  }
}

/**
 * Creates an isolated temporary workspace directory with pre-seeded files and wired Loreloom
 * domain services, returning an idempotent `cleanup()` closing every handle in reverse order.
 */
export async function createTempWorkspaceHarness(
  options: TempWorkspaceHarnessOptions = {}
): Promise<TempWorkspaceHarness> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), options.prefix ?? "loreloom-test-"))
  const workspaceDir = path.join(tempRoot, "workspace")
  const recentsPath = path.join(tempRoot, "recents.json")
  const globalSettingsPath = path.join(tempRoot, "config", "settings.json")
  const historyOwnersPath = path.join(tempRoot, "config", "history-owners.json")

  await fs.mkdir(workspaceDir, { recursive: true })

  if (options.files) {
    for (const [relativePath, content] of Object.entries(options.files)) {
      const fullPath = path.join(workspaceDir, relativePath)
      await fs.mkdir(path.dirname(fullPath), { recursive: true })
      await fs.writeFile(fullPath, content, "utf8")
    }
  }

  const { sseHub, events, clearEvents } = createRecordingSseHub()
  const workspaceService = new WorkspaceService({
    sseHub,
    recentsPath,
    watchDebounceMs: options.watchDebounceMs ?? 25,
    watchAwaitWriteFinishMs: options.watchAwaitWriteFinishMs ?? 0,
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.maxTreeDepth !== undefined ? { maxTreeDepth: options.maxTreeDepth } : {}),
    ...(options.maxTreeNodes !== undefined ? { maxTreeNodes: options.maxTreeNodes } : {}),
  })

  if (options.openWorkspace !== false) {
    await workspaceService.openWorkspace(workspaceDir)
    if (options.initializeWorkspace !== false) {
      await workspaceService.initializeWorkspace()
    }
  } else if (options.initializeWorkspace === true) {
    await fs.mkdir(path.join(workspaceDir, ".loreloom"), { recursive: true })
    const now = new Date().toISOString()
    await fs.writeFile(
      path.join(workspaceDir, ".loreloom", "workspace.json"),
      `${JSON.stringify({ version: 1, createdAt: now, updatedAt: now, articles: {} }, null, 2)}\n`,
      "utf8"
    )
  }

  const articleStore = new ArticleStore({ workspaceService, sseHub })
  const historyService = new HistoryService({
    workspaceService,
    sseHub,
    historyOwnersPath,
    ...options.historyOptions,
  })
  const proposalStore = new ProposalStore({ workspaceService, sseHub })
  const settingsService = new SettingsService({
    sseHub,
    globalSettingsPath,
  })
  const articleDocumentService = new ArticleDocumentService({
    workspaceService,
    articleStore,
    proposalStore,
    historyService,
    settingsService,
    sseHub,
  })
  const mcpServer = new LoreloomMcpServer({
    workspaceService,
    articleDocumentService,
    sseHub,
    ...(options.mcpAuthToken ? { authToken: options.mcpAuthToken } : {}),
  })

  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) {
      return
    }
    cleaned = true
    await mcpServer.close()
    proposalStore.dispose()
    historyService.dispose()
    articleStore.dispose()
    await workspaceService.close()
    sseHub.closeAll()
    // Retry transient Windows file-handle locks left briefly by git or chokidar teardown.
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }

  return {
    tempRoot,
    workspaceDir,
    recentsPath,
    globalSettingsPath,
    historyOwnersPath,
    sseHub,
    events,
    clearEvents,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    settingsService,
    articleDocumentService,
    mcpServer,
    cleanup,
  }
}

/**
 * Boots `createApp()` on an ephemeral `127.0.0.1:0` socket, pins `setBoundPort(port)`,
 * exposes `fetchApi()` with `X-Loreloom-Client: 1`, and tears down all services and sockets on `close()`.
 */
export async function startTestHttpServer(options: CreateAppOptions = {}): Promise<TestHttpServerHandle> {
  const instance = createApp({
    mode: "production",
    heartbeatIntervalMs: 0,
    ...options,
  })
  const server = http.createServer(instance.app)

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  const port = address.port
  instance.setBoundPort(port)
  const baseUrl = `http://127.0.0.1:${port}`

  const fetchApi = (reqPath: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers)
    if (!headers.has(LORELOOM_CLIENT_HEADER)) {
      headers.set(LORELOOM_CLIENT_HEADER, LORELOOM_CLIENT_HEADER_VALUE)
    }
    if (typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json")
    }
    const normalizedPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`
    return fetch(`${baseUrl}${normalizedPath}`, {
      ...init,
      headers,
    })
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    await instance.agentService.close()
    await instance.mcpServer.close()
    instance.proposalStore.dispose()
    instance.historyService.dispose()
    instance.articleStore.dispose()
    await instance.workspaceService.close()
    instance.sseHub.closeAll()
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
  }

  return {
    instance,
    server,
    port,
    baseUrl,
    mcpToken: instance.mcpServer.getAuthToken(),
    fetchApi,
    close,
  }
}

/** Sends a raw HTTP/1.1 request over `node:http` for tests exercising low-level headers (e.g., `Host`, `Origin`). */
export function sendRawLoopbackRequest(options: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          })
        })
      }
    )

    req.on("error", reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}
