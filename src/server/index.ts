import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import express from "express"
import type { Express, NextFunction, Request, Response } from "express"
import { ZodError } from "zod"
import type { ApiErrorResponse, FileConflictResponse, ServerMode } from "../shared/api-contracts.js"
import type { McpEndpointInfo } from "./agent-runtime.js"
import { AgentService } from "./agent-service.js"
import { ArticleDocumentService } from "./article-document-service.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "./history-service.js"
import { HostGuard } from "./host-guard.js"
import { AppError, FileConflictError } from "./lib/app-error.js"
import type { Logger } from "./lib/logger.js"
import { defaultLogger } from "./lib/logger.js"
import { LoreloomMcpServer } from "./loreloom-mcp-server.js"
import { ModelCatalogService } from "./model-catalog-service.js"
import { OpencodeSupervisor } from "./opencode-supervisor.js"
import { ProposalStore } from "./proposal-store.js"
import { createAgentRoutes } from "./routes/agent-routes.js"
import { createArticleRoutes } from "./routes/article-routes.js"
import { createSettingsSkillsRoutes } from "./routes/settings-skills-routes.js"
import { createSystemRoutes } from "./routes/system-routes.js"
import { createWorkspaceRoutes } from "./routes/workspace-routes.js"
import { SettingsService } from "./settings-service.js"
import { SkillsService } from "./skills-service.js"
import { SseHub } from "./sse-hub.js"
import { UiStateService } from "./ui-state-service.js"
import { readPackageVersion, UpdateService } from "./update-service.js"
import { WorkspaceService } from "./workspace-service.js"

const APP_VERSION = readPackageVersion()
const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_PORT = 3141

export interface CreateAppOptions {
  mode?: ServerMode
  clientDistDir?: string
  heartbeatIntervalMs?: number
  hostGuard?: HostGuard
  logger?: Logger
  sseHub?: SseHub
  workspaceService?: WorkspaceService
  articleStore?: ArticleStore
  historyService?: HistoryService
  proposalStore?: ProposalStore
  articleDocumentService?: ArticleDocumentService
  settingsService?: SettingsService
  skillsService?: SkillsService
  updateService?: UpdateService
  uiStateService?: UiStateService
  modelCatalogService?: ModelCatalogService
  opencodeSupervisor?: OpencodeSupervisor
  mcpServer?: LoreloomMcpServer
  agentService?: AgentService
  getMcpEndpoint?: () => McpEndpointInfo | null
}

export interface LoreloomAppInstance {
  app: Express
  sseHub: SseHub
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
  articleDocumentService: ArticleDocumentService
  settingsService: SettingsService
  skillsService: SkillsService
  updateService: UpdateService
  uiStateService: UiStateService
  modelCatalogService: ModelCatalogService
  mcpServer: LoreloomMcpServer
  agentService: AgentService
  setBoundPort: (port: number) => void
  mode: ServerMode
  clientDistDir: string
}

export interface RunningServer {
  server: http.Server
  app: Express
  sseHub: SseHub
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
  articleDocumentService: ArticleDocumentService
  settingsService: SettingsService
  skillsService: SkillsService
  updateService: UpdateService
  uiStateService: UiStateService
  modelCatalogService: ModelCatalogService
  mcpServer: LoreloomMcpServer
  agentService: AgentService
  host: string
  port: number
  mode: ServerMode
  close: () => Promise<void>
}

export interface ServerCliOptions {
  port?: number
  host?: string
  mode?: ServerMode
  exitOnStdinEof?: boolean
}

