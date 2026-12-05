import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import express from "express"
import type { Express, Request, Response } from "express"
import type { ServerMode } from "../shared/api-contracts.js"
import type { AgentService } from "./agent/agent-service.js"
import type { CreateAppOptions } from "./app.js"
import { createApp } from "./app.js"
import type { ArticleDocumentService } from "./articles/article-document-service.js"
import type { ArticleStore } from "./articles/article-store.js"
import type { HistoryService } from "./workspace/history-service.js"
import { defaultLogger } from "./lib/logger.js"
import type { LoreloomMcpServer } from "./agent/mcp-server.js"
import type { ModelCatalogService } from "./agent/model-catalog-service.js"
import type { ProposalStore } from "./articles/proposal-store.js"
import type { SettingsService } from "./studio/settings-service.js"
import type { SkillsService } from "./studio/skills-service.js"
import type { SseHub } from "./http/sse-hub.js"
import type { UiStateService } from "./studio/ui-state-service.js"
import type { UpdateService } from "./studio/update-service.js"
import type { WorkspaceService } from "./workspace/workspace-service.js"

const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_PORT = 3141
const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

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
  const cliLogger = defaultLogger.child("server")
  const cliOptions = parseServerCliArgs(process.argv.slice(2))
  const running = await startServer(cliOptions)
  const urlHost = running.host.includes(":") ? `[${running.host}]` : running.host
  const url = `http://${urlHost}:${running.port}`
  cliLogger.info(`Loreloom (${running.mode}) listening at ${url}`)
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
        cliLogger.error("Failed to shut down cleanly", {
          error: error instanceof Error ? error.message : String(error),
        })
        process.exit(1)
      })
  }

  process.on("SIGINT", handleShutdown)
  process.on("SIGTERM", handleShutdown)
  if (cliOptions.exitOnStdinEof) {
    attachStdinEofShutdown(process.stdin, handleShutdown)
  }
}
