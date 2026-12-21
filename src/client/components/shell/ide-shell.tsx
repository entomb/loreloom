import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { FormEvent } from "react"
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  Cpu,
  Download,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Minimize2,
  Minus,
  PanelLeft,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  X,
} from "lucide-react"
import { Group, Panel, Separator, useGroupRef, usePanelRef } from "react-resizable-panels"
import type { DesktopOpenFileTarget } from "@shared/desktop-types"
import { isImageFilePath } from "@shared/domain-types"
import type { ThemeId } from "@shared/domain-types"
import { DEFAULT_UI_SCALE, MAX_UI_SCALE, MIN_UI_SCALE } from "@shared/settings-schema"
import { ActivityRail } from "@/components/shell/activity-rail"
import type { SidebarView } from "@/components/shell/activity-rail"
import { BackendSwitcher } from "@/components/shell/backend-switcher"
import { ChatPane } from "@/components/chat/chat-pane"
import { CommandPalette } from "@/components/shell/command-palette"
import type { PaletteMode } from "@/components/shell/command-palette"
import type { DraftJumpTarget } from "@/components/editor/draft-editor"
import { ErrorBoundary } from "@/components/shell/error-boundary"
import { ExplorerPane } from "@/components/workspace/explorer-pane"
import { ConnectedHistoryDrawer } from "@/components/editor/history-drawer"
import { SearchPane } from "@/components/workspace/search-pane"
import type { SearchMatchSelection } from "@/components/workspace/search-pane"
import { SettingsModal } from "@/components/settings/settings-modal"
import type { SettingsSectionTarget } from "@/components/settings/settings-modal"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace/workspace-pane"
import { WorkspacePickerModal } from "@/components/workspace/workspace-picker-modal"
import type { OpenTargetSelection } from "@/components/workspace/workspace-picker-modal"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip"
import {
  useAgentRuntime,
  useArticleBlueprint,
  useArticleHistory,
  useChatOpenRequestNonce,
} from "@/context/article-session-context"
import { useStudioSettings } from "@/context/studio-settings-context"
import { useDraftMetrics, useStudioToast, useWorkspaceContext } from "@/context/workspace-context"
import { ZEN_MODE_SHORTCUT_LABEL, useStudioShortcuts } from "@/hooks/use-studio-shortcuts"
import { useLoreloomApi } from "@/lib/api-context"
import {
  formatBrowserRuntimeHostLabel,
  formatRuntimeHostLabel,
  getDesktopBridge,
  resolveBestWorkspaceForOpenFile,
} from "@/lib/desktop-bridge"
import { clearPersistedDiffReviewSplitLayout } from "@/lib/diff-review-layout"
import type { ArticleDocumentSession } from "@/lib/article-document-session"
import { copyArticleHtml, copyCleanMarkdown, copyTextToClipboard, downloadMarkdownFile } from "@/lib/export-article"
import { abbreviateHomePath, formatVersionTag, getBasename } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

const DEFAULT_LAYOUT = {
  explorer: 20,
  workspace: 55,
  chat: 25,
}

type PendingTabCloseAction = { kind: "single"; path: string } | { kind: "others"; keepPath: string } | { kind: "all" }

