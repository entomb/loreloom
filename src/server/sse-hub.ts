import crypto from "node:crypto"
import type { Request, Response } from "express"
import type { SseEventMap, SseEventName } from "../shared/api-contracts.js"

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000

export interface SseHubOptions {
  heartbeatIntervalMs?: number
}

/**
 * Manages Server-Sent Event connections, periodic heartbeats, and typed event broadcasts.
 */
export class SseHub {
  private readonly clients = new Map<string, Response>()
  private readonly heartbeatIntervalMs: number
  private heartbeatTimer: NodeJS.Timeout | null = null

  constructor(options: SseHubOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  }

  /** Upgrades an Express request/response pair into a long-lived SSE stream. */
  handleConnection(req: Request, res: Response): void {
    const clientId = crypto.randomUUID()

    res.status(200)
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("Connection", "keep-alive")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders()

    this.clients.set(clientId, res)
    this.ensureHeartbeatRunning()

    this.writeEvent(res, "connected", {
      clientId,
      connectedAt: new Date().toISOString(),
    })

    req.on("close", () => {
      this.removeClient(clientId)
    })
  }

  /** Broadcasts a typed event frame to every active SSE subscriber. */
  broadcast<K extends SseEventName>(event: K, data: SseEventMap[K]): void {
    for (const [clientId, res] of this.clients) {
      if (res.writableEnded || res.destroyed) {
        this.removeClient(clientId)
        continue
      }
      this.writeEvent(res, event, data)
    }
  }

  /** Returns the current number of active SSE subscribers. */
  getClientCount(): number {
    return this.clients.size
  }

  /** Stops heartbeats and cleanly terminates all active SSE streams for server shutdown. */
  closeAll(): void {
    this.stopHeartbeat()
    for (const res of this.clients.values()) {
      if (!res.writableEnded) {
        res.end()
      }
    }
    this.clients.clear()
  }

  private removeClient(clientId: string): void {
    this.clients.delete(clientId)
    if (this.clients.size === 0) {
      this.stopHeartbeat()
    }
  }

  private ensureHeartbeatRunning(): void {
    if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0) {
      return
    }

    this.heartbeatTimer = setInterval(() => {
      this.broadcast("heartbeat", { timestamp: new Date().toISOString() })
    }, this.heartbeatIntervalMs)
    // Prevent the keep-alive interval alone from holding the Node event loop open during tests.
    this.heartbeatTimer.unref()
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) {
      return
    }
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private writeEvent<K extends SseEventName>(res: Response, event: K, data: SseEventMap[K]): void {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
}
