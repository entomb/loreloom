import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import express from "express"
import type { Express, Request, Response } from "express"
import type { ApiErrorResponse, HealthResponse, ServerMode } from "../shared/api-contracts.js"
import { HostGuard } from "./host-guard.js"
import { SseHub } from "./sse-hub.js"

const APP_VERSION = "0.1.0"
const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_PORT = 3141

export interface CreateAppOptions {
  mode?: ServerMode
  clientDistDir?: string
  heartbeatIntervalMs?: number
  hostGuard?: HostGuard
  sseHub?: SseHub
}

export interface LoreloomAppInstance {
  app: Express
  sseHub: SseHub
  mode: ServerMode
  clientDistDir: string
}

export interface RunningServer {
  server: http.Server
  app: Express
  sseHub: SseHub
  host: string
  port: number
  close: () => Promise<void>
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

/**
 * Builds the core Express application with loopback Host/Origin protection,
 * health diagnostics, and SSE event streaming.
 */
export function createApp(options: CreateAppOptions = {}): LoreloomAppInstance {
  const mode = resolveMode(options.mode)
  const clientDistDir = options.clientDistDir ?? resolveDefaultClientDistDir()
  const hostGuard = options.hostGuard ?? new HostGuard()
  const sseHub = options.sseHub ?? new SseHub({ heartbeatIntervalMs: options.heartbeatIntervalMs })
  const startedAtMs = Date.now()

  const app = express()
  app.disable("x-powered-by")
  app.use(hostGuard.createMiddleware())
  app.use(express.json({ limit: "2mb" }))

  app.get("/api/health", (_req: Request, res: Response<HealthResponse>) => {
    res.status(200).json({
      status: "ok",
      app: "loreloom",
      version: APP_VERSION,
      mode,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      timestamp: new Date().toISOString(),
    })
  })

  app.get("/api/events", (req: Request, res: Response) => {
    sseHub.handleConnection(req, res)
  })

  // Any unmatched /api path must return JSON 404 rather than falling through to SPA HTML.
  app.use("/api", (_req: Request, res: Response<ApiErrorResponse>) => {
    res.status(404).json({ error: "API route not found" })
  })

  return { app, sseHub, mode, clientDistDir }
}

/**
 * Attaches either Vite dev middleware (development) or static dist/client serving (production)
 * and listens strictly on 127.0.0.1.
 */
export async function startServer(options: CreateAppOptions & { port?: number } = {}): Promise<RunningServer> {
  const instance = createApp(options)
  const { app, sseHub, mode, clientDistDir } = instance
  const requestedPort = options.port ?? parsePortEnv(process.env.PORT)

  let closeVite: (() => Promise<void>) | null = null

  if (mode === "development") {
    const { createServer: createViteServer } = await import("vite")
    const viteServer = await createViteServer({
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
    server.listen(requestedPort, LOOPBACK_HOST, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const boundPort = typeof address === "object" && address ? address.port : requestedPort

  const close = async (): Promise<void> => {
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
    })
  }

  return {
    server,
    app,
    sseHub,
    host: LOOPBACK_HOST,
    port: boundPort,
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
  const parsed = Number(rawPort)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT environment variable: ${rawPort}`)
  }
  return parsed
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1]
  if (!entryArg) {
    return false
  }
  return path.resolve(entryArg) === fileURLToPath(import.meta.url)
}

if (isExecutedDirectly()) {
  const running = await startServer()
  console.info(
    `Loreloom (${process.env.NODE_ENV === "production" ? "production" : "development"}) listening at http://${running.host}:${running.port}`
  )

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
}
