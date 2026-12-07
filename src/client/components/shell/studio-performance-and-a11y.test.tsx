import { useEffect, useRef, useState } from "react"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  ArticleSidecarResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  WorkspaceFileResponse,
} from "@shared/api-contracts"
import type { ChatMessage, EditProposal, HistoryEntry, StudioSettingsPatch } from "@shared/domain-types"
import { ChatComposer } from "@/components/chat/chat-composer"
import type { ChatComposerHandle, ChatComposerSubmission } from "@/components/chat/chat-composer"
import { ChatMessageRow, ChatPaneView } from "@/components/chat/chat-pane"
import { CommandPalette } from "@/components/shell/command-palette"
import type { PaletteMode } from "@/components/shell/command-palette"
import { EditorTabs } from "@/components/shell/editor-tabs"
import { HistoryDrawer } from "@/components/editor/history-drawer"
import { AiSettingsSection } from "@/components/settings/ai-settings-section"
import { AppearanceSettingsSection } from "@/components/settings/appearance-settings-section"
import { EditorSettingsSection } from "@/components/settings/editor-settings-section"
import { UpdatesSettingsSection } from "@/components/settings/updates-settings-section"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import { useDraftMetrics, useWorkspaceContext } from "@/context/workspace-context"
import { ZEN_MODE_SHORTCUT_LABEL } from "@/hooks/use-studio-shortcuts"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import {
  StudioTestProviders,
  makeTestBlueprintContext,
  makeTestProposalsContext,
  makeTestStudioSettings,
  makeTestStudioSettingsContext,
  makeTestWorkspaceContext,
} from "@/test-utils/studio-context-fixtures"

const noop = () => {}
const noopAsync = async () => {}

function ControlledPaletteHarness() {
  const [mode, setMode] = useState<PaletteMode>("files")
  return (
    <CommandPalette
      open
      onOpenChange={noop}
      mode={mode}
      onModeChange={setMode}
      activeTheme="obsidian"
      uiScale={100}
      isExplorerCollapsed={false}
      isChatCollapsed={false}
      isHistoryOpen={false}
      isZenMode={false}
      hasActiveFile
      isWorkspaceInitialized
      activeFilePath="posts/launch.md"
      openTabs={["posts/launch.md"]}
      recentFilePaths={["posts/launch.md"]}
      activeTab="split"
      tree={[
        { path: "posts/launch.md", name: "launch.md", kind: "file", parentPath: null },
        { path: "posts/notes.md", name: "notes.md", kind: "file", parentPath: null },
      ]}
      recents={[]}
      onSelectTab={noop}
      onToggleExplorer={noop}
      onOpenSearch={noop}
      onToggleChat={noop}
      onToggleHistory={noop}
      onToggleZenMode={noop}
      onCloseActiveTab={noop}
      onExportMarkdown={noopAsync}
      onExportHtml={noopAsync}
      onDownloadMarkdown={noop}
      onSaveAs={noop}
      onOpenSettings={noop}
      onCheckForUpdates={noop}
      onResetLayout={noop}
      onZoomIn={noop}
      onZoomOut={noop}
      onResetZoom={noop}
      onSelectTheme={noop}
      onToggleThemeMode={noop}
      onOpenWorkspacePicker={noop}
      onOpenFile={noop}
      onInitializeWorkspace={noop}
      onOpenRecentWorkspace={noopAsync}
      onSelectFile={noopAsync}
    />
  )
}

function MetricsLeaf() {
  const { wordCount } = useDraftMetrics()
  return <div data-testid="word-count">{wordCount}</div>
}

function WorkspaceSiblingObserver({ onCommit }: { onCommit: () => void }) {
  const { activeFilePath } = useWorkspaceContext()
  useEffect(() => {
    onCommit()
  })
  return <div data-testid="sibling-path">{activeFilePath}</div>
}

function makeMessage(id: string, role: "user" | "assistant", text: string): ChatMessage {
  return {
    id,
    role,
    text,
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "completed",
    tools: [],
  }
}

