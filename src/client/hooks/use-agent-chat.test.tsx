import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type {
  AcceptProposalResponse,
  AgentChatResponse,
  AgentStatusResponse,
  ArticleSidecarResponse,
  RejectProposalResponse,
  SendChatResponse,
  WorkspaceFileResponse,
} from "@shared/api-contracts"
import type { ChatMessage, EditProposal } from "@shared/domain-types"
import { useAgentChat } from "@/hooks/use-agent-chat"
import { SseEventBus } from "@/lib/sse-event-bus"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

const noop = () => {}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = noop
  let reject: (reason?: unknown) => void = noop
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMemoryLocalStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

function makeAgentStatus(overrides: Partial<AgentStatusResponse> = {}): AgentStatusResponse {
  return {
    state: "ready",
    reason: null,
    setupInstructions: null,
    binaryPath: "/usr/local/bin/opencode",
    serverUrl: "http://127.0.0.1:4096",
    runtimeVersion: "1.0.0",
    mcpStatus: "connected",
    providers: [],
    models: [],
    defaultModel: { providerID: "google", modelID: "gemini-2.5-flash" },
    activeTurnPaths: [],
    ...overrides,
  }
}

function makeChatResponse(path: string, overrides: Partial<AgentChatResponse> = {}): AgentChatResponse {
  return {
    path,
    articleId: `art_${path.replace(/[^a-z0-9]/gi, "_")}`,
    sessionId: "sess_1",
    isBusy: false,
    activeMessageId: null,
    messages: [],
    proposals: [],
    ...overrides,
  }
}

function makeMessage(id: string, role: ChatMessage["role"], overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    role,
    text: role === "user" ? "Draft intro" : "Here is the drafted intro.",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "completed",
    tools: [],
    ...overrides,
  }
}