const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function parsePortValue(rawPort: string, sourceLabel: string): number {
  const parsed = Number(rawPort)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid ${sourceLabel}: ${rawPort}`)
  }
  return parsed
}

function validateBindHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase()
  if (!ALLOWED_BIND_HOSTS.has(trimmed)) {
    throw new Error(`Refusing to bind non-loopback host "${rawHost}". Allowed hosts: 127.0.0.1, localhost, ::1.`)
  }
  return trimmed
}

/** Parses `--port`, `--host`, and `--mode` CLI flags passed to the standalone server entry point. */
export function parseServerCliArgs(argv: readonly string[]): ServerCliOptions {
  const parsed: ServerCliOptions = {}

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) {
      continue
    }

    if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg === "--port" ? argv[++i] : arg.slice("--port=".length)
      if (!value) {
        throw new Error("Missing value for --port flag")
      }
      parsed.port = parsePortValue(value, "--port flag")
      continue
    }

    if (arg === "--host" || arg.startsWith("--host=")) {
      const value = arg === "--host" ? argv[++i] : arg.slice("--host=".length)
      if (!value) {
        throw new Error("Missing value for --host flag")
      }
      parsed.host = validateBindHost(value)
      continue
    }

    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const value = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length)
      if (value !== "production" && value !== "development") {
        throw new Error(`Invalid --mode flag: ${value ?? "(missing)"}. Expected "production" or "development".`)
      }
      parsed.mode = value
      continue
    }

    if (arg === "--exit-on-stdin-eof" || arg === "--shutdown-on-stdin-eof") {
      parsed.exitOnStdinEof = true
    }
  }

  return parsed
}

/**
 * Attaches an EOF listener to `stdin` so parent supervisors (such as Electron on Windows WSL)
 * can trigger clean server shutdown by closing the child stdin pipe.
 */
export function attachStdinEofShutdown(stdin: NodeJS.ReadableStream, onShutdown: () => void): () => void {
  let triggered = false
  const trigger = (): void => {
    if (triggered) {
      return
    }
    triggered = true
    onShutdown()
  }

  stdin.once("end", trigger)
  stdin.once("close", trigger)
  // Resume paused stdin so Node actually detects EOF when the parent closes the write end.
  stdin.resume()

  return () => {
    stdin.off("end", trigger)
    stdin.off("close", trigger)
  }
}

function resolveDefaultClientDistDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  // Built output lives in dist/server/index.js (client in ../client); dev source lives in src/server/index.ts.
  const builtSibling = path.resolve(currentDir, "../client")
  if (fs.existsSync(path.join(builtSibling, "index.html"))) {
    return builtSibling
  }
  return path.resolve(currentDir, "../../dist/client")
}

function resolveMode(explicit?: ServerMode): ServerMode {
  if (explicit) {
    return explicit
  }
  return process.env.NODE_ENV === "production" ? "production" : "development"
}

function formatZodValidationMessage(error: ZodError): string {
  const firstIssue = error.issues[0]
  if (!firstIssue) {
    return "Invalid request payload"
  }
  const pathPrefix = firstIssue.path.length > 0 ? `${firstIssue.path.join(".")}: ` : ""
  return `Invalid request (${pathPrefix}${firstIssue.message})`
}

function getHttpErrorMetadata(error: unknown): { status: number | null; type: string | null } {
  if (typeof error !== "object" || error === null) {
    return { status: null, type: null }
  }
  const record = error as { status?: unknown; statusCode?: unknown; type?: unknown }
  const status =
    typeof record.status === "number" ? record.status : typeof record.statusCode === "number" ? record.statusCode : null
  const type = typeof record.type === "string" ? record.type : null
  return { status, type }
}

/**
 * Builds the core Express application with loopback Host/Origin protection,
 * validated modular route handlers, and SSE event streaming.
 */
export function createApp(options: CreateAppOptions = {}): LoreloomAppInstance {
  const mode = resolveMode(options.mode)
  const clientDistDir = options.clientDistDir ?? resolveDefaultClientDistDir()
  const logger = options.logger ?? defaultLogger.child("http")

  let boundPort: number | null = null
  const hostGuard = options.hostGuard ?? new HostGuard({ getBoundPort: () => boundPort })
  const sseHub = options.sseHub ?? new SseHub({ heartbeatIntervalMs: options.heartbeatIntervalMs })
  const workspaceService = options.workspaceService ?? new WorkspaceService({ sseHub })
  const articleStore = options.articleStore ?? new ArticleStore({ workspaceService, sseHub })
  const historyService = options.historyService ?? new HistoryService({ workspaceService, sseHub })
  const proposalStore =
    options.proposalStore ??
    new ProposalStore({
      workspaceService,
      sseHub,
    })
  const settingsService = options.settingsService ?? new SettingsService({ workspaceService, sseHub })
  const articleDocumentService =
    options.articleDocumentService ??
    new ArticleDocumentService({
      workspaceService,
      articleStore,
      proposalStore,
      historyService,
      settingsService,
      sseHub,
    })
  const skillsService =
    options.skillsService ??
    new SkillsService({
      workspaceService,
      settingsService,
      sseHub,
    })
  const updateService = options.updateService ?? new UpdateService({ currentVersion: APP_VERSION })
  const uiStateService = options.uiStateService ?? new UiStateService()
  const modelCatalogService = options.modelCatalogService ?? new ModelCatalogService()
  const mcpServer =
    options.mcpServer ??
    new LoreloomMcpServer({
      workspaceService,
      articleDocumentService,
      skillsService,
      sseHub,
    })

  const resolveMcpEndpoint =
    options.getMcpEndpoint ??
    ((): McpEndpointInfo | null => {
      if (boundPort === null) {
        return null
      }
      return {
        url: `http://${LOOPBACK_HOST}:${boundPort}/api/mcp`,
        token: mcpServer.getAuthToken(),
      }
    })

  const opencodeSupervisor = options.opencodeSupervisor ?? new OpencodeSupervisor()

  const agentService =
    options.agentService ??
    new AgentService({
      workspaceService,
      articleStore,
      proposalStore,
      settingsService,
      skillsService,
      modelCatalogService,
      supervisor: opencodeSupervisor,
      sseHub,
      getMcpEndpoint: resolveMcpEndpoint,
    })

  const startedAtMs = Date.now()

  const app = express()
  app.disable("x-powered-by")
  // Keep HostGuard active as the very first middleware on every route.
  app.use(hostGuard.createMiddleware())
  app.use(express.json({ limit: "2mb" }))

  app.use(
    createSystemRoutes({
      mode,
      startedAtMs,
      sseHub,
      settingsService,
      updateService,
      uiStateService,
    })
  )
  app.use(
    createWorkspaceRoutes({
      workspaceService,
      articleDocumentService,
      agentService,
    })
  )
  app.use(
    createArticleRoutes({
      articleDocumentService,
    })
  )
  app.use(
    createSettingsSkillsRoutes({
      settingsService,
      skillsService,
    })
  )
  app.use(
    createAgentRoutes({
      agentService,
      mcpServer,
    })
  )

  // Any unmatched /api path must return JSON 404 rather than falling through to SPA HTML.
  app.use("/api", (_req: Request, res: Response<ApiErrorResponse>) => {
    res.status(404).json({ error: "API route not found", code: "NOT_FOUND" })
  })

  // Express requires 4-parameter signatures to recognize error-handling middleware.
  app.use(
    "/api",
    // oxlint-disable-next-line eslint/max-params
    (error: unknown, req: Request, res: Response<ApiErrorResponse | FileConflictResponse>, _next: NextFunction) => {
      if (error instanceof FileConflictError) {
        res.status(409).json({
          error: error.message,
          code: "FILE_CONFLICT",
          latestFile: error.latestFile,
        })
        return
      }
      if (error instanceof ZodError) {
        res.status(400).json({
          error: formatZodValidationMessage(error),
          code: "VALIDATION_ERROR",
        })
        return
      }
      if (error instanceof AppError) {
        const code = error.code && error.code !== "FILE_CONFLICT" ? error.code : undefined
        res.status(error.statusCode).json({
          error: error.message,
          ...(code ? { code } : {}),
        })
        return
      }

      const httpMeta = getHttpErrorMetadata(error)
      if (httpMeta.status === 413 || httpMeta.type === "entity.too.large") {
        res.status(413).json({
          error: "Request payload exceeds the 2 MB limit.",
          code: "PAYLOAD_TOO_LARGE",
        })
        return
      }
      if (httpMeta.status === 400 || httpMeta.type === "entity.parse.failed") {
        res.status(400).json({
          error: "Invalid request payload",
          code: "VALIDATION_ERROR",
        })
        return
      }

      logger.error("Unhandled API error", {
        method: req.method,
        path: req.path,
        error:
          error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
      })
      res.status(500).json({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      })
    }
  )

  const setBoundPort = (port: number): void => {
    boundPort = port
  }

  return {
    app,
    sseHub,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    articleDocumentService,
    settingsService,
    skillsService,
    updateService,
    uiStateService,
    modelCatalogService,
    mcpServer,
    agentService,
    setBoundPort,
    mode,
    clientDistDir,
  }
}

