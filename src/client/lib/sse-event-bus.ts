import type { SseEventMap, SseEventName } from "@shared/api-contracts"
import type { EventSourceLike, LoreloomTransport, SseEventListener } from "@/lib/api"
import { parseSsePayload, SSE_EVENT_NAMES } from "@/lib/api"

export type ConnectionState = "connecting" | "connected" | "reconnecting"

type UntypedEventHandler = (payload: unknown) => void

/**
 * Owns a single EventSource stream opened through `LoreloomTransport`, fanning out typed
 * SSE frames to domain subscribers and emitting reconnect notifications only when recovering
 * from a dropped stream (`reconnecting` -> `connected`).
 */
export class SseEventBus {
  private readonly transport: Pick<LoreloomTransport, "openEventStream">
  private readonly eventListeners = new Map<SseEventName, Set<UntypedEventHandler>>()
  private readonly connectionListeners = new Set<(state: ConnectionState) => void>()
  private readonly reconnectListeners = new Set<() => void>()

  private source: EventSourceLike | null = null
  private attachedListeners: Array<{ eventName: string; listener: SseEventListener }> = []
  private connectionState: ConnectionState = "connecting"
  private hasConnectedOnce = false

  constructor(transport: Pick<LoreloomTransport, "openEventStream">) {
    this.transport = transport
  }

  /** Returns the current SSE connection state. */
  getConnectionState(): ConnectionState {
    return this.connectionState
  }

  /** Subscribes to a typed SSE event and returns an unsubscribe callback. */
  on<K extends SseEventName>(event: K, handler: (payload: SseEventMap[K]) => void): () => void {
    let handlers = this.eventListeners.get(event)
    if (!handlers) {
      handlers = new Set()
      this.eventListeners.set(event, handlers)
    }
    const wrapped = handler as UntypedEventHandler
    handlers.add(wrapped)

    return () => {
      const current = this.eventListeners.get(event)
      if (!current) {
        return
      }
      current.delete(wrapped)
      if (current.size === 0) {
        this.eventListeners.delete(event)
      }
    }
  }

  /** Subscribes to connection state transitions and returns an unsubscribe callback. */
  onConnectionChange(handler: (state: ConnectionState) => void): () => void {
    this.connectionListeners.add(handler)
    return () => {
      this.connectionListeners.delete(handler)
    }
  }

  /** Subscribes to SSE recovery transitions (`reconnecting` -> `connected` after initial connect). */
  onReconnect(handler: () => void): () => void {
    this.reconnectListeners.add(handler)
    return () => {
      this.reconnectListeners.delete(handler)
    }
  }

  /** Opens the underlying EventSource if not already running. */
  start(): void {
    if (this.source !== null) {
      return
    }

    this.hasConnectedOnce = false
    this.setConnectionState("connecting")

    const source = this.transport.openEventStream()
    this.source = source
    const attached: Array<{ eventName: string; listener: SseEventListener }> = []

    for (const eventName of SSE_EVENT_NAMES) {
      const listener: SseEventListener = event => {
        const parsed = parseSsePayload<SseEventMap[typeof eventName]>(eventName, event)
        if (!parsed.ok) {
          return
        }

        const shouldEmitReconnect = this.hasConnectedOnce && this.connectionState === "reconnecting"
        this.hasConnectedOnce = true
        this.setConnectionState("connected")

        const handlers = this.eventListeners.get(eventName)
        if (handlers) {
          const snapshot = [...handlers]
          for (const handler of snapshot) {
            handler(parsed.payload)
          }
        }

        if (shouldEmitReconnect) {
          const reconnectSnapshot = [...this.reconnectListeners]
          for (const handler of reconnectSnapshot) {
            handler()
          }
        }
      }

      source.addEventListener(eventName, listener)
      attached.push({ eventName, listener })
    }

    const handleError: SseEventListener = () => {
      this.setConnectionState("reconnecting")
    }
    source.addEventListener("error", handleError)
    attached.push({ eventName: "error", listener: handleError })

    this.attachedListeners = attached
  }

  /** Detaches all EventSource listeners and closes the active stream. */
  stop(): void {
    if (this.source === null) {
      return
    }

    for (const { eventName, listener } of this.attachedListeners) {
      this.source.removeEventListener(eventName, listener)
    }
    this.attachedListeners = []
    this.source.close()
    this.source = null
  }

  private setConnectionState(nextState: ConnectionState): void {
    if (this.connectionState === nextState) {
      return
    }
    this.connectionState = nextState
    const listenersSnapshot = [...this.connectionListeners]
    for (const listener of listenersSnapshot) {
      listener(nextState)
    }
  }
}
