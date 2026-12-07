import type { ReactNode } from "react"
import type { StudioSettings } from "@shared/domain-types"
import type {
  AgentRuntimeContextValue,
  ArticleBlueprintContextValue,
  ArticleHistoryContextValue,
  ArticleProposalsContextValue,
  StreamingChatContextValue,
} from "@/context/article-session-context"
import { ArticleSessionProvider } from "@/context/article-session-context"
import type { StudioSettingsContextValue } from "@/context/studio-settings-context"
import { StudioSettingsProvider } from "@/context/studio-settings-context"
import type { WorkspaceContextValue } from "@/context/workspace-context"
import { StudioToastStore, WorkspaceProvider } from "@/context/workspace-context"
import { ArticleDocumentSession } from "@/lib/article-document-session"

const noop = () => {}
const noopAsync = async () => {}

/** Default non-secret studio settings for isolated client tests. */
export function makeTestStudioSettings(overrides: Partial<StudioSettings> = {}): StudioSettings {
  return {
    theme: overrides.theme ?? "obsidian",
    editor: {
      uiFontFamily: "inter",
      fontFamily: "serif",
      monoFontFamily: "jetbrains",
      fontSize: 16,
      proseWidth: "comfortable",
      uiScale: 100,
      showSourceLineNumbers: true,
      sourceWordWrap: true,
      autosaveEnabled: false,
      autosaveDelayMs: 1200,
      defaultView: "draft",
      defaultDiffLayout: "unified",
      diffReviewDisplay: "drawer",
      autoCheckpointOnSave: true,
      ...overrides.editor,
    },
    agent: {
      defaultModel: null,
      pinnedModels: [],
      recentModels: [],
      disabledProviders: [],
      enabledSkillIds: [],
      customSystemInstructions: "",
      opencodeBinaryOverride: "",
      opencodeUrlOverride: "",
      enrichModelsFromCatalog: false,
      ...overrides.agent,
    },
    updates: {
      checkOnStartup: false,
      includePrereleases: false,
      dismissedVersion: null,
      ...overrides.updates,
    },
  }
}

/** Builds a complete `WorkspaceContextValue` fixture with optional overrides. */
export function makeTestWorkspaceContext(overrides: Partial<WorkspaceContextValue> = {}): WorkspaceContextValue {
  const toastStore = overrides.toastStore ?? new StudioToastStore()
  const documentSession =
    overrides.documentSession ??
    new ArticleDocumentSession({
      writeFile: async (path, content) => ({
        path,
        content,
        mtimeMs: 1_700_000_000_000,
        hash: "h_saved",
      }),
    })

  return {
    workspace: {
      path: "/ws-a",
      name: "ws-a",
      openedAt: "2026-01-01T00:00:00.000Z",
      initialized: true,
    },
    tree: [],
    recents: [],
    openTabs: [],
    recentFilePaths: [],
    workspaceVersion: 1,
    activeFilePath: null,
    activeFile: null,
    documentSession,
    lastSyncedAt: null,
    isLoadingWorkspace: false,
    isInitializingWorkspace: false,
    isLoadingFile: false,
    error: null,
    openWorkspace: noopAsync,
    initializeWorkspace: noopAsync,
    refreshWorkspace: noopAsync,
    selectFile: noopAsync,
    closeTab: noopAsync,
    closeOtherTabs: noopAsync,
    closeAllTabs: noop,
    saveFile: async (path, content) => ({
      path,
      content,
      mtimeMs: 1_700_000_000_000,
      hash: "h_saved",
    }),
    acceptDiskFile: noop,
    createFile: noopAsync,
    createFolder: noopAsync,
    renameEntry: noopAsync,
    moveEntry: noopAsync,
    deleteEntry: noopAsync,
    handleWorkspaceChanged: noop,
    handleWorkspaceInitialized: noop,
    clearError: noop,
    registerDocumentLifecycleCallbacks: () => noop,
    showToast: toastStore.show,
    toastStore,
    ...overrides,
  }
}