function formatFullFilePath(workspacePath: string | null, relativePath: string): string {
  if (!workspacePath) {
    return relativePath
  }
  const sep = workspacePath.includes("\\") ? "\\" : "/"
  const cleanRoot = workspacePath.replace(/[\\/]+$/, "")
  const cleanRel = relativePath.replace(/^[\\/]+/, "").replaceAll("/", sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

const STATUS_BAR_SAVE_SLOT_CLASS = "inline-flex w-[4.5rem] shrink-0 items-center gap-1 px-0.5"

/** Leaf status-bar save indicator isolated from `IdeShell` so draft edits never re-render the shell. */
function StatusBarSaveState({ session }: { session: ArticleDocumentSession }) {
  const { isSaving: isSavingArticle } = useArticleBlueprint()
  const doc = useSyncExternalStore(
    listener => session.subscribe(listener),
    () => session.getSnapshot()
  )

  if (doc.conflictFile) {
    return (
      <Tooltip content="File changed on disk — review conflict in the editor" side="top">
        <span className={cn(STATUS_BAR_SAVE_SLOT_CLASS, "text-status-warn")}>
          <AlertTriangle className="size-3 shrink-0" />
          <span>Conflict</span>
        </span>
      </Tooltip>
    )
  }

  if (doc.isSaving || isSavingArticle) {
    return (
      <span className={cn(STATUS_BAR_SAVE_SLOT_CLASS, "text-muted-foreground")}>
        <Loader2 className="size-3 shrink-0 animate-spin" />
        <span>Saving</span>
      </span>
    )
  }

  if (doc.isDirty) {
    return (
      <Tooltip content="Unsaved changes — click or press ⌘S to save" side="top">
        <button
          type="button"
          onClick={() => void session.flush({ saveSource: "manual" })}
          className={cn(
            STATUS_BAR_SAVE_SLOT_CLASS,
            "cursor-pointer text-status-warn transition-colors hover:underline underline-offset-2"
          )}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-status-warn" />
          <span>Unsaved</span>
        </button>
      </Tooltip>
    )
  }

  return (
    <Tooltip content="All changes saved" side="top">
      <span className={cn(STATUS_BAR_SAVE_SLOT_CLASS, "text-status-ok/90")}>
        <Check className="size-3 shrink-0" />
        <span>Saved</span>
      </span>
    </Tooltip>
  )
}

/** Leaf status-bar counters isolated from `IdeShell` so debounced draft typing only updates this span. */
function StatusBarDocumentMetrics({ isWorkspaceInitialized }: { isWorkspaceInitialized: boolean }) {
  const { wordCount, charCount, readingMinutes } = useDraftMetrics()
  const { article } = useArticleBlueprint()
  const sectionCount = article?.sidecar.nodes.length ?? 0
  const headingCount = article?.sections.length ?? 0

  const tooltipText = isWorkspaceInitialized
    ? `${sectionCount} blueprint ${sectionCount === 1 ? "section" : "sections"} · ${headingCount} Markdown ${headingCount === 1 ? "heading" : "headings"} · ${charCount.toLocaleString()} ${charCount === 1 ? "char" : "chars"}`
    : `${headingCount} Markdown ${headingCount === 1 ? "heading" : "headings"} · ${charCount.toLocaleString()} ${charCount === 1 ? "char" : "chars"}`

  return (
    <>
      <Tooltip content={tooltipText} side="top">
        <span className="hidden px-1 text-foreground/85 sm:inline">
          {isWorkspaceInitialized ? (
            <>
              {sectionCount} {sectionCount === 1 ? "section" : "sections"} ·{" "}
            </>
          ) : null}
          {wordCount} {wordCount === 1 ? "word" : "words"} · {readingMinutes} min read
        </span>
      </Tooltip>
      <span className="hidden text-border-strong sm:inline">|</span>
    </>
  )
}

/** Leaf toast notification pill isolated from `IdeShell` so showing a toast never re-renders the workspace. */
function StudioToastBanner({ isZenMode }: { isZenMode: boolean }) {
  const toastMessage = useStudioToast()
  if (!toastMessage) {
    return null
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border-strong bg-surface/95 px-3.5 py-1.5 text-sm font-medium text-foreground shadow-lg backdrop-blur-md",
        isZenMode ? "bottom-5" : "bottom-9"
      )}
    >
      <Check className="size-3.5 text-accent-warm" />
      <span>{toastMessage}</span>
    </div>
  )
}

/**
 * Top-level IDE studio frame with 44px Activity Rail, multi-file tabs, workspace search,
 * Zen Focus Mode, article export actions, interactive status bar, and keyboard shortcuts.
 */