function makeHistoryDiff(): HistoryDiffResponse {
  return {
    sha: "abc1234567890",
    shortSha: "abc1234",
    relPath: "posts/guide.md",
    against: "parent",
    revisionContent: "New heading line\nContext line",
    compareContent: "Old heading line\nContext line",
    unifiedDiff: "@@ -1,2 +1,2 @@\n-Old heading line\n+New heading line\n Context line",
  }
}

function makeHistoryEntry(): HistoryEntry {
  return {
    sha: "abc1234567890",
    shortSha: "abc1234",
    timestamp: "2026-01-01T12:00:00.000Z",
    message: "Tighten opening paragraph",
    author: "Loreloom",
  }
}

function makeArticleFixture(filePath: string): ArticleSidecarResponse {
  return {
    sidecar: {
      version: 1,
      articleId: "art_ctx_test",
      filePath,
      thesis: "Context-wired thesis",
      contextPaths: [],
      opencodeSessionId: null,
      nodes: [
        {
          id: "sec_1",
          parentId: null,
          order: 0,
          title: "Opening",
          prompt: "Introduce the problem",
          status: "synced",
          anchor: {
            headingText: "Opening",
            headingLevel: 2,
            headingPath: ["Opening"],
            contentHash: "h_open",
          },
        },
      ],
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    revision: "rev_1",
    persisted: true,
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: "Context Guide",
    sections: [],
    sectionGutter: [
      {
        nodeId: "sec_1",
        parentId: null,
        order: 0,
        depth: 0,
        title: "Opening",
        status: "synced",
        headingLevel: 2,
        headingPath: ["Opening"],
        startLine: 1,
        endLine: 3,
        sectionIndex: 0,
      },
    ],
    orderMatchesDraft: true,
  }
}

function makePendingProposalFixture(filePath: string): EditProposal {
  return {
    id: "prop_ctx_1",
    articleId: "art_ctx_test",
    filePath,
    kind: "section",
    nodeId: "sec_1",
    originalText: "## Opening\n\nOld text.",
    proposedText: "## Opening\n\nSharper text.",
    rationale: "Tighter prose",
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
  }
}

describe("Task 22 render isolation, performance, and accessibility", () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("memoizes historical ChatMessageRow items so streaming deltas only re-render the trailing message", () => {
    const renderCounts = new Map<string, number>()
    const onRender = (messageId: string): void => {
      renderCounts.set(messageId, (renderCounts.get(messageId) ?? 0) + 1)
    }

    const nodeTitleById = new Map<string, string>([["sec_1", "Opening"]])
    const modelLabelByKey = new Map<string, string>()

    const historicalMessage = makeMessage("msg_1", "user", "Outline this article")
    const streamingV1 = { ...makeMessage("msg_2", "assistant", "Drafting"), status: "streaming" as const }
    const streamingV2 = {
      ...streamingV1,
      text: "Drafting section one with sharper claims.",
    }

    const { rerender } = render(
      <div>
        <ChatMessageRow
          message={historicalMessage}
          nodeTitleById={nodeTitleById}
          modelLabelByKey={modelLabelByKey}
          onRender={onRender}
        />
        <ChatMessageRow
          message={streamingV1}
          nodeTitleById={nodeTitleById}
          modelLabelByKey={modelLabelByKey}
          onRender={onRender}
        />
      </div>
    )

    expect(renderCounts.get("msg_1")).toBe(1)
    expect(renderCounts.get("msg_2")).toBe(1)

    rerender(
      <div>
        <ChatMessageRow
          message={historicalMessage}
          nodeTitleById={nodeTitleById}
          modelLabelByKey={modelLabelByKey}
          onRender={onRender}
        />
        <ChatMessageRow
          message={streamingV2}
          nodeTitleById={nodeTitleById}
          modelLabelByKey={modelLabelByKey}
          onRender={onRender}
        />
      </div>
    )

    expect(renderCounts.get("msg_1")).toBe(1)
    expect(renderCounts.get("msg_2")).toBe(2)
  })

  it("does not mount closed CommandPalette or HistoryDrawer bodies and isolates draft typing from WorkspaceContext siblings", () => {
    vi.useFakeTimers()

    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 1_700_000_000_000, hash: "h2" }),
    })
    const file: WorkspaceFileResponse = {
      path: "posts/guide.md",
      content: "Initial words",
      mtimeMs: 1_700_000_000_000,
      hash: "h1",
    }
    session.open({ workspacePath: "/ws-a", filePath: file.path }, file)

    let siblingRenderCount = 0

    const workspaceValue = makeTestWorkspaceContext({
      activeFilePath: file.path,
      activeFile: file,
      openTabs: [file.path],
      documentSession: session,
    })

    const { queryByLabelText, queryByRole, getByTestId } = render(
      <TooltipProvider>
        <StudioTestProviders workspaceValue={workspaceValue}>
          <WorkspaceSiblingObserver
            onCommit={() => {
              siblingRenderCount += 1
            }}
          />
          <MetricsLeaf />
          <CommandPalette
            open={false}
            mode="commands"
            onOpenChange={noop}
            onModeChange={noop}
            activeTheme="obsidian"
            isExplorerCollapsed={false}
            isChatCollapsed={false}
            isHistoryOpen={false}
            isZenMode={false}
            hasActiveFile
            activeFilePath={file.path}
            openTabs={[file.path]}
            recentFilePaths={[file.path]}
            activeTab="draft"
            tree={[]}
            recents={[]}
            onSelectTab={noop}
            onToggleExplorer={noop}
            onOpenSearch={noop}
            onToggleChat={noop}
            onToggleHistory={noop}
            onToggleZenMode={noop}
            onCloseActiveTab={noop}
            onExportMarkdown={noop}
            onExportHtml={noop}
            onDownloadMarkdown={noop}
            onOpenSettings={noop}
            onCheckForUpdates={noop}
            onResetLayout={noop}
            onSelectTheme={noop}
            onToggleThemeMode={noop}
            onOpenWorkspacePicker={noop}
            onOpenRecentWorkspace={noopAsync}
            onSelectFile={noopAsync}
          />
          <HistoryDrawer
            open={false}
            onOpenChange={noop}
            activeFilePath={file.path}
            isDraftDirty={false}
            entries={[makeHistoryEntry()]}
            selectedSha="abc1234567890"
            against="parent"
            diff={makeHistoryDiff()}
            isLoadingList={false}
            isLoadingDiff={false}
            isCreatingCheckpoint={false}
            isRestoring={false}
            error={null}
            statusMessage={null}
            onSelectSha={noop}
            onChangeAgainst={noop}
            onSaveCheckpoint={noopAsync}
            onRestoreRevision={noopAsync}
            onClearError={noop}
            onClearStatusMessage={noop}
          />
        </StudioTestProviders>
      </TooltipProvider>
    )

    expect(queryByRole("tablist", { name: "Palette mode" })).toBeNull()
    expect(queryByLabelText("Checkpoint note")).toBeNull()
    expect(siblingRenderCount).toBe(1)
    expect(getByTestId("word-count").textContent).toBe("2")

    act(() => {
      session.applyLocalEdit("Initial words plus three more")
    })
    // Sibling consuming WorkspaceContext does NOT re-render on draft keystrokes.
    expect(siblingRenderCount).toBe(1)

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(getByTestId("word-count").textContent).toBe("5")
    expect(siblingRenderCount).toBe(1)
  })

  it("supports keyboard roving tabindex navigation and clamped keyboard context menu in EditorTabs", () => {
    const onSelectTab = vi.fn<(filePath: string) => void>()
    const onCloseTab = vi.fn<(filePath: string) => void>()

    const { getAllByRole, getByRole, queryByRole } = render(
      <TooltipProvider>
        <EditorTabs
          openTabs={["posts/a.md", "posts/b.md", "posts/c.md"]}
          activeFilePath="posts/a.md"
          dirtyFilePath="posts/b.md"
          pendingProposalsByPath={{}}
          attachedContextPaths={[]}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onCloseOtherTabs={noop}
          onCloseAllTabs={noop}
          onCopyRelativePath={noop}
        />
      </TooltipProvider>
    )

    const tabs = getAllByRole("tab")
    expect(tabs).toHaveLength(3)
    expect(tabs[0]?.getAttribute("tabindex")).toBe("0")
    expect(tabs[1]?.getAttribute("tabindex")).toBe("-1")
    expect(tabs[2]?.getAttribute("tabindex")).toBe("-1")

    tabs[0]?.focus()
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" })
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1]?.getAttribute("tabindex")).toBe("0")

    fireEvent.keyDown(tabs[1]!, { key: "End" })
    expect(document.activeElement).toBe(tabs[2])

    fireEvent.keyDown(tabs[2]!, { key: "Home" })
    expect(document.activeElement).toBe(tabs[0])

    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(tabs[2])

    // Open context menu near edge of a narrow viewport and verify coordinates stay clamped >= 8px.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 180 })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 160 })
    fireEvent.contextMenu(tabs[0]!, { clientX: 500, clientY: 500 })

    const menu = getByRole("menu", { name: "Actions for a.md" })
    expect(Number.parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8)
    expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8)

    fireEvent.keyDown(menu, { key: "Escape" })
    expect(queryByRole("menu", { name: "Actions for a.md" })).toBeNull()
  })

  it("exposes accessible labels, aria-pressed states, and semantic diff theme tokens in HistoryDrawer", () => {
    const onChangeAgainst = vi.fn<(against: HistoryDiffAgainst) => void>()

    const { getByLabelText, getByRole } = render(
      <TooltipProvider>
        <HistoryDrawer
          open
          onOpenChange={noop}
          activeFilePath="posts/guide.md"
          isDraftDirty={false}
          entries={[makeHistoryEntry()]}
          selectedSha="abc1234567890"
          against="parent"
          diff={makeHistoryDiff()}
          isLoadingList={false}
          isLoadingDiff={false}
          isCreatingCheckpoint={false}
          isRestoring={false}
          error={null}
          statusMessage={null}
          onSelectSha={noop}
          onChangeAgainst={onChangeAgainst}
          onSaveCheckpoint={noopAsync}
          onRestoreRevision={noopAsync}
          onClearError={noop}
          onClearStatusMessage={noop}
        />
      </TooltipProvider>
    )

    const checkpointInput = getByLabelText("Checkpoint note")
    expect(checkpointInput).not.toBeNull()

    const vsParentBtn = getByRole("button", { name: "Diff vs Parent" })
    const vsCurrentBtn = getByRole("button", { name: "Diff vs Current" })
    expect(vsParentBtn.getAttribute("aria-pressed")).toBe("true")
    expect(vsCurrentBtn.getAttribute("aria-pressed")).toBe("false")

    fireEvent.click(vsCurrentBtn)
    expect(onChangeAgainst).toHaveBeenCalledWith("current")

    const dialogHtml = getByRole("dialog").innerHTML
    expect(dialogHtml).toContain("loreloom-diff-add")
    expect(dialogHtml).toContain("loreloom-diff-remove")
    expect(dialogHtml).toContain("text-status-ok")
    expect(dialogHtml).toContain("text-status-error")
    expect(dialogHtml).not.toContain("emerald")
    expect(dialogHtml).not.toContain("rose")
  })

  it("exposes role=tablist and rebound Zen shortcut in CommandPalette", () => {
    const onModeChange = vi.fn<(mode: PaletteMode) => void>()
    const { getByRole, getByText } = render(
      <CommandPalette
        open
        mode="commands"
        onOpenChange={noop}
        onModeChange={onModeChange}
        activeTheme="obsidian"
        isExplorerCollapsed={false}
        isChatCollapsed={false}
        isHistoryOpen={false}
        isZenMode={false}
        hasActiveFile
        activeFilePath="posts/guide.md"
        openTabs={["posts/guide.md"]}
        recentFilePaths={["posts/guide.md"]}
        activeTab="draft"
        tree={[]}
        recents={[]}
        onSelectTab={noop}
        onToggleExplorer={noop}
        onOpenSearch={noop}
        onToggleChat={noop}
        onToggleHistory={noop}
        onToggleZenMode={noop}
        onCloseActiveTab={noop}
        onExportMarkdown={noop}
        onExportHtml={noop}
        onDownloadMarkdown={noop}
        onOpenSettings={noop}
        onCheckForUpdates={noop}
        onResetLayout={noop}
        onSelectTheme={noop}
        onToggleThemeMode={noop}
        onOpenWorkspacePicker={noop}
        onOpenRecentWorkspace={noopAsync}
        onSelectFile={noopAsync}
      />
    )

    const tablist = getByRole("tablist", { name: "Palette mode" })
    expect(tablist).not.toBeNull()
    expect(getByRole("tab", { name: "Commands" }).getAttribute("aria-selected")).toBe("true")
    expect(getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("false")
    expect(getByText(ZEN_MODE_SHORTCUT_LABEL)).not.toBeNull()
  })

  it("pauses ChatPaneView auto-scroll when scrolled up and restores on Jump to bottom", () => {
    const initialMessages = [
      makeMessage("m1", "user", "First question"),
      { ...makeMessage("m2", "assistant", "First reply"), status: "streaming" as const },
    ]

    const baseProps = {
      activeFilePath: "posts/guide.md",
      article: makeArticleFixture("posts/guide.md"),
      agentStatus: null,
      isLoadingStatus: false,
      selectedModel: null,
      pinnedModels: [],
      sessionId: "sess_1",
      messages: initialMessages,
      proposals: [],
      isLoadingChat: false,
      isBusy: true,
      isSending: false,
      isCancelling: false,
      isResetting: false,
      processingProposalId: null,
      error: null,
      target: { kind: "article" as const },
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
    }

    const { container, rerender, getByRole, queryByRole } = render(
      <TooltipProvider>
        <ChatPaneView {...baseProps} />
      </TooltipProvider>
    )

    const thread = container.querySelector(".overflow-y-auto") as HTMLDivElement
    expect(thread).not.toBeNull()

    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: 1200 })
    Object.defineProperty(thread, "clientHeight", { configurable: true, value: 400 })
    thread.scrollTop = 100
    fireEvent.scroll(thread)

    expect(getByRole("button", { name: "Jump to bottom" })).not.toBeNull()

    // New streaming token arrives while user is scrolled up: scrollTop stays at 100.
    const nextMessages = [initialMessages[0]!, { ...initialMessages[1]!, text: "First reply with more streamed words" }]
    rerender(
      <TooltipProvider>
        <ChatPaneView {...baseProps} messages={nextMessages} />
      </TooltipProvider>
    )
    expect(thread.scrollTop).toBe(100)

    // Clicking Jump to bottom scrolls to bottom and hides the pill.
    fireEvent.click(getByRole("button", { name: "Jump to bottom" }))
    expect(thread.scrollTop).toBe(1200)
    expect(queryByRole("button", { name: "Jump to bottom" })).toBeNull()
  })

  it("does not restore failed ChatComposer text after the user switched files", async () => {
    let rejectSend: ((reason?: unknown) => void) | null = null
    const onSubmit = vi.fn<(submission: ChatComposerSubmission) => Promise<void>>(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )

    let composerHandle: ChatComposerHandle | null = null
    function ComposerHarness({ activeFilePath }: { activeFilePath: string }) {
      const ref = useRef<ChatComposerHandle | null>(null)
      return (
        <ChatComposer
          ref={node => {
            ref.current = node
            composerHandle = node
          }}
          activeFilePath={activeFilePath}
          disabled={false}
          isSubmitBlocked={false}
          placeholder="Ask about this article..."
          target={{ kind: "article" }}
          sections={[]}
          skills={[]}
          prefill={{ text: "Failed message for file A", nonce: 1 }}
          onCanSubmitChange={noop}
          onSubmit={onSubmit}
        />
      )
    }

    const { rerender, container } = render(<ComposerHarness activeFilePath="posts/a.md" />)

    await waitFor(() => {
      expect(container.textContent).toContain("Failed message for file A")
    })

    act(() => {
      void composerHandle?.submit()
    })

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Failed message for file A" })
      )
    })

    // User switches to file B before file A's request rejects.
    rerender(<ComposerHarness activeFilePath="posts/b.md" />)

    await act(async () => {
      rejectSend?.(new Error("Network error"))
      await Promise.resolve()
    })

    // File B's composer must remain empty (never clobbered by file A's failed draft).
    expect(container.textContent).not.toContain("Failed message for file A")
  })

  it("debounces Interface Scale slider updates and updates monospace font and shared Small/Medium/Large content size", () => {
    vi.useFakeTimers()
    const onUpdateSettings = vi.fn<(patch: StudioSettingsPatch) => Promise<null>>(async () => null)
    const settings = makeTestStudioSettings()

    const { getByLabelText, getByRole } = render(
      <AppearanceSettingsSection settings={settings} onUpdateSettings={onUpdateSettings} />
    )

    // Slider indices map to UI_SCALE_STEPS: 5 -> 110%, 6 -> 125%, 7 -> 133%.
    const slider = getByLabelText("Interface scale")
    fireEvent.change(slider, { target: { value: "5" } })
    fireEvent.change(slider, { target: { value: "6" } })
    fireEvent.change(slider, { target: { value: "7" } })

    expect(onUpdateSettings).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(220)
    })

    expect(onUpdateSettings).toHaveBeenCalledExactlyOnceWith({ editor: { uiScale: 133 } })

    // UI font, monospace font, shared Small/Medium/Large content size, and simplified Editor Width.
    fireEvent.click(getByRole("button", { name: /System UI/ }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { uiFontFamily: "system" } })

    fireEvent.click(getByRole("button", { name: /System Mono/ }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { monoFontFamily: "system" } })

    fireEvent.click(getByRole("button", { name: /Large/ }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { fontSize: 18 } })

    fireEvent.click(getByRole("button", { name: /Full/ }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { proseWidth: "full" } })
  })

  it("lets writers configure Diff Review Display (Bottom / Modal / Side Drawer) and renders modal/drawer overlays from WorkspacePane", () => {
    const onUpdateSettings = vi.fn<(patch: StudioSettingsPatch) => Promise<null>>(async () => null)
    const { getByRole, unmount } = render(
      <EditorSettingsSection settings={makeTestStudioSettings()} onUpdateSettings={onUpdateSettings} />
    )

    fireEvent.click(getByRole("button", { name: "Modal" }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { diffReviewDisplay: "modal" } })

    fireEvent.click(getByRole("button", { name: "Side Drawer" }))
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ editor: { diffReviewDisplay: "drawer" } })
    unmount()

    const file: WorkspaceFileResponse = {
      path: "posts/guide.md",
      content: "## Opening\n\nOld text.",
      mtimeMs: 1_700_000_000_000,
      hash: "h_diff",
    }
    const proposal = makePendingProposalFixture(file.path)
    const setDiffReviewOpen = vi.fn<(open: boolean) => void>()
    const updateWorkspaceSettings = vi.fn<(patch: StudioSettingsPatch) => Promise<null>>(async () => null)
    const settingsCtx = makeTestStudioSettingsContext({
      editor: { ...makeTestStudioSettings().editor, diffReviewDisplay: "modal" },
    })
    settingsCtx.settingsController.updateSettings = updateWorkspaceSettings

    const { getByRole: getWorkspaceRole } = render(
      <TooltipProvider>
        <StudioTestProviders
          workspaceValue={makeTestWorkspaceContext({
            activeFilePath: file.path,
            activeFile: file,
            openTabs: [file.path],
          })}
          settingsValue={settingsCtx}
          blueprintValue={makeTestBlueprintContext({ article: makeArticleFixture(file.path) })}
          proposalsValue={makeTestProposalsContext({
            proposals: [proposal],
            pendingProposals: [proposal],
            selectedProposalId: proposal.id,
            diffReviewOpen: true,
            setDiffReviewOpen,
          })}
        >
          <WorkspacePane
            activeTab="draft"
            onTabChange={noop}
            onSelectTab={noop}
            onCloseTab={noop}
            onCloseOtherTabs={noop}
            onCloseAllTabs={noop}
          />
        </StudioTestProviders>
      </TooltipProvider>
    )

    // Modal diff dialog renders expanded proposal with display-mode cycle button and close control.
    expect(getWorkspaceRole("dialog", { name: /Pending AI diff review/i })).not.toBeNull()
    fireEvent.click(getWorkspaceRole("button", { name: "Switch diff display to Bottom panel" }))
    expect(updateWorkspaceSettings).toHaveBeenCalledExactlyOnceWith({ editor: { diffReviewDisplay: "bottom" } })
    fireEvent.click(getWorkspaceRole("button", { name: "Close diff review" }))
    expect(setDiffReviewOpen).toHaveBeenCalledWith(false)
  })

  it("preserves models.dev opt-in toggle in AiSettingsSection and opt-in copy in UpdatesSettingsSection", () => {
    const onUpdateSettings = vi.fn<(patch: StudioSettingsPatch) => Promise<null>>(async () => null)
    const settings = makeTestStudioSettings()
    const settingsContext = makeTestStudioSettingsContext()

    const { getByRole, getByText } = render(
      <div>
        <AiSettingsSection
          settings={settings}
          isSaving={false}
          agentStatus={null}
          isLoadingAgentStatus={false}
          isReconnectingAgent={false}
          onUpdateSettings={onUpdateSettings}
          onReconnectAgent={async () => ({
            state: "ready",
            reason: null,
            setupInstructions: null,
            binaryPath: null,
            serverUrl: null,
            runtimeVersion: null,
            mcpStatus: "connected",
            providers: [],
            models: [],
            defaultModel: null,
            activeTurnPaths: [],
          })}
        />
        <UpdatesSettingsSection
          updateSettings={settings.updates}
          updateController={settingsContext.updateController}
          currentVersion="0.3.0"
          isSavingSettings={false}
          onUpdateSettings={onUpdateSettings}
        />
      </div>
    )

    const catalogSwitch = getByRole("switch", { name: "Fetch model metadata from models.dev" })
    expect(catalogSwitch.getAttribute("aria-checked")).toBe("false")
    fireEvent.click(catalogSwitch)
    expect(onUpdateSettings).toHaveBeenCalledWith({ agent: { enrichModelsFromCatalog: true } })

    const startupSwitch = getByRole("switch", { name: "Check for updates on startup" })
    expect(startupSwitch.getAttribute("aria-checked")).toBe("false")
    expect(getByText(/Off by default\. Check GitHub Releases/)).not.toBeNull()
  })

  it("wires Blueprint, Draft, and pending Proposals cleanly in WorkspacePane from scoped contexts", () => {
    const file: WorkspaceFileResponse = {
      path: "posts/ctx.md",
      content: "## Opening\n\nBody text.",
      mtimeMs: 1_700_000_000_000,
      hash: "h1",
    }
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 1_700_000_000_000, hash: "h2" }),
    })
    session.open({ workspacePath: "/ws-a", filePath: file.path }, file)

    const article = makeArticleFixture(file.path)
    const proposal = makePendingProposalFixture(file.path)

    const { getByLabelText, getByText } = render(
      <TooltipProvider>
        <StudioTestProviders
          workspaceValue={makeTestWorkspaceContext({
            openTabs: [file.path],
            activeFilePath: file.path,
            activeFile: file,
            documentSession: session,
          })}
          blueprintValue={makeTestBlueprintContext({ article })}
          proposalsValue={makeTestProposalsContext({
            proposals: [proposal],
            pendingProposals: [proposal],
            pendingProposalsByPath: { [file.path]: 1 },
            selectedProposalId: proposal.id,
            diffReviewOpen: false,
          })}
        >
          <WorkspacePane
            activeTab="split"
            onTabChange={noop}
            onSelectTab={noop}
            onCloseTab={noop}
            onCloseOtherTabs={noop}
            onCloseAllTabs={noop}
          />
        </StudioTestProviders>
      </TooltipProvider>
    )

    expect((getByLabelText("Thesis") as HTMLTextAreaElement).value).toBe("Context-wired thesis")
    expect(getByText("1 pending diff")).not.toBeNull()
  })

  it("renders backend-supplied platform setup commands in ChatPaneView instead of hardcoded bash commands", () => {
    const { getByText, queryByText } = render(
      <TooltipProvider>
        <ChatPaneView
          activeFilePath="posts/guide.md"
          article={null}
          agentStatus={{
            state: "unavailable",
            reason: String.raw`OpenCode v2 is required (found 1.19.5 at C:\Users\writer\scoop\shims\opencode.exe).`,
            setupInstructions:
              "Remove the Scoop v1 shim (`scoop uninstall opencode`), install OpenCode v2 in PowerShell (`npm install -g @opencode/cli`).",
            setupCommands: ["scoop uninstall opencode", "npm install -g @opencode/cli", "opencode auth login"],
            binaryPath: String.raw`C:\Users\writer\scoop\shims\opencode.exe`,
            serverUrl: null,
            runtimeVersion: null,
            mcpStatus: "unavailable",
            providers: [],
            models: [],
            defaultModel: null,
            activeTurnPaths: [],
          }}
          isLoadingStatus={false}
          selectedModel={null}
          pinnedModels={[]}
          sessionId={null}
          messages={[]}
          proposals={[]}
          isLoadingChat={false}
          isBusy={false}
          isSending={false}
          isCancelling={false}
          isResetting={false}
          processingProposalId={null}
          error={null}
          target={{ kind: "article" }}
          onSelectModel={noop}
          onTogglePinModel={noop}
          onOpenAiSettings={noop}
          onOpenHelp={noop}
          onResetSession={noopAsync}
          onResetTarget={noop}
          onRefreshStatus={noopAsync}
          onSendMessage={noopAsync}
          onCancelTurn={noopAsync}
          onReviewProposal={noop}
          onAcceptProposal={noopAsync}
          onRejectProposal={noopAsync}
          onClearError={noop}
          onCollapse={noop}
        />
      </TooltipProvider>
    )

    expect(getByText("scoop uninstall opencode")).not.toBeNull()
    expect(getByText("npm install -g @opencode/cli")).not.toBeNull()
    expect(getByText("opencode auth login")).not.toBeNull()
    expect(queryByText("curl -fsSL https://opencode.ai/install | bash")).toBeNull()
  })

  it("switches CommandPalette from Files to Commands on '>' prefix, returns on backspace, and preserves Home/End selection keys", () => {
    const { getByPlaceholderText, getByRole, getByText } = render(<ControlledPaletteHarness />)
    const input = getByPlaceholderText("Open a file... (type > for commands)") as HTMLInputElement

    expect(getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("true")

    // Typing `>` switches seamlessly to Commands mode and filters commands after `>`.
    fireEvent.change(input, { target: { value: ">zen" } })
    expect(getByRole("tab", { name: "Commands" }).getAttribute("aria-selected")).toBe("true")
    expect(getByText("Enter Zen Focus Mode")).not.toBeNull()

    // Home / Shift+Home must not be defaultPrevented by cmdk's root keyboard listener.
    const homeEvent = new KeyboardEvent("keydown", { key: "Home", shiftKey: true, bubbles: true, cancelable: true })
    input.dispatchEvent(homeEvent)
    expect(homeEvent.defaultPrevented).toBe(false)

    // Backspacing `>` returns to Files mode without remounting the input.
    fireEvent.change(input, { target: { value: "" } })
    expect(getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("true")
    expect(getByText("notes.md")).not.toBeNull()
  })
})
