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
  SettingsResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
  SseAgentDeltaPayload,
  SseAgentMessagePayload,
  SseAgentStatusPayload,
  SseAgentToolPayload,
  SseArticleUpdatedPayload,
  SseConnectedPayload,
  SseHeartbeatPayload,
  SseHistoryUpdatedPayload,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
  SseSettingsUpdatedPayload,
  SseSkillsUpdatedPayload,
  SseWorkspaceChangedPayload,
  UpdateArticleBlueprintRequest,
  UpdateArticleContextRequest,
  UpdateCheckResponse,
  UpdateSettingsRequest,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
  WriteFileRequest,
} from "@shared/api-contracts"
import type { EditProposal } from "@shared/domain-types"

/** Structured API error raised when PUT /api/workspace/file returns 409 due to external disk edits. */
export class FileConflictApiError extends Error {
  readonly latestFile: WorkspaceFileResponse

  constructor(message: string, latestFile: WorkspaceFileResponse) {
    super(message)
    this.name = "FileConflictApiError"
    this.latestFile = latestFile
  }
}

export interface WriteFileApiOptions {
  expectedHash?: string
  saveSource?: "manual" | "autosave"
}

export interface EventSubscriptionHandlers {
  onConnected?: (payload: SseConnectedPayload) => void
  onHeartbeat?: (payload: SseHeartbeatPayload) => void
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
  onArticleUpdated?: (payload: SseArticleUpdatedPayload) => void
  onHistoryUpdated?: (payload: SseHistoryUpdatedPayload) => void
  onSettingsUpdated?: (payload: SseSettingsUpdatedPayload) => void
  onSkillsUpdated?: (payload: SseSkillsUpdatedPayload) => void
  onAgentDelta?: (payload: SseAgentDeltaPayload) => void
  onAgentTool?: (payload: SseAgentToolPayload) => void
  onAgentStatus?: (payload: SseAgentStatusPayload) => void
  onAgentMessage?: (payload: SseAgentMessagePayload) => void
  onProposalCreated?: (payload: SseProposalCreatedPayload) => void
  onProposalUpdated?: (payload: SseProposalUpdatedPayload) => void
  onError?: (error: Event) => void
}

/**
 * Sole transport boundary between the React client and the local Loreloom backend.
 * Keeping all HTTP and SSE calls inside this class allows swapping to Electron IPC later
 * without changing UI components or hooks.
 */
export class LoreloomApiClient {
  private readonly baseUrl: string

  constructor(baseUrl = "") {
    this.baseUrl = baseUrl.replace(/\/$/, "")
  }

