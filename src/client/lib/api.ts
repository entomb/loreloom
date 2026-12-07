import type {
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  AgentChatResponse,
  AgentStatusResponse,
  ApiErrorCode,
  ApiErrorResponse,
  ArticleSidecarResponse,
  CancelChatRequest,
  CancelChatResponse,
  CreateFileRequest,
  CreateFolderRequest,
  CreateFolderResponse,
  DeleteChatSessionResponse,
  DeleteEntryResponse,
  DeleteSectionRequest,
  DeleteSectionResponse,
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
  ResolveTargetRequest,
  ResolveTargetResponse,
  SelectChatSessionRequest,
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
  SseEventMap,
  SseEventName,
  SseHeartbeatPayload,
  SseHistoryUpdatedPayload,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
  SseSettingsUpdatedPayload,
  SseSkillsUpdatedPayload,
  SseWorkspaceChangedPayload,
  SseWorkspaceInitializedPayload,
  UiStateResponse,
  UpdateArticleBlueprintRequest,
  UpdateArticleContextRequest,
  UpdateCheckResponse,
  UpdateSettingsRequest,
  UpdateUiStateRequest,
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

/** Structured HTTP API error preserving server status and machine-readable `ApiErrorCode`. */
export class ApiRequestError extends Error {
  readonly status: number
  readonly code: ApiErrorCode | undefined

  constructor(message: string, status: number, code?: ApiErrorCode) {
    super(message)
    this.name = "ApiRequestError"
    this.status = status
    this.code = code
  }
}

/** Type guard matching a specific server-returned `ApiErrorCode`. */
export function isApiErrorCode(error: unknown, code: ApiErrorCode): error is ApiRequestError {
  return error instanceof ApiRequestError && error.code === code
}

export interface WriteFileApiOptions {
  expectedHash?: string
  saveSource?: "manual" | "autosave"
  workspacePath?: string
}

export type SseEventListener = (event: Event) => void

/** Minimal EventSource surface required by Loreloom SSE consumers and test doubles. */
export interface EventSourceLike {
  addEventListener: (type: string, listener: SseEventListener) => void
  removeEventListener: (type: string, listener: SseEventListener) => void
  close: () => void
}

/** Injectable transport dependencies for `LoreloomApiClient`. */
export interface LoreloomApiClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
  createEventSource?: (url: string) => EventSourceLike
}

