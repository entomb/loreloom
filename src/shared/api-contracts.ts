import type {
  AgentModelRef,
  AgentStatus,
  ArticleSidecar,
  BlueprintNode,
  ChatMessage,
  ChatSessionSummary,
  ChatTarget,
  ChatToolActivity,
  ChatUserAction,
  DiscoveredSkill,
  EditProposal,
  HistoryEntry,
  ParsedMarkdownSection,
  RecentWorkspace,
  RemoteSkillResult,
  SectionGutterItem,
  StudioSettings,
  StudioSettingsPatch,
  WorkspaceInfo,
  WorkspaceTreeNode,
} from "./domain-types.js"

export type ServerMode = "development" | "production"

/** Response returned by GET /api/health. */
export interface HealthResponse {
  status: "ok"
  app: "loreloom"
  version: string
  mode: ServerMode
  uptimeSeconds: number
  timestamp: string
  platform: string
  isWsl: boolean
  wslDistro: string | null
  homePath?: string
}

/** Machine-readable API error codes returned alongside human-readable messages. */
export type ApiErrorCode =
  | "FILE_CONFLICT"
  | "WORKSPACE_MISMATCH"
  | "WORKSPACE_NOT_INITIALIZED"
  | "BLUEPRINT_CONFLICT"
  | "PROPOSAL_CONFLICT"
  | "PROPOSAL_STALE"
  | "PROPOSAL_AMBIGUOUS"
  | "TURN_ACTIVE"
  | "RUNTIME_UNAVAILABLE"
  | "UNTRUSTED_WORKSPACE"
  | "SKILL_DISABLED"
  | "VALIDATION_ERROR"
  | "PAYLOAD_TOO_LARGE"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "INTERNAL_ERROR"

/** Standard JSON error envelope returned by API routes and security guards. */
export type ApiErrorResponse =
  | {
      error: string
      code?: Exclude<ApiErrorCode, "FILE_CONFLICT">
    }
  | FileConflictResponse

/** Single subdirectory entry returned by GET /api/fs/browse. */
export interface DirectoryBrowseEntry {
  name: string
  path: string
  /** True when this directory already contains `.loreloom/workspace.json`. */
  isWorkspace: boolean
}

/** Markdown file entry returned by GET /api/fs/browse for opening individual files. */
export interface DirectoryBrowseFileEntry {
  name: string
  path: string
}

/** Response returned by GET /api/fs/browse for localhost folder and file picking. */
export interface DirectoryBrowseResponse {
  currentPath: string
  parentPath: string | null
  homePath: string
  directories: DirectoryBrowseEntry[]
  /** Supported Markdown files directly inside `currentPath`. */
  files?: DirectoryBrowseFileEntry[]
}

/** Request payload for POST /api/workspace/resolve-target. */
export interface ResolveTargetRequest {
  path: string
}

/** Response returned by POST /api/workspace/resolve-target for a folder or Markdown file path. */
export interface ResolveTargetResponse {
  workspacePath: string
  relativeFilePath: string | null
}

/** Response returned by GET /api/workspace and POST /api/workspace/open. */
export interface WorkspaceStateResponse {
  workspace: WorkspaceInfo | null
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
}

/** Request payload for POST /api/workspace/open. */
export interface OpenWorkspaceRequest {
  path: string
}

/** Response returned by GET/PUT /api/workspace/file and POST /api/workspace/files. */
export interface WorkspaceFileResponse {
  path: string
  content: string
  mtimeMs: number
  hash: string
}

/** Request payload for PUT /api/workspace/file. */
export interface WriteFileRequest {
  path: string
  content: string
  /** Optional SHA-256 hash of the previously loaded version to guard against overwriting external edits. */
  expectedHash?: string
  /** Distinguishes explicit manual saves (eligible for auto-checkpoint) from debounced autosaves. */
  saveSource?: "manual" | "autosave"
  /** Optional active workspace path fence rejecting writes after a workspace switch. */
  workspacePath?: string
}

/** Error response returned with HTTP 409 when PUT /api/workspace/file detects an external disk edit. */
export interface FileConflictResponse {
  error: string
  code: "FILE_CONFLICT"
  latestFile: WorkspaceFileResponse
}