/**
 * Attaches either Vite dev middleware (development) or static dist/client serving (production)
 * and listens strictly on a loopback host (defaulting to 127.0.0.1).
 */
export async function startServer(
  options: CreateAppOptions & { port?: number; host?: string } = {}
): Promise<RunningServer> {
  const instance = createApp(options)
  const {
    app,
    sseHub,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    articleDocumentService,
    settingsService,
    skillsService,
    updateService,
    uiStateService,
    modelCatalogService,
    mcpServer,
    agentService,
    setBoundPort,
    mode,
    clientDistDir,
  } = instance
  const requestedHost = options.host ? validateBindHost(options.host) : LOOPBACK_HOST
  const requestedPort = options.port ?? parsePortEnv(process.env.PORT)

  let closeVite: (() => Promise<void>) | null = null

  if (mode === "development") {
    const { createServer: createViteServer } = await import("vite")
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
    const viteServer = await createViteServer({
      configFile: path.join(repoRoot, "vite.config.ts"),
      root: path.join(repoRoot, "src/client"),
      server: { middlewareMode: true },
      appType: "spa",
    })
    app.use(viteServer.middlewares)
    closeVite = () => viteServer.close()
  } else {
    mountProductionClient(app, clientDistDir)
  }

  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(requestedPort, requestedHost, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const boundPort = typeof address === "object" && address ? address.port : requestedPort
  setBoundPort(boundPort)

  const close = async (): Promise<void> => {
    await agentService.close()
    await mcpServer.close()
    proposalStore.dispose()
    historyService.dispose()
    articleStore.dispose()
    await workspaceService.close()
    sseHub.closeAll()
    if (closeVite) {
      await closeVite()
    }
    await new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (error) {
          reject(error)
          return
        }
        resolve()
      })
      // Tear down idle keep-alive sockets immediately so shutdown completes inside Electron's grace window.
      server.closeIdleConnections()
      server.closeAllConnections()
    })
  }

  return {
    server,
    app,
    sseHub,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    articleDocumentService,
    settingsService,
    skillsService,
    updateService,
    uiStateService,
    modelCatalogService,
    mcpServer,
    agentService,
    host: requestedHost,
    port: boundPort,
    mode,
    close,
  }
}

