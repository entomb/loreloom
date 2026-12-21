import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  ArrowDownUp,
  ChevronDown,
  Code2,
  Columns2,
  Copy,
  Download,
  FileDiff,
  FileText,
  GitBranch,
  History,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Save,
  Share,
} from "lucide-react"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { Group, Panel, Separator, useGroupRef } from "react-resizable-panels"
import type { Layout, LayoutChangedMeta } from "react-resizable-panels"
import { isImageFilePath } from "@shared/domain-types"
import type { DiffReviewDisplay, EditProposal, SectionGutterItem } from "@shared/domain-types"
import { BlueprintTree } from "@/components/blueprint/blueprint-tree"
import { DraftEditor } from "@/components/editor/draft-editor"
import type { DraftJumpTarget } from "@/components/editor/draft-editor"
import { ImageViewer } from "@/components/editor/image-viewer"
import { EditorTabs } from "@/components/shell/editor-tabs"
import { ErrorBoundary } from "@/components/shell/error-boundary"
import { ProposalDiffReview } from "@/components/editor/proposal-diff-review"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip } from "@/components/ui/tooltip"
import { useArticleBlueprint, useArticleHistory, useArticleProposals } from "@/context/article-session-context"
import { useStudioSettings } from "@/context/studio-settings-context"
import { useDirtyFilePath, useWorkspaceContext } from "@/context/workspace-context"
import type { BlueprintJumpTarget } from "@/hooks/use-blueprint-controller"
import type { ArticleDocumentSession } from "@/lib/article-document-session"
import { useLoreloomApi, useSseEvent } from "@/lib/api-context"
import {
  CENTER_DIFF_REVIEW_PANEL_ID,
  CENTER_EDITOR_PANEL_ID,
  DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT,
  MAX_DIFF_REVIEW_PERCENT,
  MIN_DIFF_EDITOR_PERCENT,
  MIN_DIFF_REVIEW_PERCENT,
  clearPersistedDiffReviewSplitLayout,
  loadDiffReviewSplitLayout,
  loadPersistedDiffReviewSplitLayout,
  normalizeDiffReviewSplitLayout,
} from "@/lib/diff-review-layout"
import type { DiffReviewSplitLayout } from "@/lib/diff-review-layout"
import { resolveWorkspaceLocalImageUrl } from "@/lib/markdown/sanitize"
import { createDebouncedUiStatePatcher } from "@/lib/ui-state-persistence"
import { copyArticleHtml, copyCleanMarkdown, copyTextToClipboard, downloadMarkdownFile } from "@/lib/export-article"
import { getBasename } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

export type WorkspaceTab = "blueprint" | "draft" | "split"

export interface WorkspacePaneProps {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  externalJumpTarget?: DraftJumpTarget | null
  resetLayoutNonce?: number
  onSelectTab: (filePath: string) => void
  onCloseTab: (filePath: string) => void
  onCloseOtherTabs: (keepPath: string) => void
  onCloseAllTabs: () => void
  onSaveAs?: () => void
}

interface WorkspaceEditorTabsProps {
  openTabs: string[]
  activeFilePath: string | null
  pendingProposalsByPath: Record<string, number>
  attachedContextPaths: string[]
  onSelectTab: (filePath: string) => void
  onCloseTab: (filePath: string) => void
  onCloseOtherTabs: (keepPath: string) => void
  onCloseAllTabs: () => void
  onCopyRelativePath: (filePath: string) => void
  onAttachAsContext?: (filePath: string) => void
}

/** Isolates dirty-path subscription to the tab strip so typing clean/dirty flips do not re-render `WorkspacePane`. */
function WorkspaceEditorTabs({
  openTabs,
  activeFilePath,
  pendingProposalsByPath,
  attachedContextPaths,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onCopyRelativePath,
  onAttachAsContext,
}: WorkspaceEditorTabsProps) {
  const dirtyFilePath = useDirtyFilePath()
  return (
    <EditorTabs
      openTabs={openTabs}
      activeFilePath={activeFilePath}
      dirtyFilePath={dirtyFilePath}
      pendingProposalsByPath={pendingProposalsByPath}
      attachedContextPaths={attachedContextPaths}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      onCloseOtherTabs={onCloseOtherTabs}
      onCloseAllTabs={onCloseAllTabs}
      onCopyRelativePath={onCopyRelativePath}
      onAttachAsContext={onAttachAsContext}
    />
  )
}