/** Resolution details for a single attached context path (folder or Markdown file). */
export interface ContextPathResolution {
  /** Workspace-relative POSIX path as stored in sidecar.contextPaths. */
  path: string
  /** Whether the path currently resolves to a folder, a Markdown file, or a missing entry on disk. */
  kind: "folder" | "file" | "missing"
  /** Resolved workspace-relative Markdown file paths contributed by this entry. */
  resolvedFiles: string[]
  /** Number of Markdown files resolved from this entry. */
  fileCount: number
}

/** Response returned by GET /api/article, PUT /api/article/context, PUT /api/article/blueprint, and POST /api/article/reconcile. */
export interface ArticleSidecarResponse {
  sidecar: ArticleSidecar
  /** Monotonic optimistic-concurrency revision token for the article's Blueprint state. */
  revision: string
  /** False when returning an unsaved virtual default (not yet written to .loreloom/articles/). */
  persisted: boolean
  /** Deduplicated sorted workspace-relative POSIX paths of all resolved Markdown context files. */
  resolvedContextFiles: string[]
  /** Per-entry breakdown for showing folder/file counts and missing-path warnings in the UI. */
  contextResolutions: ContextPathResolution[]
  /** Optional top `# H1` article title parsed from the Markdown file. */
  articleTitle: string | null
  /** Parsed heading sections extracted from the active Markdown file. */
  sections: ParsedMarkdownSection[]
  /** Ordered blueprint-to-draft section mappings for the Draft outline gutter. */
  sectionGutter: SectionGutterItem[]
  /** True when linked blueprint nodes match the Markdown file's current section order and heading depth. */
  orderMatchesDraft: boolean
}

/** Request payload for PUT /api/article/context. */
export interface UpdateArticleContextRequest {
  path: string
  contextPaths: string[]
  thesis?: string
}

/** Request payload for PUT /api/article/blueprint. */
export interface UpdateArticleBlueprintRequest {
  path: string
  nodes: BlueprintNode[]
  thesis?: string
  /** Optional optimistic-concurrency revision token returned by the latest ArticleSidecarResponse. */
  expectedRevision?: string
  /** Optional active workspace path fence rejecting writes after a workspace switch. */
  workspacePath?: string
}

/** Request payload for POST /api/article/reorder-draft. */
export interface ReorderDraftRequest {
  path: string
  /** Optional SHA-256 hash of the previously loaded Markdown file to guard against overwriting external edits. */
  expectedHash?: string
  /** Optional active workspace path fence rejecting writes after a workspace switch. */
  workspacePath?: string
}

/** Response returned by POST /api/article/reorder-draft. */
export interface ReorderDraftResponse {
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse
  changed: boolean
  /** Non-fatal warning when isolated Git history snapshot/commit failed after writing disk. */
  historyWarning?: string
}

/** Request payload for POST /api/article/delete-section. */
export interface DeleteSectionRequest {
  path: string
  nodeId: string
  /** Optional SHA-256 hash of the previously loaded Markdown file to guard against overwriting external edits. */
  expectedHash?: string
  /** Optional optimistic-concurrency revision token returned by the latest ArticleSidecarResponse. */
  expectedRevision?: string
  /** Optional active workspace path fence rejecting writes after a workspace switch. */
  workspacePath?: string
}

/** Response returned by POST /api/article/delete-section. */
export interface DeleteSectionResponse {
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse
  /** True when linked Draft Markdown lines were removed from disk (false for Blueprint-only nodes). */
  changed: boolean
  /** Non-fatal warning when isolated Git history snapshot/commit failed after writing disk. */
  historyWarning?: string
}

/** Request payload for POST /api/article/reconcile. */
export interface ReconcileArticleRequest {
  path: string
  /** When true, aligns existing linked blueprint node parenting and order to the Markdown file's hierarchy. */
  adoptDraftOrder?: boolean
}

/** Request payload for POST /api/workspace/files. */
export interface CreateFileRequest {
  path: string
  content?: string
}

/** Request payload for POST /api/workspace/folders. */
export interface CreateFolderRequest {
  path: string
}

/** Response returned by POST /api/workspace/folders. */
export interface CreateFolderResponse {
  path: string
}

/** Request payload for POST /api/workspace/move. */
export interface MoveEntryRequest {
  from: string
  to: string
}

/** Response returned by POST /api/workspace/move. */
export interface MoveEntryResponse {
  from: string
  to: string
}

/** Response returned by DELETE /api/workspace/entry. */
export interface DeleteEntryResponse {
  path: string
}

