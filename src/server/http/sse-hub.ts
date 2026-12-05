import crypto from "node:crypto"
import type { Request, Response } from "express"
import type { ApiErrorResponse, SseEventMap, SseEventName } from "../../shared/api-contracts.js"

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const DEFAULT_MAX_CLIENTS = 32
const DEFAULT_MAX_CLIENT_BUFFER_BYTES = 256 * 1024
const DEFAULT_MAX_CONSECUTIVE_BACKPRESSURE = 3

export interface SseHubOptions {
  heartbeatIntervalMs?: number
  /** Maximum concurrent SSE subscribers before returning HTTP 503 (defaults to 32). */
  maxClients?: number
  /** Per-client buffered byte ceiling before evicting a stalled subscriber (defaults to 256 KB). */
  maxClientBufferBytes?: number
  /** Maximum consecutive backpressure (`write() === false`) writes before evicting a stalled subscriber. */
  maxConsecutiveBackpressure?: number
}

interface SseClientEntry {
  id: string
  res: Response
  consecutiveBackpressure: number
  onDrain: () => void
}

function formatSseFrame<K extends SseEventName>(eventId: number, event: K, data: SseEventMap[K]): string {
  return `id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * Manages Server-Sent Event connections, periodic heartbeats, subscriber limits,
 * backpressure eviction, and monotonically numbered typed event broadcasts.
 */
export class SseHub {
  private readonly clients = new Map<string, SseClientEntry>()
  private readonly heartbeatIntervalMs: number
  private readonly maxClients: number
  private readonly maxClientBufferBytes: number
  private readonly maxConsecutiveBackpressure: number
  private heartbeatTimer: NodeJS.Timeout | null = null
  private eventSeq = 0

  constructor(options: SseHubOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.maxClients = Math.max(1, options.maxClients ?? DEFAULT_MAX_CLIENTS)
    this.maxClientBufferBytes = Math.max(1024, options.maxClientBufferBytes ?? DEFAULT_MAX_CLIENT_BUFFER_BYTES)
    this.maxConsecutiveBackpressure = Math.max(
      1,
      options.maxConsecutiveBackpressure ?? DEFAULT_MAX_CONSECUTIVE_BACKPRESSURE
    )
  }

  /** Upgrades an Express request/response pair into a long-lived SSE stream, enforcing `maxClients`. */
  handleConnection(req: Request, res: Response): void {
    if (this.clients.size >= this.maxClients) {
      const payload: ApiErrorResponse = {
        error: "Too many active event stream subscribers.",
      }
      res.status(503).json(payload)
      return
    }

    const clientId = crypto.randomUUID()

    res.status(200)
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("Connection", "keep-alive")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders()

    const entry: SseClientEntry = {
      id: clientId,
      res,
      consecutiveBackpressure: 0,
      onDrain: () => {
        entry.consecutiveBackpressure = 0
      },
    }

    this.clients.set(clientId, entry)
    this.ensureHeartbeatRunning()

    res.on("drain", entry.onDrain)
    res.on("error", () => {
      this.dropClient(clientId, true)
    })
    res.on("close", () => {
      this.removeClient(clientId)
    })
    req.on("close", () => {
      this.removeClient(clientId)
    })

    const frame = formatSseFrame(this.nextEventId(), "connected", {
      clientId,
      connectedAt: new Date().toISOString(),
    })
    this.writeFrameToClient(entry, frame)
  }

  /** Broadcasts a monotonically numbered typed event frame to every active SSE subscriber. */
  broadcast<K extends SseEventName>(event: K, data: SseEventMap[K]): void {
    const eventId = this.nextEventId()
    const frame = formatSseFrame(eventId, event, data)

    for (const entry of this.clients.values()) {
      if (entry.res.writableEnded || entry.res.destroyed) {
        this.removeClient(entry.id)
        continue
      }
      this.writeFrameToClient(entry, frame)
    }
  }

  /** Returns the current number of active SSE subscribers. */
  getClientCount(): number {
    return this.clients.size
  }

  /** Returns the last emitted monotonic SSE event sequence number. */
  getLastEventId(): number {
    return this.eventSeq
  }

  /** Stops heartbeats and cleanly terminates all active SSE streams for server shutdown. */
  closeAll(): void {
    this.stopHeartbeat()
    for (const entry of this.clients.values()) {
      entry.res.off?.("drain", entry.onDrain)
      if (!entry.res.writableEnded && !entry.res.destroyed) {
        try {
          entry.res.end()
        } catch {
          // Ignore teardown errors on already-closed sockets.
        }
      }
    }
    this.clients.clear()
  }

  private nextEventId(): number {
    this.eventSeq += 1
    return this.eventSeq
  }

  private removeClient(clientId: string): void {
    const entry = this.clients.get(clientId)
    if (!entry) {
      return
    }
    entry.res.off?.("drain", entry.onDrain)
    this.clients.delete(clientId)
    if (this.clients.size === 0) {
      this.stopHeartbeat()
    }
  }

  private dropClient(clientId: string, destroySocket: boolean): void {
    const entry = this.clients.get(clientId)
    if (!entry) {
      return
    }
    this.removeClient(clientId)
    if (destroySocket && !entry.res.destroyed) {
      try {
        entry.res.destroy()
      } catch {
        // Ignore teardown errors on already-failed streams.
      }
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

  private writeFrameToClient(entry: SseClientEntry, frame: string): void {
    const preWriteBuffered = typeof entry.res.writableLength === "number" ? entry.res.writableLength : 0
    if (preWriteBuffered > this.maxClientBufferBytes) {
      this.dropClient(entry.id, true)
      return
    }

    try {
      const ok = entry.res.write(frame)
      const postWriteBuffered = typeof entry.res.writableLength === "number" ? entry.res.writableLength : 0
      if (postWriteBuffered > this.maxClientBufferBytes) {
        this.dropClient(entry.id, true)
        return
      }
      if (ok) {
        entry.consecutiveBackpressure = 0
      } else {
        entry.consecutiveBackpressure += 1
        if (entry.consecutiveBackpressure >= this.maxConsecutiveBackpressure) {
          this.dropClient(entry.id, true)
        }
      }
    } catch {
      this.dropClient(entry.id, true)
    }
  }
}
