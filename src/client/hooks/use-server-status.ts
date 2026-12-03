import { useEffect, useState } from "react"
import type { HealthResponse } from "@shared/api-contracts"
import { loreloomApi } from "@/lib/api"

export type ConnectionState = "connecting" | "connected" | "reconnecting"

export interface ServerStatus {
  connection: ConnectionState
  health: HealthResponse | null
  lastEventAt: string | null
}

/** Tracks local backend health and SSE stream connectivity through the API adapter. */
export function useServerStatus(): ServerStatus {
  const [connection, setConnection] = useState<ConnectionState>("connecting")
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [lastEventAt, setLastEventAt] = useState<string | null>(null)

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