function mountProductionClient(app: Express, clientDistDir: string): void {
  const indexHtmlPath = path.join(clientDistDir, "index.html")
  app.use(express.static(clientDistDir, { index: false }))

  app.use((req: Request, res: Response, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) {
      next()
      return
    }

    if (!fs.existsSync(indexHtmlPath)) {
      res.status(503).json({
        error: "Client bundle not found. Run `npm run build` before starting in production mode.",
      })
      return
    }

    /*
     * Pass `root` so Express's dotfile guard only inspects paths inside dist/client,
     * not hidden parent folders such as `.local/worktrees/...`.
     */
    res.sendFile("index.html", { root: clientDistDir })
  })
}

function parsePortEnv(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.trim() === "") {
    return DEFAULT_PORT
  }
  return parsePortValue(rawPort, "PORT environment variable")
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1]
  if (!entryArg) {
    return false
  }
  return path.resolve(entryArg) === fileURLToPath(import.meta.url)
}

if (isExecutedDirectly()) {
  const cliOptions = parseServerCliArgs(process.argv.slice(2))
  const running = await startServer(cliOptions)
  const urlHost = running.host.includes(":") ? `[${running.host}]` : running.host
  const url = `http://${urlHost}:${running.port}`
  console.info(`Loreloom (${running.mode}) listening at ${url}`)
  // Machine-parseable readiness line consumed by the Electron WSL backend supervisor.
  process.stdout.write(`LORELOOM_READY ${JSON.stringify({ url, port: running.port, mode: running.mode })}\n`)

  let shuttingDown = false
  const handleShutdown = (): void => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    void running
      .close()
      .then(() => {
        process.exit(0)
      })
      .catch(error => {
        console.error("Failed to shut down cleanly:", error)
        process.exit(1)
      })
  }

  process.on("SIGINT", handleShutdown)
  process.on("SIGTERM", handleShutdown)
  if (cliOptions.exitOnStdinEof) {
    attachStdinEofShutdown(process.stdin, handleShutdown)
  }
}