/** Isolates manual Save action so it only renders when autosave is disabled and local edits exist. */
function WorkspaceFileSaveControl({
  session,
  autosaveEnabled,
}: {
  session: ArticleDocumentSession
  autosaveEnabled: boolean
}) {
  const doc = useSyncExternalStore(
    listener => session.subscribe(listener),
    () => session.getSnapshot()
  )

  if (autosaveEnabled || (!doc.isDirty && !doc.isSaving)) {
    return null
  }

  return (
    <Tooltip content="Save to disk (⌘S)" side="bottom">
      <Button
        variant="secondary"
        size="xs"
        disabled={doc.isSaving}
        onClick={() => void session.flush({ saveSource: "manual" })}
        className="h-6 px-2"
      >
        {doc.isSaving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
        <span>{doc.isSaving ? "Saving..." : "Save"}</span>
      </Button>
    </Tooltip>
  )
}

/** Isolates history context subscription to the toolbar button so loading history entries does not re-render `WorkspacePane`. */
function WorkspaceHistoryToggleButton() {
  const { historyOpen, toggleHistory } = useArticleHistory()
  return (
    <Tooltip content="Article History (⌘H)">
      <Button
        variant="ghost"
        size="sm"
        aria-label="Toggle Article History"
        aria-pressed={historyOpen}
        onClick={toggleHistory}
        className={cn("h-7 gap-1.5 px-2 text-sm", historyOpen && "bg-surface-hover text-foreground")}
      >
        <History className="size-3.5 text-accent-warm" />
        <span className="hidden sm:inline">History</span>
      </Button>
    </Tooltip>
  )
}

/** Center IDE pane housing multi-file tabs, Blueprint/Split/Draft switcher, Export menu, and diff review. */
export function WorkspacePane({
  activeTab,
  onTabChange,
  externalJumpTarget = null,
  resetLayoutNonce = 0,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onSaveAs,
}: WorkspacePaneProps) {
  const {
    workspace,
    openTabs,
    activeFilePath: workspaceActiveFilePath,
    activeFile,
    documentSession,
    isLoadingFile,
    acceptDiskFile,
    showToast,
  } = useWorkspaceContext()
  const { settingsController } = useStudioSettings()
  const {
    article,
    isLoading: isLoadingArticle,
    isSaving: isSavingArticle,
    isReordering: isReorderingDraft,
    isReconciling: isReconcilingArticle,
    error: articleError,
    updateContextPaths,
    updateBlueprint,
    reorderDraft,
    deleteSection,
    reconcileArticle,
    clearError: clearArticleError,
  } = useArticleBlueprint()
  const {
    pendingProposals,
    pendingProposalsByPath,
    selectedProposalId,
    setSelectedProposalId,
    diffReviewOpen,
    setDiffReviewOpen,
    processingProposalId,
    isAcceptingAllProposals,
    proposalError,
    clearProposalError,
    activeChatTarget,
    isAgentReady,
    isAgentBusy,
    reviewProposal,
    acceptProposal,
    acceptAllProposals,
    rejectProposal,
    reviseProposal,
    targetNodeInChat,
    toggleChatTargetNode,
    resetChatTarget,
    targetSelection,
    generateSection,
    generateBranch,
    generateAll,
    smoothTransitions,
    runArticleCommand,
  } = useArticleProposals()

  const {
    autosaveEnabled,
    autosaveDelayMs,
    showSourceLineNumbers,
    sourceWordWrap,
    defaultDiffLayout,
    diffReviewDisplay,
  } = settingsController.settings.editor

  const api = useLoreloomApi()
  const [localJumpTarget, setLocalJumpTarget] = useState<DraftJumpTarget | null>(null)
  /* Track both the focused section and which pane initiated it so Draft -> Blueprint sync highlights and scrolls Blueprint without bouncing a follow-scroll back into the Draft editor. */
  const [focusedSection, setFocusedSection] = useState<{
    nodeId: string | null
    origin: "blueprint" | "draft"
  }>({ nodeId: null, origin: "blueprint" })
  const focusedNodeId = focusedSection.nodeId
  const focusOrigin = focusedSection.origin
  const [blueprintJumpTarget, setBlueprintJumpTarget] = useState<BlueprintJumpTarget | null>(null)
  const [diffSplitLayout, setDiffSplitLayout] = useState<DiffReviewSplitLayout>(() => loadDiffReviewSplitLayout())
  const diffSplitGroupRef = useGroupRef()
  const centerSplitGroupRef = useGroupRef()
  const lastResetNonceRef = useRef(resetLayoutNonce)
  const hasUserResizedDiffSplitRef = useRef(false)
  const jumpNonceRef = useRef(0)
  const blueprintJumpNonceRef = useRef(0)

  const diffLayoutPatcher = useMemo(() => createDebouncedUiStatePatcher(api, 250), [api])

  useEffect(() => () => diffLayoutPatcher.cancel(), [diffLayoutPatcher])

  useEffect(() => {
    const controller = new AbortController()
    void loadPersistedDiffReviewSplitLayout(api, controller.signal).then(hydrated => {
      if (controller.signal.aborted || hasUserResizedDiffSplitRef.current) {
        return
      }
      setDiffSplitLayout(hydrated)
    })
    return () => {
      controller.abort()
    }
  }, [api])

  const workspacePath = workspace?.path ?? null
  const isWorkspaceInitialized = Boolean(workspace?.initialized)
  const isActiveImage = Boolean(workspaceActiveFilePath && isImageFilePath(workspaceActiveFilePath))
  const effectiveTab: WorkspaceTab = isWorkspaceInitialized ? activeTab : "draft"
  const activeFilePath = workspaceActiveFilePath
  const activeMarkdownPath = activeFile?.path ?? null
  const [imageReloadNonce, setImageReloadNonce] = useState(0)

  // Bust the browser image cache when the open image file is modified externally on disk.
  useSseEvent("workspace:changed", payload => {
    if (!isActiveImage || !activeFilePath || (workspacePath && payload.workspacePath !== workspacePath)) {
      return
    }
    if (payload.events.some(event => event.type === "change" && event.path === activeFilePath)) {
      setImageReloadNonce(nonce => nonce + 1)
    }
  })

  const hasPendingProposals = Boolean(activeFile && pendingProposals.length > 0)
  const showExpandedDiffPanel = hasPendingProposals && diffReviewOpen && diffReviewDisplay === "bottom"
  const showOverlayDiffDialog = hasPendingProposals && diffReviewOpen && diffReviewDisplay !== "bottom"
  const showBlueprint = isWorkspaceInitialized && effectiveTab !== "draft"
  const showDraft = !isWorkspaceInitialized || effectiveTab !== "blueprint"
  // Only node and branch chat scopes map to a Draft section; article and selection scopes do not.
  const chatTargetNodeId =
    isWorkspaceInitialized && (activeChatTarget?.kind === "node" || activeChatTarget?.kind === "branch")
      ? activeChatTarget.nodeId
      : null

  // A newly opened file starts with no focused section or pending Blueprint jump.
  const prevActiveFilePathRef = useRef(activeMarkdownPath)
  useEffect(() => {
    if (prevActiveFilePathRef.current !== activeMarkdownPath) {
      prevActiveFilePathRef.current = activeMarkdownPath
      setFocusedSection({ nodeId: null, origin: "blueprint" })
      setBlueprintJumpTarget(null)
    }
  }, [activeMarkdownPath])

  useEffect(() => {
    if (resetLayoutNonce === lastResetNonceRef.current) {
      return
    }
    lastResetNonceRef.current = resetLayoutNonce
    hasUserResizedDiffSplitRef.current = true
    diffLayoutPatcher.cancel()
    void clearPersistedDiffReviewSplitLayout(api)
    const defaults = { ...DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT }
    setDiffSplitLayout(defaults)
    if (showExpandedDiffPanel) {
      try {
        diffSplitGroupRef.current?.setLayout(defaults)
      } catch {
        // Ignore transient panel-registration mismatch during layout reset.
      }
    }
  }, [api, diffLayoutPatcher, diffSplitGroupRef, resetLayoutNonce, showExpandedDiffPanel])

  // Sync vertical diff-review split ratios without unmounting the center editor subtree (NEW-2).
  useEffect(() => {
    const group = diffSplitGroupRef.current
    if (!group) {
      return
    }
    try {
      if (showExpandedDiffPanel) {
        group.setLayout(diffSplitLayout)
      } else {
        group.setLayout({ [CENTER_EDITOR_PANEL_ID]: 100 })
      }
    } catch {
      // Panels may still be registering on initial mount.
    }
  }, [diffSplitGroupRef, diffSplitLayout, showExpandedDiffPanel])

  // Sync horizontal Blueprint/Draft split ratios while keeping mounted panes in fixed slots (NEW-2).
  useEffect(() => {
    const group = centerSplitGroupRef.current
    if (!group) {
      return
    }
    try {
      if (effectiveTab === "split") {
        group.setLayout({ "split-blueprint": 44, "split-draft": 56 })
      } else if (effectiveTab === "blueprint") {
        group.setLayout({ "split-blueprint": 100 })
      } else {
        group.setLayout({ "split-draft": 100 })
      }
    } catch {
      // Panels may still be registering on initial mount.
    }
  }, [centerSplitGroupRef, effectiveTab])

  const handleDiffSplitLayoutChanged = useCallback(
    (layout: Layout, meta: LayoutChangedMeta): void => {
      // Only persist direct pointer/keyboard drags while both vertical split panels are open.
      if (!showExpandedDiffPanel || !meta.isUserInteraction) {
        return
      }
      const normalized = normalizeDiffReviewSplitLayout(meta.requestedLayout ?? layout)
      if (normalized) {
        hasUserResizedDiffSplitRef.current = true
        setDiffSplitLayout(normalized)
        diffLayoutPatcher.schedule({ diffReviewSplitLayout: normalized })
      }
    },
    [diffLayoutPatcher, showExpandedDiffPanel]
  )

  const handleCopyRelativePath = useCallback(
    (filePath: string): void => {
      void copyTextToClipboard(filePath)
        .then(() => showToast(`Copied path: ${filePath}`))
        .catch(() => showToast("Unable to copy path to clipboard"))
    },
    [showToast]
  )

  const handleAttachContextPath = useCallback(
    (filePath: string): void => {
      if (!article || !activeMarkdownPath || filePath === activeMarkdownPath || isImageFilePath(filePath)) {
        return
      }
      const existing = article.sidecar.contextPaths
      if (existing.includes(filePath)) {
        showToast(`${getBasename(filePath)} is already attached as context`)
        return
      }
      void updateContextPaths([...existing, filePath])
        .then(() => showToast(`Attached ${getBasename(filePath)} as context`))
        .catch(() => showToast("Failed to attach context file"))
    },
    [activeMarkdownPath, article, showToast, updateContextPaths]
  )

  const readCurrentDraftContent = useCallback((): string => {
    const snap = documentSession.getSnapshot()
    return snap.key ? snap.draftContent : (activeFile?.content ?? "")
  }, [activeFile?.content, documentSession])

  const handleExportMarkdown = useCallback((): void => {
    if (!activeFile) {
      return
    }
    void copyCleanMarkdown(readCurrentDraftContent())
      .then(() => showToast("Copied clean Markdown to clipboard"))
      .catch(() => showToast("Failed to copy Markdown"))
  }, [activeFile, readCurrentDraftContent, showToast])

  const handleExportHtml = useCallback((): void => {
    if (!activeFile) {
      return
    }
    void copyArticleHtml(readCurrentDraftContent())
      .then(() => showToast("Copied rendered HTML to clipboard"))
      .catch(() => showToast("Failed to render or copy HTML"))
  }, [activeFile, readCurrentDraftContent, showToast])

  const handleDownloadMarkdown = useCallback((): void => {
    if (!activeFile) {
      return
    }
    const fileName = downloadMarkdownFile(activeFile.path, readCurrentDraftContent())
    showToast(`Downloaded ${fileName}`)
  }, [activeFile, readCurrentDraftContent, showToast])

  const handleJumpToDraftSection = useCallback(
    (item: SectionGutterItem): void => {
      jumpNonceRef.current += 1
      setFocusedSection({ nodeId: item.nodeId, origin: "blueprint" })
      setLocalJumpTarget({
        nodeId: item.nodeId,
        title: item.title,
        sectionIndex: item.sectionIndex,
        startLine: item.startLine,
        ...(activeFilePath ? { filePath: activeFilePath } : {}),
        nonce: Date.now() * 1000 + (jumpNonceRef.current % 1000),
      })
      if (activeTab === "blueprint") {
        onTabChange("draft")
      }
    },
    [activeFilePath, activeTab, onTabChange]
  )

  const handleJumpToBlueprintNode = useCallback(
    (nodeId: string): void => {
      blueprintJumpNonceRef.current += 1
      setBlueprintJumpTarget({ nodeId, nonce: blueprintJumpNonceRef.current })
      setFocusedSection({ nodeId, origin: "blueprint" })
      if (activeTab === "draft") {
        onTabChange("blueprint")
      }
    },
    [activeTab, onTabChange]
  )

  const handleFocusBlueprintNode = useCallback((nodeId: string): void => {
    setFocusedSection({ nodeId, origin: "blueprint" })
  }, [])

  const handleActiveDraftSectionChange = useCallback((nodeId: string | null): void => {
    setFocusedSection(prev => (prev.nodeId === nodeId && prev.origin === "draft" ? prev : { nodeId, origin: "draft" }))
  }, [])

  // Resolve the most recent jump target between local Blueprint clicks and external Search clicks.
  const activeJumpTarget = useMemo(() => {
    if (!localJumpTarget) {
      return externalJumpTarget
    }
    if (!externalJumpTarget) {
      return localJumpTarget
    }
    return externalJumpTarget.nonce >= localJumpTarget.nonce ? externalJumpTarget : localJumpTarget
  }, [externalJumpTarget, localJumpTarget])

  const renderBlueprintContent = () => {
    if (!activeFile) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <p className="text-base font-medium text-foreground-muted">No file open</p>
          <p className="mt-1.5 text-sm text-foreground-subtle/65">
            Select a Markdown file from the Explorer or press{" "}
            <kbd className="rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-xs text-foreground-muted">
              ⌘P
            </kbd>{" "}
            to view its outline.
          </p>
        </div>
      )
    }

    if (isLoadingArticle || !article) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-foreground-subtle/70">
          <Loader2 className="size-4 animate-spin" />
          <span>Loading outline...</span>
        </div>
      )
    }

    return (
      <BlueprintTree
        article={article}
        workspacePath={workspacePath}
        activeFileHash={activeFile.hash}
        isSaving={isSavingArticle}
        isReordering={isReorderingDraft}
        isReconciling={isReconcilingArticle}
        error={articleError}
        focusedNodeId={focusedNodeId}
        jumpTarget={blueprintJumpTarget}
        passiveScrollNodeId={effectiveTab === "split" && focusOrigin === "draft" ? focusedNodeId : null}
        activeChatTarget={activeChatTarget}
        pendingProposals={pendingProposals}
        isAgentReady={isAgentReady}
        isAgentBusy={isAgentBusy}
        onFocusNode={handleFocusBlueprintNode}
        showOpenInDraftAction={activeTab === "blueprint"}
        onClearError={clearArticleError}
        onUpdateBlueprint={updateBlueprint}
        onReorderDraft={reorderDraft}
        onDeleteSection={deleteSection}
        onReconcileArticle={reconcileArticle}
        onDraftReordered={acceptDiskFile}
        onJumpToDraftSection={handleJumpToDraftSection}
        onTargetNodeInChat={targetNodeInChat}
        onToggleChatTargetNode={toggleChatTargetNode}
        onResetChatTarget={resetChatTarget}
        onGenerateSection={generateSection}
        onGenerateBranch={generateBranch}
        onGenerateAll={generateAll}
        onSmoothTransitions={smoothTransitions}
        onRunArticleCommand={runArticleCommand}
        onReviewProposal={reviewProposal}
      />
    )
  }

  const renderDraftContent = () => {
    if (isLoadingFile) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-foreground-subtle/70">
          <Loader2 className="size-4 animate-spin" />
          <span>Loading file...</span>
        </div>
      )
    }

    if (!activeFile) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <p className="text-base font-medium text-foreground-muted">
            {workspace ? "Open a file to start writing" : "No folder open"}
          </p>
          <p className="mt-1.5 text-sm text-foreground-subtle/65">
            {workspace ? (
              <>
                Pick a Markdown file from the Explorer or press{" "}
                <kbd className="rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-xs text-foreground-muted">
                  ⌘P
                </kbd>
                .
              </>
            ) : (
              <>
                Press{" "}
                <kbd className="rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-xs text-foreground-muted">
                  ⌘O
                </kbd>{" "}
                to open any Markdown file or folder.
              </>
            )}
          </p>
        </div>
      )
    }

    return (
      <DraftEditor
        session={documentSession}
        sectionGutter={article?.sectionGutter ?? []}
        jumpTarget={activeJumpTarget}
        allowOutline={!isWorkspaceInitialized || effectiveTab !== "split"}
        defaultGutterOpen={isWorkspaceInitialized && effectiveTab !== "split"}
        showBlueprintStatuses={isWorkspaceInitialized}
        autosaveEnabled={autosaveEnabled}
        autosaveDelayMs={autosaveDelayMs}
        showSourceLineNumbers={showSourceLineNumbers}
        highlightedNodeId={isWorkspaceInitialized && effectiveTab === "split" ? focusedNodeId : null}
        followHighlightedSection={focusOrigin === "blueprint"}
        chatTargetNodeId={chatTargetNodeId}
        sourceWordWrap={sourceWordWrap}
        onToggleSourceWordWrap={() =>
          void settingsController.updateSettings({ editor: { sourceWordWrap: !sourceWordWrap } })
        }
        onActiveSectionChange={isWorkspaceInitialized ? handleActiveDraftSectionChange : undefined}
        onJumpToBlueprintNode={isWorkspaceInitialized ? handleJumpToBlueprintNode : undefined}
        onTargetSelection={targetSelection}
      />
    )
  }

  const handleFileSyncOrder = useCallback(async (): Promise<void> => {
    if (!activeFile) {
      return
    }
    const result = await reorderDraft()
    if (result?.file) {
      acceptDiskFile(result.file)
    }
  }, [acceptDiskFile, activeFile, reorderDraft])

  const handleFileResync = useCallback(async (): Promise<void> => {
    await reconcileArticle({ adoptDraftOrder: false })
  }, [reconcileArticle])

  const handleReviseProposal = useCallback(
    (proposal: EditProposal, targetLabel: string): void => {
      if (diffReviewDisplay !== "bottom") {
        setDiffReviewOpen(false)
      }
      reviseProposal(proposal, targetLabel)
    },
    [diffReviewDisplay, reviseProposal, setDiffReviewOpen]
  )

  const handleChangeDiffDisplay = useCallback(
    (nextDisplay: DiffReviewDisplay): void => {
      void settingsController.updateSettings({ editor: { diffReviewDisplay: nextDisplay } })
    },
    [settingsController]
  )

  const renderDiffReview = (expanded: boolean, surface: DiffReviewDisplay = diffReviewDisplay) => (
    <ProposalDiffReview
      proposals={pendingProposals}
      article={article}
      selectedProposalId={selectedProposalId}
      expanded={expanded}
      surface={surface}
      defaultLayout={defaultDiffLayout}
      processingProposalId={processingProposalId}
      isAcceptingAll={isAcceptingAllProposals}
      error={proposalError}
      onExpandedChange={setDiffReviewOpen}
      onChangeDisplayMode={handleChangeDiffDisplay}
      onSelectProposal={setSelectedProposalId}
      onAcceptProposal={acceptProposal}
      onAcceptAllProposals={acceptAllProposals}
      onRejectProposal={rejectProposal}
      onReviseProposal={handleReviseProposal}
      onClearError={clearProposalError}
    />
  )

  const activeImageSrc = useMemo(() => {
    if (!isActiveImage || !activeFilePath) {
      return null
    }
    const base = resolveWorkspaceLocalImageUrl(activeFilePath, null)
    return imageReloadNonce > 0 ? `${base}&v=${imageReloadNonce}` : base
  }, [activeFilePath, imageReloadNonce, isActiveImage])

  return (
    <main className="flex h-full min-w-0 flex-col bg-background text-foreground">
      {/* Multi-File Editor Tab Bar */}
      <WorkspaceEditorTabs
        openTabs={openTabs}
        activeFilePath={activeFilePath}
        pendingProposalsByPath={pendingProposalsByPath}
        attachedContextPaths={isWorkspaceInitialized && !isActiveImage ? (article?.sidecar.contextPaths ?? []) : []}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onCloseOtherTabs={onCloseOtherTabs}
        onCloseAllTabs={onCloseAllTabs}
        onCopyRelativePath={handleCopyRelativePath}
        onAttachAsContext={isWorkspaceInitialized && !isActiveImage ? handleAttachContextPath : undefined}
      />

      {isActiveImage && activeFilePath && activeImageSrc ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-background px-3 py-2.5">
            <span className="inline-flex min-w-0 items-center gap-1.5 px-1 text-sm font-medium text-muted-foreground">
              <ImageIcon className="size-3.5 shrink-0 text-accent-warm" />
              <span className="truncate">{getBasename(activeFilePath)}</span>
            </span>
            <Badge variant="muted" className="shrink-0 font-mono text-xs">
              Image
            </Badge>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ErrorBoundary name="Image Viewer" resetKey={activeFilePath}>
              <ImageViewer
                key={activeFilePath}
                src={activeImageSrc}
                alt={getBasename(activeFilePath)}
                filePath={activeFilePath}
              />
            </ErrorBoundary>
          </div>
        </div>
      ) : (
        <Tabs
          value={effectiveTab}
          onValueChange={value => {
            if (!isWorkspaceInitialized) {
              return
            }
            if (value === "blueprint" || value === "draft" || value === "split") {
              onTabChange(value)
            }
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-background px-3 py-2.5">
            <div className="flex min-w-0 items-center">
              {isWorkspaceInitialized ? (
                <TabsList aria-label="Workspace view">
                  <TabsTrigger value="blueprint">
                    <GitBranch className="size-3.5" />
                    <span>Blueprint</span>
                  </TabsTrigger>
                  <TabsTrigger value="split">
                    <Columns2 className="size-3.5" />
                    <span>Split</span>
                  </TabsTrigger>
                  <TabsTrigger value="draft">
                    <FileText className="size-3.5" />
                    <span>Document</span>
                  </TabsTrigger>
                </TabsList>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-1 text-sm font-medium text-muted-foreground">
                  <FileText className="size-3.5 text-accent-warm" />
                  <span>Markdown</span>
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {hasPendingProposals ? (
                <Tooltip content={diffReviewOpen ? "Hide pending diffs" : "Show pending diffs"} side="bottom">
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-pressed={diffReviewOpen}
                    onClick={() => setDiffReviewOpen(!diffReviewOpen)}
                    className="h-6 gap-1 border border-status-warn/45 bg-status-warn/12 px-2 font-mono text-xs font-medium text-status-warn hover:bg-status-warn/20 hover:text-status-warn"
                  >
                    <FileDiff className="size-3" />
                    <span>
                      {pendingProposals.length} pending {pendingProposals.length === 1 ? "diff" : "diffs"}
                    </span>
                  </Button>
                </Tooltip>
              ) : null}

              {activeFile ? (
                <>
                  <WorkspaceFileSaveControl session={documentSession} autosaveEnabled={autosaveEnabled} />

                  {isWorkspaceInitialized &&
                  article &&
                  !article.orderMatchesDraft &&
                  article.sidecar.nodes.length > 0 ? (
                    <Tooltip content="Reorder headings in Markdown to match outline" side="bottom">
                      <Button
                        variant="accent"
                        size="xs"
                        disabled={isReorderingDraft}
                        onClick={() => void handleFileSyncOrder()}
                        className="h-6 px-2"
                      >
                        {isReorderingDraft ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <ArrowDownUp className="size-3" />
                        )}
                        <span>Sync order</span>
                      </Button>
                    </Tooltip>
                  ) : null}

                  {isWorkspaceInitialized ? (
                    <Tooltip content="Re-sync outline from file" side="bottom">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Re-sync outline from file"
                        disabled={isReconcilingArticle}
                        onClick={() => void handleFileResync()}
                      >
                        <RefreshCw className={cn("size-3.5", isReconcilingArticle && "animate-spin")} />
                      </Button>
                    </Tooltip>
                  ) : null}

                  <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border/60" />

                  {isWorkspaceInitialized ? <WorkspaceHistoryToggleButton /> : null}

                  <Menu>
                    <Tooltip content="Export" side="bottom">
                      <MenuTrigger
                        aria-label="Export article"
                        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-muted-foreground/85 transition-colors outline-none hover:bg-surface-hover/80 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <Share className="size-3.5" />
                        <span className="hidden sm:inline">Export</span>
                        <ChevronDown className="size-3 opacity-70" />
                      </MenuTrigger>
                    </Tooltip>

                    <MenuContent align="end" className="w-48">
                      <MenuItem onClick={handleExportMarkdown}>
                        <span className="flex items-center gap-2">
                          <Copy className="size-3.5 text-muted-foreground" />
                          <span>Copy Markdown</span>
                        </span>
                      </MenuItem>
                      <MenuItem onClick={handleExportHtml}>
                        <span className="flex items-center gap-2">
                          <Code2 className="size-3.5 text-muted-foreground" />
                          <span>Copy HTML</span>
                        </span>
                      </MenuItem>
                      <MenuSeparator />
                      {onSaveAs ? (
                        <MenuItem onClick={onSaveAs}>
                          <span className="flex items-center gap-2">
                            <FileText className="size-3.5 text-muted-foreground" />
                            <span>Save As…</span>
                          </span>
                        </MenuItem>
                      ) : null}
                      <MenuItem onClick={handleDownloadMarkdown}>
                        <span className="flex items-center gap-2">
                          <Download className="size-3.5 text-accent-warm" />
                          <span>Download .md</span>
                        </span>
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </>
              ) : (
                <Badge variant="muted" className="font-mono text-xs">
                  {isWorkspaceInitialized ? "Workspace" : "Folder"}
                </Badge>
              )}
            </div>
          </div>

          {/* Stable Center Surface + Vertical Diff Review Split (never unmounts DraftEditor/BlueprintTree on toggle) */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Group
              id="loreloom-center-diff-split"
              orientation="vertical"
              groupRef={diffSplitGroupRef}
              defaultLayout={showExpandedDiffPanel ? diffSplitLayout : undefined}
              onLayoutChanged={handleDiffSplitLayoutChanged}
              className="min-h-0 flex-1 w-full"
            >
              <Panel
                key={CENTER_EDITOR_PANEL_ID}
                id={CENTER_EDITOR_PANEL_ID}
                defaultSize={showExpandedDiffPanel ? `${diffSplitLayout[CENTER_EDITOR_PANEL_ID]}%` : "100%"}
                minSize={`${MIN_DIFF_EDITOR_PERCENT}%`}
              >
                <div className="flex h-full min-h-0 flex-col overflow-hidden">
                  <Group
                    id="loreloom-center-split"
                    orientation="horizontal"
                    groupRef={centerSplitGroupRef}
                    className="h-full min-h-0 w-full"
                  >
                    {showBlueprint ? (
                      <Panel
                        key="split-blueprint"
                        id="split-blueprint"
                        defaultSize={showDraft ? "44%" : "100%"}
                        minSize="28%"
                      >
                        <div className="flex h-full min-h-0 flex-col overflow-hidden">
                          <ErrorBoundary name="Blueprint" resetKey={activeFilePath}>
                            {renderBlueprintContent()}
                          </ErrorBoundary>
                        </div>
                      </Panel>
                    ) : null}
                    {showBlueprint && showDraft ? (
                      <Separator
                        key="split-separator"
                        className="ide-resize-handle"
                        aria-label="Resize Blueprint and Draft split"
                      />
                    ) : null}
                    {showDraft ? (
                      <Panel
                        key="split-draft"
                        id="split-draft"
                        defaultSize={showBlueprint ? "56%" : "100%"}
                        minSize="32%"
                      >
                        <div className="flex h-full min-h-0 flex-col overflow-hidden">
                          <ErrorBoundary
                            name="Draft Editor"
                            resetKey={activeFilePath}
                            documentSession={documentSession}
                          >
                            {renderDraftContent()}
                          </ErrorBoundary>
                        </div>
                      </Panel>
                    ) : null}
                  </Group>
                </div>
              </Panel>
              {showExpandedDiffPanel ? (
                <Separator
                  key="center-diff-separator"
                  className="ide-resize-handle-horizontal"
                  aria-label="Resize editor and diff review split"
                />
              ) : null}
              {showExpandedDiffPanel ? (
                <Panel
                  key={CENTER_DIFF_REVIEW_PANEL_ID}
                  id={CENTER_DIFF_REVIEW_PANEL_ID}
                  defaultSize={`${diffSplitLayout[CENTER_DIFF_REVIEW_PANEL_ID]}%`}
                  minSize={`${MIN_DIFF_REVIEW_PERCENT}%`}
                  maxSize={`${MAX_DIFF_REVIEW_PERCENT}%`}
                >
                  <div className="flex h-full min-h-0 flex-col overflow-hidden">{renderDiffReview(true, "bottom")}</div>
                </Panel>
              ) : null}
            </Group>
            {hasPendingProposals && diffReviewDisplay === "bottom" && !showExpandedDiffPanel
              ? renderDiffReview(false, "bottom")
              : null}
          </div>
        </Tabs>
      )}

      {/* Modal Diff Review Overlay */}
      {diffReviewDisplay === "modal" ? (
        <Dialog open={showOverlayDiffDialog} onOpenChange={setDiffReviewOpen}>
          <DialogContent
            viewportClassName="items-center pt-4"
            className="flex h-[84vh] max-h-[820px] max-w-5xl flex-col p-0"
            aria-label="Pending AI diff review"
          >
            <DialogTitle className="sr-only">Pending AI Diff Review</DialogTitle>
            <DialogDescription className="sr-only">
              Review, accept, reject, or revise pending AI edit proposals for this article.
            </DialogDescription>
            {showOverlayDiffDialog ? renderDiffReview(true, "modal") : null}
          </DialogContent>
        </Dialog>
      ) : null}

      {/* Right Side Drawer Diff Review Overlay (mirrors HistoryDrawer) */}
      {diffReviewDisplay === "drawer" ? (
        <BaseDialog.Root open={showOverlayDiffDialog} onOpenChange={setDiffReviewOpen}>
          <BaseDialog.Portal>
            <BaseDialog.Backdrop className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
            <BaseDialog.Popup
              aria-label="Pending AI diff review"
              className="fixed inset-y-0 right-0 z-50 flex w-[min(92vw,58rem)] flex-col border-l border-border bg-surface text-foreground shadow-2xl outline-none transition-transform duration-200 data-[starting-style]:translate-x-full data-[ending-style]:translate-x-full"
            >
              <BaseDialog.Title className="sr-only">Pending AI Diff Review</BaseDialog.Title>
              <BaseDialog.Description className="sr-only">
                Review, accept, reject, or revise pending AI edit proposals for this article.
              </BaseDialog.Description>
              {showOverlayDiffDialog ? renderDiffReview(true, "drawer") : null}
            </BaseDialog.Popup>
          </BaseDialog.Portal>
        </BaseDialog.Root>
      ) : null}
    </main>
  )
}
