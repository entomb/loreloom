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

/** Payload sent immediately when an SSE client connects to GET /api/events. */
export interface SseConnectedPayload {
  clientId: string
  connectedAt: string
}

/** Periodic keep-alive payload emitted over GET /api/events. */
export interface SseHeartbeatPayload {
  timestamp: string
}

export type SseEventMap = {
  connected: SseConnectedPayload
  heartbeat: SseHeartbeatPayload
}

export type SseEventName = keyof SseEventMap

export type SseEventMessage = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]
