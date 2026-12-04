import { createContext, useContext, useEffect, useMemo, useRef } from "react"
import type { ReactNode } from "react"
import type { SseEventMap, SseEventName } from "@shared/api-contracts"
import type { LoreloomTransport } from "@/lib/api"
import { loreloomApi } from "@/lib/api"
import { SseEventBus } from "@/lib/sse-event-bus"

export interface LoreloomClientContextValue {
  api: LoreloomTransport
  sseBus: SseEventBus
}

const defaultSseEventBus = new SseEventBus(loreloomApi)

/** Context exposing the active `LoreloomTransport` and shared `SseEventBus`. */
export const LoreloomClientContext = createContext<LoreloomClientContextValue>({
  api: loreloomApi,
  sseBus: defaultSseEventBus,
})

export interface LoreloomClientProviderProps {
  api?: LoreloomTransport
  sseBus?: SseEventBus
  /** Automatically starts/stops `sseBus` with provider mount lifecycle (defaults to true). */
  autoStartSse?: boolean
  children?: ReactNode
}

/**
 * Provides the injectable Loreloom HTTP transport and typed SSE bus to hooks and components.
 * Defaults to the production `loreloomApi` singleton and manages the shared SSE stream lifecycle.
 */
export function LoreloomClientProvider({
  api = loreloomApi,
  sseBus,
  autoStartSse = true,
  children,
}: LoreloomClientProviderProps) {
  const effectiveBus = useMemo(() => {
    if (sseBus) {
      return sseBus
    }
    if (api === loreloomApi) {
      return defaultSseEventBus
    }
    return new SseEventBus(api)
  }, [api, sseBus])

  useEffect(() => {
    if (!autoStartSse) {
      return
    }
    effectiveBus.start()
    return () => {
      effectiveBus.stop()
    }
  }, [autoStartSse, effectiveBus])

  const contextValue = useMemo<LoreloomClientContextValue>(() => ({ api, sseBus: effectiveBus }), [api, effectiveBus])

  return <LoreloomClientContext.Provider value={contextValue}>{children}</LoreloomClientContext.Provider>
}

/** Returns the active `LoreloomTransport` from `LoreloomClientContext`. */
export function useLoreloomApi(): LoreloomTransport {
  return useContext(LoreloomClientContext).api
}

/** Returns the active `SseEventBus` from `LoreloomClientContext`. */
export function useSseEventBus(): SseEventBus {
  return useContext(LoreloomClientContext).sseBus
}

/** Alias for `useSseEventBus` returning the active `SseEventBus`. */
export function useSseBus(): SseEventBus {
  return useSseEventBus()
}

/** Subscribes to a typed SSE event on the active `SseEventBus`, invoking the latest handler ref. */
export function useSseEvent<K extends SseEventName>(
  event: K,
  handler: ((payload: SseEventMap[K]) => void) | undefined
): void {
  const sseBus = useSseEventBus()
  const handlerRef = useRef(handler)

  useEffect(() => {
    handlerRef.current = handler
  }, [handler])

  const isActive = handler !== undefined
  useEffect(() => {
    if (!isActive) {
      return
    }
    return sseBus.on(event, payload => {
      handlerRef.current?.(payload)
    })
  }, [event, isActive, sseBus])
}

/** Subscribes to SSE reconnect recoveries (`reconnecting` -> `connected`) on the active `SseEventBus`. */
export function useSseReconnect(handler: (() => void) | undefined): void {
  const sseBus = useSseEventBus()
  const handlerRef = useRef(handler)

  useEffect(() => {
    handlerRef.current = handler
  }, [handler])

  const isActive = handler !== undefined
  useEffect(() => {
    if (!isActive) {
      return
    }
    return sseBus.onReconnect(() => {
      handlerRef.current?.()
    })
  }, [isActive, sseBus])
}
