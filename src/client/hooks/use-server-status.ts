import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import type { HealthResponse } from "@shared/api-contracts"
import { useLoreloomApi, useSseEventBus } from "@/lib/api-context"
import type { ConnectionState } from "@/lib/sse-event-bus"

export type { ConnectionState } from "@/lib/sse-event-bus"

export interface ServerStatus {
  connection: ConnectionState
  health: HealthResponse | null
}

/** Tracks local backend health and SSE stream connectivity through `LoreloomClientProvider`. */
export function useServerStatus(): ServerStatus {
  const api = useLoreloomApi()
  const sseBus = useSseEventBus()
  const [health, setHealth] = useState<HealthResponse | null>(null)

  const subscribeConnection = useCallback(
    (onStoreChange: () => void) => sseBus.onConnectionChange(onStoreChange),
    [sseBus]
  )
  const getConnectionSnapshot = useCallback(() => sseBus.getConnectionState(), [sseBus])
  const connection = useSyncExternalStore(subscribeConnection, getConnectionSnapshot, getConnectionSnapshot)

  useEffect(() => {
    const controller = new AbortController()

    void api
      .getHealth(controller.signal)
      .then(response => {
        setHealth(response)
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn("Unable to reach /api/health:", error)
        }
      })

    return () => {
      controller.abort()
    }
  }, [api])

  return { connection, health }
}
