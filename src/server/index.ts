import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import express from "express"
import type { Express, NextFunction, Request, Response } from "express"
import type {
  AcceptProposalResponse,
  AgentChatResponse,
  AgentStatusResponse,
  ApiErrorResponse,
  ArticleSidecarResponse,
  CancelChatRequest,
  CancelChatResponse,
  CreateFileRequest,
  CreateFolderRequest,
  CreateFolderResponse,
  DeleteEntryResponse,
  DirectoryBrowseResponse,
  FileConflictResponse,
  HealthResponse,
  HistoryCheckpointRequest,
  HistoryCheckpointResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryListResponse,
  HistoryRestoreRequest,
  HistoryRestoreResponse,
  InstallSkillRequest,
  InstallSkillResponse,
  MoveEntryRequest,
  MoveEntryResponse,
  OpenWorkspaceRequest,
  ProposalListResponse,
  ReconcileArticleRequest,
  RejectProposalResponse,
  RemoveSkillResponse,
  ReorderDraftRequest,
  ReorderDraftResponse,
  ResetChatRequest,
  ResetChatResponse,
  ResetSettingsRequest,
  SendChatRequest,
  SendChatResponse,
  ServerMode,
  SettingsResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
  UpdateArticleBlueprintRequest,
  UpdateArticleContextRequest,
  UpdateCheckResponse,
  UpdateSettingsRequest,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
  WriteFileRequest,
} from "../shared/api-contracts.js"
import type { BlueprintNode, EditProposal } from "../shared/domain-types.js"
import type { McpEndpointInfo } from "./agent-service.js"
import { AgentService } from "./agent-service.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "./history-service.js"
import { HostGuard } from "./host-guard.js"
import { LoreloomMcpServer } from "./loreloom-mcp-server.js"
import { ModelCatalogService } from "./model-catalog-service.js"
import { ProposalStore } from "./proposal-store.js"
import { SettingsService } from "./settings-service.js"
import { SkillsService } from "./skills-service.js"
import { SseHub } from "./sse-hub.js"
import { readPackageVersion, UpdateService } from "./update-service.js"
import { FileConflictError, WorkspaceError, WorkspaceService } from "./workspace-service.js"

const APP_VERSION = readPackageVersion()
const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_PORT = 3141
const MAX_CHAT_TURN_SKILL_IDS = 20

export interface CreateAppOptions {
  mode?: ServerMode
  clientDistDir?: string
  heartbeatIntervalMs?: number
  hostGuard?: HostGuard
  sseHub?: SseHub
  workspaceService?: WorkspaceService
  articleStore?: ArticleStore
  historyService?: HistoryService
  proposalStore?: ProposalStore
  settingsService?: SettingsService
  skillsService?: SkillsService
  updateService?: UpdateService
  modelCatalogService?: ModelCatalogService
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
  settingsService: SettingsService
  skillsService: SkillsService
  updateService: UpdateService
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
  settingsService: SettingsService
  skillsService: SkillsService
  updateService: UpdateService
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
}

const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function resolveRuntimeInfo(env: NodeJS.ProcessEnv = process.env): {
  platform: string
  isWsl: boolean
  wslDistro: string | null
} {
  const rawDistro = env.WSL_DISTRO_NAME?.trim() || null
  const isWsl = Boolean(rawDistro || env.WSL_INTEROP?.trim())
  return {
    platform: process.platform,
    isWsl,
    wslDistro: rawDistro,
  }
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
    }
  }

  return parsed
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

function readQueryString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  return undefined
}

function parseOptionalTurnSkillIds(raw: unknown): string[] | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!Array.isArray(raw)) {
    throw new WorkspaceError("Invalid skillIds: expected an array.", 400)
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      throw new WorkspaceError("Invalid skillIds[]: expected a non-empty string.", 400)
    }
    const trimmed = item.trim()
    if (!trimmed) {
      throw new WorkspaceError("Invalid skillIds[]: expected a non-empty string.", 400)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      deduped.push(trimmed)
      if (deduped.length >= MAX_CHAT_TURN_SKILL_IDS) {
        break
      }
    }
  }
  return deduped
}

