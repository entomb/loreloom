import { describe, expect, it, vi } from "vitest"
import { AgentRuntimeHost } from "./agent-runtime-host.js"
import type {
  AgentRuntime,
  AgentRuntimeEvent,
  AgentRuntimeProvider,
  AgentRuntimeStartParams,
  RuntimeExitDetail,
} from "./agent-runtime.js"
import type { Logger } from "../lib/logger.js"
import { ModelCatalogService } from "./model-catalog-service.js"

function createPendingEventIterable(signal: AbortSignal): AsyncIterable<AgentRuntimeEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<AgentRuntimeEvent> {
      return {
        async next(): Promise<IteratorResult<AgentRuntimeEvent>> {
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
          return { done: true, value: undefined }
        },
      }
    },
  }
}

function createFailingEventIterable(message: string): AsyncIterable<AgentRuntimeEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<AgentRuntimeEvent> {
      return {
        async next(): Promise<IteratorResult<AgentRuntimeEvent>> {
          throw new Error(message)
        },
      }
    },
  }
}

function createFakeRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    serverUrl: "http://127.0.0.1:4321",
    runtimeVersion: "2.1.0",
    isMcpRegistered: () => true,
    listProvidersAndModels: async () => ({
      providers: [{ id: "acme", name: "Acme AI" }],
      models: [{ id: "fast-1", providerID: "acme", name: "Fast 1", inputCost: 0, outputCost: 0 }],
      defaults: { acme: "fast-1" },
    }),
    createSession: async () => ({ sessionId: "sess_1" }),
    listMessages: async () => [],
    sendPrompt: async () => {},
    abortSession: async () => true,
    subscribeEvents: signal => createPendingEventIterable(signal),
    close: async () => {},
    ...overrides,
  }
}

describe("AgentRuntimeHost with AgentRuntimeProvider boundary", () => {
  it("starts a fake provider, surfaces status and models, reconnects, and reports unexpected exits", async () => {
    const exitHandlers: Array<(detail: RuntimeExitDetail) => void> = []
    let closeCount = 0
    let startCount = 0
    const provider: AgentRuntimeProvider = {
      id: "fake-provider",
      displayName: "Fake runtime",
      resolveLaunchTarget: async () => ({ ok: true, binaryPath: "/usr/bin/fake-agent", opencodeUrl: null }),
      startRuntime: async (params: AgentRuntimeStartParams) => {
        startCount += 1
        if (params.onRuntimeExited) {
          exitHandlers.push(params.onRuntimeExited)
        }
        return createFakeRuntime({
          close: async () => {
            closeCount += 1
          },
        })
      },
      getSetupGuidance: () => ({ instructions: "Install Fake runtime", commands: ["fake install"] }),
    }

    const onExited = vi.fn<(detail: RuntimeExitDetail) => void>()
    const host = new AgentRuntimeHost({
      provider,
      modelCatalogService: new ModelCatalogService({ fetchImpl: async () => new Response("{}", { status: 500 }) }),
      explicitUrl: null,
      getMcpEndpoint: () => ({ url: "http://127.0.0.1:3141/api/mcp", token: "tok" }),
      getWorkspacePath: () => "/tmp/ws",
      readAgentSettings: async () => null,
      onEvent: () => {},
      onStreamDrop: () => {},
      onRuntimeExited: onExited,
    })

    const ready = await host.getStatus([])
    expect(ready.state).toBe("ready")
    expect(ready.mcpStatus).toBe("connected")
    expect(ready.models).toHaveLength(1)
    expect(startCount).toBe(1)

    // Unexpected child exit transitions to error with provider-supplied setup guidance.
    expect(exitHandlers).toHaveLength(1)
    exitHandlers[0]?.({ code: 1, signal: null, reason: "Process crashed" })
    expect(onExited).toHaveBeenCalledWith({ code: 1, signal: null, reason: "Process crashed" })
    const errored = await host.getStatus([])
    expect(errored.state).toBe("error")
    expect(errored.reason).toBe("Process crashed")
    expect(errored.setupInstructions).toBe("Install Fake runtime")

    // Reconnect boots a fresh runtime and restores ready status.
    let beforeCloseCount = 0
    const reconnected = await host.reconnect(
      () => {
        beforeCloseCount += 1
      },
      () => []
    )
    expect(beforeCloseCount).toBe(1)
    expect(reconnected.state).toBe("ready")
    expect(startCount).toBe(2)

    await host.close()
    expect(closeCount).toBe(1)
  })

  it("logs stream drops through the injected Logger and transitions to error after reconnect exhaustion", async () => {
    const warnSpy = vi.fn<(message: string, context?: Record<string, unknown>) => void>()
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: warnSpy,
      error: () => {},
      child: () => logger,
    }
    const onStreamDrop = vi.fn<(reason: string) => void>()

    const provider: AgentRuntimeProvider = {
      id: "dropping-provider",
      displayName: "Dropping runtime",
      resolveLaunchTarget: async () => ({ ok: true, binaryPath: null, opencodeUrl: "http://127.0.0.1:4321" }),
      startRuntime: async () =>
        createFakeRuntime({
          subscribeEvents: () => createFailingEventIterable("socket closed"),
        }),
      getSetupGuidance: () => ({ instructions: "Restart runtime", commands: [] }),
    }

    const host = new AgentRuntimeHost({
      provider,
      modelCatalogService: new ModelCatalogService({ fetchImpl: async () => new Response("{}", { status: 500 }) }),
      explicitUrl: null,
      eventStreamReconnectDelaysMs: [1],
      logger,
      getMcpEndpoint: () => null,
      getWorkspacePath: () => null,
      readAgentSettings: async () => null,
      onEvent: () => {},
      onStreamDrop,
      onRuntimeExited: () => {},
    })

    await host.ensureStarted()
    await new Promise(resolve => setTimeout(resolve, 40))

    expect(onStreamDrop).toHaveBeenCalledWith(expect.stringContaining("socket closed"))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("socket closed"))
    const status = await host.getStatus([])
    expect(status.state).toBe("error")
    expect(status.reason).toContain("Exhausted event stream reconnect attempts")

    await host.close()
  })
})
