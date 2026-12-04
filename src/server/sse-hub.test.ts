import { EventEmitter } from "node:events"
import type { Request, Response } from "express"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SseHub } from "./sse-hub.js"

class MockSseResponse extends EventEmitter {
  statusCode = 0
  writableEnded = false
  destroyed = false
  writableLength = 0
  readonly headers: Record<string, string> = {}
  readonly writes: string[] = []
  jsonPayload: unknown = null
  private readonly onWrite?: (chunk: string, res: MockSseResponse) => boolean

  constructor(onWrite?: (chunk: string, res: MockSseResponse) => boolean) {
    super()
    this.onWrite = onWrite
  }

  status(code: number): this {
    this.statusCode = code
    return this
  }

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value
  }

  flushHeaders(): void {
    // No-op in unit mock.
  }

  json(payload: unknown): this {
    this.jsonPayload = payload
    this.writableEnded = true
    return this
  }

  write(chunk: string): boolean {
    if (this.onWrite) {
      return this.onWrite(chunk, this)
    }
    this.writes.push(chunk)
    return true
  }

  end(): void {
    this.writableEnded = true
  }

  destroy(): void {
    this.destroyed = true
    this.writableEnded = true
  }
}

function connectMockClient(
  hub: SseHub,
  onWrite?: (chunk: string, res: MockSseResponse) => boolean
): { req: EventEmitter; res: MockSseResponse } {
  const req = new EventEmitter()
  const res = new MockSseResponse(onWrite)
  hub.handleConnection(req as unknown as Request, res as unknown as Response)
  return { req, res }
}

describe("SseHub fan-out, heartbeats, backpressure, and lifecycle cleanup", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("fans out monotonic SSE frames to multiple clients and prunes ended/destroyed responses on broadcast", () => {
    const hub = new SseHub({ heartbeatIntervalMs: 0 })

    const clientA = connectMockClient(hub)
    const clientB = connectMockClient(hub)
    const clientC = connectMockClient(hub)
    expect(hub.getClientCount()).toBe(3)

    expect(clientA.res.statusCode).toBe(200)
    expect(clientA.res.headers).toMatchObject({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    expect(clientA.res.writes[0]).toContain("id: 1\nevent: connected\n")
    expect(clientB.res.writes[0]).toContain("id: 2\nevent: connected\n")
    expect(clientC.res.writes[0]).toContain("id: 3\nevent: connected\n")

    // Mark clientB as writableEnded and clientC as destroyed before broadcasting.
    clientB.res.writableEnded = true
    clientC.res.destroyed = true

    hub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:00.000Z" })

    expect(hub.getClientCount()).toBe(1)
    expect(hub.getLastEventId()).toBe(4)
    expect(clientA.res.writes).toHaveLength(2)
    expect(clientA.res.writes[1]).toContain("id: 4\nevent: heartbeat\n")
    expect(clientB.res.writes).toHaveLength(1)
    expect(clientC.res.writes).toHaveLength(1)

    hub.closeAll()
    expect(hub.getClientCount()).toBe(0)
    expect(clientA.res).toMatchObject({ writableEnded: true })
  })

  it("starts heartbeat interval on 0 -> 1 client and stops cleanly on 1 -> 0 clients under fake timers", () => {
    vi.useFakeTimers()
    const hub = new SseHub({ heartbeatIntervalMs: 1_000 })

    // No heartbeats fire while zero clients are connected.
    vi.advanceTimersByTime(5_000)
    expect(hub.getLastEventId()).toBe(0)

    const clientA = connectMockClient(hub)
    const clientB = connectMockClient(hub)
    expect(hub.getClientCount()).toBe(2)

    vi.advanceTimersByTime(2_500)
    // Connected frames (2) + 2 heartbeats at 1000ms and 2000ms.
    expect(clientA.res.writes.filter(w => w.includes("event: heartbeat\n"))).toHaveLength(2)
    expect(clientB.res.writes.filter(w => w.includes("event: heartbeat\n"))).toHaveLength(2)

    // Disconnect clientA via req close; heartbeat keeps running for clientB.
    clientA.req.emit("close")
    expect(hub.getClientCount()).toBe(1)
    vi.advanceTimersByTime(1_000)
    expect(clientB.res.writes.filter(w => w.includes("event: heartbeat\n"))).toHaveLength(3)

    // Disconnect last client via res close -> timer stops completely.
    clientB.res.emit("close")
    expect(hub.getClientCount()).toBe(0)
    const lastIdAtZero = hub.getLastEventId()

    vi.advanceTimersByTime(10_000)
    expect(hub.getLastEventId()).toBe(lastIdAtZero)

    hub.closeAll()
  })

  it("enforces maxClients 503, backpressure eviction with drain recovery, buffer caps, and write-throw cleanup", () => {
    const hub = new SseHub({
      heartbeatIntervalMs: 0,
      maxClients: 3,
      maxClientBufferBytes: 1024,
      maxConsecutiveBackpressure: 2,
    })

    let shouldThrow = false
    const throwing = connectMockClient(hub, (chunk, res) => {
      if (shouldThrow) {
        throw new Error("socket write EPIPE")
      }
      res.writes.push(chunk)
      return true
    })

    let stalledBackpressure = true
    const recovering = connectMockClient(hub, (chunk, res) => {
      res.writes.push(chunk)
      return !stalledBackpressure
    })

    const stalled = connectMockClient(hub, () => false)
    expect(hub.getClientCount()).toBe(3)

    // 4th subscriber exceeds maxClients -> rejected with 503 cleanly.
    const overflow = connectMockClient(hub)
    expect(overflow.res.statusCode).toBe(503)
    expect(overflow.res.jsonPayload).toMatchObject({ error: expect.stringMatching(/Too many/i) })
    expect(hub.getClientCount()).toBe(3)

    // Drain resets recovering's consecutive backpressure counter before next broadcast.
    recovering.res.emit("drain")
    stalledBackpressure = false

    // Broadcast #1: throwing throws & drops; stalled hits 2 consecutive backpressure writes & drops; recovering survives.
    shouldThrow = true
    hub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:01.000Z" })

    expect(throwing.res).toMatchObject({ destroyed: true })
    expect(stalled.res).toMatchObject({ destroyed: true })
    expect(recovering.res.destroyed).toBe(false)
    expect(hub.getClientCount()).toBe(1)
    expect(recovering.res.writes.at(-1)).toContain("id: 4\nevent: heartbeat\n")

    // Pre-write buffer overflow evicts subscriber before calling write().
    const preOverflow = connectMockClient(hub)
    preOverflow.res.writableLength = 2048
    hub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:02.000Z" })
    expect(preOverflow.res).toMatchObject({ destroyed: true })
    expect(hub.getClientCount()).toBe(1)

    // Post-write buffer overflow also evicts subscriber immediately.
    const postOverflow = connectMockClient(hub, (chunk, res) => {
      res.writes.push(chunk)
      res.writableLength = 4096
      return true
    })
    expect(postOverflow.res).toMatchObject({ destroyed: true })
    expect(hub.getClientCount()).toBe(1)

    // Response error event cleans up subscriber without throwing.
    recovering.res.emit("error", new Error("ECONNRESET"))
    expect(hub.getClientCount()).toBe(0)
    expect(recovering.res).toMatchObject({ destroyed: true })
  })
})