/** Single literal text match within a workspace Markdown file. */
export interface WorkspaceSearchMatch {
  /** 1-based line number within the file. */
  line: number
  /** 1-based character column where the match starts inside `lineText`. */
  column: number
  /** Full text of the matching line (without trailing line endings). */
  lineText: string
  /** Character length of the matched substring. */
  matchLength: number
}

/** Grouped full-text search matches for a single workspace Markdown file. */
export interface WorkspaceSearchFileResult {
  /** Workspace-relative POSIX path, e.g. "posts/launch.md". */
  path: string
  /** File basename, e.g. "launch.md". */
  name: string
  matches: WorkspaceSearchMatch[]
}

/** Response returned by GET /api/workspace/search. */
export interface WorkspaceSearchResponse {
  query: string
  caseSensitive: boolean
  files: WorkspaceSearchFileResult[]
  totalMatches: number
  truncated: boolean
}

/** Filesystem change kind emitted inside workspace:changed SSE frames. */
export type WorkspaceChangeEventType = "add" | "change" | "unlink" | "addDir" | "unlinkDir"

/** Single debounced filesystem change item within a workspace:changed SSE payload. */
export interface WorkspaceChangeItem {
  type: WorkspaceChangeEventType
  path: string
}

/** Payload sent immediately when an SSE client connects to GET /api/events. */
export interface SseConnectedPayload {
  clientId: string
  connectedAt: string
}

/** Periodic keep-alive payload emitted over GET /api/events. */
export interface SseHeartbeatPayload {
  timestamp: string
}

/** Debounced filesystem notification emitted over GET /api/events when workspace content changes. */
export interface SseWorkspaceChangedPayload {
  workspacePath: string
  events: WorkspaceChangeItem[]
  timestamp: string
}

/** Notification emitted over GET /api/events when an open folder is initialized as a Loreloom workspace. */
export interface SseWorkspaceInitializedPayload {
  workspace: WorkspaceInfo
  timestamp: string
}

/** Comparison target when inspecting a historical revision diff. */
export type HistoryDiffAgainst = "parent" | "current"

/** Response returned by GET /api/history. */
export interface HistoryListResponse {
  path: string
  entries: HistoryEntry[]
}

/** Request payload for POST /api/history/checkpoint. */
export interface HistoryCheckpointRequest {
  path: string
  message?: string
}

/** Response returned by POST /api/history/checkpoint. */
export interface HistoryCheckpointResponse {
  path: string
  committed: boolean
  sha: string | null
  entry: HistoryEntry | null
}

/** Response returned by GET /api/history/diff. */
export interface HistoryDiffResponse {
  sha: string
  shortSha: string
  relPath: string
  against: HistoryDiffAgainst
  revisionContent: string
  compareContent: string
  unifiedDiff: string
}

/** Request payload for POST /api/history/restore. */
export interface HistoryRestoreRequest {
  path: string
  sha: string
  /** Optional SHA-256 hash of the currently loaded Markdown file to guard against overwriting external edits. */
  expectedHash?: string
  /** Optional active workspace path fence rejecting restores after a workspace switch. */
  workspacePath?: string
}

/** Response returned by POST /api/history/restore. */
export interface HistoryRestoreResponse {
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse
  restoredFromSha: string
  entry: HistoryEntry | null
  /** Non-fatal warning when isolated Git history snapshot/commit failed after writing disk. */
  historyWarning?: string
}

/** Response returned by GET /api/agent/status. */
export type AgentStatusResponse = AgentStatus

/** Response returned by GET /api/agent/chat. */
export interface AgentChatResponse {
  path: string
  articleId: string | null
  sessionId: string | null
  sessions?: ChatSessionSummary[]
  isBusy: boolean
  activeMessageId: string | null
  messages: ChatMessage[]
  proposals: EditProposal[]
}

/** Request payload for POST /api/agent/chat. */
export interface SendChatRequest {
  path: string
  message: string
  model?: AgentModelRef
  target?: ChatTarget
  action?: ChatUserAction
  /** Optional turn-scoped skill IDs invoked inline via `$skill` in chat. */
  skillIds?: string[]
}

/** Response returned by POST /api/agent/chat when a turn is started. */
export interface SendChatResponse {
  path: string
  sessionId: string
  userMessage: ChatMessage
  assistantMessageId: string
  isBusy: boolean
}

/** Request payload for POST /api/agent/cancel. */
export interface CancelChatRequest {
  path: string
}

/** Response returned by POST /api/agent/cancel. */
export interface CancelChatResponse {
  path: string
  cancelled: boolean
}

