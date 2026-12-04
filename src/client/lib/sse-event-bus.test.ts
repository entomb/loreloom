import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  ArticleSidecarResponse,
  HealthResponse,
  SseAgentDeltaPayload,
  SseArticleUpdatedPayload,
} from "@shared/api-contracts"
import { useArticle } from "@/hooks/use-article"
import { useServerStatus } from "@/hooks/use-server-status"
import { useSseEvent, useSseReconnect } from "@/lib/api-context"
import { SseEventBus } from "@/lib/sse-event-bus"
import type { ConnectionState } from "@/lib/sse-event-bus"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

function makeHealth(overrides: Partial<HealthResponse> = {}): HealthResponse {
  return {
    status: "ok",
    app: "loreloom",
    version: "0.3.0",
    mode: "development",
    uptimeSeconds: 42,
    timestamp: "2026-01-01T00:00:00.000Z",
    platform: "linux",
    isWsl: false,
    wslDistro: null,
    ...overrides,
  }
}

function makeArticleResponse(filePath: string): ArticleSidecarResponse {
  return {
    sidecar: {
      version: 1,
      articleId: "art-1",
      filePath,
      thesis: "Test thesis",
      contextPaths: [],
      nodes: [],
      opencodeSessionId: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    persisted: true,
    revision: "rev_test_1",
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: "Hello World",
    sections: [],
    sectionGutter: [],
    orderMatchesDraft: true,
  }
}

describe("SseEventBus lifecycle and reconnect semantics", () => {
  it("does not fire onReconnect on initial connect or boot retry, and fires once per reconnecting -> connected recovery", () => {
    const transport = createFakeTransport()
    const bus = new SseEventBus(transport)

    const states: ConnectionState[] = []
    let reconnectCount = 0

    bus.onConnectionChange(state => states.push(state))
    bus.onReconnect(() => {
      reconnectCount += 1
    })

    bus.start()
    const source = transport.getLatestEventSource()!
    expect(bus.getConnectionState()).toBe("connecting")

    // Transient boot error before initial connection succeeds must not count as a reconnect.
    source.emitError()
    expect(bus.getConnectionState()).toBe("reconnecting")
    source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
    expect(bus.getConnectionState()).toBe("connected")
    expect(reconnectCount).toBe(0)

    // Duplicate connected frame while already connected does not fire onReconnect.
    source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:01.000Z" })
    expect(reconnectCount).toBe(0)

    // Drop and recover: connected -> reconnecting -> connected fires onReconnect once.
    source.emitError()
    source.emitError()
    expect(bus.getConnectionState()).toBe("reconnecting")
    source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:02.000Z" })
    expect(bus.getConnectionState()).toBe("connected")
    expect(reconnectCount).toBe(1)

    // Second drop and recovery fires a second time.
    source.emitError()
    source.emit("connected", { clientId: "c-3", connectedAt: "2026-01-01T00:00:03.000Z" })
    expect(reconnectCount).toBe(2)

    expect(states).toEqual(["reconnecting", "connected", "reconnecting", "connected", "reconnecting", "connected"])

    bus.stop()
    expect(source).toMatchObject({ closed: true })
    expect(source.getListenerCount()).toBe(0)
  })

  it("fans out typed events to multiple subscribers, supports unsubscription, and survives malformed frames", () => {
    const warnings: unknown[][] = []
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      warnings.push(args)
    })
    const transport = createFakeTransport()
    const bus = new SseEventBus(transport)

    const listenerA: SseAgentDeltaPayload[] = []
    const listenerB: SseAgentDeltaPayload[] = []

    const unsubA = bus.on("agent:delta", payload => listenerA.push(payload))
    const unsubB = bus.on("agent:delta", payload => listenerB.push(payload))

    bus.start()
    // Calling start() while already running should not open a second EventSource.
    bus.start()
    expect(transport.eventSources).toHaveLength(1)

    const source = transport.getLatestEventSource()!
    source.emitRaw("agent:delta", "{broken-json")
    expect(warnings).toHaveLength(1)

    const firstDelta: SseAgentDeltaPayload = {
      path: "posts/a.md",
      sessionId: "s-1",
      messageId: "m-1",
      delta: "chunk-1",
      text: "chunk-1",
      timestamp: "2026-01-01T00:00:01.000Z",
    }
    source.emit("agent:delta", firstDelta)
    expect(listenerA).toEqual([firstDelta])
    expect(listenerB).toEqual([firstDelta])

    unsubA()
    const secondDelta: SseAgentDeltaPayload = {
      ...firstDelta,
      delta: "chunk-2",
      text: "chunk-1chunk-2",
      timestamp: "2026-01-01T00:00:02.000Z",
    }
    source.emit("agent:delta", secondDelta)
    expect(listenerA).toHaveLength(1)
    expect(listenerB).toEqual([firstDelta, secondDelta])

    unsubB()
    bus.stop()
    warnSpy.mockRestore()
  })
})