export interface EventSubscriptionHandlers {
  onConnected?: (payload: SseConnectedPayload) => void
  onHeartbeat?: (payload: SseHeartbeatPayload) => void
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
  onWorkspaceInitialized?: (payload: SseWorkspaceInitializedPayload) => void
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

/** Canonical list of typed SSE event names emitted by GET /api/events. */
export const SSE_EVENT_NAMES = [
  "connected",
  "heartbeat",
  "workspace:changed",
  "workspace:initialized",
  "article:updated",
  "history:updated",
  "settings:updated",
  "skills:updated",
  "agent:delta",
  "agent:tool",
  "agent:status",
  "agent:message",
  "proposal:created",
  "proposal:updated",
] as const satisfies readonly SseEventName[]

const SSE_HANDLER_KEY_BY_EVENT: Record<SseEventName, keyof Omit<EventSubscriptionHandlers, "onError">> = {
  connected: "onConnected",
  heartbeat: "onHeartbeat",
  "workspace:changed": "onWorkspaceChanged",
  "workspace:initialized": "onWorkspaceInitialized",
  "article:updated": "onArticleUpdated",
  "history:updated": "onHistoryUpdated",
  "settings:updated": "onSettingsUpdated",
  "skills:updated": "onSkillsUpdated",
  "agent:delta": "onAgentDelta",
  "agent:tool": "onAgentTool",
  "agent:status": "onAgentStatus",
  "agent:message": "onAgentMessage",
  "proposal:created": "onProposalCreated",
  "proposal:updated": "onProposalUpdated",
}

/** Parses a JSON-encoded SSE `MessageEvent`, logging and discarding malformed frames. */
export function parseSsePayload<T>(eventName: string, event: Event): { ok: true; payload: T } | { ok: false } {
  try {
    const data = (event as MessageEvent<string>).data
    return { ok: true, payload: JSON.parse(data) as T }
  } catch (error) {
    console.warn(`Malformed SSE ${eventName} payload:`, error)
    return { ok: false }
  }
}

/** Public transport contract implemented by `LoreloomApiClient` and in-memory test fakes. */
export interface LoreloomTransport {
  getHealth: (signal?: AbortSignal) => Promise<HealthResponse>
  getUiState: (signal?: AbortSignal) => Promise<UiStateResponse>
  updateUiState: (patch: UpdateUiStateRequest) => Promise<UiStateResponse>
  checkForUpdates: (
    options?: { force?: boolean; includePrereleases?: boolean; platform?: string; arch?: string },
    signal?: AbortSignal
  ) => Promise<UpdateCheckResponse>
  browseDirectory: (dirPath?: string, signal?: AbortSignal) => Promise<DirectoryBrowseResponse>
  resolveTarget: (targetPath: string) => Promise<ResolveTargetResponse>
  getWorkspace: (signal?: AbortSignal) => Promise<WorkspaceStateResponse>
  openWorkspace: (dirPath: string) => Promise<WorkspaceStateResponse>
  initializeWorkspace: () => Promise<WorkspaceStateResponse>
  readFile: (filePath: string, signal?: AbortSignal) => Promise<WorkspaceFileResponse>
  searchWorkspace: (
    query: string,
    options?: { caseSensitive?: boolean; maxResults?: number },
    signal?: AbortSignal
  ) => Promise<WorkspaceSearchResponse>
  writeFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  getArticle: (filePath: string, signal?: AbortSignal) => Promise<ArticleSidecarResponse>
  updateArticleContext: (request: UpdateArticleContextRequest) => Promise<ArticleSidecarResponse>
  updateArticleBlueprint: (request: UpdateArticleBlueprintRequest) => Promise<ArticleSidecarResponse>
  reorderDraft: (request: ReorderDraftRequest) => Promise<ReorderDraftResponse>
  deleteSection: (request: DeleteSectionRequest) => Promise<DeleteSectionResponse>
  reconcileArticle: (request: ReconcileArticleRequest) => Promise<ArticleSidecarResponse>
  createFile: (filePath: string, content?: string) => Promise<WorkspaceFileResponse>
  createFolder: (folderPath: string) => Promise<CreateFolderResponse>
  moveEntry: (from: string, to: string) => Promise<MoveEntryResponse>
  deleteEntry: (entryPath: string) => Promise<DeleteEntryResponse>
  listHistory: (filePath: string, limit?: number, signal?: AbortSignal) => Promise<HistoryListResponse>
  createHistoryCheckpoint: (request: HistoryCheckpointRequest) => Promise<HistoryCheckpointResponse>
  getHistoryDiff: (
    request: { path: string; sha: string; against?: HistoryDiffAgainst },
    signal?: AbortSignal
  ) => Promise<HistoryDiffResponse>
  restoreHistoryRevision: (request: HistoryRestoreRequest) => Promise<HistoryRestoreResponse>
  getSettings: (signal?: AbortSignal) => Promise<SettingsResponse>
  updateSettings: (request: UpdateSettingsRequest) => Promise<SettingsResponse>
  resetSettings: () => Promise<SettingsResponse>
  listSkills: (signal?: AbortSignal) => Promise<SkillsListResponse>
  searchRemoteSkills: (query: string, signal?: AbortSignal) => Promise<SkillsSearchResponse>
  installSkill: (request: InstallSkillRequest) => Promise<InstallSkillResponse>
  removeSkill: (skillId: string) => Promise<RemoveSkillResponse>
  readSkillContent: (skillId: string, signal?: AbortSignal) => Promise<SkillContentResponse>
  getAgentStatus: (options?: { refresh?: boolean }, signal?: AbortSignal) => Promise<AgentStatusResponse>
  reconnectAgent: () => Promise<AgentStatusResponse>
  getAgentChat: (filePath: string, signal?: AbortSignal) => Promise<AgentChatResponse>
  sendAgentMessage: (request: SendChatRequest) => Promise<SendChatResponse>
  cancelAgentTurn: (filePath: string) => Promise<CancelChatResponse>
  resetAgentChat: (filePath: string) => Promise<ResetChatResponse>
  selectAgentSession: (filePath: string, sessionId: string) => Promise<AgentChatResponse>
  deleteAgentSession: (filePath: string, sessionId: string) => Promise<DeleteChatSessionResponse>
  listProposals: (
    filePath: string,
    status?: EditProposal["status"],
    signal?: AbortSignal
  ) => Promise<ProposalListResponse>
  acceptProposal: (proposalId: string) => Promise<AcceptProposalResponse>
  acceptAllProposals: (path: string, proposalIds?: string[]) => Promise<AcceptAllProposalsResponse>
  rejectProposal: (proposalId: string) => Promise<RejectProposalResponse>
  openEventStream: () => EventSourceLike
  subscribeEvents: (handlers: EventSubscriptionHandlers) => () => void
}

/**
 * Sole transport boundary between the React client and the local Loreloom backend.
 * Keeping all HTTP and SSE calls inside this class allows swapping to Electron IPC
 * or injected test transports without changing UI components or hooks.
 */
export class LoreloomApiClient implements LoreloomTransport {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly createEventSource: (url: string) => EventSourceLike

