import { useEffect, useRef, useState } from "react"
import type {
  HealthResponse,
  SseArticleUpdatedPayload,
  SseHistoryUpdatedPayload,
  SseWorkspaceChangedPayload,
} from "@shared/api-contracts"
import { loreloomApi } from "@/lib/api"

export type ConnectionState = "connecting" | "connected" | "reconnecting"

export interface UseServerStatusOptions {
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
  onArticleUpdated?: (payload: SseArticleUpdatedPayload) => void
  onHistoryUpdated?: (payload: SseHistoryUpdatedPayload) => void
}

export interface ServerStatus {
  connection: ConnectionState
  health: HealthResponse | null
  lastEventAt: string | null
}

/** Tracks local backend health and SSE stream connectivity through the API adapter. */
export function useServerStatus(options: UseServerStatusOptions = {}): ServerStatus {
  const [connection, setConnection] = useState<ConnectionState>("connecting")
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [lastEventAt, setLastEventAt] = useState<string | null>(null)

  const onWorkspaceChangedRef = useRef(options.onWorkspaceChanged)
  const onArticleUpdatedRef = useRef(options.onArticleUpdated)
  const onHistoryUpdatedRef = useRef(options.onHistoryUpdated)

  useEffect(() => {
    onWorkspaceChangedRef.current = options.onWorkspaceChanged
    onArticleUpdatedRef.current = options.onArticleUpdated
    onHistoryUpdatedRef.current = options.onHistoryUpdated
  }, [options.onArticleUpdated, options.onHistoryUpdated, options.onWorkspaceChanged])

  useEffect(() => {
    const controller = new AbortController()

    void loreloomApi
      .getHealth(controller.signal)
      .then(response => {
        setHealth(response)
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn("Unable to reach /api/health:", error)
        }
      })

    const unsubscribe = loreloomApi.subscribeEvents({
      onConnected: payload => {
        setConnection("connected")
        setLastEventAt(payload.connectedAt)
      },
      onHeartbeat: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
      },
      onWorkspaceChanged: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onWorkspaceChangedRef.current?.(payload)
      },
      onArticleUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.updatedAt)
        onArticleUpdatedRef.current?.(payload)
      },
      onHistoryUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onHistoryUpdatedRef.current?.(payload)
      },
      onError: () => {
        setConnection("reconnecting")
      },
    })

    return () => {
      controller.abort()
      unsubscribe()
    }
  }, [])

  return { connection, health, lastEventAt }
}
