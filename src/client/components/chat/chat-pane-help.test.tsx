import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentStatusResponse } from "@shared/api-contracts"
import type { ChatMessage } from "@shared/domain-types"
import { ChatPaneView } from "@/components/chat/chat-pane"
import type { ChatPaneViewProps } from "@/components/chat/chat-pane"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { SendChatMessageOptions } from "@/hooks/use-agent-chat"

const noop = () => {}
const noopAsync = async () => {}

function makeAgentStatus(state: AgentStatusResponse["state"]): AgentStatusResponse {
  const isReady = state === "ready"
  return {
    state,
    reason: isReady ? null : "OpenCode v2 is required.",
    setupInstructions: isReady ? null : "Install OpenCode v2, then run `opencode auth login`.",
    setupCommands: isReady ? undefined : ["npm install -g @opencode/cli", "opencode auth login"],
    binaryPath: null,
    serverUrl: null,
    runtimeVersion: null,
    mcpStatus: isReady ? "connected" : "unavailable",
    providers: [],
    models: [],
    defaultModel: null,
    activeTurnPaths: [],
  }
}

function makePaneProps(overrides: Partial<ChatPaneViewProps> = {}): ChatPaneViewProps {
  return {
    activeFilePath: "posts/guide.md",
    article: null,
    agentStatus: makeAgentStatus("ready"),
    isLoadingStatus: false,
    selectedModel: null,
    pinnedModels: [],
    sessionId: null,
    messages: [],
    proposals: [],
    isLoadingChat: false,
    isBusy: false,
    isSending: false,
    isCancelling: false,
    isResetting: false,
    processingProposalId: null,
    error: null,
    target: { kind: "article" },
    onSelectModel: noop,
    onTogglePinModel: noop,
    onOpenAiSettings: noop,
    onOpenHelp: noop,
    onResetSession: noopAsync,
    onResetTarget: noop,
    onRefreshStatus: noopAsync,
    onSendMessage: noopAsync,
    onCancelTurn: noopAsync,
    onReviewProposal: noop,
    onAcceptProposal: noopAsync,
    onRejectProposal: noopAsync,
    onClearError: noop,
    onCollapse: noop,
    ...overrides,
  }
}

function renderPane(props: ChatPaneViewProps) {
  return render(
    <TooltipProvider>
      <ChatPaneView {...props} />
    </TooltipProvider>
  )
}

async function submitComposer(): Promise<void> {
  const sendButton = screen.getByRole("button", { name: "Send message" })
  await waitFor(() => {
    expect(sendButton.hasAttribute("disabled")).toBe(false)
  })
  fireEvent.click(sendButton)
}

describe("ChatPaneView help integration", () => {
  afterEach(() => {
    cleanup()
  })

  it("links the OpenCode setup card to the setup guide when the composer is unavailable", () => {
    const onOpenHelp = vi.fn<(articleId?: string) => void>()
    renderPane(makePaneProps({ agentStatus: makeAgentStatus("unavailable"), onOpenHelp }))

    fireEvent.click(screen.getByRole("button", { name: "Read the setup guide" }))

    expect(onOpenHelp).toHaveBeenCalledExactlyOnceWith("ai-chat/set-up-ai")
  })

  it("opens Help for a bare /help without starting a chat turn", async () => {
    const onOpenHelp = vi.fn<(articleId?: string) => void>()
    const onSendMessage = vi.fn<(message: string, options?: SendChatMessageOptions) => Promise<void>>()
    renderPane(
      makePaneProps({
        onOpenHelp,
        onSendMessage,
        composerPrefill: { text: "/help", nonce: 1 },
      })
    )

    await submitComposer()
    await waitFor(() => {
      expect(onOpenHelp).toHaveBeenCalledExactlyOnceWith()
    })

    expect(onSendMessage).not.toHaveBeenCalled()
  })

  it("sends /help <question> to the agent with a help action pill", async () => {
    const onOpenHelp = vi.fn<(articleId?: string) => void>()
    const onSendMessage = vi.fn<(message: string, options?: SendChatMessageOptions) => Promise<void>>()
    renderPane(
      makePaneProps({
        onOpenHelp,
        onSendMessage,
        composerPrefill: { text: "/help how do I restore an old version?", nonce: 1 },
      })
    )

    await submitComposer()
    await waitFor(() => {
      expect(onSendMessage).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.anything())
    })

    expect(onOpenHelp).not.toHaveBeenCalled()
    const [message, options] = onSendMessage.mock.calls[0]!
    expect(message).toContain("Question: how do I restore an old version?")
    expect(options?.action).toMatchObject({
      kind: "help",
      label: "/help",
      subject: "how do I restore an old version?",
    })
  })

  it("labels help tool calls as help rather than web searches", () => {
    const message: ChatMessage = {
      id: "m-help",
      role: "assistant",
      text: "Open the History drawer and pick an earlier checkpoint.",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "completed",
      tools: [
        {
          callId: "c-search",
          tool: "loreloom_search_help",
          title: "",
          status: "completed",
          startedAt: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:00:00.500Z",
          inputSummary: JSON.stringify({ query: "restore version" }),
        },
        {
          callId: "c-read",
          tool: "loreloom_read_help",
          title: "",
          status: "completed",
          startedAt: "2026-01-01T00:00:01.000Z",
          inputSummary: JSON.stringify({ articleId: "history/article-history" }),
        },
      ],
    }
    renderPane(makePaneProps({ messages: [message] }))

    const searchPill = screen.getByRole("button", { name: /Search help · restore version/ })
    expect(screen.getByRole("button", { name: /Read help · history\/article-history/ })).not.toBeNull()
    // `search_help` must not fall through to the generic web-search globe icon.
    expect(searchPill.querySelector("svg.lucide-circle-question-mark")).not.toBeNull()
    expect(searchPill.querySelector("svg.lucide-globe")).toBeNull()
  })
})