/** Request payload for POST /api/agent/reset. */
export interface ResetChatRequest {
  path: string
}

/** Response returned by POST /api/agent/reset when an article chat session is cleared. */
export interface ResetChatResponse {
  path: string
  previousSessionId: string | null
  reset: true
}

/** Request payload for POST /api/agent/session/select. */
export interface SelectChatSessionRequest {
  path: string
  sessionId: string
}

/** Response returned by DELETE /api/agent/session when removing a saved per-file chat session. */
export interface DeleteChatSessionResponse {
  path: string
  sessionId: string
  activeSessionId: string | null
  sessions: ChatSessionSummary[]
}

/** Response returned by GET /api/proposals. */
export interface ProposalListResponse {
  path: string
  proposals: EditProposal[]
}

/** Response returned by POST /api/proposals/:id/accept. */
export interface AcceptProposalResponse {
  proposal: EditProposal
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse
  historyEntry: HistoryEntry | null
  /** Non-fatal warning when isolated Git history snapshot/commit failed after applying the proposal. */
  historyWarning?: string
}

/** Response returned by POST /api/proposals/:id/reject. */
export interface RejectProposalResponse {
  proposal: EditProposal
}

/** Request body for POST /api/proposals/accept-all. */
export interface AcceptAllProposalsRequest {
  path: string
  /** Optional explicit ordered proposal IDs to apply; defaults to all currently pending proposals for `path`. */
  proposalIds?: string[]
  workspacePath?: string
}

/** Per-proposal failure entry returned when part of a batch accept cannot be applied cleanly. */
export interface FailedProposalItem {
  proposalId: string
  error: string
  code?: ApiErrorCode
}

/** Response returned by POST /api/proposals/accept-all. */
export interface AcceptAllProposalsResponse {
  path: string
  accepted: EditProposal[]
  failed: FailedProposalItem[]
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse
  historyEntry: HistoryEntry | null
  historyWarning?: string
}

/** Streaming assistant text delta emitted over GET /api/events. */
export interface SseAgentDeltaPayload {
  path: string
  sessionId: string
  messageId: string
  delta: string
  text: string
  timestamp: string
}

/** Live tool-call lifecycle update emitted over GET /api/events. */
export interface SseAgentToolPayload {
  path: string
  sessionId: string
  messageId: string
  tool: ChatToolActivity
  timestamp: string
}

/** Turn lifecycle status change emitted over GET /api/events. */
export interface SseAgentStatusPayload {
  path: string
  sessionId: string | null
  isBusy: boolean
  messageId: string | null
  status: "busy" | "idle" | "cancelled" | "error" | "reset"
  error?: string
  timestamp: string
}

/** Full message snapshot emitted over GET /api/events when a turn starts, updates, or completes. */
export interface SseAgentMessagePayload {
  path: string
  sessionId: string
  message: ChatMessage
  timestamp: string
}

/** Notification emitted over GET /api/events when an MCP tool creates a pending EditProposal. */
export interface SseProposalCreatedPayload {
  proposal: EditProposal
  filePath: string
  workspacePath?: string
  timestamp: string
}

/** Notification emitted over GET /api/events when an EditProposal status changes. */
export interface SseProposalUpdatedPayload {
  proposal: EditProposal
  filePath: string
  workspacePath?: string
  timestamp: string
}

/** Notification emitted over GET /api/events when an article sidecar is persisted or remapped. */
export interface SseArticleUpdatedPayload {
  articleId: string
  filePath: string
  workspacePath?: string
  updatedAt: string
}

/** Notification emitted over GET /api/events when a commit is recorded in `.loreloom/history.git`. */
export interface SseHistoryUpdatedPayload {
  path: string
  sha: string
  message: string
  workspacePath?: string
  timestamp: string
}

/** Response returned by GET /api/settings, PUT /api/settings, and POST /api/settings/reset. */
export interface SettingsResponse {
  settings: StudioSettings
  updatedAt: string
}

/** Request payload for PUT /api/settings. */
export type UpdateSettingsRequest = StudioSettingsPatch

/** Notification emitted over GET /api/events when studio settings are updated or reset. */
export interface SseSettingsUpdatedPayload {
  settings: StudioSettings
  timestamp: string
}

/** Response returned by GET /api/skills listing discovered and installed skills. */
export interface SkillsListResponse {
  skills: DiscoveredSkill[]
  enabledSkillIds: string[]
  managedSkillsDir: string
  updatedAt: string
}

