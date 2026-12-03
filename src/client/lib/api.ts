import type {
  ApiErrorResponse,
  CreateFileRequest,
  CreateFolderRequest,
  CreateFolderResponse,
  DeleteEntryResponse,
  DirectoryBrowseResponse,
  HealthResponse,
  MoveEntryRequest,
  MoveEntryResponse,
  OpenWorkspaceRequest,
  SseConnectedPayload,
  SseHeartbeatPayload,
  SseWorkspaceChangedPayload,
  WorkspaceFileResponse,
  WorkspaceStateResponse,
  WriteFileRequest,
} from "@shared/api-contracts"

export interface EventSubscriptionHandlers {
  onConnected?: (payload: SseConnectedPayload) => void
  onHeartbeat?: (payload: SseHeartbeatPayload) => void
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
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

  /** Atomically writes a Markdown file via PUT /api/workspace/file. */
  async writeFile(filePath: string, content: string): Promise<WorkspaceFileResponse> {
    const body: WriteFileRequest = { path: filePath, content }
    return this.requestJson<WorkspaceFileResponse>("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify(body),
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

    const handleError = (error: Event): void => {
      handlers.onError?.(error)
    }

    source.addEventListener("connected", handleConnected)
    source.addEventListener("heartbeat", handleHeartbeat)
    source.addEventListener("workspace:changed", handleWorkspaceChanged)
    source.addEventListener("error", handleError)

    return () => {
      source.removeEventListener("connected", handleConnected)
      source.removeEventListener("heartbeat", handleHeartbeat)
      source.removeEventListener("workspace:changed", handleWorkspaceChanged)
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
      const errorBody = (await response.json().catch(() => null)) as ApiErrorResponse | null
      throw new Error(errorBody?.error ?? `Request failed (${response.status})`)
    }

    return (await response.json()) as T
  }
}

export const loreloomApi = new LoreloomApiClient()