export function IdeShell() {
  const api = useLoreloomApi()
  const {
    workspace,
    tree,
    recents,
    openTabs,
    recentFilePaths,
    workspaceVersion,
    activeFilePath,
    activeFile,
    documentSession,
    isLoadingWorkspace,
    isInitializingWorkspace,
    openWorkspace,
    initializeWorkspace,
    selectFile,
    createFile,
    closeTab: closeWorkspaceTab,
    closeOtherTabs: closeOtherWorkspaceTabs,
    closeAllTabs: closeAllWorkspaceTabs,
    showToast,
  } = useWorkspaceContext()
  const { settingsController, skillsController, updateController, desktopBackend, connection, health } =
    useStudioSettings()
  const {
    settings,
    setTheme: setStudioTheme,
    toggleThemeMode,
    zoomIn: zoomInStudio,
    zoomOut: zoomOutStudio,
    resetZoom: resetStudioZoom,
    updateSettings: handleUpdateSettings,
    resetSettings: resetStudioSettings,
    clearError: handleClearSettingsError,
  } = settingsController
  const { agentStatus, isLoadingStatus, isReconnecting, reconnectAgent } = useAgentRuntime()
  const { historyOpen, toggleHistory } = useArticleHistory()
  const chatOpenRequestNonce = useChatOpenRequestNonce()

  const isWorkspaceInitialized = Boolean(workspace?.initialized)
  const [manualTab, setManualTab] = useState<WorkspaceTab | null>(null)
  const rawActiveTab: WorkspaceTab = manualTab ?? settings.editor.defaultView
  const activeTab: WorkspaceTab = isWorkspaceInitialized ? rawActiveTab : "draft"
  const setActiveTab = useCallback(
    (next: WorkspaceTab | ((current: WorkspaceTab) => WorkspaceTab)): void => {
      if (!isWorkspaceInitialized) {
        return
      }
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
    [documentSession, isWorkspaceInitialized, settings.editor.autosaveEnabled, settings.editor.defaultView]
  )

  const handleInitializeWorkspace = useCallback((): void => {
    void initializeWorkspace()
      .then(() => {
        showToast("Initialized Loreloom workspace")
      })
      .catch(initError => {
        const message = initError instanceof Error ? initError.message : "Unable to initialize workspace"
        showToast(message)
      })
  }, [initializeWorkspace, showToast])

  const [sidebarView, setSidebarView] = useState<SidebarView>("explorer")
  const [searchFocusNonce, setSearchFocusNonce] = useState(0)
  const [externalJumpTarget, setExternalJumpTarget] = useState<DraftJumpTarget | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteMode, setPaletteMode] = useState<PaletteMode>("commands")
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionTarget>("appearance")
  const [pickerOpen, setPickerOpen] = useState(false)
  const [isZenMode, setIsZenMode] = useState(false)
  const [layoutResetNonce, setLayoutResetNonce] = useState(0)
  const [isExplorerCollapsed, setIsExplorerCollapsed] = useState(false)
  const [isChatCollapsed, setIsChatCollapsed] = useState(false)
  const [pendingCloseAction, setPendingCloseAction] = useState<PendingTabCloseAction | null>(null)
  const [isSavingBeforeClose, setIsSavingBeforeClose] = useState(false)
  const [dismissedLargeFolderPath, setDismissedLargeFolderPath] = useState<string | null>(null)
  const [saveAsOpen, setSaveAsOpen] = useState(false)
  const [saveAsPath, setSaveAsPath] = useState("")
  const [saveAsError, setSaveAsError] = useState<string | null>(null)
  const [isSavingAs, setIsSavingAs] = useState(false)

  const jumpNonceRef = useRef(0)
  const consumedPendingOpenFileRef = useRef(false)
  const lastChatOpenRequestNonceRef = useRef(chatOpenRequestNonce)
  const preZenLayoutRef = useRef<{ explorerCollapsed: boolean; chatCollapsed: boolean }>({
    explorerCollapsed: false,
    chatCollapsed: false,
  })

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

  useEffect(() => {
    if (chatOpenRequestNonce === lastChatOpenRequestNonceRef.current) {
      return
    }
    lastChatOpenRequestNonceRef.current = chatOpenRequestNonce
    ensureChatOpen()
  }, [chatOpenRequestNonce, ensureChatOpen])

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

  const handleOpenSettings = useCallback((section: SettingsSectionTarget = "appearance"): void => {
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  const handleToggleSettings = useCallback((): void => {
    setSettingsOpen(open => {
      if (!open) {
        setSettingsSection("appearance")
      }
      return !open
    })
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

  const handleZoomIn = useCallback((): void => {
    void zoomInStudio()
  }, [zoomInStudio])

  const handleZoomOut = useCallback((): void => {
    void zoomOutStudio()
  }, [zoomOutStudio])

  const handleResetZoom = useCallback((): void => {
    void resetStudioZoom()
  }, [resetStudioZoom])

  const handleResetSettings = useCallback(() => resetStudioSettings(), [resetStudioSettings])

  const openCommandPalette = useCallback((mode: PaletteMode): void => {
    setPaletteMode(mode)
    setPaletteOpen(true)
  }, [])

  const closeCommandPalette = useCallback((): void => {
    setPaletteOpen(false)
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
      // Read dirty status lazily from the session so `IdeShell` never subscribes to high-frequency draft edits.
      const snap = documentSession.getSnapshot()
      const affectsDirtyActive =
        snap.isDirty &&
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
    [activeFile, documentSession, executeTabClose]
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

  const handleSelectSearchMatch = useCallback(
    async (selection: SearchMatchSelection): Promise<void> => {
      try {
        await selectFile(selection.filePath)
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
    [activeTab, selectFile, setActiveTab, showToast]
  )

  const resetLayout = useCallback(() => {
    setIsZenMode(false)
    void clearPersistedDiffReviewSplitLayout(api)
    setLayoutResetNonce(nonce => nonce + 1)
    groupRef.current?.setLayout(DEFAULT_LAYOUT)
  }, [api, groupRef])

  const handleSelectFile = useCallback(
    async (filePath: string): Promise<void> => {
      try {
        await selectFile(filePath)
        if (!isImageFilePath(filePath)) {
          setActiveTab(current => (current === "blueprint" ? "draft" : current))
        }
      } catch (selectError) {
        showToast(selectError instanceof Error ? selectError.message : "Could not switch files")
      }
    },
    [selectFile, setActiveTab, showToast]
  )

  // Guard against silently discarding unsaved edits when closing the browser tab or Electron window.
  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!documentSession.getSnapshot().isDirty) {
        return
      }
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload)
    }
  }, [documentSession])

  const handleDesktopOpenFile = useCallback(
    async (target: DesktopOpenFileTarget): Promise<void> => {
      const resolved = resolveBestWorkspaceForOpenFile(target, workspace?.path ?? null, recents)
      try {
        if (resolved.filePath === null) {
          if (resolved.needsWorkspaceSwitch) {
            await openWorkspace(resolved.workspacePath)
          }
          return
        }
        await (resolved.needsWorkspaceSwitch
          ? openWorkspace(resolved.workspacePath, { initialFilePath: resolved.filePath })
          : selectFile(resolved.filePath))
        setActiveTab("draft")
      } catch (openError) {
        showToast(openError instanceof Error ? openError.message : "Could not open path in Loreloom")
      }
    },
    [openWorkspace, recents, selectFile, setActiveTab, showToast, workspace?.path]
  )

  const handleDesktopOpenFileRef = useRef(handleDesktopOpenFile)
  useEffect(() => {
    handleDesktopOpenFileRef.current = handleDesktopOpenFile
  }, [handleDesktopOpenFile])

  // Subscribe to OS "Open With" file opens pushed while Loreloom is running.
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge || typeof bridge.onOpenFile !== "function") {
      return
    }
    return bridge.onOpenFile(target => {
      void handleDesktopOpenFileRef.current(target)
    })
  }, [])

  // Consume any startup OS "Open With" file once initial workspace hydration finishes.
  useEffect(() => {
    if (isLoadingWorkspace || consumedPendingOpenFileRef.current) {
      return
    }
    const bridge = getDesktopBridge()
    if (!bridge || typeof bridge.consumePendingOpenFile !== "function") {
      return
    }
    consumedPendingOpenFileRef.current = true
    void bridge
      .consumePendingOpenFile()
      .then(target => {
        if (target) {
          void handleDesktopOpenFileRef.current(target)
        }
      })
      .catch(() => {})
  }, [isLoadingWorkspace])

  const handleSelectWorkspaceTab = useCallback(
    (filePath: string): void => {
      void handleSelectFile(filePath)
    },
    [handleSelectFile]
  )

  const handleCreateFile = useCallback(
    async (filePath: string): Promise<void> => {
      try {
        await createFile(filePath)
        setActiveTab("draft")
      } catch (createError) {
        showToast(createError instanceof Error ? createError.message : "Could not create file")
        throw createError
      }
    },
    [createFile, setActiveTab, showToast]
  )

  const handleOpenPickerTarget = useCallback(
    async (selection: OpenTargetSelection): Promise<void> => {
      if (selection.relativeFilePath === null) {
        await openWorkspace(selection.workspacePath)
        return
      }
      await handleDesktopOpenFile({
        absoluteFilePath: `${selection.workspacePath}/${selection.relativeFilePath}`,
        workspacePath: selection.workspacePath,
        relativeFilePath: selection.relativeFilePath,
      })
    },
    [handleDesktopOpenFile, openWorkspace]
  )

  const handleOpenFileDialog = useCallback((): void => {
    if (desktopBackend.isElectron && desktopBackend.backendState?.target.kind === "local") {
      void desktopBackend
        .pickFile()
        .then(target => {
          if (target) {
            return handleDesktopOpenFile(target)
          }
          return undefined
        })
        .catch(openError => {
          showToast(openError instanceof Error ? openError.message : "Could not open file picker")
        })
      return
    }
    setPickerOpen(true)
  }, [desktopBackend, handleDesktopOpenFile, showToast])

  const handleOpenSaveAs = useCallback((): void => {
    if (!activeFile) {
      return
    }
    const extMatch = /\.(md|markdown)$/i.exec(activeFile.path)
    const ext = extMatch?.[0] ?? ".md"
    const stem = extMatch ? activeFile.path.slice(0, -ext.length) : activeFile.path
    setSaveAsPath(`${stem}-copy${ext}`)
    setSaveAsError(null)
    setSaveAsOpen(true)
  }, [activeFile])

  const handleConfirmSaveAs = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault()
      const trimmed = saveAsPath.trim().replace(/^\/+/, "")
      if (!trimmed) {
        setSaveAsError("Enter a file path ending in .md or .markdown.")
        return
      }
      const targetPath = /\.(md|markdown)$/i.test(trimmed) ? trimmed : `${trimmed}.md`
      setIsSavingAs(true)
      setSaveAsError(null)
      try {
        await createFile(targetPath, readCurrentDraftContent())
        setSaveAsOpen(false)
        setActiveTab("draft")
        showToast(`Saved copy to ${targetPath}`)
      } catch (saveError) {
        setSaveAsError(saveError instanceof Error ? saveError.message : "Could not save file copy")
      } finally {
        setIsSavingAs(false)
      }
    },
    [createFile, readCurrentDraftContent, saveAsPath, setActiveTab, showToast]
  )

  const handleOpenWorkspacePicker = useCallback((): void => {
    setPickerOpen(true)
  }, [])

  const handleOpenAiSettings = useCallback((): void => {
    handleOpenSettings("ai")
  }, [handleOpenSettings])

  // Opens Settings → Help, optionally deep-linked to one article (`help:<section>/<article>`).
  const handleOpenHelp = useCallback(
    (articleId?: string): void => {
      handleOpenSettings(articleId ? `help:${articleId}` : "help")
    },
    [handleOpenSettings]
  )

  useStudioShortcuts({
    activeFilePath,
    paletteOpen,
    paletteMode,
    settingsOpen,
    isAnyModalOpen:
      settingsOpen || pickerOpen || paletteOpen || historyOpen || pendingCloseAction !== null || saveAsOpen,
    onOpenCommandPalette: openCommandPalette,
    onCloseCommandPalette: closeCommandPalette,
    onToggleSettings: handleToggleSettings,
    onOpenSearch: handleOpenSearch,
    onToggleZenMode: handleToggleZenMode,
    onSelectTab: setActiveTab,
    onCloseTab: handleCloseTab,
    onOpenWorkspacePicker: handleOpenWorkspacePicker,
    onToggleExplorer: toggleExplorer,
    onToggleChat: toggleChat,
    onToggleHistory: toggleHistory,
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onResetZoom: handleResetZoom,
  })

  const connectionDotClass = desktopBackend.isCrashed
    ? "bg-status-error"
    : connection === "connected"
      ? "bg-status-ok"
      : connection === "connecting"
        ? "bg-status-warn"
        : "bg-status-error"

  const connectionLabel = desktopBackend.isCrashed
    ? "Backend stopped"
    : connection === "connected"
      ? "Connected"
      : connection === "connecting"
        ? "Connecting..."
        : "Reconnecting..."

  const disabledProviderSet = useMemo(
    () => new Set(settings.agent.disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [settings.agent.disabledProviders]
  )

  const totalProviderCount = agentStatus?.providers.length ?? 0
  const enabledProviderCount = useMemo(
    () =>
      (agentStatus?.providers ?? []).filter(provider => !disabledProviderSet.has(provider.id.trim().toLowerCase()))
        .length,
    [agentStatus?.providers, disabledProviderSet]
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

  const currentVersionTag = formatVersionTag(updateController.updateInfo?.currentVersion ?? health?.version ?? "0.1.0")
  const latestVersionTag = updateController.updateInfo?.latest
    ? formatVersionTag(updateController.updateInfo.latest.version)
    : null
  const runtimeHostLabel = formatRuntimeHostLabel(desktopBackend.isElectron, desktopBackend.backendState, health)

  return (
    <TooltipProvider delay={300}>
      <div className="relative flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
        {/* Top IDE Titlebar (hidden in Zen Focus Mode for distraction-free drafting) */}
        {!isZenMode ? (
          <header className="flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-chrome-titlebar px-3 select-none">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex items-center gap-2">
                <img src="/logo.png" alt="" aria-hidden="true" className="size-5 shrink-0 rounded-full" />
                <span className="text-base font-semibold tracking-tight text-foreground">Loreloom</span>
              </div>
              <span className="text-border-strong/70">/</span>

              <Tooltip
                content={
                  workspace
                    ? `${abbreviateHomePath(workspace.path, health?.homePath)} (Click to switch)`
                    : "Open a local file or folder (⌘O)"
                }
              >
                <button
                  type="button"
                  onClick={handleOpenWorkspacePicker}
                  className="flex max-w-52 items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 font-mono text-xs text-muted-foreground/85 transition-colors hover:border-border/60 hover:bg-surface-hover/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <FolderOpen className="size-3 shrink-0 text-accent-warm" />
                  <span className="truncate">{workspace ? workspace.name : "Open folder..."}</span>
                  <ChevronDown className="size-3 shrink-0 opacity-70" />
                </button>
              </Tooltip>
            </div>

            <button
              type="button"
              onClick={() => openCommandPalette("files")}
              className="hidden h-7 w-72 items-center justify-between rounded-md border border-border/60 bg-background/55 px-2.5 text-sm text-foreground-subtle/70 transition-colors hover:border-border-strong hover:bg-background/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:flex"
            >
              <span className="flex items-center gap-1.5">
                <Search className="size-3" />
                <span>Search files or commands...</span>
              </span>
              <span className="flex items-center gap-1">
                <kbd className="rounded border border-border/60 bg-muted/80 px-1 py-0.5 font-mono text-xs">⌘P</kbd>
                <kbd className="rounded border border-border/60 bg-muted/80 px-1 py-0.5 font-mono text-xs">⌘K</kbd>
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
            </div>
          </header>
        ) : null}

        {/* Non-blocking WSL / Backend Crash Recovery Notice (§6-E2) */}
        {desktopBackend.isElectron && desktopBackend.isCrashed && desktopBackend.backendState ? (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="size-3.5 shrink-0 text-destructive" />
              <span className="truncate font-medium">
                {desktopBackend.backendState.target.kind === "wsl"
                  ? `WSL backend (${desktopBackend.backendState.target.distro}) stopped unexpectedly.`
                  : "Local backend stopped unexpectedly."}
              </span>
              {desktopBackend.crashError ? (
                <span className="hidden truncate text-foreground-subtle/75 md:inline">{desktopBackend.crashError}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                disabled={desktopBackend.isSwitching}
                onClick={() => void desktopBackend.restartBackend()}
              >
                <RefreshCw className={cn("size-3", desktopBackend.isSwitching && "animate-spin")} />
                <span>
                  {desktopBackend.backendState.target.kind === "wsl" ? "Restart WSL backend" : "Restart backend"}
                </span>
              </Button>
              {desktopBackend.backendState.target.kind === "wsl" ? (
                <Button
                  variant="default"
                  size="xs"
                  disabled={desktopBackend.isSwitching}
                  onClick={() => void desktopBackend.switchBackend({ kind: "local" })}
                >
                  Switch to Local
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Non-blocking Plain Markdown Mode Banner (uninitialized folder) */}
        {workspace && !workspace.initialized && !isZenMode ? (
          <div
            role="status"
            aria-live="polite"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent-warm/30 bg-accent-warm-soft/60 px-3 py-1.5 text-sm text-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Sparkles className="size-3.5 shrink-0 text-accent-warm" />
              <span className="truncate font-medium">
                This folder is not a Loreloom workspace. Editing in plain Markdown mode.
              </span>
              <span className="hidden truncate text-xs text-muted-foreground lg:inline">
                Initialize to create .loreloom/ and enable Blueprints, Context, and History.
              </span>
            </div>
            <Button
              variant="accent"
              size="xs"
              disabled={isInitializingWorkspace}
              onClick={handleInitializeWorkspace}
              className="shrink-0"
            >
              {isInitializingWorkspace ? "Initializing..." : "Initialize workspace"}
            </Button>
          </div>
        ) : null}

        {/* Large Folder Watcher Warning Banner */}
        {!isZenMode && workspace?.watcherPaused && dismissedLargeFolderPath !== workspace.path ? (
          <div
            role="status"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-panel/75 px-3.5 py-1.5 text-sm text-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="size-3.5 shrink-0 text-status-warn" />
              <span className="truncate">
                Large folder — live folder watching is paused to stay fast
                {workspace.treeTruncated ? " and the Explorer tree was capped" : ""}. Open files still sync on disk.
              </span>
            </div>
            <button
              type="button"
              aria-label="Dismiss large folder warning"
              onClick={() => setDismissedLargeFolderPath(workspace.path)}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* Main IDE Area: Activity Rail + 3-Pane Resizable Workspace */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!isZenMode ? (
            <ActivityRail
              sidebarView={sidebarView}
              isSidebarCollapsed={isExplorerCollapsed}
              isZenMode={isZenMode}
              activeTheme={settings.theme}
              onSelectSidebarView={handleSelectSidebarView}
              onToggleZenMode={handleToggleZenMode}
              onSelectTheme={handleSelectTheme}
              onOpenSettings={() => handleOpenSettings("appearance")}
              onOpenHelp={() => handleOpenHelp()}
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
                    key={workspace?.path ?? "no-workspace"}
                    workspace={workspace}
                    workspaceVersion={workspaceVersion}
                    focusNonce={searchFocusNonce}
                    onCollapse={toggleExplorer}
                    onOpenWorkspacePicker={handleOpenWorkspacePicker}
                    onSelectMatch={handleSelectSearchMatch}
                  />
                ) : (
                  <ExplorerPane
                    onCollapse={toggleExplorer}
                    onOpenWorkspacePicker={handleOpenWorkspacePicker}
                    onSelectFile={handleSelectFile}
                    onCreateFile={handleCreateFile}
                  />
                )}
              </Panel>

              <Separator
                className={cn("ide-resize-handle", isZenMode && "pointer-events-none opacity-0")}
                aria-label="Resize Left sidebar"
              />

              <Panel id="workspace" defaultSize="55%" minSize="35%">
                <WorkspacePane
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                  externalJumpTarget={externalJumpTarget}
                  resetLayoutNonce={layoutResetNonce}
                  onSelectTab={handleSelectWorkspaceTab}
                  onCloseTab={handleCloseTab}
                  onCloseOtherTabs={handleCloseOtherTabs}
                  onCloseAllTabs={handleCloseAllTabs}
                  onSaveAs={handleOpenSaveAs}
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
                <ErrorBoundary name="Article Chat" resetKey={activeFilePath}>
                  <ChatPane
                    onOpenAiSettings={handleOpenAiSettings}
                    onOpenHelp={handleOpenHelp}
                    onCollapse={toggleChat}
                  />
                </ErrorBoundary>
              </Panel>
            </Group>
          </div>
        </div>

        {/* Floating Zen Focus Mode Exit Pill */}
        {isZenMode ? (
          <button
            type="button"
            onClick={handleToggleZenMode}
            className="fixed right-4 bottom-4 z-40 inline-flex items-center gap-2 rounded-full border border-border-strong bg-surface/92 px-3 py-1.5 text-sm font-medium text-muted-foreground shadow-lg backdrop-blur-md transition-colors hover:border-accent-warm/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Minimize2 className="size-3.5 text-accent-warm" />
            <span>Exit Focus</span>
            <span className="text-border-strong">·</span>
            <kbd className="font-mono text-xs text-muted-foreground">{ZEN_MODE_SHORTCUT_LABEL}</kbd>
          </button>
        ) : null}

        {/* Transient Editorial Toast Notification */}
        <StudioToastBanner isZenMode={isZenMode} />

        {/* Transient Backend Switch Error Notice (when switching outside Workspace Picker) */}
        {desktopBackend.switchError && !pickerOpen ? (
          <div
            role="alert"
            className="fixed right-4 bottom-9 z-50 flex max-w-md items-start gap-2 rounded-md border border-destructive/40 bg-surface/95 px-3 py-2 text-sm text-destructive shadow-lg backdrop-blur-md"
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
          <footer className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-chrome-titlebar px-2.5 font-mono text-xs text-muted-foreground/85 select-none">
            {/* Left Group: Connection, Host Runtime & Workspace */}
            <div className="flex min-w-0 items-center gap-2">
              <Tooltip
                content={`Local studio · 127.0.0.1${health ? ` · ${formatVersionTag(health.version)}` : ""}`}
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

              {activeFile ? (
                <>
                  <span className="text-border-strong">|</span>
                  <StatusBarSaveState session={documentSession} />
                  <span className="text-border-strong">|</span>
                  <Tooltip
                    content={`${abbreviateHomePath(formatFullFilePath(workspace?.path ?? null, activeFile.path), health?.homePath)} — click to copy`}
                    side="top"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const fullPath = formatFullFilePath(workspace?.path ?? null, activeFile.path)
                        void copyTextToClipboard(fullPath)
                          .then(() => showToast(`Copied path: ${abbreviateHomePath(fullPath, health?.homePath)}`))
                          .catch(() => showToast("Unable to copy path to clipboard"))
                      }}
                      className="flex min-w-0 cursor-pointer items-center gap-1 px-0.5 text-muted-foreground/60 transition-colors hover:text-muted-foreground hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <FileText className="size-2.5 shrink-0 opacity-75" />
                      <span className="truncate">
                        {abbreviateHomePath(
                          formatFullFilePath(workspace?.path ?? null, activeFile.path),
                          health?.homePath
                        )}
                      </span>
                    </button>
                  </Tooltip>
                </>
              ) : activeFilePath && isImageFilePath(activeFilePath) ? (
                <>
                  <span className="text-border-strong">|</span>
                  <Tooltip
                    content={`${abbreviateHomePath(formatFullFilePath(workspace?.path ?? null, activeFilePath), health?.homePath)} — click to copy`}
                    side="top"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const fullPath = formatFullFilePath(workspace?.path ?? null, activeFilePath)
                        void copyTextToClipboard(fullPath)
                          .then(() => showToast(`Copied path: ${abbreviateHomePath(fullPath, health?.homePath)}`))
                          .catch(() => showToast("Unable to copy path to clipboard"))
                      }}
                      className="flex min-w-0 cursor-pointer items-center gap-1 px-0.5 text-muted-foreground/60 transition-colors hover:text-muted-foreground hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <ImageIcon className="size-2.5 shrink-0 opacity-75" />
                      <span className="truncate">
                        {abbreviateHomePath(
                          formatFullFilePath(workspace?.path ?? null, activeFilePath),
                          health?.homePath
                        )}
                      </span>
                    </button>
                  </Tooltip>
                </>
              ) : workspace ? (
                <>
                  <span className="text-border-strong">|</span>
                  <Tooltip content={abbreviateHomePath(workspace.path, health?.homePath)} side="top">
                    <button
                      type="button"
                      onClick={handleOpenWorkspacePicker}
                      className="flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground"
                    >
                      <FolderOpen className="size-2.5 shrink-0 text-accent-warm" />
                      <span className="truncate">{abbreviateHomePath(workspace.path, health?.homePath)}</span>
                    </button>
                  </Tooltip>
                </>
              ) : null}
            </div>

            {/* Right Group: Document Counters, Skills, Providers, Zoom & Version/Updates */}
            <div className="flex shrink-0 items-center gap-1.5">
              {activeFile ? <StatusBarDocumentMetrics isWorkspaceInitialized={isWorkspaceInitialized} /> : null}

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
                  onClick={handleOpenAiSettings}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Cpu className="size-2.5 shrink-0 text-muted-foreground" />
                  <span>{providerCountLabel}</span>
                </button>
              </Tooltip>

              <span className="text-border-strong">|</span>

              <div role="group" aria-label="Interface zoom" className="inline-flex shrink-0 items-center gap-0.5">
                <Tooltip content="Zoom out (⌘-)" side="top">
                  <button
                    type="button"
                    aria-label="Zoom out"
                    disabled={settings.editor.uiScale <= MIN_UI_SCALE}
                    onClick={handleZoomOut}
                    className="inline-flex size-4 items-center justify-center rounded-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
                  >
                    <Minus className="size-2.5" />
                  </button>
                </Tooltip>
                <Tooltip
                  content={
                    settings.editor.uiScale === DEFAULT_UI_SCALE
                      ? `Interface zoom: ${settings.editor.uiScale}% (⌘0 to reset)`
                      : `Interface zoom: ${settings.editor.uiScale}% — click to reset to 100% (⌘0)`
                  }
                  side="top"
                >
                  <button
                    type="button"
                    aria-label={`Reset zoom (${settings.editor.uiScale}%)`}
                    onClick={handleResetZoom}
                    className={cn(
                      "min-w-[3.4ch] rounded-xs px-1 text-center font-mono tabular-nums transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      settings.editor.uiScale !== DEFAULT_UI_SCALE
                        ? "font-medium text-accent-warm"
                        : "text-muted-foreground"
                    )}
                  >
                    {settings.editor.uiScale}%
                  </button>
                </Tooltip>
                <Tooltip content="Zoom in (⌘+)" side="top">
                  <button
                    type="button"
                    aria-label="Zoom in"
                    disabled={settings.editor.uiScale >= MAX_UI_SCALE}
                    onClick={handleZoomIn}
                    className="inline-flex size-4 items-center justify-center rounded-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
                  >
                    <Plus className="size-2.5" />
                  </button>
                </Tooltip>
              </div>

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
          <DialogContent className="max-w-md p-0" aria-label="Unsaved changes confirmation">
            <div className="px-5 pt-5 pb-4">
              <DialogTitle className="text-base font-semibold text-foreground">
                Save changes before closing?
              </DialogTitle>
              <DialogDescription className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                <span className="font-mono text-foreground">
                  {activeFile ? getBasename(activeFile.path) : "This file"}
                </span>{" "}
                has unsaved changes.
              </DialogDescription>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-border bg-panel/50 px-5 py-3">
              <Button
                variant="ghost"
                size="sm"
                disabled={isSavingBeforeClose}
                onClick={() => setPendingCloseAction(null)}
              >
                Cancel
              </Button>
              <div className="flex items-center gap-2">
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
            </div>
          </DialogContent>
        </Dialog>

        {/* Save As Dialog */}
        <Dialog
          open={saveAsOpen}
          onOpenChange={open => {
            if (!open && !isSavingAs) {
              setSaveAsOpen(false)
            }
          }}
        >
          <DialogContent className="max-w-md p-0" aria-label="Save file copy">
            <form onSubmit={event => void handleConfirmSaveAs(event)}>
              <div className="px-5 pt-5 pb-3.5">
                <DialogTitle className="text-base font-semibold text-foreground">Save As</DialogTitle>
                <DialogDescription className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                  Save a copy of the current document inside this folder.
                </DialogDescription>
              </div>
              <div className="space-y-2 px-5 pb-4">
                <input
                  type="text"
                  autoFocus
                  value={saveAsPath}
                  onChange={event => {
                    setSaveAsPath(event.target.value)
                    if (saveAsError) {
                      setSaveAsError(null)
                    }
                  }}
                  placeholder="notes-copy.md"
                  aria-label="Destination Markdown path"
                  className="h-8 w-full rounded-md border border-border-strong bg-background px-2.5 font-mono text-sm text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm focus:outline-none"
                />
                {saveAsError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {saveAsError}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-border bg-panel/50 px-5 py-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isSavingAs}
                  onClick={() => setSaveAsOpen(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="default" size="sm" disabled={isSavingAs || !saveAsPath.trim()}>
                  {isSavingAs ? "Saving..." : "Save Copy"}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>

        <WorkspacePickerModal
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          currentWorkspace={workspace}
          recents={recents}
          onOpenWorkspace={openWorkspace}
          onOpenTarget={handleOpenPickerTarget}
          desktopBackend={desktopBackend}
        />

        <CommandPalette
          open={paletteOpen}
          mode={paletteMode}
          onOpenChange={setPaletteOpen}
          onModeChange={setPaletteMode}
          activeTheme={settings.theme}
          uiScale={settings.editor.uiScale}
          isExplorerCollapsed={isExplorerCollapsed}
          isChatCollapsed={isChatCollapsed}
          isHistoryOpen={historyOpen}
          isWorkspaceInitialized={isWorkspaceInitialized}
          canInitializeWorkspace={Boolean(workspace && !workspace.initialized)}
          isZenMode={isZenMode}
          hasActiveFile={Boolean(activeFile)}
          activeFilePath={activeFilePath}
          openTabs={openTabs}
          recentFilePaths={recentFilePaths}
          activeTab={activeTab}
          tree={tree}
          recents={recents}
          homePath={health?.homePath}
          onSelectTab={setActiveTab}
          onToggleExplorer={toggleExplorer}
          onOpenSearch={handleOpenSearch}
          onToggleChat={toggleChat}
          onToggleHistory={toggleHistory}
          onToggleZenMode={handleToggleZenMode}
          onCloseActiveTab={() => {
            if (activeFilePath) {
              handleCloseTab(activeFilePath)
            }
          }}
          onExportMarkdown={handleExportMarkdown}
          onExportHtml={handleExportHtml}
          onDownloadMarkdown={handleDownloadMarkdown}
          onSaveAs={handleOpenSaveAs}
          onOpenSettings={handleOpenSettings}
          onCheckForUpdates={handleCheckForUpdates}
          onResetLayout={resetLayout}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onResetZoom={handleResetZoom}
          onSelectTheme={handleSelectTheme}
          onToggleThemeMode={handleToggleThemeMode}
          onOpenWorkspacePicker={handleOpenWorkspacePicker}
          onOpenFile={handleOpenFileDialog}
          onInitializeWorkspace={handleInitializeWorkspace}
          onOpenRecentWorkspace={openWorkspace}
          onSelectFile={handleSelectFile}
        />

        <SettingsModal
          open={settingsOpen}
          initialSection={settingsSection}
          onOpenChange={setSettingsOpen}
          settings={settings}
          isSaving={settingsController.isSaving}
          error={settingsController.error}
          agentStatus={agentStatus}
          isLoadingAgentStatus={isLoadingStatus}
          isReconnectingAgent={isReconnecting}
          skillsController={skillsController}
          updateController={updateController}
          appVersion={health?.version ?? null}
          isElectron={desktopBackend.isElectron}
          runtimeHostLabel={runtimeHostLabel}
          onUpdateSettings={handleUpdateSettings}
          onResetSettings={handleResetSettings}
          onReconnectAgent={reconnectAgent}
          onClearError={handleClearSettingsError}
        />

        <ConnectedHistoryDrawer />
      </div>
    </TooltipProvider>
  )
}
