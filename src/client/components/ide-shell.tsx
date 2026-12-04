import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  BookOpen,
  Check,
  ChevronDown,
  Command as CommandIcon,
  Cpu,
  Download,
  FolderOpen,
  History,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Settings,
  Sun,
  Terminal,
  X,
} from "lucide-react"
import { Group, Panel, Separator, useGroupRef, usePanelRef } from "react-resizable-panels"
import type {
  AcceptProposalResponse,
  HistoryRestoreResponse,
  ReorderDraftResponse,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
} from "@shared/api-contracts"
import type {
  AgentModelRef,
  BlueprintNode,
  ChatTarget,
  ChatUserAction,
  EditProposal,
  ThemeId,
} from "@shared/domain-types"
import { ActivityRail } from "@/components/activity-rail"
import type { SidebarView } from "@/components/activity-rail"
import { BackendSwitcher } from "@/components/backend-switcher"
import type { BlueprintGenerationNode } from "@/components/blueprint-tree"
import { ChatPane } from "@/components/chat-pane"
import type { ComposerPrefillRequest } from "@/components/chat-composer"
import { CommandPalette } from "@/components/command-palette"
import type { PaletteMode } from "@/components/command-palette"
import type { DraftJumpTarget } from "@/components/draft-editor"
import { ExplorerPane } from "@/components/explorer-pane"
import { HistoryDrawer } from "@/components/history-drawer"
import { SearchPane } from "@/components/search-pane"
import type { SearchMatchSelection } from "@/components/search-pane"
import { SettingsModal } from "@/components/settings-modal"
import type { SettingsSection } from "@/components/settings-modal"
import { ThemeQuickPicker } from "@/components/theme-quick-picker"
import { WorkspacePane } from "@/components/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace-pane"
import { WorkspacePickerModal } from "@/components/workspace-picker-modal"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip"
import { useAgentChat } from "@/hooks/use-agent-chat"
import { useArticle } from "@/hooks/use-article"
import { useDesktopBackend } from "@/hooks/use-desktop-backend"
import { useHistory } from "@/hooks/use-history"
import { useServerStatus } from "@/hooks/use-server-status"
import { useSettings } from "@/hooks/use-settings"
import { useSkills } from "@/hooks/use-skills"
import { useUpdateCheck } from "@/hooks/use-update-check"
import { useWorkspace } from "@/hooks/use-workspace"
import { useSseEvent, useSseReconnect } from "@/lib/api-context"
import { formatBrowserRuntimeHostLabel, formatRuntimeHostLabel, getDesktopBridge } from "@/lib/desktop-bridge"
import { clearDiffReviewSplitLayout } from "@/lib/diff-review-layout"
import { copyArticleHtml, copyCleanMarkdown, copyTextToClipboard, downloadMarkdownFile } from "@/lib/export-article"
import { getThemeDefinition } from "@/lib/themes"
import { cn } from "@/lib/utils"

const DEFAULT_LAYOUT = {
  explorer: 20,
  workspace: 55,
  chat: 25,
}

const READING_WPM = 200
const TOAST_DURATION_MS = 2600

type PendingTabCloseAction = { kind: "single"; path: string } | { kind: "others"; keepPath: string } | { kind: "all" }

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

function estimateReadingMinutes(wordCount: number): number {
  if (wordCount <= 0) {
    return 0
  }
  return Math.max(1, Math.round(wordCount / READING_WPM))
}

function getBasename(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/")
  return slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1)
}

function buildGenerateSectionPrompt(node: BlueprintNode, headingLevel: number): string {
  const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
  const promptDetails = node.prompt.trim() ? `\nNode prompt:\n${node.prompt.trim()}` : ""
  return [
    `Draft or revise ONLY the Blueprint section "${node.title}" (nodeId: ${node.id}, heading: \`${hashes} ${node.title}\`).`,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read any attached context files so your prose matches the article's thesis, voice, and sibling structure without repeating parent or sibling sections.",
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
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first. Keep each parent and child section distinct without repeating points across siblings.",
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
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first so all sections cohere around the article thesis and voice without duplicating sibling content.",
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
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly. Preserve the writer's voice and core arguments; only where a transition between adjacent sections is abrupt or references an outdated order, propose light bridging edits via `propose_section_edit`.",
  ].join("\n\n")
}

/**
 * Top-level IDE studio frame with 44px Activity Rail, multi-file tabs, workspace search,
 * Zen Focus Mode, article export actions, interactive status bar, and keyboard shortcuts.
 */