describe("ChatPaneView declutter and session chooser", () => {
  afterEach(() => {
    cleanup()
  })

  it("omits Chat title and Refresh button from header and renders icon-only message Copy button", () => {
    const assistantMessage: ChatMessage = {
      id: "m-copy",
      role: "assistant",
      text: "Short paragraph reply.",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "completed",
      tools: [],
    }
    renderPane(makePaneProps({ messages: [assistantMessage] }))

    expect(screen.queryByText("Article Chat")).toBeNull()
    expect(screen.queryByRole("button", { name: "Refresh OpenCode status" })).toBeNull()
    expect(screen.getByText("OpenCode")).not.toBeNull()

    const copyBtn = screen.getByRole("button", { name: "Copy assistant markdown" })
    expect(copyBtn.textContent?.trim()).toBe("")
  })

  it("hides the sessions button until another session exists, then switches and deletes sessions", async () => {
    const now = new Date().toISOString()
    const onSelectSession = vi.fn<(sessionId: string) => Promise<void>>(async () => {})
    const onDeleteSession = vi.fn<(sessionId: string) => Promise<void>>(async () => {})

    // 1 active session only -> hidden.
    const { rerender } = renderPane(
      makePaneProps({
        sessionId: "ses_1",
        sessions: [{ id: "ses_1", title: "Draft opening", createdAt: now, updatedAt: now }],
        onSelectSession,
        onDeleteSession,
      })
    )
    expect(screen.queryByRole("button", { name: "Chat sessions" })).toBeNull()

    // 2 sessions -> visible, opens chooser replacing the chat body, selects & deletes.
    rerender(
      <TooltipProvider>
        <ChatPaneView
          {...makePaneProps({
            sessionId: "ses_2",
            sessions: [
              { id: "ses_2", title: "Tighten ending", createdAt: now, updatedAt: now },
              { id: "ses_1", title: "Draft opening", createdAt: now, updatedAt: now },
            ],
            onSelectSession,
            onDeleteSession,
          })}
        />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Chat sessions" }))
    expect(screen.getByRole("button", { name: "Back to chat" })).not.toBeNull()
    expect(screen.getByText("Active")).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Delete session Tighten ending" }))
    await waitFor(() => {
      expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith("ses_2")
    })

    fireEvent.click(screen.getByText("Draft opening"))
    await waitFor(() => {
      expect(onSelectSession).toHaveBeenCalledExactlyOnceWith("ses_1")
    })
    // Choosing a session closes the chooser back to the chat view.
    expect(screen.queryByRole("button", { name: "Back to chat" })).toBeNull()
  })

  it("renders a deduplicated warn-styled pending edit strip without redundant Review diff links", () => {
    const onReviewProposal = vi.fn<(proposalId: string) => void>()
    renderPane(
      makePaneProps({
        proposals: [
          {
            id: "prop_1",
            articleId: "art_1",
            filePath: "posts/guide.md",
            kind: "section",
            nodeId: "sec_1",
            originalText: "Old prose",
            proposedText: "New prose",
            rationale: "Tighten opening",
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        onReviewProposal,
      })
    )

    expect(screen.getByText("Pending edit")).not.toBeNull()
    expect(screen.queryByRole("button", { name: "Review diff" })).toBeNull()
    const rowButtons = screen.getAllByRole("button", { name: /Review diff for/ })
    expect(rowButtons).toHaveLength(1)
    fireEvent.click(rowButtons[0]!)
    expect(onReviewProposal).toHaveBeenCalledExactlyOnceWith("prop_1")
  })

  it("shows context usage and a dismissible New session nudge when a thread reaches high context", async () => {
    const onResetSession = vi.fn<() => Promise<void>>(async () => {})
    renderPane(
      makePaneProps({
        sessionId: "ses_long",
        selectedModel: { providerID: "opencode", modelID: "gpt-test" },
        agentStatus: {
          state: "ready",
          reason: null,
          setupInstructions: null,
          binaryPath: null,
          serverUrl: "http://127.0.0.1:4096",
          runtimeVersion: "2.0.0",
          mcpStatus: "connected",
          providers: [{ id: "opencode", name: "OpenCode", modelCount: 1, freeModelCount: 1 }],
          models: [
            {
              providerID: "opencode",
              modelID: "gpt-test",
              providerName: "OpenCode",
              name: "GPT Test",
              free: true,
              contextLimit: 100_000,
            },
          ],
          defaultModel: { providerID: "opencode", modelID: "gpt-test" },
          activeTurnPaths: [],
        },
        messages: [
          {
            id: "msg_u1",
            role: "user",
            text: "Revise the full guide.",
            createdAt: "2026-01-01T00:00:00.000Z",
            status: "completed",
            tools: [],
          },
          {
            id: "msg_a1",
            role: "assistant",
            text: "Done revising.",
            createdAt: "2026-01-01T00:00:01.000Z",
            completedAt: "2026-01-01T00:00:02.000Z",
            status: "completed",
            tokenUsage: { input: 60_000, cacheRead: 18_000, output: 2_000 },
            tools: [],
          },
        ],
        onResetSession,
      })
    )

    expect(screen.getByLabelText("Chat context usage").textContent).toBe("80%")
    expect(screen.getByRole("status", { name: "Long chat context notice" })).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "New session" }))
    await waitFor(() => {
      expect(onResetSession).toHaveBeenCalledExactlyOnceWith()
    })

    fireEvent.click(screen.getByRole("button", { name: "Dismiss long thread notice" }))
    expect(screen.queryByRole("status", { name: "Long chat context notice" })).toBeNull()
  })
})
