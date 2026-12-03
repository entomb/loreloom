import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, Command as CommandIcon, FolderOpen, Moon, PanelLeft, PanelRight, Sun } from "lucide-react"
import { Group, Panel, Separator, useGroupRef, usePanelRef } from "react-resizable-panels"
import type { AcceptProposalResponse, HistoryRestoreResponse, SseWorkspaceChangedPayload } from "@shared/api-contracts"
import type { BlueprintNode, ChatTarget, EditProposal } from "@shared/domain-types"
import type { BlueprintGenerationNode } from "@/components/blueprint-tree"
import { ChatPane } from "@/components/chat-pane"
import type { ComposerPrefillRequest } from "@/components/chat-pane"
import { CommandPalette } from "@/components/command-palette"
import { ExplorerPane } from "@/components/explorer-pane"
import { HistoryDrawer } from "@/components/history-drawer"
import { WorkspacePane } from "@/components/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace-pane"
import { WorkspacePickerModal } from "@/components/workspace-picker-modal"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip"
import { useAgentChat } from "@/hooks/use-agent-chat"
import { useArticle } from "@/hooks/use-article"
import { useHistory } from "@/hooks/use-history"
import { useServerStatus } from "@/hooks/use-server-status"
import { useTheme } from "@/hooks/use-theme"
import { useWorkspace } from "@/hooks/use-workspace"
import { cn } from "@/lib/utils"

const DEFAULT_LAYOUT = {
  explorer: 20,
  workspace: 55,
  chat: 25,
}

function buildGenerateSectionPrompt(node: BlueprintNode, headingLevel: number): string {
  const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
  const promptDetails = node.prompt.trim() ? `\nNode prompt:\n${node.prompt.trim()}` : ""
  return [
    `Draft or revise ONLY the Blueprint section "${node.title}" (nodeId: ${node.id}, heading: \`${hashes} ${node.title}\`).`,
    "First read the full Blueprint tree (`get_blueprint`), this section (`get_section`), and any attached context files so your prose matches the article's thesis, voice, and sibling structure without repeating parent or sibling sections.",
    `Then call \`propose_section_edit\` for nodeId "${node.id}" with the complete section Markdown starting with \`${hashes} ${node.title}\` and a concise rationale.`,
    promptDetails,
  ]
    .filter(Boolean)
    .join("\n")
}

function buildGenerateBranchPrompt(rootNode: BlueprintNode, branchNodes: readonly BlueprintGenerationNode[]): string {
  const orderedList = branchNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    `Expand the Blueprint branch rooted at "${rootNode.title}" (nodeId: ${rootNode.id}) and its child subsections in order:`,
    orderedList,
    "Read the full Blueprint tree (`get_blueprint`) and attached context files first. Keep each parent and child section distinct without repeating points across siblings.",
    "Call `propose_section_edit` once for each node listed above in order, using its exact heading level and nodeId.",
  ].join("\n\n")
}

function buildGenerateAllPrompt(targetNodes: readonly BlueprintGenerationNode[]): string {
  const orderedList = targetNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    "Generate prose for all remaining empty, stale, or unlinked Blueprint sections in order:",
    orderedList,
    "Read the full Blueprint tree (`get_blueprint`) and attached context files first so all sections cohere around the article thesis and voice without duplicating sibling content.",
    "Call `propose_section_edit` for each listed nodeId in order with its exact heading level and a concise rationale.",
  ].join("\n\n")
}

