import type { RecentWorkspace, WorkspaceInfo, WorkspaceTreeNode } from "./domain-types.js"

export type ServerMode = "development" | "production"

/** Response returned by GET /api/health. */
export interface HealthResponse {
  status: "ok"
  app: "loreloom"
  version: string
  mode: ServerMode
  uptimeSeconds: number
  timestamp: string
}

/** Standard JSON error envelope returned by API routes and security guards. */
export interface ApiErrorResponse {
  error: string
}

/** Single subdirectory entry returned by GET /api/fs/browse. */
export interface DirectoryBrowseEntry {
  name: string
  path: string
  /** True when this directory already contains a .loreloom metadata folder. */
  isWorkspace: boolean
}

/** Response returned by GET /api/fs/browse for localhost folder picking. */
export interface DirectoryBrowseResponse {
  currentPath: string
  parentPath: string | null
  homePath: string
  directories: DirectoryBrowseEntry[]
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
  trashedPath: string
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

export type SseEventMap = {
  connected: SseConnectedPayload
  heartbeat: SseHeartbeatPayload
  "workspace:changed": SseWorkspaceChangedPayload
}

export type SseEventName = keyof SseEventMap

export type SseEventMessage = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]