describe("LoreloomClientProvider and SSE hooks", () => {
  afterEach(() => {
    cleanup()
  })

  it("causes zero re-renders in useServerStatus when agent:delta and heartbeat frames stream continuously", async () => {
    const health = makeHealth()
    const transport = createFakeTransport({
      getHealth: async () => health,
    })
    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus })

    let renderCount = 0
    const { result } = renderHook(
      () => {
        renderCount += 1
        return useServerStatus()
      },
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.health).toEqual(health)
    })

    const source = transport.getLatestEventSource()!
    act(() => {
      source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
    })
    expect(result.current.connection).toBe("connected")

    const stableRenderCount = renderCount

    act(() => {
      for (let i = 0; i < 25; i += 1) {
        source.emit("agent:delta", {
          path: "posts/streaming.md",
          sessionId: "s-1",
          messageId: "m-1",
          delta: `token-${i} `,
          text: `token-${i} `,
          timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
        })
      }
      source.emit("heartbeat", { timestamp: "2026-01-01T00:01:00.000Z" })
    })

    expect(renderCount).toBe(stableRenderCount)

    act(() => {
      source.emitError()
    })
    expect(result.current.connection).toBe("reconnecting")

    act(() => {
      source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:01:05.000Z" })
    })
    expect(result.current.connection).toBe("connected")
  })

  it("injects fake transport into useArticle and delivers typed useSseEvent and useSseReconnect callbacks", async () => {
    const articleResponse = makeArticleResponse("posts/hello.md")
    const getArticleCalls: string[] = []
    const transport = createFakeTransport({
      getArticle: async filePath => {
        getArticleCalls.push(filePath)
        return articleResponse
      },
    })
    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus })

    const updatedPayloads: SseArticleUpdatedPayload[] = []
    let reconnectCalls = 0

    const { result, unmount } = renderHook(
      () => {
        const article = useArticle("posts/hello.md")
        useSseEvent("article:updated", payload => {
          updatedPayloads.push(payload)
        })
        useSseReconnect(() => {
          reconnectCalls += 1
        })
        return article
      },
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.article).toEqual(articleResponse)
    })
    expect(getArticleCalls).toEqual(["posts/hello.md"])

    const source = transport.getLatestEventSource()!
    act(() => {
      source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
      source.emit("article:updated", {
        articleId: "art-1",
        filePath: "posts/hello.md",
        updatedAt: "2026-01-01T00:00:01.000Z",
      })
    })
    expect(updatedPayloads).toHaveLength(1)
    expect(updatedPayloads[0]?.filePath).toBe("posts/hello.md")
    expect(reconnectCalls).toBe(0)

    act(() => {
      source.emitError()
      source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:05.000Z" })
    })
    expect(reconnectCalls).toBe(1)

    unmount()
    expect(source).toMatchObject({ closed: true })
  })
})