function buildSmoothTransitionsPrompt(orderedNodes: readonly BlueprintGenerationNode[]): string {
  const outlineSummary = orderedNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id})`
    })
    .join("\n")

  return [
    "Review the transitions between consecutive sections in this article (especially after Blueprint reordering):",
    outlineSummary,
    "Read the Blueprint tree (`get_blueprint`) and inspect consecutive sections (`get_section`). Preserve the writer's voice and core prose; only where a transition is abrupt or references an outdated order, propose light bridging edits via `propose_section_edit`.",
  ].join("\n\n")
}

/** Top-level 3-pane IDE studio frame with workspace picker, file explorer, theme switcher, and shortcuts. */
export function IdeShell() {
  const { theme, toggleTheme } = useTheme()
  const workspaceController = useWorkspace()
  const articleController = useArticle(workspaceController.activeFilePath)
  const {
    handleWorkspaceChanged: handleWorkspaceSseChanged,
    clearError: handleClearError,
    openWorkspace: handleOpenWorkspace,
    createFolder: handleCreateFolder,
    renameEntry: handleRenameEntry,
    moveEntry: handleMoveEntry,
    deleteEntry: handleDeleteEntry,
    saveFile: handleSaveFile,
    acceptDiskFile: handleAcceptDiskFile,
  } = workspaceController
  const {
    clearError: handleClearArticleError,
    updateContextPaths: handleUpdateContextPaths,
    updateBlueprint: handleUpdateBlueprint,
    reorderDraft: handleReorderDraft,
    reconcileArticle: handleReconcileArticle,
    applyArticle: handleApplyArticle,
    refreshArticle: handleRefreshArticle,
    handleArticleUpdated,
  } = articleController

  const handleSaveFileAndRefresh = useCallback(
    async (
      filePath: string,
      content: string,
      options?: Parameters<typeof handleSaveFile>[2]
    ): ReturnType<typeof handleSaveFile> => {
      const saved = await handleSaveFile(filePath, content, options)
      void handleRefreshArticle()
      return saved
    },
    [handleRefreshArticle, handleSaveFile]
  )

  const handleWorkspaceChanged = useCallback(
    (payload: SseWorkspaceChangedPayload): void => {
      handleWorkspaceSseChanged(payload)
      void handleRefreshArticle()
    },
    [handleRefreshArticle, handleWorkspaceSseChanged]
  )

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("draft")
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [forceSyncNonce, setForceSyncNonce] = useState(0)
  const [draftBuffer, setDraftBuffer] = useState<{ path: string; content: string } | null>(null)
  const [isExplorerCollapsed, setIsExplorerCollapsed] = useState(false)
  const [isChatCollapsed, setIsChatCollapsed] = useState(false)
  const [diffReviewOpen, setDiffReviewOpen] = useState(true)
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const [composerFocusNonce, setComposerFocusNonce] = useState(0)
  const [composerPrefill, setComposerPrefill] = useState<ComposerPrefillRequest | null>(null)
  const prefillNonceRef = useRef(0)

  const handleHistoryRestored = useCallback(
    (response: HistoryRestoreResponse): void => {
      setDraftBuffer({ path: response.file.path, content: response.file.content })
      setForceSyncNonce(nonce => nonce + 1)
      handleAcceptDiskFile(response.file)
      void handleRefreshArticle()
    },
    [handleAcceptDiskFile, handleRefreshArticle]
  )

  const handleProposalAccepted = useCallback(
    (response: AcceptProposalResponse): void => {
      setDraftBuffer({ path: response.file.path, content: response.file.content })
      setForceSyncNonce(nonce => nonce + 1)
      handleAcceptDiskFile(response.file)
      handleApplyArticle(response.article)
    },
    [handleAcceptDiskFile, handleApplyArticle]
  )

  const handleProposalCreatedNotice = useCallback((proposal: EditProposal): void => {
    setSelectedProposalId(proposal.id)
    setDiffReviewOpen(true)
  }, [])

  const historyController = useHistory({
    activeFilePath: workspaceController.activeFilePath,
    isOpen: historyOpen,
    onRestored: handleHistoryRestored,
  })
  const {
    selectSha: handleSelectHistorySha,
    setAgainst: handleChangeHistoryAgainst,
    clearError: handleClearHistoryError,
    clearStatusMessage: handleClearHistoryStatusMessage,
    handleHistoryUpdated,
  } = historyController

  const agentChatController = useAgentChat(workspaceController.activeFilePath, {
    onProposalAccepted: handleProposalAccepted,
    onProposalCreated: handleProposalCreatedNotice,
  })
  const {
    setSelectedModel: handleSelectAgentModel,
    setTarget: handleSetChatTarget,
    resetTarget: handleResetChatTarget,
    refreshStatus: handleRefreshAgentStatus,
    sendMessage: handleSendAgentMessage,
    cancelTurn: handleCancelAgentTurn,
    acceptProposal: acceptProposalRequest,
    rejectProposal: rejectProposalRequest,
    reportProposalError: handleReportProposalError,
    clearError: handleClearAgentError,
    clearProposalError: handleClearProposalError,
    handleAgentDelta,
    handleAgentTool,
    handleAgentStatus,
    handleAgentMessage,
    handleProposalCreated,
    handleProposalUpdated,
  } = agentChatController

  const { connection, health } = useServerStatus({
    onWorkspaceChanged: handleWorkspaceChanged,
    onArticleUpdated: handleArticleUpdated,
    onHistoryUpdated: handleHistoryUpdated,
    onAgentDelta: handleAgentDelta,
    onAgentTool: handleAgentTool,
    onAgentStatus: handleAgentStatus,
    onAgentMessage: handleAgentMessage,
    onProposalCreated: handleProposalCreated,
    onProposalUpdated: handleProposalUpdated,
  })

  const activeFile = workspaceController.activeFile
  const isDraftDirty = Boolean(
    activeFile && draftBuffer?.path === activeFile.path && draftBuffer.content !== activeFile.content
  )

  const handleDraftContentReport = useCallback((path: string, content: string): void => {
    setDraftBuffer({ path, content })
  }, [])

  const handleSaveCheckpoint = useCallback(
    async (message?: string): Promise<void> => {
      const currentFile = workspaceController.activeFile
      if (!currentFile) {
        return
      }
      if (draftBuffer?.path === currentFile.path && draftBuffer.content !== currentFile.content) {
        await handleSaveFileAndRefresh(currentFile.path, draftBuffer.content, { expectedHash: currentFile.hash })
      }
      await historyController.createCheckpoint(message)
    },
    [draftBuffer, handleSaveFileAndRefresh, historyController, workspaceController.activeFile]
  )

  const handleRestoreRevision = useCallback(
    async (sha: string): Promise<void> => {
      await historyController.restoreRevision(sha)
    },
    [historyController]
  )

  const toggleHistory = useCallback(() => {
    setHistoryOpen(open => !open)
  }, [])

  const groupRef = useGroupRef()
  const explorerPanelRef = usePanelRef()
  const chatPanelRef = usePanelRef()

  const toggleExplorer = useCallback(() => {
    const panel = explorerPanelRef.current
    if (!panel) {
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [explorerPanelRef])

  const toggleChat = useCallback(() => {
    const panel = chatPanelRef.current
    if (!panel) {
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [chatPanelRef])

  const ensureChatOpen = useCallback(() => {
    const panel = chatPanelRef.current
    if (panel?.isCollapsed()) {
      panel.expand()
    }
  }, [chatPanelRef])

  const focusChatComposer = useCallback(() => {
    ensureChatOpen()
    setComposerFocusNonce(nonce => nonce + 1)
  }, [ensureChatOpen])

  const handleTargetNodeInChat = useCallback(
    (node: BlueprintNode): void => {
      handleSetChatTarget({ kind: "node", nodeId: node.id, title: node.title || "Untitled section" })
      focusChatComposer()
    },
    [focusChatComposer, handleSetChatTarget]
  )

  const handleTargetSelection = useCallback(
    (selectionText: string): void => {
      const preview = selectionText.trim().replace(/\s+/g, " ")
      handleSetChatTarget({ kind: "selection", text: selectionText, preview })
      focusChatComposer()
    },
    [focusChatComposer, handleSetChatTarget]
  )

  const handleGenerateSection = useCallback(
    async (node: BlueprintNode, headingLevel: number): Promise<void> => {
      ensureChatOpen()
      const nextTarget: ChatTarget = { kind: "node", nodeId: node.id, title: node.title || "Untitled section" }
      try {
        await handleSendAgentMessage(buildGenerateSectionPrompt(node, headingLevel), nextTarget)
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleGenerateBranch = useCallback(
    async (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      const nextTarget: ChatTarget = { kind: "branch", nodeId: rootNode.id, title: rootNode.title || "Branch" }
      try {
        await handleSendAgentMessage(buildGenerateBranchPrompt(rootNode, branchNodes), nextTarget)
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleGenerateAll = useCallback(
    async (targetNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      try {
        await handleSendAgentMessage(buildGenerateAllPrompt(targetNodes), { kind: "article" })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleSmoothTransitions = useCallback(
    async (orderedNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      try {
        await handleSendAgentMessage(buildSmoothTransitionsPrompt(orderedNodes), { kind: "article" })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleReviewProposal = useCallback((proposalId: string): void => {
    setSelectedProposalId(proposalId)
    setDiffReviewOpen(true)
  }, [])

  const handleAcceptProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      const currentFile = workspaceController.activeFile
      try {
        // Flush unsaved manual edits before applying an accepted AI proposal so sibling edits are never lost.
        if (currentFile && draftBuffer?.path === currentFile.path && draftBuffer.content !== currentFile.content) {
          try {
            await handleSaveFileAndRefresh(currentFile.path, draftBuffer.content, { expectedHash: currentFile.hash })
          } catch (saveError) {
            const message =
              saveError instanceof Error
                ? `Could not save unsaved draft edits before applying proposal: ${saveError.message}`
                : "Could not save unsaved draft edits before applying proposal."
            handleReportProposalError(message)
            throw saveError
          }
        }
        await acceptProposalRequest(proposalId)
      } catch {
        setSelectedProposalId(proposalId)
        setDiffReviewOpen(true)
      }
    },
    [
      acceptProposalRequest,
      draftBuffer,
      handleReportProposalError,
      handleSaveFileAndRefresh,
      workspaceController.activeFile,
    ]
  )

  const handleRejectProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      try {
        await rejectProposalRequest(proposalId)
      } catch {
        setSelectedProposalId(proposalId)
        setDiffReviewOpen(true)
      }
    },
    [rejectProposalRequest]
  )

  const handleReviseProposal = useCallback(
    (proposal: EditProposal, targetLabel: string): void => {
      if (proposal.kind === "section" && proposal.nodeId) {
        const node = articleController.article?.sidecar.nodes.find(item => item.id === proposal.nodeId)
        handleSetChatTarget({
          kind: "node",
          nodeId: proposal.nodeId,
          title: node?.title || targetLabel,
        })
      } else if (proposal.kind === "selection") {
        handleSetChatTarget({
          kind: "selection",
          text: proposal.originalText,
          preview: proposal.originalText.trim().replace(/\s+/g, " "),
        })
      } else {
        handleSetChatTarget({ kind: "article" })
      }

      prefillNonceRef.current += 1
      setComposerPrefill({
        text: `Please revise the proposed edit for ${targetLabel} (proposal ${proposal.id}): `,
        nonce: prefillNonceRef.current,
      })
      ensureChatOpen()
    },
    [articleController.article, ensureChatOpen, handleSetChatTarget]
  )

  const resetLayout = useCallback(() => {
    groupRef.current?.setLayout(DEFAULT_LAYOUT)
  }, [groupRef])

  const handleSelectFile = useCallback(
    async (filePath: string): Promise<void> => {
      setActiveTab("draft")
      await workspaceController.selectFile(filePath)
    },
    [workspaceController]
  )

  const handleCreateFile = useCallback(
    async (filePath: string): Promise<void> => {
      await workspaceController.createFile(filePath)
      setActiveTab("draft")
    },
    [workspaceController]
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return
      }

      const key = event.key.toLowerCase()
      if (key === "k") {
        event.preventDefault()
        setPaletteOpen(open => !open)
        return
      }

      if (key === "o") {
        event.preventDefault()
        setPickerOpen(true)
        return
      }

      if (key === "b") {
        // Let editable surfaces (like TipTap's Cmd+B bold shortcut) handle Cmd/Ctrl+B first.
        const target = event.target as HTMLElement | null
        const isEditableTarget =
          event.defaultPrevented ||
          Boolean(target?.isContentEditable) ||
          target?.tagName === "TEXTAREA" ||
          target?.tagName === "INPUT"
        if (isEditableTarget) {
          return
        }
        event.preventDefault()
        toggleExplorer()
        return
      }

      if (key === "j") {
        event.preventDefault()
        toggleChat()
        return
      }

      if (key === "h" && workspaceController.activeFilePath) {
        event.preventDefault()
        toggleHistory()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [toggleChat, toggleExplorer, toggleHistory, workspaceController.activeFilePath])

  const connectionDotClass =
    connection === "connected" ? "bg-status-ok" : connection === "connecting" ? "bg-status-warn" : "bg-status-error"

  const connectionLabel =
    connection === "connected"
      ? "Local studio connected"
      : connection === "connecting"
        ? "Connecting..."
        : "Reconnecting..."

  return (
    <TooltipProvider delay={300}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
        {/* Top IDE Titlebar */}
        <header className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-panel px-3 select-none">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="flex size-5 items-center justify-center rounded-[5px] border border-accent-warm/40 bg-accent-warm-soft font-serif text-xs font-semibold text-accent-warm"
              >
                L
              </span>
              <span className="text-xs font-semibold tracking-tight text-foreground">Loreloom</span>
            </div>
            <span className="text-border-strong">/</span>

            <Tooltip
              content={
                workspaceController.workspace
                  ? `${workspaceController.workspace.path} (Click to switch)`
                  : "Open a local workspace folder (⌘O)"
              }
            >
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="flex max-w-52 items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <FolderOpen className="size-3 shrink-0 text-accent-warm" />
                <span className="truncate">
                  {workspaceController.workspace ? workspaceController.workspace.name : "Open workspace..."}
                </span>
                <ChevronDown className="size-3 shrink-0 opacity-70" />
              </button>
            </Tooltip>
          </div>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="hidden h-7 w-72 items-center justify-between rounded-md border border-border bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:flex"
          >
            <span className="flex items-center gap-1.5">
              <CommandIcon className="size-3" />
              <span>Command palette...</span>
            </span>
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>
          </button>

          <div className="flex items-center gap-1">
            <Tooltip content={isExplorerCollapsed ? "Show Explorer (⌘B)" : "Hide Explorer (⌘B)"}>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Toggle Explorer sidebar"
                aria-pressed={!isExplorerCollapsed}
                onClick={toggleExplorer}
                className={cn(!isExplorerCollapsed && "bg-surface-hover/70 text-foreground")}
              >
                <PanelLeft className="size-3.5" />
              </Button>
            </Tooltip>

            <Tooltip content={isChatCollapsed ? "Show Chat (⌘J)" : "Hide Chat (⌘J)"}>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Toggle Chat panel"
                aria-pressed={!isChatCollapsed}
                onClick={toggleChat}
                className={cn(!isChatCollapsed && "bg-surface-hover/70 text-foreground")}
              >
                <PanelRight className="size-3.5" />
              </Button>
            </Tooltip>

            <Tooltip content={theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"}>
              <Button variant="ghost" size="icon" aria-label="Toggle color theme" onClick={toggleTheme}>
                {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
              </Button>
            </Tooltip>
          </div>
        </header>

        {/* Main 3-Pane Resizable IDE Workspace */}
        <div className="min-h-0 flex-1 overflow-hidden">
          <Group id="loreloom-ide-group" orientation="horizontal" groupRef={groupRef} className="h-full w-full">
            <Panel
              id="explorer"
              panelRef={explorerPanelRef}
              defaultSize="20%"
              minSize="14%"
              maxSize="34%"
              collapsible
              collapsedSize="0%"
              onResize={size => {
                setIsExplorerCollapsed(size.asPercentage <= 0.1)
              }}
            >
              <ExplorerPane
                workspace={workspaceController.workspace}
                tree={workspaceController.tree}
                recents={workspaceController.recents}
                activeFilePath={workspaceController.activeFilePath}
                isLoadingWorkspace={workspaceController.isLoadingWorkspace}
                error={workspaceController.error}
                article={articleController.article}
                isLoadingArticle={articleController.isLoading}
                isSavingArticle={articleController.isSaving}
                articleError={articleController.error}
                onClearError={handleClearError}
                onClearArticleError={handleClearArticleError}
                onUpdateContextPaths={handleUpdateContextPaths}
                onCollapse={toggleExplorer}
                onOpenWorkspacePicker={() => setPickerOpen(true)}
                onOpenRecentWorkspace={handleOpenWorkspace}
                onSelectFile={handleSelectFile}
                onCreateFile={handleCreateFile}
                onCreateFolder={handleCreateFolder}
                onRenameEntry={handleRenameEntry}
                onMoveEntry={handleMoveEntry}
                onDeleteEntry={handleDeleteEntry}
              />
            </Panel>

            <Separator className="ide-resize-handle" aria-label="Resize Explorer sidebar" />

            <Panel id="workspace" defaultSize="55%" minSize="35%">
              <WorkspacePane
                activeTab={activeTab}
                onTabChange={setActiveTab}
                activeFile={workspaceController.activeFile}
                isLoadingFile={workspaceController.isLoadingFile}
                lastSyncedAt={workspaceController.lastSyncedAt}
                article={articleController.article}
                isLoadingArticle={articleController.isLoading}
                isSavingArticle={articleController.isSaving}
                isReorderingDraft={articleController.isReordering}
                isReconcilingArticle={articleController.isReconciling}
                articleError={articleController.error}
                proposals={agentChatController.proposals}
                selectedProposalId={selectedProposalId}
                diffReviewOpen={diffReviewOpen}
                processingProposalId={agentChatController.processingProposalId}
                proposalError={agentChatController.proposalError}
                isAgentReady={agentChatController.agentStatus?.state === "ready"}
                isAgentBusy={agentChatController.isBusy || agentChatController.isSending}
                onClearArticleError={handleClearArticleError}
                onUpdateBlueprint={handleUpdateBlueprint}
                onReorderDraft={handleReorderDraft}
                onReconcileArticle={handleReconcileArticle}
                onSaveFile={handleSaveFileAndRefresh}
                onAcceptDiskFile={handleAcceptDiskFile}
                onDiffReviewOpenChange={setDiffReviewOpen}
                onSelectProposal={setSelectedProposalId}
                onAcceptProposal={handleAcceptProposal}
                onRejectProposal={handleRejectProposal}
                onReviseProposal={handleReviseProposal}
                onClearProposalError={handleClearProposalError}
                onTargetNodeInChat={handleTargetNodeInChat}
                onGenerateSection={handleGenerateSection}
                onGenerateBranch={handleGenerateBranch}
                onGenerateAll={handleGenerateAll}
                onSmoothTransitions={handleSmoothTransitions}
                onReviewProposal={handleReviewProposal}
                onTargetSelection={handleTargetSelection}
                isHistoryOpen={historyOpen}
                forceSyncNonce={forceSyncNonce}
                onToggleHistory={toggleHistory}
                onDraftContentReport={handleDraftContentReport}
              />
            </Panel>

            <Separator className="ide-resize-handle" aria-label="Resize Chat panel" />

            <Panel
              id="chat"
              panelRef={chatPanelRef}
              defaultSize="25%"
              minSize="18%"
              maxSize="42%"
              collapsible
              collapsedSize="0%"
              onResize={size => {
                setIsChatCollapsed(size.asPercentage <= 0.1)
              }}
            >
              <ChatPane
                activeFilePath={workspaceController.activeFilePath}
                article={articleController.article}
                agentStatus={agentChatController.agentStatus}
                isLoadingStatus={agentChatController.isLoadingStatus}
                selectedModel={agentChatController.selectedModel}
                messages={agentChatController.messages}
                proposals={agentChatController.proposals}
                isLoadingChat={agentChatController.isLoadingChat}
                isBusy={agentChatController.isBusy}
                isSending={agentChatController.isSending}
                isCancelling={agentChatController.isCancelling}
                processingProposalId={agentChatController.processingProposalId}
                error={agentChatController.error}
                target={agentChatController.target}
                composerFocusNonce={composerFocusNonce}
                composerPrefill={composerPrefill}
                onSelectModel={handleSelectAgentModel}
                onResetTarget={handleResetChatTarget}
                onRefreshStatus={handleRefreshAgentStatus}
                onSendMessage={handleSendAgentMessage}
                onCancelTurn={handleCancelAgentTurn}
                onReviewProposal={handleReviewProposal}
                onAcceptProposal={handleAcceptProposal}
                onRejectProposal={handleRejectProposal}
                onClearError={handleClearAgentError}
                onCollapse={toggleChat}
              />
            </Panel>
          </Group>
        </div>

        {/* Bottom Status Bar */}
        <footer className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-panel px-3 font-mono text-[10px] text-muted-foreground select-none">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex shrink-0 items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", connectionDotClass)} />
              <span>{connectionLabel}</span>
            </span>
            <span className="hidden text-border-strong sm:inline">|</span>
            <span className="hidden shrink-0 sm:inline">127.0.0.1</span>
            {health ? <span className="hidden shrink-0 sm:inline">v{health.version}</span> : null}
            {workspaceController.workspace ? (
              <>
                <span className="hidden text-border-strong lg:inline">|</span>
                <span className="hidden truncate lg:inline">{workspaceController.workspace.path}</span>
              </>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <span className="capitalize">{activeTab}</span>
            <span className="text-border-strong">|</span>
            <span className="capitalize">{theme}</span>
            <span className="hidden text-border-strong sm:inline">|</span>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden transition-colors hover:text-foreground sm:inline"
            >
              ⌘K Palette
            </button>
          </div>
        </footer>

        <WorkspacePickerModal
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          currentWorkspace={workspaceController.workspace}
          recents={workspaceController.recents}
          onOpenWorkspace={handleOpenWorkspace}
        />

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          theme={theme}
          isExplorerCollapsed={isExplorerCollapsed}
          isChatCollapsed={isChatCollapsed}
          isHistoryOpen={historyOpen}
          hasActiveFile={Boolean(workspaceController.activeFilePath)}
          activeTab={activeTab}
          tree={workspaceController.tree}
          recents={workspaceController.recents}
          onSelectTab={setActiveTab}
          onToggleExplorer={toggleExplorer}
          onToggleChat={toggleChat}
          onToggleHistory={toggleHistory}
          onResetLayout={resetLayout}
          onToggleTheme={toggleTheme}
          onOpenWorkspacePicker={() => setPickerOpen(true)}
          onOpenRecentWorkspace={handleOpenWorkspace}
          onSelectFile={handleSelectFile}
        />

        <HistoryDrawer
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          activeFilePath={workspaceController.activeFilePath}
          isDraftDirty={isDraftDirty}
          entries={historyController.entries}
          selectedSha={historyController.selectedSha}
          against={historyController.against}
          diff={historyController.diff}
          isLoadingList={historyController.isLoadingList}
          isLoadingDiff={historyController.isLoadingDiff}
          isCreatingCheckpoint={historyController.isCreatingCheckpoint}
          isRestoring={historyController.isRestoring}
          error={historyController.error}
          statusMessage={historyController.statusMessage}
          onSelectSha={handleSelectHistorySha}
          onChangeAgainst={handleChangeHistoryAgainst}
          onSaveCheckpoint={handleSaveCheckpoint}
          onRestoreRevision={handleRestoreRevision}
          onClearError={handleClearHistoryError}
          onClearStatusMessage={handleClearHistoryStatusMessage}
        />
      </div>
    </TooltipProvider>
  )
}