function makeProposal(id: string, filePath: string, overrides: Partial<EditProposal> = {}): EditProposal {
  return {
    id,
    articleId: `art_${filePath.replace(/[^a-z0-9]/gi, "_")}`,
    filePath,
    kind: "section",
    nodeId: "sec_1",
    originalText: "## Intro\n\nOld text.",
    proposedText: "## Intro\n\nNew text.",
    rationale: "Tighten opening",
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function makeAcceptResponse(proposal: EditProposal): AcceptProposalResponse {
  const file: WorkspaceFileResponse = {
    path: proposal.filePath,
    content: proposal.proposedText,
    mtimeMs: 1_700_000_000_000,
    hash: "hash_accepted",
  }
  const article: ArticleSidecarResponse = {
    sidecar: {
      version: 1,
      articleId: proposal.articleId ?? "",
      filePath: proposal.filePath,
      thesis: "",
      contextPaths: [],
      opencodeSessionId: "sess_1",
      nodes: [],
      updatedAt: "2026-01-01T00:00:01.000Z",
    },
    revision: "rev_2",
    persisted: true,
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: null,
    sections: [],
    sectionGutter: [],
    orderMatchesDraft: true,
  }
  return {
    proposal: { ...proposal, status: "accepted" },
    file,
    article,
    historyEntry: null,
  }
}

describe("useAgentChat concurrency and race hardening", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      value: createMemoryLocalStorage(),
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("keeps isBusy false and message completed when terminal SSE frames arrive before sendAgentMessage resolves (§6-C1)", async () => {
    const sendDeferred = createDeferred<SendChatResponse>()
    const transport = createFakeTransport({
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath => makeChatResponse(filePath),
      sendAgentMessage: async () => sendDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useAgentChat("posts/fast.md", { workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingChat).toBe(false)
    })

    let sendPromise: Promise<void> | undefined = undefined
    act(() => {
      sendPromise = result.current.sendMessage("Write a crisp opening")
    })

    // Fast turn finishes over SSE BEFORE the HTTP POST response resolves.
    const completedAssistant = makeMessage("asst_1", "assistant", {
      text: "Done in 50ms.",
      status: "completed",
      completedAt: "2026-01-01T00:00:01.000Z",
    })
    act(() => {
      result.current.handleAgentMessage({
        path: "posts/fast.md",
        sessionId: "sess_1",
        message: completedAssistant,
        timestamp: "2026-01-01T00:00:01.000Z",
      })
      result.current.handleAgentStatus({
        path: "posts/fast.md",
        sessionId: "sess_1",
        isBusy: false,
        messageId: "asst_1",
        status: "idle",
        timestamp: "2026-01-01T00:00:01.000Z",
      })
    })

    await act(async () => {
      sendDeferred.resolve({
        path: "posts/fast.md",
        sessionId: "sess_1",
        userMessage: makeMessage("user_1", "user", { text: "Write a crisp opening" }),
        assistantMessageId: "asst_1",
        isBusy: true,
      })
      await sendPromise
    })

    expect(result.current.isBusy).toBe(false)
    const assistant = result.current.messages.find(msg => msg.id === "asst_1")
    expect(assistant).toMatchObject({
      id: "asst_1",
      status: "completed",
      text: "Done in 50ms.",
    })
  })

  it("ignores late agent:delta frames after a terminal agent:message has arrived", async () => {
    const transport = createFakeTransport({
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath => makeChatResponse(filePath),
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useAgentChat("posts/delta.md", { workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingChat).toBe(false)
    })

    act(() => {
      result.current.handleAgentMessage({
        path: "posts/delta.md",
        sessionId: "sess_1",
        message: makeMessage("asst_done", "assistant", {
          text: "Final answer.",
          status: "completed",
          completedAt: "2026-01-01T00:00:02.000Z",
        }),
        timestamp: "2026-01-01T00:00:02.000Z",
      })
      result.current.handleAgentStatus({
        path: "posts/delta.md",
        sessionId: "sess_1",
        isBusy: false,
        messageId: "asst_done",
        status: "idle",
        timestamp: "2026-01-01T00:00:02.000Z",
      })
    })

    // Out-of-order late delta arrives after completion.
    act(() => {
      result.current.handleAgentDelta({
        path: "posts/delta.md",
        sessionId: "sess_1",
        messageId: "asst_done",
        delta: "Final",
        text: "Final",
        timestamp: "2026-01-01T00:00:01.000Z",
      })
    })

    expect(result.current.isBusy).toBe(false)
    expect(result.current.messages.find(msg => msg.id === "asst_done")).toMatchObject({
      status: "completed",
      text: "Final answer.",
    })
  })

  it("blocks synchronous double-send via sendingLockRef while a send is in flight", async () => {
    const sendDeferred = createDeferred<SendChatResponse>()
    let sendCount = 0
    const transport = createFakeTransport({
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath => makeChatResponse(filePath),
      sendAgentMessage: async () => {
        sendCount += 1
        return sendDeferred.promise
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useAgentChat("posts/double.md", { workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingChat).toBe(false)
    })

    let first: Promise<void> | undefined = undefined
    let second: Promise<void> | undefined = undefined
    act(() => {
      first = result.current.sendMessage("First click")
      second = result.current.sendMessage("Accidental double click")
    })

    expect(sendCount).toBe(1)

    await act(async () => {
      sendDeferred.resolve({
        path: "posts/double.md",
        sessionId: "sess_1",
        userMessage: makeMessage("u_1", "user", { text: "First click" }),
        assistantMessageId: "a_1",
        isBusy: true,
      })
      await Promise.all([first, second])
    })

    expect(sendCount).toBe(1)
  })

  it("does not mutate file B proposals, fire onProposalAccepted, or leak errors when accept/reject settles after switching articles (§6-C2, NEW-7)", async () => {
    const acceptDeferred = createDeferred<AcceptProposalResponse>()
    const rejectDeferred = createDeferred<RejectProposalResponse>()
    const propA = makeProposal("prop_a", "posts/a.md")
    const propB = makeProposal("prop_b", "posts/b.md")
    const acceptedCallbackCalls: AcceptProposalResponse[] = []

    const transport = createFakeTransport({
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath =>
        makeChatResponse(filePath, {
          proposals: filePath === "posts/a.md" ? [propA] : [propB],
        }),
      acceptProposal: async () => acceptDeferred.promise,
      rejectProposal: async () => rejectDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string }) =>
        useAgentChat(filePath, {
          workspacePath: "/ws-a",
          onProposalAccepted: response => {
            acceptedCallbackCalls.push(response)
          },
        }),
      {
        wrapper,
        initialProps: { filePath: "posts/a.md" },
      }
    )

    await waitFor(() => {
      expect(result.current.proposals).toHaveLength(1)
      expect(result.current.proposals[0]?.id).toBe("prop_a")
    })

    let acceptPromise: Promise<AcceptProposalResponse> | undefined = undefined
    act(() => {
      acceptPromise = result.current.acceptProposal("prop_a")
    })

    // Switch to file B before file A's accept resolves.
    rerender({ filePath: "posts/b.md" })
    await waitFor(() => {
      expect(result.current.proposals).toHaveLength(1)
      expect(result.current.proposals[0]?.id).toBe("prop_b")
    })

    await act(async () => {
      acceptDeferred.resolve(makeAcceptResponse(propA))
      await acceptPromise
    })

    // File B must still only have prop_b, and onProposalAccepted must NOT have fired for file B.
    expect(result.current.proposals.map(item => item.id)).toEqual(["prop_b"])
    expect(acceptedCallbackCalls).toHaveLength(0)

    // Now start rejecting prop_b, switch back to file A, and fail reject_b -> no error leak onto file A.
    let rejectPromise: Promise<RejectProposalResponse> | undefined = undefined
    act(() => {
      rejectPromise = result.current.rejectProposal("prop_b").catch(() => ({
        proposal: { ...propB, status: "rejected" as const },
      }))
    })

    rerender({ filePath: "posts/a.md" })
    await waitFor(() => {
      expect(result.current.proposals[0]?.id).toBe("prop_a")
    })

    await act(async () => {
      rejectDeferred.reject(new Error("Stale reject failure on file B"))
      await rejectPromise
    })

    expect(result.current.proposalError).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it("reloads chat and resets target when switching workspaces with identical relative file path (H4)", async () => {
    let activeWorkspace = "/ws-a"
    const getChatCalls: string[] = []
    const transport = createFakeTransport({
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath => {
        getChatCalls.push(`${activeWorkspace}:${filePath}`)
        return makeChatResponse(filePath, {
          sessionId: activeWorkspace === "/ws-a" ? "sess_a" : "sess_b",
          messages: [
            makeMessage(activeWorkspace === "/ws-a" ? "m_a" : "m_b", "assistant", {
              text: activeWorkspace === "/ws-a" ? "From Workspace A" : "From Workspace B",
            }),
          ],
        })
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(
      ({ workspacePath }: { workspacePath: string }) => useAgentChat("README.md", { workspacePath }),
      {
        wrapper,
        initialProps: { workspacePath: "/ws-a" },
      }
    )

    await waitFor(() => {
      expect(result.current.sessionId).toBe("sess_a")
    })

    act(() => {
      result.current.setTarget({ kind: "node", nodeId: "n1", title: "Intro" })
    })
    expect(result.current.target).toEqual({ kind: "node", nodeId: "n1", title: "Intro" })

    activeWorkspace = "/ws-b"
    rerender({ workspacePath: "/ws-b" })

    await waitFor(() => {
      expect(result.current.sessionId).toBe("sess_b")
      expect(result.current.messages[0]?.text).toBe("From Workspace B")
    })
    expect(result.current.target).toEqual({ kind: "article" })
    expect(getChatCalls).toEqual(["/ws-a:README.md", "/ws-b:README.md"])
  })

  it("resyncs chat and clears wedged isBusy on SSE reconnect", async () => {
    let chatFetchCount = 0
    let statusFetchCount = 0
    const transport = createFakeTransport({
      getAgentStatus: async () => {
        statusFetchCount += 1
        return makeAgentStatus()
      },
      getAgentChat: async filePath => {
        chatFetchCount += 1
        if (chatFetchCount === 1) {
          return makeChatResponse(filePath, {
            isBusy: true,
            activeMessageId: "asst_wedged",
            messages: [makeMessage("asst_wedged", "assistant", { status: "streaming", text: "Partial..." })],
          })
        }
        return makeChatResponse(filePath, {
          isBusy: false,
          activeMessageId: null,
          messages: [
            makeMessage("asst_wedged", "assistant", { status: "completed", text: "Recovered complete text." }),
          ],
        })
      },
    })
    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus, autoStartSse: true })

    const { result } = renderHook(() => useAgentChat("posts/reconnect.md", { workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingChat).toBe(false)
      expect(result.current).toMatchObject({ isBusy: true })
    })

    const source = transport.getLatestEventSource()!
    act(() => {
      source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
      source.emitError()
      source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:05.000Z" })
    })

    await waitFor(() => {
      expect(result.current.isBusy).toBe(false)
      expect(result.current.messages[0]?.text).toBe("Recovered complete text.")
    })
    expect(chatFetchCount).toBe(2)
    expect(statusFetchCount).toBeGreaterThanOrEqual(2)
  })

  it("reports unavailable error fallback status and sends /help turns with article scope without clearing sticky selection", async () => {
    const sentTargets: unknown[] = []
    const transport = createFakeTransport({
      getAgentStatus: async () => {
        throw new Error("OpenCode offline")
      },
      reconnectAgent: async () => {
        throw new Error("Reconnect failed")
      },
      getAgentChat: async filePath => makeChatResponse(filePath),
      sendAgentMessage: async request => {
        sentTargets.push(request.target)
        return {
          path: request.path,
          sessionId: "sess_help",
          userMessage: makeMessage("u1", "user", { text: request.message }),
          assistantMessageId: "a1",
          isBusy: true,
        } satisfies SendChatResponse
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useAgentChat("posts/offline.md", { workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingStatus).toBe(false)
    })
    expect(result.current.agentStatus).toMatchObject({
      state: "error",
      mcpStatus: "unavailable",
    })

    let reconnectResult: AgentStatusResponse | undefined = undefined
    await act(async () => {
      reconnectResult = await result.current.reconnectAgent()
    })
    expect(reconnectResult).toMatchObject({
      state: "error",
      mcpStatus: "unavailable",
    })

    act(() => {
      result.current.setTarget({ kind: "selection", text: "Highlighted sentence." })
    })
    await act(async () => {
      await result.current.sendMessage("Question: how do I export?", {
        action: { kind: "help", label: "/help", subject: "how do I export?" },
      })
    })
    expect(sentTargets).toEqual([{ kind: "article" }])
    expect(result.current.target).toEqual({ kind: "selection", text: "Highlighted sentence." })
  })
})