export function IdeShell() {
  const desktopBackend = useDesktopBackend()
  const refreshArticleRef = useRef<() => Promise<void>>(async () => {})
  const activeArticleRef = useRef<{
    filePath: string | null
    contextPaths: string[]
    resolvedContextFiles: string[]
  }>({
    filePath: null,
    contextPaths: [],
    resolvedContextFiles: [],
  })

  const handleFileSaved = useCallback((): void => {
    // Trigger one authoritative sidecar refresh after a save; echoed workspace:changed frames are suppressed (NEW-5).
    void refreshArticleRef.current()
  }, [])

  const handleExternalFileChanged = useCallback((changedPaths: string[]): void => {
    const current = activeArticleRef.current
    if (!current.filePath) {
      return
    }
    const affectsActiveOrContext = changedPaths.some(
      changed =>
        changed === current.filePath ||
        current.resolvedContextFiles.includes(changed) ||
        current.contextPaths.some(ctx => changed === ctx || changed.startsWith(`${ctx}/`))
    )
    if (affectsActiveOrContext) {
      void refreshArticleRef.current()
    }
  }, [])

  const workspaceController = useWorkspace({
    onFileSaved: handleFileSaved,
    onExternalFileChanged: handleExternalFileChanged,
  })
  const documentSession = workspaceController.documentSession
  const docSnapshot = useSyncExternalStore(
    documentSession.subscribe,
    documentSession.getSnapshot,
    documentSession.getSnapshot
  )
  const settingsController = useSettings({
    workspacePath: workspaceController.workspace?.path ?? null,
    isWorkspaceLoading: workspaceController.isLoadingWorkspace,
  })
  const {
    settings,
    setTheme: setStudioTheme,
    toggleThemeMode,
    updateSettings: handleUpdateSettings,
    resetSettings: resetStudioSettings,
    handleSettingsUpdated,
    clearError: handleClearSettingsError,
  } = settingsController
  const skillsController = useSkills({
    workspacePath: workspaceController.workspace?.path ?? null,
    enabledSkillIds: settings.agent.enabledSkillIds,
  })
  const { refreshSkills: handleRefreshSkills, handleSkillsUpdated } = skillsController
  const activeThemeDef = getThemeDefinition(settings.theme)
  const articleController = useArticle(workspaceController.activeFilePath, workspaceController.workspace?.path ?? null)
  const {
    handleWorkspaceChanged: handleWorkspaceSseChanged,
    clearError: handleClearError,
    openWorkspace: handleOpenWorkspace,
    createFolder: handleCreateFolder,
    renameEntry: handleRenameEntry,
    moveEntry: handleMoveEntry,
    deleteEntry: handleDeleteEntry,
    acceptDiskFile: handleAcceptDiskFile,
    closeTab: closeWorkspaceTab,
    closeOtherTabs: closeOtherWorkspaceTabs,
    closeAllTabs: closeAllWorkspaceTabs,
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

  const workspacePathRef = useRef<string | null>(workspaceController.workspace?.path ?? null)

  useEffect(() => {
    workspacePathRef.current = workspaceController.workspace?.path ?? null
    refreshArticleRef.current = handleRefreshArticle
    activeArticleRef.current = {
      filePath: workspaceController.activeFilePath,
      contextPaths: articleController.article?.sidecar.contextPaths ?? [],
      resolvedContextFiles: articleController.article?.resolvedContextFiles ?? [],
    }
  }, [
    articleController.article?.resolvedContextFiles,
    articleController.article?.sidecar.contextPaths,
    handleRefreshArticle,
    workspaceController.activeFilePath,
    workspaceController.workspace?.path,
  ])

  const [manualTab, setManualTab] = useState<WorkspaceTab | null>(null)
  const activeTab: WorkspaceTab = manualTab ?? settings.editor.defaultView
  const setActiveTab = useCallback(
    (next: WorkspaceTab | ((current: WorkspaceTab) => WorkspaceTab)): void => {
      setManualTab(prev => {
        const current = prev ?? settings.editor.defaultView
        const resolved = typeof next === "function" ? next(current) : next
        if (current !== "blueprint" && resolved === "blueprint" && settings.editor.autosaveEnabled) {
          const snap = documentSession.getSnapshot()
          if (snap.isDirty && snap.conflictFile === null) {
            void documentSession.flush({ saveSource: "autosave" })
          }
        }
        return resolved
      })
    },
    [documentSession, settings.editor.autosaveEnabled, settings.editor.defaultView]
  )

  const [sidebarView, setSidebarView] = useState<SidebarView>("explorer")
  const [searchFocusNonce, setSearchFocusNonce] = useState(0)
  const [externalJumpTarget, setExternalJumpTarget] = useState<DraftJumpTarget | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteMode, setPaletteMode] = useState<PaletteMode>("commands")
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("appearance")
  const [pickerOpen, setPickerOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [isZenMode, setIsZenMode] = useState(false)
  const [layoutResetNonce, setLayoutResetNonce] = useState(0)
  const [isExplorerCollapsed, setIsExplorerCollapsed] = useState(false)
  const [isChatCollapsed, setIsChatCollapsed] = useState(false)
  const [diffReviewOpen, setDiffReviewOpen] = useState(true)
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const [composerFocusNonce, setComposerFocusNonce] = useState(0)
  const [composerPrefill, setComposerPrefill] = useState<ComposerPrefillRequest | null>(null)
  const [pendingCloseAction, setPendingCloseAction] = useState<PendingTabCloseAction | null>(null)
  const [isSavingBeforeClose, setIsSavingBeforeClose] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const [proposalTrackerByWorkspace, setProposalTrackerByWorkspace] = useState<{
    workspacePath: string | null
    byPath: Record<string, Record<string, EditProposal["status"]>>
  }>({
    workspacePath: null,
    byPath: {},
  })

  const prefillNonceRef = useRef(0)
  const jumpNonceRef = useRef(0)
  const toastTimerRef = useRef<number | null>(null)
  const preZenLayoutRef = useRef<{ explorerCollapsed: boolean; chatCollapsed: boolean }>({
    explorerCollapsed: false,
    chatCollapsed: false,
  })

  const showToast = useCallback((message: string): void => {
    setToastMessage(message)
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToastMessage(null)
    }, TOAST_DURATION_MS)
  }, [])

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    },
    []
  )

  const handleHistoryRestored = useCallback(
    (response: HistoryRestoreResponse): void => {
      const wsPath = workspacePathRef.current
      if (wsPath) {
        documentSession.applyAuthoritativeReplace(
          { workspacePath: wsPath, filePath: response.file.path },
          response.file
        )
      }
      handleAcceptDiskFile(response.file)
      handleApplyArticle(response.article)
    },
    [documentSession, handleAcceptDiskFile, handleApplyArticle]
  )

  const handleProposalAccepted = useCallback(
    (response: AcceptProposalResponse): void => {
      const wsPath = workspacePathRef.current
      if (wsPath) {
        documentSession.applyAuthoritativeReplace(
          { workspacePath: wsPath, filePath: response.file.path },
          response.file
        )
      }
      handleAcceptDiskFile(response.file)
      handleApplyArticle(response.article)
    },
    [documentSession, handleAcceptDiskFile, handleApplyArticle]
  )

  const handleReorderDraftWithFlush = useCallback(async (): Promise<ReorderDraftResponse | null> => {
    // Flush dirty draft edits before reordering Markdown sections so disk content is never stale (H9).
    const flushResult = await documentSession.flush({ saveSource: "autosave" })
    if (flushResult.status === "conflict") {
      showToast("File changed on disk — resolve the conflict before syncing section order.")
      return null
    }
    if (flushResult.status === "error") {
      showToast(`Could not save draft edits before reordering: ${flushResult.error.message}`)
      return null
    }
    const postFlushHash =
      flushResult.status === "saved" ? flushResult.file.hash : documentSession.getSnapshot().baseHash || undefined
    const result = await handleReorderDraft(postFlushHash)
    if (result?.changed) {
      const wsPath = workspacePathRef.current
      if (wsPath) {
        documentSession.applyAuthoritativeReplace({ workspacePath: wsPath, filePath: result.file.path }, result.file)
      }
      handleAcceptDiskFile(result.file)
    }
    return result
  }, [documentSession, handleAcceptDiskFile, handleReorderDraft, showToast])

  const handleProposalCreatedNotice = useCallback((proposal: EditProposal): void => {
    setSelectedProposalId(proposal.id)
    setDiffReviewOpen(true)
  }, [])

  const historyController = useHistory({
    activeFilePath: workspaceController.activeFilePath,
    workspacePath: workspaceController.workspace?.path ?? null,
    isOpen: historyOpen,
    onRestored: handleHistoryRestored,
  })
  const {
    selectSha: handleSelectHistorySha,
    setAgainst: handleChangeHistoryAgainst,
    refreshHistory: handleRefreshHistory,
    clearError: handleClearHistoryError,
    clearStatusMessage: handleClearHistoryStatusMessage,
    handleHistoryUpdated,
  } = historyController

  const agentChatController = useAgentChat(workspaceController.activeFilePath, {
    workspacePath: workspaceController.workspace?.path ?? null,
    defaultModelOverride: settings.agent.defaultModel,
    disabledProviders: settings.agent.disabledProviders,
    onProposalAccepted: handleProposalAccepted,
    onProposalCreated: handleProposalCreatedNotice,
  })
  const {
    setSelectedModel: handleSelectAgentModel,
    setTarget: handleSetChatTarget,
    resetTarget: handleResetChatTarget,
    refreshStatus: handleRefreshAgentStatus,
    reconnectAgent: handleReconnectAgent,
    sendMessage: handleSendAgentMessage,
    cancelTurn: handleCancelAgentTurn,
    resetSession: handleResetAgentSession,
    acceptProposal: acceptProposalRequest,
    rejectProposal: rejectProposalRequest,
    reportProposalError: handleReportProposalError,
    clearError: handleClearAgentError,
    clearProposalError: handleClearProposalError,
    handleAgentDelta,
    handleAgentTool,
    handleAgentStatus,
    handleAgentMessage,
    handleProposalCreated: handleAgentProposalCreated,
    handleProposalUpdated: handleAgentProposalUpdated,
  } = agentChatController

  const handleSseProposalCreated = useCallback(
    (payload: SseProposalCreatedPayload): void => {
      handleAgentProposalCreated(payload)
      const activeWorkspacePath = workspacePathRef.current
      if (payload.workspacePath && activeWorkspacePath && payload.workspacePath !== activeWorkspacePath) {
        return
      }
      const targetWorkspacePath = payload.workspacePath ?? activeWorkspacePath
      setProposalTrackerByWorkspace(prev => {
        const baseByPath = prev.workspacePath === targetWorkspacePath ? prev.byPath : {}
        return {
          workspacePath: targetWorkspacePath,
          byPath: {
            ...baseByPath,
            [payload.filePath]: {
              ...baseByPath[payload.filePath],
              [payload.proposal.id]: payload.proposal.status,
            },
          },
        }
      })
    },
    [handleAgentProposalCreated]
  )

  const handleSseProposalUpdated = useCallback(
    (payload: SseProposalUpdatedPayload): void => {
      handleAgentProposalUpdated(payload)
      const activeWorkspacePath = workspacePathRef.current
      if (payload.workspacePath && activeWorkspacePath && payload.workspacePath !== activeWorkspacePath) {
        return
      }
      const targetWorkspacePath = payload.workspacePath ?? activeWorkspacePath
      setProposalTrackerByWorkspace(prev => {
        const baseByPath = prev.workspacePath === targetWorkspacePath ? prev.byPath : {}
        return {
          workspacePath: targetWorkspacePath,
          byPath: {
            ...baseByPath,
            [payload.filePath]: {
              ...baseByPath[payload.filePath],
              [payload.proposal.id]: payload.proposal.status,
            },
          },
        }
      })
    },
    [handleAgentProposalUpdated]
  )

  // Overlay active file's authoritative proposal list onto workspace-scoped SSE-tracked counts for background tabs.
  const pendingProposalsByPath = useMemo(() => {
    const counts: Record<string, number> = {}
    const currentWorkspacePath = workspaceController.workspace?.path ?? null
    const scopedTracker =
      proposalTrackerByWorkspace.workspacePath === currentWorkspacePath ? proposalTrackerByWorkspace.byPath : {}
    for (const [filePath, statuses] of Object.entries(scopedTracker)) {
      const pendingCount = Object.values(statuses).filter(status => status === "pending").length
      if (pendingCount > 0) {
        counts[filePath] = pendingCount
      }
    }

    const activePath = workspaceController.activeFilePath
    if (activePath) {
      const activePendingCount = agentChatController.proposals.filter(item => item.status === "pending").length
      if (activePendingCount > 0) {
        counts[activePath] = activePendingCount
      } else {
        delete counts[activePath]
      }
    }
    return counts
  }, [
    agentChatController.proposals,
    proposalTrackerByWorkspace,
    workspaceController.activeFilePath,
    workspaceController.workspace?.path,
  ])

  const { connection, health } = useServerStatus()

  useSseEvent("workspace:changed", handleWorkspaceSseChanged)
  useSseEvent("article:updated", handleArticleUpdated)
  useSseEvent("history:updated", handleHistoryUpdated)
  useSseEvent("settings:updated", handleSettingsUpdated)
  useSseEvent("skills:updated", handleSkillsUpdated)
  useSseEvent("agent:delta", handleAgentDelta)
  useSseEvent("agent:tool", handleAgentTool)
  useSseEvent("agent:status", handleAgentStatus)
  useSseEvent("agent:message", handleAgentMessage)
  useSseEvent("proposal:created", handleSseProposalCreated)
  useSseEvent("proposal:updated", handleSseProposalUpdated)

  // Workspace, settings, and agent chat resync themselves on SSE reconnect; refresh remaining shell slices here.
  const handleSseReconnect = useCallback((): void => {
    void handleRefreshArticle()
    void handleRefreshSkills()
    if (historyOpen) {
      void handleRefreshHistory()
    }
  }, [handleRefreshArticle, handleRefreshHistory, handleRefreshSkills, historyOpen])

  useSseReconnect(handleSseReconnect)

  const handleDismissUpdateVersion = useCallback(
    (version: string | null) => handleUpdateSettings({ updates: { dismissedVersion: version } }),
    [handleUpdateSettings]
  )

  const updateController = useUpdateCheck({
    settings: settings.updates,
    isLoadingSettings: settingsController.isLoading,
    desktopPlatform: desktopBackend.backendState?.platform ?? getDesktopBridge()?.platform ?? null,
    currentVersion: health?.version ?? null,
    onDismissVersion: handleDismissUpdateVersion,
  })

  const activeFile = workspaceController.activeFile
  const isDraftDirty = docSnapshot.isDirty
  const dirtyFilePath = docSnapshot.isDirty && docSnapshot.key ? docSnapshot.key.filePath : null

  const effectiveDraftContent = docSnapshot.key ? docSnapshot.draftContent : (activeFile?.content ?? "")
  const wordCount = useMemo(
    () => (activeFile ? countWords(effectiveDraftContent) : 0),
    [activeFile, effectiveDraftContent]
  )
  const readingMinutes = useMemo(() => estimateReadingMinutes(wordCount), [wordCount])
  const sectionCount = articleController.article?.sidecar.nodes.length ?? 0
  const headingCount = articleController.article?.sections.length ?? 0
  const charCount = activeFile ? effectiveDraftContent.length : 0

  const handleSaveCheckpoint = useCallback(
    async (message?: string): Promise<void> => {
      if (!workspaceController.activeFile) {
        return
      }
      const flushResult = await documentSession.flush({ saveSource: "manual" })
      if (flushResult.status === "conflict") {
        showToast("File changed on disk — resolve the conflict before saving a checkpoint.")
        return
      }
      if (flushResult.status === "error") {
        showToast(`Save failed: ${flushResult.error.message}`)
        return
      }
      await historyController.createCheckpoint(message)
    },
    [documentSession, historyController, showToast, workspaceController.activeFile]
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
    if (isZenMode) {
      setIsZenMode(false)
      panel.expand()
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [explorerPanelRef, isZenMode])

  const toggleChat = useCallback(() => {
    const panel = chatPanelRef.current
    if (!panel) {
      return
    }
    if (isZenMode) {
      setIsZenMode(false)
      panel.expand()
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [chatPanelRef, isZenMode])

  const ensureChatOpen = useCallback(() => {
    if (isZenMode) {
      setIsZenMode(false)
    }
    const panel = chatPanelRef.current
    if (panel?.isCollapsed()) {
      panel.expand()
    }
  }, [chatPanelRef, isZenMode])

  const focusChatComposer = useCallback(() => {
    ensureChatOpen()
    setComposerFocusNonce(nonce => nonce + 1)
  }, [ensureChatOpen])

  const handleSelectSidebarView = useCallback(
    (view: SidebarView): void => {
      const panel = explorerPanelRef.current
      if (!isExplorerCollapsed && sidebarView === view) {
        panel?.collapse()
        return
      }
      setSidebarView(view)
      if (panel?.isCollapsed()) {
        panel.expand()
      }
      if (view === "search") {
        setSearchFocusNonce(nonce => nonce + 1)
      }
    },
    [explorerPanelRef, isExplorerCollapsed, sidebarView]
  )

  const handleOpenSearch = useCallback((): void => {
    if (isZenMode) {
      setIsZenMode(false)
    }
    setSidebarView("search")
    const panel = explorerPanelRef.current
    if (panel?.isCollapsed()) {
      panel.expand()
    }
    setSearchFocusNonce(nonce => nonce + 1)
  }, [explorerPanelRef, isZenMode])

  const handleTogglePinModel = useCallback(
    (model: AgentModelRef): void => {
      const currentPinned = settings.agent.pinnedModels
      const exists = currentPinned.some(item => item.providerID === model.providerID && item.modelID === model.modelID)
      const nextPinned = exists
        ? currentPinned.filter(item => !(item.providerID === model.providerID && item.modelID === model.modelID))
        : [...currentPinned, { providerID: model.providerID, modelID: model.modelID }]
      void handleUpdateSettings({ agent: { pinnedModels: nextPinned } })
    },
    [handleUpdateSettings, settings.agent.pinnedModels]
  )

  const handleSelectChatModel = useCallback(
    (model: AgentModelRef): void => {
      handleSelectAgentModel(model)
      const nextRef: AgentModelRef = { providerID: model.providerID, modelID: model.modelID }
      const currentRecent = settings.agent.recentModels
      const nextRecent = [
        nextRef,
        ...currentRecent.filter(item => !(item.providerID === nextRef.providerID && item.modelID === nextRef.modelID)),
      ].slice(0, 5)
      const unchanged =
        currentRecent.length === nextRecent.length &&
        currentRecent.every(
          (item, index) =>
            item.providerID === nextRecent[index]?.providerID && item.modelID === nextRecent[index]?.modelID
        )
      if (!unchanged) {
        void handleUpdateSettings({ agent: { recentModels: nextRecent } })
      }
    },
    [handleSelectAgentModel, handleUpdateSettings, settings.agent.recentModels]
  )

  const handleResetChatAndNotify = useCallback(async (): Promise<void> => {
    await handleResetAgentSession()
    showToast("Started a fresh chat session")
  }, [handleResetAgentSession, showToast])

  const handleToggleZenMode = useCallback((): void => {
    if (!isZenMode) {
      preZenLayoutRef.current = {
        explorerCollapsed: explorerPanelRef.current?.isCollapsed() ?? isExplorerCollapsed,
        chatCollapsed: chatPanelRef.current?.isCollapsed() ?? isChatCollapsed,
      }
      setIsZenMode(true)
      explorerPanelRef.current?.collapse()
      chatPanelRef.current?.collapse()
      return
    }

    setIsZenMode(false)
    if (!preZenLayoutRef.current.explorerCollapsed) {
      explorerPanelRef.current?.expand()
    }
    if (!preZenLayoutRef.current.chatCollapsed) {
      chatPanelRef.current?.expand()
    }
  }, [chatPanelRef, explorerPanelRef, isChatCollapsed, isExplorerCollapsed, isZenMode])

  const handleOpenSettings = useCallback((section: SettingsSection = "appearance"): void => {
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  const handleCheckForUpdates = useCallback((): void => {
    setSettingsSection("updates")
    setSettingsOpen(true)
    void updateController.checkNow({ force: true })
  }, [updateController])

  const handleSelectTheme = useCallback(
    (themeId: ThemeId): void => {
      void setStudioTheme(themeId)
    },
    [setStudioTheme]
  )

  const handleToggleThemeMode = useCallback((): void => {
    void toggleThemeMode()
  }, [toggleThemeMode])

  const handleResetSettings = useCallback(() => resetStudioSettings("all"), [resetStudioSettings])

  const openCommandPalette = useCallback((mode: PaletteMode): void => {
    setPaletteMode(mode)
    setPaletteOpen(true)
  }, [])

  const executeTabClose = useCallback(
    async (action: PendingTabCloseAction): Promise<void> => {
      if (action.kind === "single") {
        await closeWorkspaceTab(action.path)
        return
      }
      if (action.kind === "others") {
        await closeOtherWorkspaceTabs(action.keepPath)
        return
      }
      closeAllWorkspaceTabs()
    },
    [closeAllWorkspaceTabs, closeOtherWorkspaceTabs, closeWorkspaceTab]
  )

  const requestTabClose = useCallback(
    (action: PendingTabCloseAction): void => {
      const affectsDirtyActive =
        isDraftDirty &&
        activeFile !== null &&
        ((action.kind === "single" && action.path === activeFile.path) ||
          (action.kind === "others" && action.keepPath !== activeFile.path) ||
          action.kind === "all")

      if (affectsDirtyActive) {
        setPendingCloseAction(action)
        return
      }

      void executeTabClose(action)
    },
    [activeFile, executeTabClose, isDraftDirty]
  )

  const handleCloseTab = useCallback(
    (filePath: string): void => {
      requestTabClose({ kind: "single", path: filePath })
    },
    [requestTabClose]
  )

  const handleCloseOtherTabs = useCallback(
    (keepPath: string): void => {
      requestTabClose({ kind: "others", keepPath })
    },
    [requestTabClose]
  )

  const handleCloseAllTabs = useCallback((): void => {
    requestTabClose({ kind: "all" })
  }, [requestTabClose])

  const handleConfirmSaveAndClose = useCallback(async (): Promise<void> => {
    if (!pendingCloseAction || !activeFile) {
      setPendingCloseAction(null)
      return
    }
    setIsSavingBeforeClose(true)
    try {
      const flushResult = await documentSession.flush({ saveSource: "manual" })
      if (flushResult.status === "conflict") {
        setPendingCloseAction(null)
        showToast("File changed on disk — resolve the conflict before closing.")
        return
      }
      if (flushResult.status === "error") {
        showToast(`Save failed: ${flushResult.error.message}`)
        return
      }
      const action = pendingCloseAction
      setPendingCloseAction(null)
      await executeTabClose(action)
    } finally {
      setIsSavingBeforeClose(false)
    }
  }, [activeFile, documentSession, executeTabClose, pendingCloseAction, showToast])

  const handleConfirmDiscardAndClose = useCallback((): void => {
    if (!pendingCloseAction) {
      return
    }
    const action = pendingCloseAction
    documentSession.discardLocalChanges()
    setPendingCloseAction(null)
    void executeTabClose(action)
  }, [documentSession, executeTabClose, pendingCloseAction])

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
      if (!articleController.article || !workspaceController.activeFilePath) {
        return
      }
      if (filePath === workspaceController.activeFilePath) {
        return
      }
      const existing = articleController.article.sidecar.contextPaths
      if (existing.includes(filePath)) {
        showToast(`${getBasename(filePath)} is already attached as context`)
        return
      }
      void handleUpdateContextPaths([...existing, filePath])
        .then(() => showToast(`Attached ${getBasename(filePath)} as context`))
        .catch(() => showToast("Failed to attach context file"))
    },
    [articleController.article, handleUpdateContextPaths, showToast, workspaceController.activeFilePath]
  )

  const handleExportMarkdown = useCallback((): void => {
    if (!activeFile) {
      return
    }
    void copyCleanMarkdown(effectiveDraftContent)
      .then(() => showToast("Copied clean Markdown to clipboard"))
      .catch(() => showToast("Failed to copy Markdown"))
  }, [activeFile, effectiveDraftContent, showToast])

  const handleExportHtml = useCallback((): void => {
    if (!activeFile) {
      return
    }
    void copyArticleHtml(effectiveDraftContent)
      .then(() => showToast("Copied rendered HTML to clipboard"))
      .catch(() => showToast("Failed to render or copy HTML"))
  }, [activeFile, effectiveDraftContent, showToast])

  const handleDownloadMarkdown = useCallback((): void => {
    if (!activeFile) {
      return
    }
    const fileName = downloadMarkdownFile(activeFile.path, effectiveDraftContent)
    showToast(`Downloaded ${fileName}`)
  }, [activeFile, effectiveDraftContent, showToast])

  const handleSelectSearchMatch = useCallback(
    async (selection: SearchMatchSelection): Promise<void> => {
      try {
        await workspaceController.selectFile(selection.filePath)
      } catch (selectError) {
        showToast(selectError instanceof Error ? selectError.message : "Could not switch files")
        return
      }
      if (activeTab === "blueprint") {
        setActiveTab("draft")
      }
      jumpNonceRef.current += 1
      setExternalJumpTarget({
        nodeId: "",
        title: selection.lineText,
        sectionIndex: null,
        startLine: selection.line,
        filePath: selection.filePath,
        column: selection.column,
        matchLength: selection.matchLength,
        searchText: selection.matchText,
        nonce: Date.now() * 1000 + (jumpNonceRef.current % 1000),
      })
    },
    [activeTab, setActiveTab, showToast, workspaceController]
  )

  const activeChatTarget = agentChatController.target

  const handleToggleChatTargetNode = useCallback(
    (node: BlueprintNode): void => {
      const isAlreadyTargeted =
        (activeChatTarget.kind === "node" || activeChatTarget.kind === "branch") && activeChatTarget.nodeId === node.id
      if (isAlreadyTargeted) {
        handleResetChatTarget()
        return
      }
      handleSetChatTarget({ kind: "node", nodeId: node.id, title: node.title || "Untitled section" })
    },
    [activeChatTarget, handleResetChatTarget, handleSetChatTarget]
  )

  const handleTargetNodeInChat = useCallback(
    (node: BlueprintNode): void => {
      const isAlreadyTargeted =
        (activeChatTarget.kind === "node" || activeChatTarget.kind === "branch") && activeChatTarget.nodeId === node.id
      if (isAlreadyTargeted) {
        handleResetChatTarget()
        return
      }
      handleSetChatTarget({ kind: "node", nodeId: node.id, title: node.title || "Untitled section" })
      focusChatComposer()
    },
    [activeChatTarget, focusChatComposer, handleResetChatTarget, handleSetChatTarget]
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
      const title = node.title.trim() || "Untitled section"
      const nextTarget: ChatTarget = { kind: "node", nodeId: node.id, title }
      const action: ChatUserAction = {
        kind: "generate-section",
        label: "Generate section",
        subject: title,
      }
      try {
        await handleSendAgentMessage(buildGenerateSectionPrompt(node, headingLevel), { target: nextTarget, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleGenerateBranch = useCallback(
    async (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      const title = rootNode.title.trim() || "Branch"
      const nextTarget: ChatTarget = { kind: "branch", nodeId: rootNode.id, title }
      const count = branchNodes.length
      const action: ChatUserAction = {
        kind: "generate-branch",
        label: "Generate branch",
        subject: `${title} (${count} ${count === 1 ? "section" : "sections"})`,
      }
      try {
        await handleSendAgentMessage(buildGenerateBranchPrompt(rootNode, branchNodes), { target: nextTarget, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleGenerateAll = useCallback(
    async (targetNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      const count = targetNodes.length
      const action: ChatUserAction = {
        kind: "generate-all",
        label: "Generate all",
        subject: `${count} ${count === 1 ? "section" : "sections"}`,
      }
      try {
        await handleSendAgentMessage(buildGenerateAllPrompt(targetNodes), { target: { kind: "article" }, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [ensureChatOpen, handleSendAgentMessage]
  )

  const handleSmoothTransitions = useCallback(
    async (orderedNodes: BlueprintGenerationNode[]): Promise<void> => {
      ensureChatOpen()
      const action: ChatUserAction = {
        kind: "smooth-transitions",
        label: "Smooth transitions",
        subject: "Smooth section transitions",
      }
      try {
        await handleSendAgentMessage(buildSmoothTransitionsPrompt(orderedNodes), {
          target: { kind: "article" },
          action,
        })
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
      try {
        // Flush unsaved manual edits through ArticleDocumentSession so external conflicts cannot be bypassed (H2).
        const flushResult = await documentSession.flush({ saveSource: "manual" })
        if (flushResult.status === "conflict") {
          handleReportProposalError(
            "File changed on disk — resolve the conflict in Draft before accepting this proposal."
          )
          setSelectedProposalId(proposalId)
          setDiffReviewOpen(true)
          return
        }
        if (flushResult.status === "error") {
          handleReportProposalError(
            `Could not save unsaved draft edits before applying proposal: ${flushResult.error.message}`
          )
          setSelectedProposalId(proposalId)
          setDiffReviewOpen(true)
          return
        }
        await acceptProposalRequest(proposalId)
      } catch {
        setSelectedProposalId(proposalId)
        setDiffReviewOpen(true)
      }
    },
    [acceptProposalRequest, documentSession, handleReportProposalError]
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
    setIsZenMode(false)
    clearDiffReviewSplitLayout()
    setLayoutResetNonce(nonce => nonce + 1)
    groupRef.current?.setLayout(DEFAULT_LAYOUT)
  }, [groupRef])

  const handleSelectFile = useCallback(
    async (filePath: string): Promise<void> => {
      try {
        await workspaceController.selectFile(filePath)
        setActiveTab(current => (current === "blueprint" ? "draft" : current))
      } catch (selectError) {
        showToast(selectError instanceof Error ? selectError.message : "Could not switch files")
      }
    },
    [setActiveTab, showToast, workspaceController]
  )

  const handleCreateFile = useCallback(
    async (filePath: string): Promise<void> => {
      try {
        await workspaceController.createFile(filePath)
        setActiveTab("draft")
      } catch (createError) {
        showToast(createError instanceof Error ? createError.message : "Could not create file")
        throw createError
      }
    },
    [setActiveTab, showToast, workspaceController]
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return
      }

      const key = event.key.toLowerCase()
      if (key === "k" && !event.shiftKey) {
        event.preventDefault()
        if (paletteOpen && paletteMode === "commands") {
          setPaletteOpen(false)
        } else {
          openCommandPalette("commands")
        }
        return
      }

      if (key === "p" && !event.shiftKey) {
        event.preventDefault()
        if (paletteOpen && paletteMode === "files") {
          setPaletteOpen(false)
        } else {
          openCommandPalette("files")
        }
        return
      }

      if (key === "f" && event.shiftKey) {
        event.preventDefault()
        handleOpenSearch()
        return
      }

      if (key === "z" && event.shiftKey) {
        event.preventDefault()
        handleToggleZenMode()
        return
      }

      if (key === "," && !event.shiftKey) {
        event.preventDefault()
        setSettingsOpen(open => {
          if (!open) {
            setSettingsSection("appearance")
          }
          return !open
        })
        return
      }

      if ((key === "1" || key === "2" || key === "3") && !event.shiftKey) {
        event.preventDefault()
        if (key === "1") {
          setActiveTab("blueprint")
        } else if (key === "2") {
          setActiveTab("split")
        } else {
          setActiveTab("draft")
        }
        return
      }

      if (key === "w" && !event.shiftKey && workspaceController.activeFilePath) {
        event.preventDefault()
        handleCloseTab(workspaceController.activeFilePath)
        return
      }

      if (key === "o" && !event.shiftKey) {
        event.preventDefault()
        setPickerOpen(true)
        return
      }

      if (key === "b" && !event.shiftKey) {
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

      if (key === "j" && !event.shiftKey) {
        event.preventDefault()
        toggleChat()
        return
      }

      if (key === "h" && !event.shiftKey && workspaceController.activeFilePath) {
        event.preventDefault()
        toggleHistory()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [
    handleCloseTab,
    handleOpenSearch,
    handleToggleZenMode,
    openCommandPalette,
    paletteMode,
    paletteOpen,
    setActiveTab,
    toggleChat,
    toggleExplorer,
    toggleHistory,
    workspaceController.activeFilePath,
  ])

  const connectionDotClass =
    connection === "connected" ? "bg-status-ok" : connection === "connecting" ? "bg-status-warn" : "bg-status-error"

  const connectionLabel =
    connection === "connected" ? "Connected" : connection === "connecting" ? "Connecting..." : "Reconnecting..."

  const disabledProviderSet = useMemo(
    () => new Set(settings.agent.disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [settings.agent.disabledProviders]
  )

  const totalProviderCount = agentChatController.agentStatus?.providers.length ?? 0
  const enabledProviderCount = useMemo(
    () =>
      (agentChatController.agentStatus?.providers ?? []).filter(
        provider => !disabledProviderSet.has(provider.id.trim().toLowerCase())
      ).length,
    [agentChatController.agentStatus?.providers, disabledProviderSet]
  )

  const providerCountLabel =
    totalProviderCount === 0
      ? "Providers"
      : enabledProviderCount === totalProviderCount
        ? `${enabledProviderCount} ${enabledProviderCount === 1 ? "provider" : "providers"}`
        : `${enabledProviderCount}/${totalProviderCount} providers`

  const providerCountTooltip =
    totalProviderCount > 0
      ? `${enabledProviderCount} of ${totalProviderCount} AI providers enabled — open Settings → AI`
      : "Open AI & OpenCode Provider Settings"

  const enabledSkillCount = settings.agent.enabledSkillIds.length
  const skillCountLabel = `${enabledSkillCount} ${enabledSkillCount === 1 ? "skill" : "skills"}`
  const skillCountTooltip =
    enabledSkillCount > 0
      ? `${enabledSkillCount} active writing ${enabledSkillCount === 1 ? "skill" : "skills"} — open Settings → Skills`
      : "No active writing skills — open Settings → Skills"

  const rawCurrentVersion = updateController.updateInfo?.currentVersion ?? health?.version ?? "0.1.0"
  const currentVersionTag = `v${rawCurrentVersion.trim().replace(/^v/i, "") || "0.1.0"}`
  const latestVersionTag = updateController.updateInfo?.latest
    ? `v${updateController.updateInfo.latest.version.trim().replace(/^v/i, "")}`
    : null
  const runtimeHostLabel = formatRuntimeHostLabel(desktopBackend.isElectron, desktopBackend.backendState, health)

  return (
    <TooltipProvider delay={300}>
      <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
        {/* Top IDE Titlebar (hidden in Zen Focus Mode for distraction-free drafting) */}
        {!isZenMode ? (
          <header className="flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-chrome-titlebar px-3 select-none">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex items-center gap-2">
                <img src="/logo.png" alt="" aria-hidden="true" className="size-5 shrink-0 rounded-full" />
                <span className="text-[13px] font-semibold tracking-tight text-foreground">Loreloom</span>
              </div>
              <span className="text-border-strong/70">/</span>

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
                  className="flex max-w-52 items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 font-mono text-[11px] text-muted-foreground/85 transition-colors hover:border-border/60 hover:bg-surface-hover/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
              onClick={() => openCommandPalette("files")}
              className="hidden h-7 w-72 items-center justify-between rounded-md border border-border/60 bg-background/55 px-2.5 text-xs text-foreground-subtle/70 transition-colors hover:border-border-strong hover:bg-background/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:flex"
            >
              <span className="flex items-center gap-1.5">
                <CommandIcon className="size-3" />
                <span>Search files or commands...</span>
              </span>
              <span className="flex items-center gap-1">
                <kbd className="rounded border border-border/60 bg-muted/80 px-1 py-0.5 font-mono text-[10px]">⌘P</kbd>
                <kbd className="rounded border border-border/60 bg-muted/80 px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>
              </span>
            </button>

            <div className="flex items-center gap-1 text-muted-foreground/75">
              <Tooltip content={isExplorerCollapsed ? "Show Left Sidebar (⌘B)" : "Hide Left Sidebar (⌘B)"}>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Toggle Left sidebar"
                  aria-pressed={!isExplorerCollapsed}
                  onClick={toggleExplorer}
                  className={cn(!isExplorerCollapsed && "bg-surface-hover/55 text-foreground")}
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
                  className={cn(!isChatCollapsed && "bg-surface-hover/55 text-foreground")}
                >
                  <PanelRight className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Zen Focus Mode (⇧⌘Z)">
                <Button variant="ghost" size="icon" aria-label="Enter Zen Focus Mode" onClick={handleToggleZenMode}>
                  <Maximize2 className="size-3.5" />
                </Button>
              </Tooltip>

              <ThemeQuickPicker
                activeTheme={settings.theme}
                onSelectTheme={handleSelectTheme}
                onOpenThemeStudio={() => handleOpenSettings("appearance")}
                tooltip={`Theme: ${activeThemeDef.name}`}
                tooltipSide="bottom"
                side="bottom"
                align="end"
                triggerLabel="Switch color theme"
                triggerClassName="relative inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
              >
                {activeThemeDef.mode === "dark" ? (
                  <Moon className="size-3.5" />
                ) : (
                  <Sun className="size-3.5 text-accent-warm" />
                )}
              </ThemeQuickPicker>

              <Tooltip content="Studio Settings (⌘,)">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Open Studio Settings"
                  onClick={() => handleOpenSettings("appearance")}
                >
                  <Settings className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </header>
        ) : null}

        {/* Main IDE Area: Activity Rail + 3-Pane Resizable Workspace */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!isZenMode ? (
            <ActivityRail
              sidebarView={sidebarView}
              isSidebarCollapsed={isExplorerCollapsed}
              isHistoryOpen={historyOpen}
              hasActiveFile={Boolean(workspaceController.activeFilePath)}
              isZenMode={isZenMode}
              activeTheme={settings.theme}
              onSelectSidebarView={handleSelectSidebarView}
              onToggleHistory={toggleHistory}
              onToggleZenMode={handleToggleZenMode}
              onSelectTheme={handleSelectTheme}
              onOpenSettings={() => handleOpenSettings("appearance")}
            />
          ) : null}

          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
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
                {sidebarView === "search" ? (
                  <SearchPane
                    key={workspaceController.workspace?.path ?? "no-workspace"}
                    workspace={workspaceController.workspace}
                    workspaceVersion={workspaceController.workspaceVersion}
                    focusNonce={searchFocusNonce}
                    onCollapse={toggleExplorer}
                    onOpenWorkspacePicker={() => setPickerOpen(true)}
                    onSelectMatch={handleSelectSearchMatch}
                  />
                ) : (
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
                )}
              </Panel>

              <Separator
                className={cn("ide-resize-handle", isZenMode && "pointer-events-none opacity-0")}
                aria-label="Resize Left sidebar"
              />

              <Panel id="workspace" defaultSize="55%" minSize="35%">
                <WorkspacePane
                  workspacePath={workspaceController.workspace?.path ?? null}
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                  openTabs={workspaceController.openTabs}
                  dirtyFilePath={dirtyFilePath}
                  pendingProposalsByPath={pendingProposalsByPath}
                  wordCount={wordCount}
                  activeFile={workspaceController.activeFile}
                  documentSession={documentSession}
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
                  activeChatTarget={activeChatTarget}
                  externalJumpTarget={externalJumpTarget}
                  onSelectTab={filePath => void handleSelectFile(filePath)}
                  onCloseTab={handleCloseTab}
                  onCloseOtherTabs={handleCloseOtherTabs}
                  onCloseAllTabs={handleCloseAllTabs}
                  onCopyRelativePath={handleCopyRelativePath}
                  onAttachContextPath={handleAttachContextPath}
                  onExportMarkdown={handleExportMarkdown}
                  onExportHtml={handleExportHtml}
                  onDownloadMarkdown={handleDownloadMarkdown}
                  onClearArticleError={handleClearArticleError}
                  onUpdateBlueprint={handleUpdateBlueprint}
                  onReorderDraft={handleReorderDraftWithFlush}
                  onReconcileArticle={handleReconcileArticle}
                  onAcceptDiskFile={handleAcceptDiskFile}
                  onDiffReviewOpenChange={setDiffReviewOpen}
                  onSelectProposal={setSelectedProposalId}
                  onAcceptProposal={handleAcceptProposal}
                  onRejectProposal={handleRejectProposal}
                  onReviseProposal={handleReviseProposal}
                  onClearProposalError={handleClearProposalError}
                  onTargetNodeInChat={handleTargetNodeInChat}
                  onToggleChatTargetNode={handleToggleChatTargetNode}
                  onResetChatTarget={handleResetChatTarget}
                  onGenerateSection={handleGenerateSection}
                  onGenerateBranch={handleGenerateBranch}
                  onGenerateAll={handleGenerateAll}
                  onSmoothTransitions={handleSmoothTransitions}
                  onReviewProposal={handleReviewProposal}
                  onTargetSelection={handleTargetSelection}
                  isHistoryOpen={historyOpen}
                  autosaveEnabled={settings.editor.autosaveEnabled}
                  autosaveDelayMs={settings.editor.autosaveDelayMs}
                  showSourceLineNumbers={settings.editor.showSourceLineNumbers}
                  defaultDiffLayout={settings.editor.defaultDiffLayout}
                  resetLayoutNonce={layoutResetNonce}
                  onToggleHistory={toggleHistory}
                />
              </Panel>

              <Separator
                className={cn("ide-resize-handle", isZenMode && "pointer-events-none opacity-0")}
                aria-label="Resize Chat panel"
              />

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
                  pinnedModels={settings.agent.pinnedModels}
                  recentModels={settings.agent.recentModels}
                  disabledProviders={settings.agent.disabledProviders}
                  skills={skillsController.skills}
                  sessionId={agentChatController.sessionId}
                  messages={agentChatController.messages}
                  proposals={agentChatController.proposals}
                  isLoadingChat={agentChatController.isLoadingChat}
                  isBusy={agentChatController.isBusy}
                  isSending={agentChatController.isSending}
                  isCancelling={agentChatController.isCancelling}
                  isResetting={agentChatController.isResetting}
                  processingProposalId={agentChatController.processingProposalId}
                  error={agentChatController.error}
                  target={agentChatController.target}
                  composerFocusNonce={composerFocusNonce}
                  composerPrefill={composerPrefill}
                  onSelectModel={handleSelectChatModel}
                  onTogglePinModel={handleTogglePinModel}
                  onOpenAiSettings={() => handleOpenSettings("ai")}
                  onResetSession={handleResetChatAndNotify}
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
        </div>

        {/* Floating Zen Focus Mode Exit Pill */}
        {isZenMode ? (
          <button
            type="button"
            onClick={handleToggleZenMode}
            className="fixed right-4 bottom-4 z-40 inline-flex items-center gap-2 rounded-full border border-border-strong bg-surface/92 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-lg backdrop-blur-md transition-colors hover:border-accent-warm/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Minimize2 className="size-3.5 text-accent-warm" />
            <span>Exit Focus</span>
            <span className="text-border-strong">·</span>
            <kbd className="font-mono text-[10px] text-muted-foreground">⇧⌘Z</kbd>
          </button>
        ) : null}

        {/* Transient Editorial Toast Notification */}
        {toastMessage ? (
          <div
            role="status"
            aria-live="polite"
            className={cn(
              "fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border-strong bg-surface/95 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-lg backdrop-blur-md",
              isZenMode ? "bottom-5" : "bottom-9"
            )}
          >
            <Check className="size-3.5 text-accent-warm" />
            <span>{toastMessage}</span>
          </div>
        ) : null}

        {/* Transient Backend Switch Error Notice (when switching outside Workspace Picker) */}
        {desktopBackend.switchError && !pickerOpen ? (
          <div
            role="alert"
            className="fixed right-4 bottom-9 z-50 flex max-w-md items-start gap-2 rounded-md border border-destructive/40 bg-surface/95 px-3 py-2 text-xs text-destructive shadow-lg backdrop-blur-md"
          >
            <span className="flex-1 leading-relaxed">{desktopBackend.switchError}</span>
            <button
              type="button"
              onClick={() => desktopBackend.clearSwitchError()}
              aria-label="Dismiss backend switch error"
              className="rounded p-0.5 text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* Interactive Bottom Status Bar */}
        {!isZenMode ? (
          <footer className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-chrome-titlebar px-2.5 font-mono text-[10px] text-muted-foreground/85 select-none">
            {/* Left Group: Connection, Host Runtime, Workspace & Git History */}
            <div className="flex min-w-0 items-center gap-2">
              <Tooltip
                content={`Local studio · 127.0.0.1${health ? ` · v${health.version.replace(/^v/i, "")}` : ""}`}
                side="top"
              >
                <span className="flex shrink-0 items-center gap-1.5 px-1">
                  <span className={cn("size-1.5 rounded-full", connectionDotClass)} />
                  <span>{connectionLabel}</span>
                </span>
              </Tooltip>

              {desktopBackend.isElectron && desktopBackend.backendState ? (
                <>
                  <span className="text-border-strong">|</span>
                  <BackendSwitcher
                    backendState={desktopBackend.backendState}
                    wslDistros={desktopBackend.wslDistros}
                    wslError={desktopBackend.wslError}
                    isLoadingDistros={desktopBackend.isLoadingDistros}
                    isSwitching={desktopBackend.isSwitching}
                    onSwitchBackend={target => desktopBackend.switchBackend(target)}
                    onRefreshDistros={() => desktopBackend.refreshDistros()}
                    variant="statusbar"
                  />
                </>
              ) : formatBrowserRuntimeHostLabel(health) ? (
                <>
                  <span className="text-border-strong">|</span>
                  <Tooltip
                    content={`Backend running inside Windows Subsystem for Linux${health?.wslDistro ? ` (${health.wslDistro})` : ""}`}
                    side="top"
                  >
                    <span className="inline-flex shrink-0 items-center gap-1 px-1 py-0.5 text-muted-foreground">
                      <Terminal className="size-2.5 shrink-0 text-accent-warm" />
                      <span>{formatBrowserRuntimeHostLabel(health)}</span>
                    </span>
                  </Tooltip>
                </>
              ) : null}

              {workspaceController.workspace ? (
                <>
                  <span className="text-border-strong">|</span>
                  <Tooltip content={workspaceController.workspace.path} side="top">
                    <button
                      type="button"
                      onClick={() => setPickerOpen(true)}
                      className="flex max-w-44 items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground"
                    >
                      <FolderOpen className="size-2.5 shrink-0 text-accent-warm" />
                      <span className="truncate">{workspaceController.workspace.name}</span>
                    </button>
                  </Tooltip>
                </>
              ) : null}

              {activeFile ? (
                <>
                  <span className="hidden text-border-strong md:inline">|</span>
                  <Tooltip content="Article History (⌘H)" side="top">
                    <button
                      type="button"
                      onClick={toggleHistory}
                      className={cn(
                        "hidden items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground md:inline-flex",
                        historyOpen && "bg-surface-hover text-foreground"
                      )}
                    >
                      <History className="size-2.5 text-accent-warm" />
                      <span className="capitalize">{activeTab}</span>
                      <span className="text-border-strong">·</span>
                      <span>
                        {historyController.entries.length > 0
                          ? `${historyController.entries.length} ${historyController.entries.length === 1 ? "rev" : "revs"}`
                          : "Git"}
                      </span>
                    </button>
                  </Tooltip>
                </>
              ) : null}
            </div>

            {/* Right Group: Document Counters, Skills, Providers, Version/Updates & About */}
            <div className="flex shrink-0 items-center gap-1.5">
              {activeFile ? (
                <>
                  <Tooltip
                    content={`${sectionCount} blueprint ${sectionCount === 1 ? "section" : "sections"} · ${headingCount} Markdown ${headingCount === 1 ? "heading" : "headings"} · ${charCount.toLocaleString()} ${charCount === 1 ? "char" : "chars"}`}
                    side="top"
                  >
                    <span className="hidden px-1 text-foreground/85 sm:inline">
                      {sectionCount} {sectionCount === 1 ? "section" : "sections"} · {wordCount}{" "}
                      {wordCount === 1 ? "word" : "words"} · {readingMinutes} min read
                    </span>
                  </Tooltip>
                  <span className="hidden text-border-strong sm:inline">|</span>
                </>
              ) : null}

              <Tooltip content={skillCountTooltip} side="top">
                <button
                  type="button"
                  onClick={() => handleOpenSettings("skills")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    enabledSkillCount === 0 && "text-muted-foreground/75"
                  )}
                >
                  <BookOpen
                    className={cn(
                      "size-2.5 shrink-0",
                      enabledSkillCount > 0 ? "text-accent-warm" : "text-muted-foreground/75"
                    )}
                  />
                  <span>{skillCountLabel}</span>
                </button>
              </Tooltip>

              <span className="text-border-strong">|</span>

              <Tooltip content={providerCountTooltip} side="top">
                <button
                  type="button"
                  onClick={() => handleOpenSettings("ai")}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Cpu className="size-2.5 shrink-0 text-muted-foreground" />
                  <span>{providerCountLabel}</span>
                </button>
              </Tooltip>

              <span className="text-border-strong">|</span>

              <Tooltip
                content={
                  updateController.hasAvailableUpdate && latestVersionTag
                    ? `Loreloom ${latestVersionTag} is available (current ${currentVersionTag}) — open Settings → Updates`
                    : `Loreloom ${currentVersionTag} — open Settings → Updates`
                }
                side="top"
              >
                <button
                  type="button"
                  onClick={() => handleOpenSettings("updates")}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    updateController.hasAvailableUpdate && latestVersionTag
                      ? "text-accent-warm hover:bg-accent-warm-soft hover:text-accent-warm"
                      : "text-muted-foreground/80 hover:bg-surface-hover hover:text-foreground"
                  )}
                >
                  {updateController.hasAvailableUpdate && latestVersionTag ? (
                    <>
                      <Download className="size-2.5 shrink-0" />
                      <span>
                        {currentVersionTag} → {latestVersionTag}
                      </span>
                    </>
                  ) : (
                    <span>{currentVersionTag}</span>
                  )}
                </button>
              </Tooltip>

              <span className="text-border-strong">|</span>

              <Tooltip content="About Loreloom" side="top">
                <button
                  type="button"
                  aria-label="About Loreloom"
                  onClick={() => handleOpenSettings("about")}
                  className="group inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <img
                    src="/logo.png"
                    alt=""
                    aria-hidden="true"
                    className="size-3.5 shrink-0 rounded-full opacity-85 transition-opacity group-hover:opacity-100"
                  />
                </button>
              </Tooltip>
            </div>
          </footer>
        ) : null}

        {/* Unsaved Dirty Edits Tab Close Guard Dialog */}
        <Dialog
          open={pendingCloseAction !== null}
          onOpenChange={open => {
            if (!open && !isSavingBeforeClose) {
              setPendingCloseAction(null)
            }
          }}
        >
          <DialogContent className="max-w-md p-5" aria-label="Unsaved changes confirmation">
            <DialogTitle className="text-sm font-semibold text-foreground">Save changes before closing?</DialogTitle>
            <DialogDescription className="mt-1.5 text-xs leading-relaxed text-foreground-subtle/75">
              <span className="font-mono text-foreground">
                {activeFile ? getBasename(activeFile.path) : "This file"}
              </span>{" "}
              has unsaved changes.
            </DialogDescription>

            <div className="mt-5 flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={isSavingBeforeClose}
                onClick={() => setPendingCloseAction(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={isSavingBeforeClose}
                onClick={handleConfirmDiscardAndClose}
              >
                Discard Changes
              </Button>
              <Button
                variant="default"
                size="sm"
                disabled={isSavingBeforeClose}
                onClick={() => void handleConfirmSaveAndClose()}
              >
                {isSavingBeforeClose ? "Saving..." : "Save & Close"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        <WorkspacePickerModal
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          currentWorkspace={workspaceController.workspace}
          recents={workspaceController.recents}
          onOpenWorkspace={handleOpenWorkspace}
          desktopBackend={desktopBackend}
        />

        <CommandPalette
          open={paletteOpen}
          mode={paletteMode}
          onOpenChange={setPaletteOpen}
          onModeChange={setPaletteMode}
          activeTheme={settings.theme}
          isExplorerCollapsed={isExplorerCollapsed}
          isChatCollapsed={isChatCollapsed}
          isHistoryOpen={historyOpen}
          isZenMode={isZenMode}
          hasActiveFile={Boolean(workspaceController.activeFilePath)}
          activeFilePath={workspaceController.activeFilePath}
          openTabs={workspaceController.openTabs}
          recentFilePaths={workspaceController.recentFilePaths}
          activeTab={activeTab}
          tree={workspaceController.tree}
          recents={workspaceController.recents}
          onSelectTab={setActiveTab}
          onToggleExplorer={toggleExplorer}
          onOpenSearch={handleOpenSearch}
          onToggleChat={toggleChat}
          onToggleHistory={toggleHistory}
          onToggleZenMode={handleToggleZenMode}
          onCloseActiveTab={() => {
            if (workspaceController.activeFilePath) {
              handleCloseTab(workspaceController.activeFilePath)
            }
          }}
          onExportMarkdown={handleExportMarkdown}
          onExportHtml={handleExportHtml}
          onDownloadMarkdown={handleDownloadMarkdown}
          onOpenSettings={handleOpenSettings}
          onCheckForUpdates={handleCheckForUpdates}
          onResetLayout={resetLayout}
          onSelectTheme={handleSelectTheme}
          onToggleThemeMode={handleToggleThemeMode}
          onOpenWorkspacePicker={() => setPickerOpen(true)}
          onOpenRecentWorkspace={handleOpenWorkspace}
          onSelectFile={handleSelectFile}
        />

        <SettingsModal
          open={settingsOpen}
          initialSection={settingsSection}
          onOpenChange={setSettingsOpen}
          settings={settings}
          isSaving={settingsController.isSaving}
          error={settingsController.error}
          globalSettingsPath={settingsController.globalSettingsPath}
          workspaceSettingsPath={settingsController.workspaceSettingsPath}
          hasWorkspaceOverrides={settingsController.hasWorkspaceOverrides}
          agentStatus={agentChatController.agentStatus}
          isLoadingAgentStatus={agentChatController.isLoadingStatus}
          isReconnectingAgent={agentChatController.isReconnecting}
          skillsController={skillsController}
          updateController={updateController}
          appVersion={health?.version ?? null}
          isElectron={desktopBackend.isElectron}
          runtimeHostLabel={runtimeHostLabel}
          onUpdateSettings={handleUpdateSettings}
          onResetSettings={handleResetSettings}
          onReconnectAgent={handleReconnectAgent}
          onClearError={handleClearSettingsError}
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
