import type { ApiErrorResponse, HealthResponse, SseConnectedPayload, SseHeartbeatPayload } from "@shared/api-contracts"

export interface EventSubscriptionHandlers {
  onConnected?: (payload: SseConnectedPayload) => void
  onHeartbeat?: (payload: SseHeartbeatPayload) => void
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
    const response = await fetch(`${this.baseUrl}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    })

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as ApiErrorResponse | null
      throw new Error(errorBody?.error ?? `Health request failed (${response.status})`)
    }

    return (await response.json()) as HealthResponse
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

    const handleError = (error: Event): void => {
      handlers.onError?.(error)
    }

    source.addEventListener("connected", handleConnected)
    source.addEventListener("heartbeat", handleHeartbeat)
    source.addEventListener("error", handleError)

    return () => {
      source.removeEventListener("connected", handleConnected)
      source.removeEventListener("heartbeat", handleHeartbeat)
      source.removeEventListener("error", handleError)
      source.close()
    }
  }
}

export const loreloomApi = new LoreloomApiClient()