/** Response returned by GET /api/skills/search?q=... querying skills.sh. */
export interface SkillsSearchResponse {
  query: string
  results: RemoteSkillResult[]
}

/** Request payload for POST /api/skills/install. */
export interface InstallSkillRequest {
  packageRef: string
  enable?: boolean
}

/** Response returned by POST /api/skills/install after installing a remote skill. */
export interface InstallSkillResponse {
  skill: DiscoveredSkill
  skills: DiscoveredSkill[]
  enabledSkillIds: string[]
}

/** Response returned by DELETE /api/skills/:id after removing a Loreloom-managed skill. */
export interface RemoveSkillResponse {
  removedId: string
  skills: DiscoveredSkill[]
  enabledSkillIds: string[]
}

/** Response returned by GET /api/skills/:id/content for inspecting SKILL.md instructions. */
export interface SkillContentResponse {
  skill: DiscoveredSkill
  content: string
}

/** Notification emitted over GET /api/events when managed skills are installed or removed. */
export interface SseSkillsUpdatedPayload {
  skills: DiscoveredSkill[]
  enabledSkillIds: string[]
  timestamp: string
}

/** Single downloadable installer file attached to a GitHub Release. */
export interface ReleaseAssetInfo {
  name: string
  downloadUrl: string
  sizeBytes: number
}

/** Latest GitHub Release metadata surfaced by the in-app update checker. */
export interface ReleaseUpdateInfo {
  version: string
  tagName: string
  name: string
  releaseUrl: string
  publishedAt: string | null
  prerelease: boolean
  notes: string
  assets: ReleaseAssetInfo[]
  /** Best-matching direct installer asset for the active OS/arch, or null if none matches. */
  recommendedAsset: ReleaseAssetInfo | null
}

/** Outcome of checking GitHub Releases for a newer Loreloom version. */
export type UpdateCheckStatus = "up-to-date" | "update-available" | "unavailable" | "error"

/** Response returned by GET /api/updates/check. */
export interface UpdateCheckResponse {
  status: UpdateCheckStatus
  currentVersion: string
  latest: ReleaseUpdateInfo | null
  checkedAt: string
  cached: boolean
  error: string | null
}

/** Persisted vertical split percentages for the center editor and pending diff review panel. */
export interface DiffReviewSplitLayoutState {
  "center-editor": number
  "center-diff-review": number
}

/** Durable per-workspace UI navigation state persisted across Electron port restarts. */
export interface WorkspaceUiState {
  openTabs: string[]
  recentFilePaths: string[]
  lastActiveFilePath: string | null
}

/** Partial per-workspace UI navigation state update payload. */
export interface WorkspaceUiStatePatch {
  openTabs?: string[]
  recentFilePaths?: string[]
  lastActiveFilePath?: string | null
}

/** Durable studio UI session state persisted server-side under `~/.config/loreloom/ui-state.json`. */
export interface UiSessionState {
  version: 1
  lastWorkspacePath: string | null
  workspaces: Record<string, WorkspaceUiState>
  selectedAgentModel: AgentModelRef | null
  diffReviewSplitLayout: DiffReviewSplitLayoutState | null
  updatedAt: string
}

/** Response returned by GET /api/ui-state and PUT /api/ui-state. */
export type UiStateResponse = UiSessionState

/** Partial merge patch accepted by PUT /api/ui-state. */
export interface UpdateUiStateRequest {
  lastWorkspacePath?: string | null
  workspaces?: Record<string, WorkspaceUiStatePatch | null>
  selectedAgentModel?: AgentModelRef | null
  diffReviewSplitLayout?: DiffReviewSplitLayoutState | null
}

export type SseEventMap = {
  connected: SseConnectedPayload
  heartbeat: SseHeartbeatPayload
  "workspace:changed": SseWorkspaceChangedPayload
  "workspace:initialized": SseWorkspaceInitializedPayload
  "article:updated": SseArticleUpdatedPayload
  "history:updated": SseHistoryUpdatedPayload
  "settings:updated": SseSettingsUpdatedPayload
  "skills:updated": SseSkillsUpdatedPayload
  "agent:delta": SseAgentDeltaPayload
  "agent:tool": SseAgentToolPayload
  "agent:status": SseAgentStatusPayload
  "agent:message": SseAgentMessagePayload
  "proposal:created": SseProposalCreatedPayload
  "proposal:updated": SseProposalUpdatedPayload
}

export type SseEventName = keyof SseEventMap

export type SseEventMessage = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]