function asyncRoute<ResBody>(
  handler: (req: Request, res: Response<ResBody>) => Promise<void>
): (req: Request, res: Response<ResBody>, next: NextFunction) => void {
  return (req, res, next) => {
    void handler(req, res).catch(next)
  }
}

/**
 * Builds the core Express application with loopback Host/Origin protection,
 * health diagnostics, workspace filesystem routes, and SSE event streaming.
 */
export function createApp(options: CreateAppOptions = {}): LoreloomAppInstance {
  const mode = resolveMode(options.mode)
  const clientDistDir = options.clientDistDir ?? resolveDefaultClientDistDir()
  const hostGuard = options.hostGuard ?? new HostGuard()
  const sseHub = options.sseHub ?? new SseHub({ heartbeatIntervalMs: options.heartbeatIntervalMs })
  const workspaceService = options.workspaceService ?? new WorkspaceService({ sseHub })
  const articleStore = options.articleStore ?? new ArticleStore({ workspaceService, sseHub })
  const historyService = options.historyService ?? new HistoryService({ workspaceService, articleStore, sseHub })
  const proposalStore =
    options.proposalStore ??
    new ProposalStore({
      workspaceService,
      articleStore,
      historyService,
      sseHub,
    })
  const settingsService = options.settingsService ?? new SettingsService({ workspaceService, sseHub })
  const skillsService =
    options.skillsService ??
    new SkillsService({
      workspaceService,
      settingsService,
      sseHub,
    })
  const updateService = options.updateService ?? new UpdateService({ currentVersion: APP_VERSION })
  const modelCatalogService = options.modelCatalogService ?? new ModelCatalogService()
  const mcpServer =
    options.mcpServer ??
    new LoreloomMcpServer({
      workspaceService,
      articleStore,
      proposalStore,
      skillsService,
      sseHub,
    })

  let boundPort: number | null = null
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

  const agentService =
    options.agentService ??
    new AgentService({
      workspaceService,
      articleStore,
      proposalStore,
      settingsService,
      skillsService,
      modelCatalogService,
      sseHub,
      getMcpEndpoint: resolveMcpEndpoint,
    })

  const startedAtMs = Date.now()

  const app = express()
  app.disable("x-powered-by")
  app.use(hostGuard.createMiddleware())
  app.use(express.json({ limit: "2mb" }))

  app.get("/api/health", (_req: Request, res: Response<HealthResponse>) => {
    const runtime = resolveRuntimeInfo()
    res.status(200).json({
      status: "ok",
      app: "loreloom",
      version: updateService.getCurrentVersion(),
      mode,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      timestamp: new Date().toISOString(),
      platform: runtime.platform,
      isWsl: runtime.isWsl,
      wslDistro: runtime.wslDistro,
    })
  })

  app.get(
    "/api/updates/check",
    asyncRoute<UpdateCheckResponse>(async (req, res) => {
      const rawForce = readQueryString(req.query.force)
      const force = rawForce === "1" || rawForce === "true"

      const rawIncludePrereleases = readQueryString(req.query.includePrereleases)
      let includePrereleases = false
      if (rawIncludePrereleases !== undefined && rawIncludePrereleases !== "") {
        includePrereleases = rawIncludePrereleases === "1" || rawIncludePrereleases === "true"
      } else {
        const currentSettings = await settingsService.getSettings().catch(() => null)
        includePrereleases = currentSettings?.settings.updates.includePrereleases ?? false
      }

      const platform = readQueryString(req.query.platform)
      const arch = readQueryString(req.query.arch)

      const response = await updateService.checkForUpdates({
        force,
        includePrereleases,
        ...(platform ? { platform } : {}),
        ...(arch ? { arch } : {}),
      })
      res.status(200).json(response)
    })
  )

  app.get("/api/events", (req: Request, res: Response) => {
    sseHub.handleConnection(req, res)
  })

  app.get(
    "/api/fs/browse",
    asyncRoute<DirectoryBrowseResponse>(async (req, res) => {
      const dirPath = readQueryString(req.query.path)
      const result = await workspaceService.browseDirectory(dirPath)
      res.status(200).json(result)
    })
  )

  app.get(
    "/api/workspace",
    asyncRoute<WorkspaceStateResponse>(async (_req, res) => {
      const state = await workspaceService.getState()
      res.status(200).json(state)
    })
  )

  app.post(
    "/api/workspace/open",
    asyncRoute<WorkspaceStateResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<OpenWorkspaceRequest>
      const previousRealRoot = workspaceService.getRealRoot()
      const state = await workspaceService.openWorkspace(body.path ?? "")
      const nextRealRoot = workspaceService.getRealRoot()
      if (previousRealRoot !== nextRealRoot) {
        await agentService.handleWorkspaceSwitch()
      }
      res.status(200).json(state)
    })
  )

  app.get(
    "/api/workspace/file",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const filePath = readQueryString(req.query.path) ?? ""
      const file = await workspaceService.readFile(filePath)
      res.status(200).json(file)
    })
  )

  app.get(
    "/api/workspace/search",
    asyncRoute<WorkspaceSearchResponse>(async (req, res) => {
      const query = readQueryString(req.query.q) ?? ""
      const rawCaseSensitive = readQueryString(req.query.caseSensitive)
      const caseSensitive = rawCaseSensitive === "true" || rawCaseSensitive === "1"
      const rawMaxResults = readQueryString(req.query.maxResults)
      const parsedMaxResults = rawMaxResults !== undefined && rawMaxResults !== "" ? Number(rawMaxResults) : undefined
      const result = await workspaceService.searchWorkspace(query, {
        caseSensitive,
        ...(parsedMaxResults !== undefined ? { maxResults: parsedMaxResults } : {}),
      })
      res.status(200).json(result)
    })
  )

  app.put(
    "/api/workspace/file",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<WriteFileRequest>
      const expectedHash = typeof body.expectedHash === "string" ? body.expectedHash : undefined
      const file = await workspaceService.writeFile(body.path ?? "", body.content as string, { expectedHash })
      if (body.saveSource !== "autosave") {
        const currentSettings = await settingsService.getSettings().catch(() => null)
        if (currentSettings?.settings.editor.autoCheckpointOnSave) {
          await historyService.commitFile(file.path, `Auto-checkpoint on save: ${file.path}`)
        }
      }
      res.status(200).json(file)
    })
  )

  app.post(
    "/api/workspace/files",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<CreateFileRequest>
      const file = await workspaceService.createFile(body.path ?? "", body.content ?? "")
      res.status(201).json(file)
    })
  )

  app.post(
    "/api/workspace/folders",
    asyncRoute<CreateFolderResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<CreateFolderRequest>
      const folder = await workspaceService.createFolder(body.path ?? "")
      res.status(201).json(folder)
    })
  )

  app.post(
    "/api/workspace/move",
    asyncRoute<MoveEntryResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<MoveEntryRequest>
      const moved = await workspaceService.moveEntry(body.from ?? "", body.to ?? "")
      res.status(200).json(moved)
    })
  )

  app.delete(
    "/api/workspace/entry",
    asyncRoute<DeleteEntryResponse>(async (req, res) => {
      const entryPath = readQueryString(req.query.path) ?? ""
      const deleted = await workspaceService.deleteEntry(entryPath)
      res.status(200).json(deleted)
    })
  )

  app.get(
    "/api/article",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const articlePath = readQueryString(req.query.path) ?? ""
      const response = await articleStore.getSidecar(articlePath)
      res.status(200).json(response)
    })
  )

  app.put(
    "/api/article/context",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<UpdateArticleContextRequest>
      const response = await articleStore.updateContext(body.path ?? "", body.contextPaths as string[], body.thesis)
      res.status(200).json(response)
    })
  )

  app.put(
    "/api/article/blueprint",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<UpdateArticleBlueprintRequest>
      const response = await articleStore.updateBlueprint(body.path ?? "", body.nodes as BlueprintNode[], body.thesis)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/article/reorder-draft",
    asyncRoute<ReorderDraftResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<ReorderDraftRequest>
      const expectedHash = typeof body.expectedHash === "string" ? body.expectedHash : undefined
      const response = await articleStore.reorderDraft(body.path ?? "", { expectedHash })
      if (response.changed) {
        await historyService.commitFile(response.file.path, `Reorder sections in ${response.file.path}`)
      }
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/article/reconcile",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<ReconcileArticleRequest>
      const adoptDraftOrder = typeof body.adoptDraftOrder === "boolean" ? body.adoptDraftOrder : undefined
      const response = await articleStore.reconcileArticle(body.path ?? "", { adoptDraftOrder })
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/history",
    asyncRoute<HistoryListResponse>(async (req, res) => {
      const filePath = readQueryString(req.query.path) ?? ""
      const rawLimit = readQueryString(req.query.limit)
      const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined
      const response = await historyService.listHistory(filePath, parsedLimit)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/history/checkpoint",
    asyncRoute<HistoryCheckpointResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<HistoryCheckpointRequest>
      const response = await historyService.commitFile(body.path ?? "", body.message)
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/history/diff",
    asyncRoute<HistoryDiffResponse>(async (req, res) => {
      const filePath = readQueryString(req.query.path) ?? ""
      const sha = readQueryString(req.query.sha) ?? ""
      const against = readQueryString(req.query.against) as HistoryDiffAgainst | undefined
      const response = await historyService.getRevisionDiff(filePath, sha, against)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/history/restore",
    asyncRoute<HistoryRestoreResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<HistoryRestoreRequest>
      const response = await historyService.restoreRevision(body.path ?? "", body.sha ?? "")
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/settings",
    asyncRoute<SettingsResponse>(async (_req, res) => {
      const response = await settingsService.getSettings()
      res.status(200).json(response)
    })
  )

  app.put(
    "/api/settings",
    asyncRoute<SettingsResponse>(async (req, res) => {
      const body = (req.body ?? {}) as UpdateSettingsRequest
      const response = await settingsService.updateSettings(body)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/settings/reset",
    asyncRoute<SettingsResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<ResetSettingsRequest>
      const response = await settingsService.resetSettings(body.scope)
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/skills",
    asyncRoute<SkillsListResponse>(async (_req, res) => {
      const response = await skillsService.listSkills()
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/skills/search",
    asyncRoute<SkillsSearchResponse>(async (req, res) => {
      const query = readQueryString(req.query.q) ?? ""
      const response = await skillsService.searchRemoteSkills(query)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/skills/install",
    asyncRoute<InstallSkillResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<InstallSkillRequest>
      const enable = typeof body.enable === "boolean" ? body.enable : true
      const response = await skillsService.installRemoteSkill(body.packageRef ?? "", enable)
      res.status(201).json(response)
    })
  )

  app.get(
    "/api/skills/:id/content",
    asyncRoute<SkillContentResponse>(async (req, res) => {
      const skillId = Array.isArray(req.params.id) ? (req.params.id[0] ?? "") : (req.params.id ?? "")
      const response = await skillsService.readSkill(skillId)
      res.status(200).json(response)
    })
  )

  app.delete(
    "/api/skills/:id",
    asyncRoute<RemoveSkillResponse>(async (req, res) => {
      const skillId = Array.isArray(req.params.id) ? (req.params.id[0] ?? "") : (req.params.id ?? "")
      const response = await skillsService.removeSkill(skillId)
      res.status(200).json(response)
    })
  )

  app.all("/api/mcp", mcpServer.createExpressHandler())

  app.get(
    "/api/agent/status",
    asyncRoute<AgentStatusResponse>(async (req, res) => {
      const refresh = readQueryString(req.query.refresh) === "1" || readQueryString(req.query.refresh) === "true"
      const status = await agentService.getStatus({ refreshModels: refresh })
      res.status(200).json(status)
    })
  )

  app.post(
    "/api/agent/reconnect",
    asyncRoute<AgentStatusResponse>(async (_req, res) => {
      const status = await agentService.reconnect()
      res.status(200).json(status)
    })
  )

  app.get(
    "/api/agent/chat",
    asyncRoute<AgentChatResponse>(async (req, res) => {
      const articlePath = readQueryString(req.query.path) ?? ""
      const chat = await agentService.getChatState(articlePath)
      res.status(200).json(chat)
    })
  )

  app.post(
    "/api/agent/chat",
    asyncRoute<SendChatResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<SendChatRequest>
      const skillIds = parseOptionalTurnSkillIds(body.skillIds)
      const response = await agentService.sendMessage({
        path: body.path ?? "",
        message: body.message ?? "",
        ...(body.model ? { model: body.model } : {}),
        ...(body.target ? { target: body.target } : {}),
        ...(body.action ? { action: body.action } : {}),
        ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
      })
      res.status(202).json(response)
    })
  )

  app.post(
    "/api/agent/cancel",
    asyncRoute<CancelChatResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<CancelChatRequest>
      const response = await agentService.cancelTurn(body.path ?? "")
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/agent/reset",
    asyncRoute<ResetChatResponse>(async (req, res) => {
      const body = (req.body ?? {}) as Partial<ResetChatRequest>
      const response = await agentService.resetSession(body.path ?? "")
      res.status(200).json(response)
    })
  )

  app.get(
    "/api/proposals",
    asyncRoute<ProposalListResponse>(async (req, res) => {
      const rawPath = readQueryString(req.query.path) ?? ""
      if (!rawPath.trim()) {
        throw new WorkspaceError("Article path is required.", 400)
      }
      const posixPath = await workspaceService.normalizeRelativePath(rawPath)
      const rawStatus = readQueryString(req.query.status)
      let status: EditProposal["status"] | undefined = undefined
      if (rawStatus !== undefined && rawStatus !== "") {
        if (rawStatus !== "pending" && rawStatus !== "accepted" && rawStatus !== "rejected") {
          throw new WorkspaceError(`Invalid proposal status filter: ${rawStatus}`, 400)
        }
        status = rawStatus
      }
      const proposals = await proposalStore.listProposals(posixPath, status ? { status } : undefined)
      res.status(200).json({ path: posixPath, proposals })
    })
  )

  app.post(
    "/api/proposals/:id/accept",
    asyncRoute<AcceptProposalResponse>(async (req, res) => {
      const proposalId = Array.isArray(req.params.id) ? (req.params.id[0] ?? "") : (req.params.id ?? "")
      const response = await proposalStore.acceptProposal(proposalId)
      res.status(200).json(response)
    })
  )

  app.post(
    "/api/proposals/:id/reject",
    asyncRoute<RejectProposalResponse>(async (req, res) => {
      const proposalId = Array.isArray(req.params.id) ? (req.params.id[0] ?? "") : (req.params.id ?? "")
      const response = await proposalStore.rejectProposal(proposalId)
      res.status(200).json(response)
    })
  )

  // Any unmatched /api path must return JSON 404 rather than falling through to SPA HTML.
  app.use("/api", (_req: Request, res: Response<ApiErrorResponse>) => {
    res.status(404).json({ error: "API route not found" })
  })

  // Express requires 4-parameter signatures to recognize error-handling middleware.
  app.use(
    "/api",
    // oxlint-disable-next-line eslint/max-params
    (error: unknown, _req: Request, res: Response<ApiErrorResponse | FileConflictResponse>, _next: NextFunction) => {
      if (error instanceof FileConflictError) {
        res.status(409).json({
          error: error.message,
          code: "FILE_CONFLICT",
          latestFile: error.latestFile,
        })
        return
      }
      if (error instanceof WorkspaceError) {
        res.status(error.statusCode).json({ error: error.message })
        return
      }
      if (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        (error as { status?: number }).status === 400
      ) {
        res.status(400).json({ error: "Invalid request payload" })
        return
      }
      const message = error instanceof Error ? error.message : "Internal server error"
      res.status(500).json({ error: message })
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
    settingsService,
    skillsService,
    updateService,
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
    settingsService,
    skillsService,
    updateService,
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
    settingsService,
    skillsService,
    updateService,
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
}
