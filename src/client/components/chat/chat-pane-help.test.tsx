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