/** Builds a complete `StudioSettingsContextValue` fixture with optional overrides. */
export function makeTestStudioSettingsContext(
  settingsOverrides: Partial<StudioSettings> = {},
  overrides: Partial<StudioSettingsContextValue> = {}
): StudioSettingsContextValue {
  const settings = makeTestStudioSettings(settingsOverrides)
  return {
    settingsController: {
      settings,
      themeMode: "dark",
      isLoading: false,
      isSaving: false,
      error: null,
      updateSettings: async () => null,
      setTheme: noopAsync,
      toggleThemeMode: noopAsync,
      setUiScale: noopAsync,
      zoomIn: noopAsync,
      zoomOut: noopAsync,
      resetZoom: noopAsync,
      resetSettings: async () => null,
      refreshSettings: noopAsync,
      handleSettingsUpdated: noop,
      clearError: noop,
    },
    skillsController: {
      skills: [],
      managedSkillsDir: "/home/user/.loreloom/skills",
      isLoading: false,
      error: null,
      searchQuery: "",
      searchResults: [],
      isSearching: false,
      searchError: null,
      installingRef: null,
      removingId: null,
      refreshSkills: noopAsync,
      searchSkills: noopAsync,
      installSkill: async () => null,
      removeSkill: async () => null,
      readSkillContent: async skillId => ({
        skill: {
          id: skillId,
          name: skillId,
          description: "",
          source: "loreloom",
          sourceLabel: "Loreloom",
          filePath: "",
          directoryPath: "",
          removable: false,
          enabled: false,
        },
        content: "",
        truncated: false,
      }),
      handleSkillsUpdated: noop,
      clearError: noop,
      clearSearchError: noop,
    },
    updateController: {
      updateInfo: null,
      hasAvailableUpdate: false,
      isChecking: false,
      isDismissed: false,
      checkNow: async () => null,
      dismissCurrentUpdate: noopAsync,
      clearDismissedUpdate: noopAsync,
    },
    desktopBackend: {
      isElectron: false,
      backendState: null,
      wslDistros: [],
      wslError: null,
      isLoadingDistros: false,
      isSwitching: false,
      isCrashed: false,
      crashError: null,
      switchError: null,
      refreshDistros: noopAsync,
      switchBackend: noopAsync,
      restartBackend: noopAsync,
      pickFolder: async () => null,
      pickFile: async () => null,
      clearSwitchError: noop,
    },
    connection: "connected",
    health: {
      status: "ok",
      app: "loreloom",
      version: "0.3.0",
      mode: "development",
      uptimeSeconds: 10,
      timestamp: "2026-01-01T00:00:00.000Z",
      platform: "linux",
      isWsl: false,
      wslDistro: null,
    },
    ...overrides,
  }
}

/** Builds a complete `ArticleBlueprintContextValue` fixture with optional overrides. */
export function makeTestBlueprintContext(
  overrides: Partial<ArticleBlueprintContextValue> = {}
): ArticleBlueprintContextValue {
  return {
    article: null,
    isLoading: false,
    isSaving: false,
    isReordering: false,
    isReconciling: false,
    error: null,
    updateContextPaths: noopAsync,
    updateBlueprint: async () => overrides.article ?? null,
    reorderDraft: async () => null,
    deleteSection: async () => null,
    reconcileArticle: async () => overrides.article ?? null,
    applyArticle: noop,
    refreshArticle: noopAsync,
    clearError: noop,
    ...overrides,
  }
}

/** Builds a complete `ArticleProposalsContextValue` fixture with optional overrides. */
export function makeTestProposalsContext(
  overrides: Partial<ArticleProposalsContextValue> = {}
): ArticleProposalsContextValue {
  const proposals = overrides.proposals ?? []
  return {
    proposals,
    pendingProposals: overrides.pendingProposals ?? proposals.filter(item => item.status === "pending"),
    pendingProposalsByPath: {},
    selectedProposalId: null,
    setSelectedProposalId: noop,
    diffReviewOpen: false,
    setDiffReviewOpen: noop,
    processingProposalId: null,
    isAcceptingAllProposals: false,
    proposalError: null,
    clearProposalError: noop,
    activeChatTarget: { kind: "article" },
    isAgentReady: true,
    isAgentBusy: false,
    reviewProposal: noop,
    acceptProposal: noopAsync,
    acceptAllProposals: noopAsync,
    rejectProposal: noopAsync,
    reviseProposal: noop,
    targetNodeInChat: noop,
    toggleChatTargetNode: noop,
    resetChatTarget: noop,
    targetSelection: noop,
    generateSection: noopAsync,
    generateBranch: noopAsync,
    generateAll: noopAsync,
    smoothTransitions: noopAsync,
    runArticleCommand: noopAsync,
    ...overrides,
  }
}

