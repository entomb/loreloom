import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import express from "express"
import type { Express, Request, Response } from "express"
import type { ApiErrorResponse, ServerMode } from "../shared/api-contracts.js"
import type { AgentRuntimeProvider, McpEndpointInfo } from "./agent/agent-runtime.js"
import { AgentService } from "./agent/agent-service.js"
import { ArticleDocumentService } from "./articles/article-document-service.js"
import { ArticleStore } from "./articles/article-store.js"
import { createApiErrorHandler } from "./http/error-handler.js"
import { HistoryService } from "./workspace/history-service.js"
import { HostGuard } from "./http/host-guard.js"
import type { Logger } from "./lib/logger.js"
import { defaultLogger } from "./lib/logger.js"
import { LoreloomMcpServer } from "./agent/mcp-server.js"
import { ModelCatalogService } from "./agent/model-catalog-service.js"
import { OpencodeSupervisor } from "./agent/providers/opencode/opencode-supervisor.js"
import { ProposalStore } from "./articles/proposal-store.js"
import { createAgentRoutes } from "./http/routes/agent-routes.js"
import { createArticleRoutes } from "./http/routes/article-routes.js"
import { createSettingsSkillsRoutes } from "./http/routes/settings-skills-routes.js"
import { createSystemRoutes } from "./http/routes/system-routes.js"
import { createWorkspaceRoutes } from "./http/routes/workspace-routes.js"
import { SettingsService } from "./studio/settings-service.js"
import { SkillsService } from "./studio/skills-service.js"
import { SseHub } from "./http/sse-hub.js"
import { UiStateService } from "./studio/ui-state-service.js"
import { readPackageVersion, UpdateService } from "./studio/update-service.js"
import { WorkspaceService } from "./workspace/workspace-service.js"

const APP_VERSION = readPackageVersion()
const LOOPBACK_HOST = "127.0.0.1"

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
  agentProvider?: AgentRuntimeProvider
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

function resolveDefaultClientDistDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  // Built output lives in dist/server/app.js (client in ../client); dev source lives in src/server/app.ts.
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
  const settingsService = options.settingsService ?? new SettingsService({ sseHub })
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

  const agentProvider = options.agentProvider ?? options.opencodeSupervisor ?? new OpencodeSupervisor()

  const agentService =
    options.agentService ??
    new AgentService({
      workspaceService,
      articleStore,
      proposalStore,
      settingsService,
      skillsService,
      modelCatalogService,
      provider: agentProvider,
      logger: logger.child("agent"),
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

  app.use("/api", createApiErrorHandler(logger))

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