  /** Fetches backend health diagnostics from GET /api/health. */
  async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/api/health", { method: "GET", signal })
  }

  /** Checks GitHub Releases for a newer version of Loreloom via GET /api/updates/check. */
  async checkForUpdates(
    options: { force?: boolean; includePrereleases?: boolean; platform?: string; arch?: string } = {},
    signal?: AbortSignal
  ): Promise<UpdateCheckResponse> {
    const params = new URLSearchParams()
    if (options.force) {
      params.set("force", "1")
    }
    if (options.includePrereleases !== undefined) {
      params.set("includePrereleases", options.includePrereleases ? "1" : "0")
    }
    if (options.platform?.trim()) {
      params.set("platform", options.platform.trim())
    }
    if (options.arch?.trim()) {
      params.set("arch", options.arch.trim())
    }
    const query = params.toString()
    return this.requestJson<UpdateCheckResponse>(`/api/updates/check${query ? `?${query}` : ""}`, {
      method: "GET",
      signal,
    })
  }

  /** Lists local directories for the Workspace Picker via GET /api/fs/browse. */
  async browseDirectory(dirPath?: string, signal?: AbortSignal): Promise<DirectoryBrowseResponse> {
    const query = dirPath && dirPath.trim().length > 0 ? `?path=${encodeURIComponent(dirPath)}` : ""
    return this.requestJson<DirectoryBrowseResponse>(`/api/fs/browse${query}`, { method: "GET", signal })
  }

  /** Fetches current workspace info, recursive tree, and recent workspaces. */
  async getWorkspace(signal?: AbortSignal): Promise<WorkspaceStateResponse> {
    return this.requestJson<WorkspaceStateResponse>("/api/workspace", { method: "GET", signal })
  }

  /** Opens or switches to a local workspace folder via POST /api/workspace/open. */
  async openWorkspace(dirPath: string): Promise<WorkspaceStateResponse> {
    const body: OpenWorkspaceRequest = { path: dirPath }
    return this.requestJson<WorkspaceStateResponse>("/api/workspace/open", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Reads a workspace Markdown file via GET /api/workspace/file. */
  async readFile(filePath: string, signal?: AbortSignal): Promise<WorkspaceFileResponse> {
    return this.requestJson<WorkspaceFileResponse>(`/api/workspace/file?path=${encodeURIComponent(filePath)}`, {
      method: "GET",
      signal,
    })
  }

  /** Performs literal full-text search across workspace Markdown files via GET /api/workspace/search. */
  async searchWorkspace(
    query: string,
    options: { caseSensitive?: boolean; maxResults?: number } = {},
    signal?: AbortSignal
  ): Promise<WorkspaceSearchResponse> {
    const params = new URLSearchParams({
      q: query,
      caseSensitive: options.caseSensitive ? "true" : "false",
    })
    if (options.maxResults !== undefined) {
      params.set("maxResults", String(options.maxResults))
    }
    return this.requestJson<WorkspaceSearchResponse>(`/api/workspace/search?${params.toString()}`, {
      method: "GET",
      signal,
    })
  }

  /** Atomically writes a Markdown file via PUT /api/workspace/file with optional optimistic hash checking. */
  async writeFile(
    filePath: string,
    content: string,
    options: WriteFileApiOptions = {}
  ): Promise<WorkspaceFileResponse> {
    const body: WriteFileRequest = {
      path: filePath,
      content,
      ...(options.expectedHash !== undefined ? { expectedHash: options.expectedHash } : {}),
      ...(options.saveSource !== undefined ? { saveSource: options.saveSource } : {}),
    }
    return this.requestJson<WorkspaceFileResponse>("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify(body),
    })
  }

  /** Fetches the article sidecar (lazily without writing) and resolved context files via GET /api/article. */
  async getArticle(filePath: string, signal?: AbortSignal): Promise<ArticleSidecarResponse> {
    return this.requestJson<ArticleSidecarResponse>(`/api/article?path=${encodeURIComponent(filePath)}`, {
      method: "GET",
      signal,
    })
  }

  /** Lazily persists attached context paths (and optional thesis) via PUT /api/article/context. */
  async updateArticleContext(request: UpdateArticleContextRequest): Promise<ArticleSidecarResponse> {
    return this.requestJson<ArticleSidecarResponse>("/api/article/context", {
      method: "PUT",
      body: JSON.stringify(request),
    })
  }

  /** Lazily persists Blueprint Tree edits (and optional thesis) via PUT /api/article/blueprint. */
  async updateArticleBlueprint(request: UpdateArticleBlueprintRequest): Promise<ArticleSidecarResponse> {
    return this.requestJson<ArticleSidecarResponse>("/api/article/blueprint", {
      method: "PUT",
      body: JSON.stringify(request),
    })
  }

  /** Deterministically reorders Markdown sections to match the Blueprint Tree via POST /api/article/reorder-draft. */
  async reorderDraft(request: ReorderDraftRequest): Promise<ReorderDraftResponse> {
    return this.requestJson<ReorderDraftResponse>("/api/article/reorder-draft", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Explicitly reconciles an article's blueprint sidecar against disk via POST /api/article/reconcile. */
  async reconcileArticle(request: ReconcileArticleRequest): Promise<ArticleSidecarResponse> {
    return this.requestJson<ArticleSidecarResponse>("/api/article/reconcile", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Creates a new Markdown file via POST /api/workspace/files. */
  async createFile(filePath: string, content = ""): Promise<WorkspaceFileResponse> {
    const body: CreateFileRequest = { path: filePath, content }
    return this.requestJson<WorkspaceFileResponse>("/api/workspace/files", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Creates a new folder via POST /api/workspace/folders. */
  async createFolder(folderPath: string): Promise<CreateFolderResponse> {
    const body: CreateFolderRequest = { path: folderPath }
    return this.requestJson<CreateFolderResponse>("/api/workspace/folders", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Renames or moves a file or folder via POST /api/workspace/move. */
  async moveEntry(from: string, to: string): Promise<MoveEntryResponse> {
    const body: MoveEntryRequest = { from, to }
    return this.requestJson<MoveEntryResponse>("/api/workspace/move", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Safely deletes a file or folder into .loreloom/.trash/ via DELETE /api/workspace/entry. */
  async deleteEntry(entryPath: string): Promise<DeleteEntryResponse> {
    return this.requestJson<DeleteEntryResponse>(`/api/workspace/entry?path=${encodeURIComponent(entryPath)}`, {
      method: "DELETE",
    })
  }

  /** Lists isolated Git history commits for a Markdown article via GET /api/history. */
  async listHistory(filePath: string, limit?: number, signal?: AbortSignal): Promise<HistoryListResponse> {
    const params = new URLSearchParams({ path: filePath })
    if (limit !== undefined) {
      params.set("limit", String(limit))
    }
    return this.requestJson<HistoryListResponse>(`/api/history?${params.toString()}`, {
      method: "GET",
      signal,
    })
  }

  /** Saves a manual checkpoint commit for a Markdown article via POST /api/history/checkpoint. */
  async createHistoryCheckpoint(request: HistoryCheckpointRequest): Promise<HistoryCheckpointResponse> {
    return this.requestJson<HistoryCheckpointResponse>("/api/history/checkpoint", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Fetches a revision diff against its parent or the current working file via GET /api/history/diff. */
  async getHistoryDiff(
    request: { path: string; sha: string; against?: HistoryDiffAgainst },
    signal?: AbortSignal
  ): Promise<HistoryDiffResponse> {
    const params = new URLSearchParams({
      path: request.path,
      sha: request.sha,
      against: request.against ?? "parent",
    })
    return this.requestJson<HistoryDiffResponse>(`/api/history/diff?${params.toString()}`, {
      method: "GET",
      signal,
    })
  }

  /** Non-destructively restores an article to a historical revision via POST /api/history/restore. */
  async restoreHistoryRevision(request: HistoryRestoreRequest): Promise<HistoryRestoreResponse> {
    return this.requestJson<HistoryRestoreResponse>("/api/history/restore", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Reads effective studio settings via GET /api/settings. */
  async getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
    return this.requestJson<SettingsResponse>("/api/settings", { method: "GET", signal })
  }

  /** Persists a partial or full StudioSettings update via PUT /api/settings. */
  async updateSettings(request: UpdateSettingsRequest): Promise<SettingsResponse> {
    return this.requestJson<SettingsResponse>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(request),
    })
  }

  /** Resets global, workspace, or all settings to defaults via POST /api/settings/reset. */
  async resetSettings(scope?: ResetSettingsRequest["scope"]): Promise<SettingsResponse> {
    const body: ResetSettingsRequest = scope ? { scope } : {}
    return this.requestJson<SettingsResponse>("/api/settings/reset", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Lists Loreloom-managed, workspace, and auto-discovered local skills via GET /api/skills. */
  async listSkills(signal?: AbortSignal): Promise<SkillsListResponse> {
    return this.requestJson<SkillsListResponse>("/api/skills", {
      method: "GET",
      signal,
    })
  }

  /** Searches the skills.sh catalog via GET /api/skills/search?q=... */
  async searchRemoteSkills(query: string, signal?: AbortSignal): Promise<SkillsSearchResponse> {
    return this.requestJson<SkillsSearchResponse>(`/api/skills/search?q=${encodeURIComponent(query)}`, {
      method: "GET",
      signal,
    })
  }

  /** Installs a skills.sh package into Loreloom's managed skills directory via POST /api/skills/install. */
  async installSkill(request: InstallSkillRequest): Promise<InstallSkillResponse> {
    return this.requestJson<InstallSkillResponse>("/api/skills/install", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Removes a Loreloom-managed skill via DELETE /api/skills/:id. */
  async removeSkill(skillId: string): Promise<RemoveSkillResponse> {
    return this.requestJson<RemoveSkillResponse>(`/api/skills/${encodeURIComponent(skillId)}`, {
      method: "DELETE",
    })
  }

  /** Reads a discovered skill's SKILL.md content for preview via GET /api/skills/:id/content. */
  async readSkillContent(skillId: string, signal?: AbortSignal): Promise<SkillContentResponse> {
    return this.requestJson<SkillContentResponse>(`/api/skills/${encodeURIComponent(skillId)}/content`, {
      method: "GET",
      signal,
    })
  }

  /** Fetches OpenCode runtime availability, available models, and active turn summary via GET /api/agent/status. */
  async getAgentStatus(options: { refresh?: boolean } = {}, signal?: AbortSignal): Promise<AgentStatusResponse> {
    const query = options.refresh ? "?refresh=1" : ""
    return this.requestJson<AgentStatusResponse>(`/api/agent/status${query}`, {
      method: "GET",
      signal,
    })
  }

  /** Restarts/re-probes OpenCode with current connection overrides via POST /api/agent/reconnect. */
  async reconnectAgent(): Promise<AgentStatusResponse> {
    return this.requestJson<AgentStatusResponse>("/api/agent/reconnect", {
      method: "POST",
    })
  }

  /** Loads per-article chat history, active turn state, and proposals via GET /api/agent/chat. */
  async getAgentChat(filePath: string, signal?: AbortSignal): Promise<AgentChatResponse> {
    return this.requestJson<AgentChatResponse>(`/api/agent/chat?path=${encodeURIComponent(filePath)}`, {
      method: "GET",
      signal,
    })
  }

  /** Starts a new streaming agent turn for an article via POST /api/agent/chat. */
  async sendAgentMessage(request: SendChatRequest): Promise<SendChatResponse> {
    return this.requestJson<SendChatResponse>("/api/agent/chat", {
      method: "POST",
      body: JSON.stringify(request),
    })
  }

  /** Cancels an active agent turn for an article via POST /api/agent/cancel. */
  async cancelAgentTurn(filePath: string): Promise<CancelChatResponse> {
    const body: CancelChatRequest = { path: filePath }
    return this.requestJson<CancelChatResponse>("/api/agent/cancel", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Resets an article's chat session and clears in-memory history via POST /api/agent/reset. */
  async resetAgentChat(filePath: string): Promise<ResetChatResponse> {
    const body: ResetChatRequest = { path: filePath }
    return this.requestJson<ResetChatResponse>("/api/agent/reset", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Lists pending or resolved edit proposals for an article via GET /api/proposals. */
  async listProposals(
    filePath: string,
    status?: EditProposal["status"],
    signal?: AbortSignal
  ): Promise<ProposalListResponse> {
    const params = new URLSearchParams({ path: filePath })
    if (status) {
      params.set("status", status)
    }
    return this.requestJson<ProposalListResponse>(`/api/proposals?${params.toString()}`, {
      method: "GET",
      signal,
    })
  }

  /** Accepts a pending proposal, updating disk, Blueprint status, and isolated Git history via POST /api/proposals/:id/accept. */
  async acceptProposal(proposalId: string): Promise<AcceptProposalResponse> {
    return this.requestJson<AcceptProposalResponse>(`/api/proposals/${encodeURIComponent(proposalId)}/accept`, {
      method: "POST",
    })
  }

  /** Rejects a pending proposal without touching disk or history via POST /api/proposals/:id/reject. */
  async rejectProposal(proposalId: string): Promise<RejectProposalResponse> {
    return this.requestJson<RejectProposalResponse>(`/api/proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: "POST",
    })
  }

  /** Opens an EventSource connection to GET /api/events and returns a cleanup callback. */
  subscribeEvents(handlers: EventSubscriptionHandlers): () => void {
    const source = new EventSource(`${this.baseUrl}/api/events`)

    const handleConnected = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseConnectedPayload
        handlers.onConnected?.(payload)
      } catch (error) {
        console.warn("Malformed SSE connected payload:", error)
      }
    }

    const handleHeartbeat = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseHeartbeatPayload
        handlers.onHeartbeat?.(payload)
      } catch (error) {
        console.warn("Malformed SSE heartbeat payload:", error)
      }
    }

    const handleWorkspaceChanged = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseWorkspaceChangedPayload
        handlers.onWorkspaceChanged?.(payload)
      } catch (error) {
        console.warn("Malformed SSE workspace:changed payload:", error)
      }
    }

    const handleArticleUpdated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseArticleUpdatedPayload
        handlers.onArticleUpdated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE article:updated payload:", error)
      }
    }

    const handleHistoryUpdated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseHistoryUpdatedPayload
        handlers.onHistoryUpdated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE history:updated payload:", error)
      }
    }

    const handleSettingsUpdated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseSettingsUpdatedPayload
        handlers.onSettingsUpdated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE settings:updated payload:", error)
      }
    }

    const handleSkillsUpdated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseSkillsUpdatedPayload
        handlers.onSkillsUpdated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE skills:updated payload:", error)
      }
    }

    const handleAgentDelta = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseAgentDeltaPayload
        handlers.onAgentDelta?.(payload)
      } catch (error) {
        console.warn("Malformed SSE agent:delta payload:", error)
      }
    }

    const handleAgentTool = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseAgentToolPayload
        handlers.onAgentTool?.(payload)
      } catch (error) {
        console.warn("Malformed SSE agent:tool payload:", error)
      }
    }

    const handleAgentStatus = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseAgentStatusPayload
        handlers.onAgentStatus?.(payload)
      } catch (error) {
        console.warn("Malformed SSE agent:status payload:", error)
      }
    }

    const handleAgentMessage = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseAgentMessagePayload
        handlers.onAgentMessage?.(payload)
      } catch (error) {
        console.warn("Malformed SSE agent:message payload:", error)
      }
    }

    const handleProposalCreated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseProposalCreatedPayload
        handlers.onProposalCreated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE proposal:created payload:", error)
      }
    }

    const handleProposalUpdated = (event: MessageEvent<string>): void => {
      try {
        const payload = JSON.parse(event.data) as SseProposalUpdatedPayload
        handlers.onProposalUpdated?.(payload)
      } catch (error) {
        console.warn("Malformed SSE proposal:updated payload:", error)
      }
    }

    const handleError = (error: Event): void => {
      handlers.onError?.(error)
    }

    source.addEventListener("connected", handleConnected)
    source.addEventListener("heartbeat", handleHeartbeat)
    source.addEventListener("workspace:changed", handleWorkspaceChanged)
    source.addEventListener("article:updated", handleArticleUpdated)
    source.addEventListener("history:updated", handleHistoryUpdated)
    source.addEventListener("settings:updated", handleSettingsUpdated)
    source.addEventListener("skills:updated", handleSkillsUpdated)
    source.addEventListener("agent:delta", handleAgentDelta)
    source.addEventListener("agent:tool", handleAgentTool)
    source.addEventListener("agent:status", handleAgentStatus)
    source.addEventListener("agent:message", handleAgentMessage)
    source.addEventListener("proposal:created", handleProposalCreated)
    source.addEventListener("proposal:updated", handleProposalUpdated)
    source.addEventListener("error", handleError)

    return () => {
      source.removeEventListener("connected", handleConnected)
      source.removeEventListener("heartbeat", handleHeartbeat)
      source.removeEventListener("workspace:changed", handleWorkspaceChanged)
      source.removeEventListener("article:updated", handleArticleUpdated)
      source.removeEventListener("history:updated", handleHistoryUpdated)
      source.removeEventListener("settings:updated", handleSettingsUpdated)
      source.removeEventListener("skills:updated", handleSkillsUpdated)
      source.removeEventListener("agent:delta", handleAgentDelta)
      source.removeEventListener("agent:tool", handleAgentTool)
      source.removeEventListener("agent:status", handleAgentStatus)
      source.removeEventListener("agent:message", handleAgentMessage)
      source.removeEventListener("proposal:created", handleProposalCreated)
      source.removeEventListener("proposal:updated", handleProposalUpdated)
      source.removeEventListener("error", handleError)
      source.close()
    }
  }

  private async requestJson<T>(endpoint: string, init: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json"
    }

    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    })

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as ApiErrorResponse | FileConflictResponse | null
      if (
        response.status === 409 &&
        errorBody !== null &&
        "code" in errorBody &&
        errorBody.code === "FILE_CONFLICT" &&
        errorBody.latestFile
      ) {
        throw new FileConflictApiError(errorBody.error, errorBody.latestFile)
      }
      throw new Error(errorBody?.error ?? `Request failed (${response.status})`)
    }

    return (await response.json()) as T
  }
}

export const loreloomApi = new LoreloomApiClient()