/** Builds a complete `ArticleHistoryContextValue` fixture with optional overrides. */
export function makeTestHistoryContext(
  overrides: Partial<ArticleHistoryContextValue> = {}
): ArticleHistoryContextValue {
  return {
    historyOpen: false,
    setHistoryOpen: noop,
    toggleHistory: noop,
    entries: [],
    selectedSha: null,
    against: "parent",
    diff: null,
    isLoadingList: false,
    isLoadingDiff: false,
    isCreatingCheckpoint: false,
    isRestoring: false,
    error: null,
    statusMessage: null,
    selectSha: noop,
    setAgainst: noop,
    refreshHistory: noopAsync,
    saveCheckpoint: noopAsync,
    restoreRevision: noopAsync,
    clearError: noop,
    clearStatusMessage: noop,
    ...overrides,
  }
}

/** Builds a complete `AgentRuntimeContextValue` fixture with optional overrides. */
export function makeTestAgentRuntimeContext(
  overrides: Partial<AgentRuntimeContextValue> = {}
): AgentRuntimeContextValue {
  return {
    agentStatus: null,
    isLoadingStatus: false,
    isReconnecting: false,
    refreshStatus: noopAsync,
    reconnectAgent: async () => ({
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
    }),
    ...overrides,
  }
}

/** Builds a complete `StreamingChatContextValue` fixture with optional overrides. */
export function makeTestStreamingChatContext(
  overrides: Partial<StreamingChatContextValue> = {}
): StreamingChatContextValue {
  return {
    messages: [],
    sessionId: null,
    sessions: [],
    isLoadingChat: false,
    isBusy: false,
    isSending: false,
    isCancelling: false,
    isResetting: false,
    isSwitchingSession: false,
    error: null,
    selectedModel: null,
    target: { kind: "article" },
    composerFocusNonce: 0,
    composerPrefill: null,
    selectChatModel: noop,
    togglePinModel: noop,
    resetTarget: noop,
    sendMessage: noopAsync,
    cancelTurn: noopAsync,
    resetSession: noopAsync,
    selectSession: noopAsync,
    deleteSession: noopAsync,
    clearError: noop,
    ...overrides,
  }
}

export interface StudioContextProvidersProps {
  workspaceValue?: WorkspaceContextValue
  settingsValue?: StudioSettingsContextValue
  blueprintValue?: ArticleBlueprintContextValue
  proposalsValue?: ArticleProposalsContextValue
  historyValue?: ArticleHistoryContextValue
  runtimeValue?: AgentRuntimeContextValue
  streamingChatValue?: StreamingChatContextValue
  children?: ReactNode
}

/** Wraps children with all three Loreloom studio providers using deterministic test fixtures. */
export function StudioTestProviders({
  workspaceValue,
  settingsValue,
  blueprintValue,
  proposalsValue,
  historyValue,
  runtimeValue,
  streamingChatValue,
  children,
}: StudioContextProvidersProps) {
  const resolvedWorkspace = workspaceValue ?? makeTestWorkspaceContext()
  const resolvedSettings = settingsValue ?? makeTestStudioSettingsContext()
  const resolvedBlueprint = blueprintValue ?? makeTestBlueprintContext()
  const resolvedProposals = proposalsValue ?? makeTestProposalsContext()
  const resolvedHistory = historyValue ?? makeTestHistoryContext()
  const resolvedRuntime = runtimeValue ?? makeTestAgentRuntimeContext()
  const resolvedChat = streamingChatValue ?? makeTestStreamingChatContext()

  return (
    <WorkspaceProvider value={resolvedWorkspace}>
      <StudioSettingsProvider value={resolvedSettings}>
        <ArticleSessionProvider
          blueprintValue={resolvedBlueprint}
          proposalsValue={resolvedProposals}
          historyValue={resolvedHistory}
          runtimeValue={resolvedRuntime}
          streamingChatValue={resolvedChat}
        >
          {children}
        </ArticleSessionProvider>
      </StudioSettingsProvider>
    </WorkspaceProvider>
  )
}