  constructor(options: string | LoreloomApiClientOptions = {}) {
    const resolved = typeof options === "string" ? { baseUrl: options } : options
    this.baseUrl = (resolved.baseUrl ?? "").replace(/\/$/, "")
    // Wrap global fetch lazily to avoid browser `Illegal invocation` on unbound references.
    this.fetchImpl = resolved.fetchImpl ?? ((input, init) => fetch(input, init))
    this.createEventSource = resolved.createEventSource ?? (url => new EventSource(url))
  }

  /** Fetches backend health diagnostics from GET /api/health. */
  async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/api/health", { method: "GET", signal })
  }

  /** Fetches durable server-persisted UI session state from GET /api/ui-state. */
  async getUiState(signal?: AbortSignal): Promise<UiStateResponse> {
    return this.requestJson<UiStateResponse>("/api/ui-state", { method: "GET", signal })
  }

  /** Atomically merges a partial UI session state patch via PUT /api/ui-state. */
  async updateUiState(patch: UpdateUiStateRequest): Promise<UiStateResponse> {
    return this.requestJson<UiStateResponse>("/api/ui-state", {
      method: "PUT",
      body: JSON.stringify(patch),
    })
  }

  /** Checks GitHub Releases for a newer version of Loreloom via POST /api/updates/check. */
  async checkForUpdates(
    options: { force?: boolean; includePrereleases?: boolean; platform?: string; arch?: string } = {},
    signal?: AbortSignal
  ): Promise<UpdateCheckResponse> {
    const body = {
      ...(options.force !== undefined ? { force: options.force } : {}),
      ...(options.includePrereleases !== undefined ? { includePrereleases: options.includePrereleases } : {}),
      ...(options.platform?.trim() ? { platform: options.platform.trim() } : {}),
      ...(options.arch?.trim() ? { arch: options.arch.trim() } : {}),
    }
    return this.requestJson<UpdateCheckResponse>("/api/updates/check", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    })
  }

  /** Lists local directories and Markdown files for the picker via GET /api/fs/browse. */
  async browseDirectory(dirPath?: string, signal?: AbortSignal): Promise<DirectoryBrowseResponse> {
    const query = dirPath && dirPath.trim().length > 0 ? `?path=${encodeURIComponent(dirPath)}` : ""
    return this.requestJson<DirectoryBrowseResponse>(`/api/fs/browse${query}`, { method: "GET", signal })
  }

  /** Resolves a local folder or Markdown file path into a workspace root + optional relative file path. */
  async resolveTarget(targetPath: string): Promise<ResolveTargetResponse> {
    const body: ResolveTargetRequest = { path: targetPath }
    return this.requestJson<ResolveTargetResponse>("/api/workspace/resolve-target", {
      method: "POST",
      body: JSON.stringify(body),
    })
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

  /** Initializes the currently open plain folder as a Loreloom workspace via POST /api/workspace/initialize. */
  async initializeWorkspace(): Promise<WorkspaceStateResponse> {
    return this.requestJson<WorkspaceStateResponse>("/api/workspace/initialize", {
      method: "POST",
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
      ...(options.workspacePath !== undefined ? { workspacePath: options.workspacePath } : {}),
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

  /** Atomically deletes a Blueprint section (and its descendants) along with any linked Draft lines via POST /api/article/delete-section. */
  async deleteSection(request: DeleteSectionRequest): Promise<DeleteSectionResponse> {
    return this.requestJson<DeleteSectionResponse>("/api/article/delete-section", {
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

  /** Permanently deletes a file or folder inside the active workspace via DELETE /api/workspace/entry. */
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

  /** Resets studio settings to defaults via POST /api/settings/reset. */
  async resetSettings(): Promise<SettingsResponse> {
    return this.requestJson<SettingsResponse>("/api/settings/reset", {
      method: "POST",
      body: JSON.stringify({}),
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

  /** Switches an article's active chat thread to a saved session via POST /api/agent/session/select. */
  async selectAgentSession(filePath: string, sessionId: string): Promise<AgentChatResponse> {
    const body: SelectChatSessionRequest = { path: filePath, sessionId }
    return this.requestJson<AgentChatResponse>("/api/agent/session/select", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** Deletes a saved chat session for an article via DELETE /api/agent/session. */
  async deleteAgentSession(filePath: string, sessionId: string): Promise<DeleteChatSessionResponse> {
    const params = new URLSearchParams({ path: filePath, sessionId })
    return this.requestJson<DeleteChatSessionResponse>(`/api/agent/session?${params.toString()}`, {
      method: "DELETE",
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

  /** Accepts all pending proposals for an article in one locked batch via POST /api/proposals/accept-all. */
  async acceptAllProposals(path: string, proposalIds?: string[]): Promise<AcceptAllProposalsResponse> {
    return this.requestJson<AcceptAllProposalsResponse>("/api/proposals/accept-all", {
      method: "POST",
      body: JSON.stringify({
        path,
        ...(proposalIds !== undefined ? { proposalIds } : {}),
      }),
    })
  }

  /** Rejects a pending proposal without touching disk or history via POST /api/proposals/:id/reject. */
  async rejectProposal(proposalId: string): Promise<RejectProposalResponse> {
    return this.requestJson<RejectProposalResponse>(`/api/proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: "POST",
    })
  }

  /** Opens a raw SSE EventSource connection to GET /api/events. */
  openEventStream(): EventSourceLike {
    return this.createEventSource(`${this.baseUrl}/api/events`)
  }

  /** Opens an EventSource connection to GET /api/events and returns a cleanup callback. */
  subscribeEvents(handlers: EventSubscriptionHandlers): () => void {
    const source = this.openEventStream()
    const registered: Array<{ eventName: string; listener: SseEventListener }> = []

    for (const eventName of SSE_EVENT_NAMES) {
      const handlerKey = SSE_HANDLER_KEY_BY_EVENT[eventName]
      const listener: SseEventListener = event => {
        const parsed = parseSsePayload<SseEventMap[typeof eventName]>(eventName, event)
        if (!parsed.ok) {
          return
        }
        const handler = handlers[handlerKey] as ((value: SseEventMap[typeof eventName]) => void) | undefined
        handler?.(parsed.payload)
      }
      source.addEventListener(eventName, listener)
      registered.push({ eventName, listener })
    }

    const handleError: SseEventListener = error => {
      handlers.onError?.(error)
    }
    source.addEventListener("error", handleError)
    registered.push({ eventName: "error", listener: handleError })

    return () => {
      for (const { eventName, listener } of registered) {
        source.removeEventListener(eventName, listener)
      }
      source.close()
    }
  }

  private async requestJson<T>(endpoint: string, init: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Loreloom-Client": "1",
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json"
    }

    const fetchFn = this.fetchImpl
    const response = await fetchFn(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    })

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as unknown
      if (
        response.status === 409 &&
        typeof errorBody === "object" &&
        errorBody !== null &&
        "code" in errorBody &&
        (errorBody as FileConflictResponse).code === "FILE_CONFLICT" &&
        "latestFile" in errorBody &&
        (errorBody as FileConflictResponse).latestFile
      ) {
        const conflict = errorBody as FileConflictResponse
        throw new FileConflictApiError(conflict.error, conflict.latestFile)
      }
      const errorCode =
        typeof errorBody === "object" &&
        errorBody !== null &&
        "code" in errorBody &&
        typeof (errorBody as { code?: unknown }).code === "string"
          ? (errorBody as { code: ApiErrorCode }).code
          : undefined
      const errorMessage =
        typeof errorBody === "object" &&
        errorBody !== null &&
        "error" in errorBody &&
        typeof (errorBody as ApiErrorResponse).error === "string" &&
        (errorBody as ApiErrorResponse).error.length > 0
          ? (errorBody as ApiErrorResponse).error
          : `Request failed (${response.status})`
      throw new ApiRequestError(errorMessage, response.status, errorCode)
    }

    if (response.status === 204) {
      return undefined as T
    }

    return (await response.json()) as T
  }
}

export const loreloomApi = new LoreloomApiClient()
