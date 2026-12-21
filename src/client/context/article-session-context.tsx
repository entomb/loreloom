import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import type {
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  AgentStatusResponse,
  ArticleSidecarResponse,
  DeleteSectionResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryRestoreResponse,
  ReorderDraftResponse,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
} from "@shared/api-contracts"
import { isImageFilePath } from "@shared/domain-types"
import type {
  AgentModelRef,
  BlueprintNode,
  ChatMessage,
  ChatSessionSummary,
  ChatTarget,
  ChatUserAction,
  EditProposal,
  HistoryEntry,
} from "@shared/domain-types"
import type { ComposerPrefillRequest } from "@/components/chat/chat-composer"
import { useStudioSettings } from "@/context/studio-settings-context"
import { useWorkspaceContext } from "@/context/workspace-context"
import type { SendChatMessageOptions } from "@/hooks/use-agent-chat"
import { useAgentChat } from "@/hooks/use-agent-chat"
import type { ReconcileArticleClientOptions, UpdateBlueprintOptions } from "@/hooks/use-article"
import { useArticle } from "@/hooks/use-article"
import { useHistory } from "@/hooks/use-history"
import { useSseEvent, useSseReconnect } from "@/lib/api-context"
import {
  buildGenerateAllPrompt,
  buildGenerateBranchPrompt,
  buildGenerateSectionPrompt,
  buildSmoothTransitionsPrompt,
} from "@/lib/blueprint-prompts"
import type { BlueprintGenerationNode } from "@/lib/blueprint-prompts"
import { buildChatCommandSubmission, findChatCommand } from "@/lib/chat-commands"

export type BlueprintArticleCommandId = "outline" | "analyze" | "de-slop" | "tighten"

export interface ArticleBlueprintContextValue {
  article: ArticleSidecarResponse | null
  isLoading: boolean
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  error: string | null
  updateContextPaths: (contextPaths: string[]) => Promise<void>
  updateBlueprint: (
    nodes: BlueprintNode[],
    thesis?: string,
    options?: UpdateBlueprintOptions
  ) => Promise<ArticleSidecarResponse | null>
  reorderDraft: () => Promise<ReorderDraftResponse | null>
  deleteSection: (nodeId: string, expectedRevision?: string) => Promise<DeleteSectionResponse | null>
  reconcileArticle: (options?: ReconcileArticleClientOptions) => Promise<ArticleSidecarResponse | null>
  applyArticle: (updated: ArticleSidecarResponse) => void
  refreshArticle: () => Promise<void>
  clearError: () => void
}

export interface ArticleProposalsContextValue {
  proposals: EditProposal[]
  pendingProposals: EditProposal[]
  pendingProposalsByPath: Record<string, number>
  selectedProposalId: string | null
  setSelectedProposalId: (proposalId: string | null) => void
  diffReviewOpen: boolean
  setDiffReviewOpen: (open: boolean) => void
  processingProposalId: string | null
  isAcceptingAllProposals: boolean
  proposalError: string | null
  clearProposalError: () => void
  activeChatTarget: ChatTarget
  isAgentReady: boolean
  isAgentBusy: boolean
  reviewProposal: (proposalId: string) => void
  acceptProposal: (proposalId: string) => Promise<void>
  acceptAllProposals: () => Promise<void>
  rejectProposal: (proposalId: string) => Promise<void>
  reviseProposal: (proposal: EditProposal, targetLabel: string) => void
  targetNodeInChat: (node: BlueprintNode) => void
  toggleChatTargetNode: (node: BlueprintNode) => void
  resetChatTarget: () => void
  targetSelection: (selectionText: string) => void
  generateSection: (node: BlueprintNode, headingLevel: number) => Promise<void>
  generateBranch: (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]) => Promise<void>
  generateAll: (targetNodes: BlueprintGenerationNode[]) => Promise<void>
  smoothTransitions: (orderedNodes: BlueprintGenerationNode[]) => Promise<void>
  runArticleCommand?: (commandId: BlueprintArticleCommandId) => Promise<void>
}

export interface ArticleHistoryContextValue {
  historyOpen: boolean
  setHistoryOpen: (open: boolean) => void
  toggleHistory: () => void
  entries: HistoryEntry[]
  selectedSha: string | null
  against: HistoryDiffAgainst
  diff: HistoryDiffResponse | null
  isLoadingList: boolean
  isLoadingDiff: boolean
  isCreatingCheckpoint: boolean
  isRestoring: boolean
  error: string | null
  statusMessage: string | null
  selectSha: (sha: string | null) => void
  setAgainst: (against: HistoryDiffAgainst) => void
  refreshHistory: () => Promise<void>
  saveCheckpoint: (message?: string) => Promise<void>
  restoreRevision: (sha: string) => Promise<void>
  clearError: () => void
  clearStatusMessage: () => void
}

export interface AgentRuntimeContextValue {
  agentStatus: AgentStatusResponse | null
  isLoadingStatus: boolean
  isReconnecting: boolean
  refreshStatus: () => Promise<void>
  reconnectAgent: () => Promise<AgentStatusResponse>
}

export interface StreamingChatContextValue {
  messages: ChatMessage[]
  sessionId: string | null
  sessions: ChatSessionSummary[]
  isLoadingChat: boolean
  isBusy: boolean
  isSending: boolean
  isCancelling: boolean
  isResetting: boolean
  isSwitchingSession: boolean
  error: string | null
  selectedModel: AgentModelRef | null
  target: ChatTarget
  composerFocusNonce: number
  composerPrefill: ComposerPrefillRequest | null
  selectChatModel: (model: AgentModelRef) => void
  togglePinModel: (model: AgentModelRef) => void
  resetTarget: () => void
  sendMessage: (message: string, options?: SendChatMessageOptions) => Promise<void>
  cancelTurn: () => Promise<void>
  resetSession: () => Promise<void>
  selectSession: (sessionId: string) => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  clearError: () => void
}

export const ArticleBlueprintContext = createContext<ArticleBlueprintContextValue | null>(null)
export const ArticleProposalsContext = createContext<ArticleProposalsContextValue | null>(null)
export const ArticleHistoryContext = createContext<ArticleHistoryContextValue | null>(null)
export const AgentRuntimeContext = createContext<AgentRuntimeContextValue | null>(null)
export const StreamingChatContext = createContext<StreamingChatContextValue | null>(null)
const ChatOpenRequestContext = createContext<number>(0)

export interface ArticleSessionProviderProps {
  /** Optional injected slices for isolated component tests. */
  blueprintValue?: ArticleBlueprintContextValue
  proposalsValue?: ArticleProposalsContextValue
  historyValue?: ArticleHistoryContextValue
  runtimeValue?: AgentRuntimeContextValue
  streamingChatValue?: StreamingChatContextValue
  children: ReactNode
}

function LiveArticleSessionProvider({ children }: { children: ReactNode }) {
  const {
    workspace,
    activeFilePath: rawActiveFilePath,
    activeFile,
    documentSession,
    acceptDiskFile,
    registerDocumentLifecycleCallbacks,
    showToast,
  } = useWorkspaceContext()
  // Image tabs have no article sidecar, history timeline, or chat thread.
  const activeFilePath = rawActiveFilePath && !isImageFilePath(rawActiveFilePath) ? rawActiveFilePath : null
  const { settingsController } = useStudioSettings()
  const { settings, updateSettings } = settingsController

  const workspacePath = workspace?.path ?? null
  const isWorkspaceInitialized = Boolean(workspace?.initialized)
  const workspacePathRef = useRef<string | null>(workspacePath)
  const isWorkspaceInitializedRef = useRef<boolean>(isWorkspaceInitialized)
  const activeFileRef = useRef(activeFile)

  const [rawHistoryOpen, setRawHistoryOpen] = useState(false)
  const historyOpen = isWorkspaceInitialized && rawHistoryOpen
  const [diffReviewOpen, setDiffReviewOpen] = useState(true)
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const [composerFocusNonce, setComposerFocusNonce] = useState(0)
  const [composerPrefill, setComposerPrefill] = useState<ComposerPrefillRequest | null>(null)
  const [chatOpenRequestNonce, setChatOpenRequestNonce] = useState(0)
  const [proposalTrackerByWorkspace, setProposalTrackerByWorkspace] = useState<{
    workspacePath: string | null
    byPath: Record<string, Record<string, EditProposal["status"]>>
  }>({
    workspacePath: null,
    byPath: {},
  })

  const prefillNonceRef = useRef(0)
  const historyOpenRef = useRef(historyOpen)

  useEffect(() => {
    workspacePathRef.current = workspacePath
    isWorkspaceInitializedRef.current = isWorkspaceInitialized
    activeFileRef.current = activeFile
    historyOpenRef.current = historyOpen
  }, [activeFile, historyOpen, isWorkspaceInitialized, workspacePath])

  const articleController = useArticle(activeFilePath, workspacePath)
  const {
    article,
    isLoading: isLoadingArticle,
    isSaving: isSavingArticle,
    isReordering: isReorderingDraft,
    isReconciling: isReconcilingArticle,
    error: articleError,
    updateContextPaths,
    updateBlueprint,
    reorderDraft: rawReorderDraft,
    deleteSection: rawDeleteSection,
    reconcileArticle,
    applyArticle,
    refreshArticle,
    handleArticleUpdated,
    clearError: clearArticleError,
  } = articleController

  const articleRef = useRef(article)
  const activeFilePathRef = useRef(activeFilePath)
  useEffect(() => {
    articleRef.current = article
    activeFilePathRef.current = activeFilePath
  }, [activeFilePath, article])

  // Wire workspace save / external disk change callbacks into article sidecar refresh.
  useEffect(
    () =>
      registerDocumentLifecycleCallbacks({
        onFileSaved: () => {
          void refreshArticle()
        },
        onExternalFileChanged: changedPaths => {
          const currentFilePath = activeFilePathRef.current
          if (!currentFilePath) {
            return
          }
          const currentArticle = articleRef.current
          const contextPaths = currentArticle?.sidecar.contextPaths ?? []
          const resolvedContextFiles = currentArticle?.resolvedContextFiles ?? []
          const affectsActiveOrContext = changedPaths.some(
            changed =>
              changed === currentFilePath ||
              resolvedContextFiles.includes(changed) ||
              contextPaths.some(ctx => changed === ctx || changed.startsWith(`${ctx}/`))
          )
          if (affectsActiveOrContext) {
            void refreshArticle()
          }
        },
      }),
    [refreshArticle, registerDocumentLifecycleCallbacks]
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
      acceptDiskFile(response.file)
      applyArticle(response.article)
    },
    [acceptDiskFile, applyArticle, documentSession]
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
      acceptDiskFile(response.file)
      applyArticle(response.article)
    },
    [acceptDiskFile, applyArticle, documentSession]
  )

  const handleProposalBatchAccepted = useCallback(
    (response: AcceptAllProposalsResponse): void => {
      const wsPath = workspacePathRef.current
      if (wsPath) {
        documentSession.applyAuthoritativeReplace(
          { workspacePath: wsPath, filePath: response.file.path },
          response.file
        )
      }
      acceptDiskFile(response.file)
      applyArticle(response.article)
    },
    [acceptDiskFile, applyArticle, documentSession]
  )

  const handleProposalCreatedNotice = useCallback((proposal: EditProposal): void => {
    setSelectedProposalId(proposal.id)
    setDiffReviewOpen(true)
  }, [])

  const historyController = useHistory({
    activeFilePath: isWorkspaceInitialized ? activeFilePath : null,
    workspacePath,
    isOpen: isWorkspaceInitialized && historyOpen,
    onRestored: handleHistoryRestored,
  })
  const {
    entries: historyEntries,
    selectedSha: historySelectedSha,
    against: historyAgainst,
    diff: historyDiff,
    isLoadingList: historyIsLoadingList,
    isLoadingDiff: historyIsLoadingDiff,
    isCreatingCheckpoint: historyIsCreatingCheckpoint,
    isRestoring: historyIsRestoring,
    error: historyError,
    statusMessage: historyStatusMessage,
    selectSha: selectHistorySha,
    setAgainst: setHistoryAgainst,
    refreshHistory,
    createCheckpoint: rawCreateCheckpoint,
    restoreRevision: rawRestoreRevision,
    handleHistoryUpdated,
    clearError: clearHistoryError,
    clearStatusMessage: clearHistoryStatusMessage,
  } = historyController

  const agentChatController = useAgentChat(activeFilePath, {
    workspacePath,
    defaultModelOverride: settings.agent.defaultModel,
    disabledProviders: settings.agent.disabledProviders,
    onProposalAccepted: handleProposalAccepted,
    onProposalBatchAccepted: handleProposalBatchAccepted,
    onProposalCreated: handleProposalCreatedNotice,
  })
  const {
    agentStatus,
    isLoadingStatus,
    isReconnecting,
    selectedModel,
    setSelectedModel,
    messages,
    proposals,
    sessionId,
    sessions,
    isLoadingChat,
    isBusy,
    isSending,
    isCancelling,
    isResetting,
    isSwitchingSession,
    processingProposalId,
    isAcceptingAllProposals,
    proposalError,
    error: agentError,
    target: activeChatTarget,
    setTarget: setChatTarget,
    resetTarget: resetChatTarget,
    refreshStatus: refreshAgentStatus,
    reconnectAgent,
    sendMessage: sendAgentMessage,
    cancelTurn: cancelAgentTurn,
    resetSession: rawResetSession,
    selectSession,
    deleteSession,
    acceptProposal: acceptProposalRequest,
    acceptAllProposals: acceptAllProposalsRequest,
    rejectProposal: rejectProposalRequest,
    reportProposalError,
    clearError: clearAgentError,
    clearProposalError,
    handleAgentDelta,
    handleAgentTool,
    handleAgentStatus,
    handleAgentMessage,
    handleProposalCreated: handleAgentProposalCreated,
    handleProposalUpdated: handleAgentProposalUpdated,
  } = agentChatController

  // Workspace-scoped proposal tracker so background tabs display pending diff counts cleanly.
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

  useSseEvent("article:updated", handleArticleUpdated)
  useSseEvent("history:updated", handleHistoryUpdated)
  useSseEvent("agent:delta", handleAgentDelta)
  useSseEvent("agent:tool", handleAgentTool)
  useSseEvent("agent:status", handleAgentStatus)
  useSseEvent("agent:message", handleAgentMessage)
  useSseEvent("proposal:created", handleSseProposalCreated)
  useSseEvent("proposal:updated", handleSseProposalUpdated)

  const handleSseReconnect = useCallback((): void => {
    void refreshArticle()
    if (historyOpenRef.current) {
      void refreshHistory()
    }
  }, [refreshArticle, refreshHistory])

  useSseReconnect(handleSseReconnect)

  useEffect(() => {
    if (!isWorkspaceInitialized && (activeChatTarget.kind === "node" || activeChatTarget.kind === "branch")) {
      resetChatTarget()
    }
  }, [activeChatTarget.kind, isWorkspaceInitialized, resetChatTarget])

  const requestOpenChat = useCallback((): void => {
    setChatOpenRequestNonce(nonce => nonce + 1)
  }, [])

  const focusChatComposer = useCallback((): void => {
    setChatOpenRequestNonce(nonce => nonce + 1)
    setComposerFocusNonce(nonce => nonce + 1)
  }, [])

  const reorderDraft = useCallback(async (): Promise<ReorderDraftResponse | null> => {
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
    const result = await rawReorderDraft(postFlushHash)
    if (result?.changed) {
      const wsPath = workspacePathRef.current
      if (wsPath) {
        documentSession.applyAuthoritativeReplace({ workspacePath: wsPath, filePath: result.file.path }, result.file)
      }
      acceptDiskFile(result.file)
    }
    return result
  }, [acceptDiskFile, documentSession, rawReorderDraft, showToast])

  const deleteSection = useCallback(
    async (nodeId: string, expectedRevision?: string): Promise<DeleteSectionResponse | null> => {
      // Flush dirty draft edits before deleting a section so disk content is never stale.
      const flushResult = await documentSession.flush({ saveSource: "autosave" })
      if (flushResult.status === "conflict") {
        showToast("File changed on disk — resolve the conflict before deleting a section.")
        return null
      }
      if (flushResult.status === "error") {
        showToast(`Could not save draft edits before deleting section: ${flushResult.error.message}`)
        return null
      }
      const postFlushHash =
        flushResult.status === "saved" ? flushResult.file.hash : documentSession.getSnapshot().baseHash || undefined
      const result = await rawDeleteSection(nodeId, {
        ...(postFlushHash !== undefined ? { expectedHash: postFlushHash } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      })
      if (result?.changed) {
        const wsPath = workspacePathRef.current
        if (wsPath) {
          documentSession.applyAuthoritativeReplace({ workspacePath: wsPath, filePath: result.file.path }, result.file)
        }
        acceptDiskFile(result.file)
      }
      return result
    },
    [acceptDiskFile, documentSession, rawDeleteSection, showToast]
  )

  const saveCheckpoint = useCallback(
    async (message?: string): Promise<void> => {
      if (!activeFileRef.current) {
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
      await rawCreateCheckpoint(message)
    },
    [documentSession, rawCreateCheckpoint, showToast]
  )

  const restoreRevision = useCallback(
    async (sha: string): Promise<void> => {
      await rawRestoreRevision(sha)
    },
    [rawRestoreRevision]
  )

  const toggleHistory = useCallback((): void => {
    if (!isWorkspaceInitializedRef.current) {
      return
    }
    setRawHistoryOpen(open => !open)
  }, [])

  const togglePinModel = useCallback(
    (model: AgentModelRef): void => {
      const currentPinned = settings.agent.pinnedModels
      const exists = currentPinned.some(item => item.providerID === model.providerID && item.modelID === model.modelID)
      const nextPinned = exists
        ? currentPinned.filter(item => !(item.providerID === model.providerID && item.modelID === model.modelID))
        : [...currentPinned, { providerID: model.providerID, modelID: model.modelID }]
      void updateSettings({ agent: { pinnedModels: nextPinned } })
    },
    [settings.agent.pinnedModels, updateSettings]
  )

  const selectChatModel = useCallback(
    (model: AgentModelRef): void => {
      setSelectedModel(model)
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
        void updateSettings({ agent: { recentModels: nextRecent } })
      }
    },
    [setSelectedModel, settings.agent.recentModels, updateSettings]
  )

  const resetSession = useCallback(async (): Promise<void> => {
    await rawResetSession()
    showToast("Started a fresh chat session")
  }, [rawResetSession, showToast])

  const reviewProposal = useCallback((proposalId: string): void => {
    setSelectedProposalId(proposalId)
    setDiffReviewOpen(true)
  }, [])

  const acceptProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      try {
        // Flush unsaved manual edits through ArticleDocumentSession so external conflicts cannot be bypassed (H2).
        const flushResult = await documentSession.flush({ saveSource: "manual" })
        if (flushResult.status === "conflict") {
          reportProposalError("File changed on disk — resolve the conflict in Draft before accepting this proposal.")
          setSelectedProposalId(proposalId)
          setDiffReviewOpen(true)
          return
        }
        if (flushResult.status === "error") {
          reportProposalError(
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
    [acceptProposalRequest, documentSession, reportProposalError]
  )

  const rejectProposal = useCallback(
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

  const acceptAllProposals = useCallback(async (): Promise<void> => {
    try {
      // Flush unsaved local edits through ArticleDocumentSession first, mirroring single accept (H2).
      const flushResult = await documentSession.flush({ saveSource: "manual" })
      if (flushResult.status === "conflict") {
        reportProposalError("File changed on disk — resolve the conflict in Draft before accepting these proposals.")
        setDiffReviewOpen(true)
        return
      }
      if (flushResult.status === "error") {
        reportProposalError(
          `Could not save unsaved draft edits before applying proposals: ${flushResult.error.message}`
        )
        setDiffReviewOpen(true)
        return
      }
      await acceptAllProposalsRequest()
    } catch {
      setDiffReviewOpen(true)
    }
  }, [acceptAllProposalsRequest, documentSession, reportProposalError])

  const reviseProposal = useCallback(
    (proposal: EditProposal, targetLabel: string): void => {
      if (proposal.kind === "section" && proposal.nodeId) {
        const node = articleRef.current?.sidecar.nodes.find(item => item.id === proposal.nodeId)
        setChatTarget({
          kind: "node",
          nodeId: proposal.nodeId,
          title: node?.title || targetLabel,
        })
      } else if (proposal.kind === "selection") {
        setChatTarget({
          kind: "selection",
          text: proposal.originalText,
          preview: proposal.originalText.trim().replace(/\s+/g, " "),
        })
      } else {
        setChatTarget({ kind: "article" })
      }

      prefillNonceRef.current += 1
      setComposerPrefill({
        text: `Please revise the proposed edit for ${targetLabel} (proposal ${proposal.id}): `,
        nonce: prefillNonceRef.current,
      })
      requestOpenChat()
    },
    [requestOpenChat, setChatTarget]
  )

  const toggleChatTargetNode = useCallback(
    (node: BlueprintNode): void => {
      const isAlreadyTargeted =
        (activeChatTarget.kind === "node" || activeChatTarget.kind === "branch") && activeChatTarget.nodeId === node.id
      if (isAlreadyTargeted) {
        resetChatTarget()
        return
      }
      setChatTarget({ kind: "node", nodeId: node.id, title: node.title || "Untitled section" })
    },
    [activeChatTarget, resetChatTarget, setChatTarget]
  )

  const targetNodeInChat = useCallback(
    (node: BlueprintNode): void => {
      const isAlreadyTargeted =
        (activeChatTarget.kind === "node" || activeChatTarget.kind === "branch") && activeChatTarget.nodeId === node.id
      if (isAlreadyTargeted) {
        resetChatTarget()
        return
      }
      setChatTarget({ kind: "node", nodeId: node.id, title: node.title || "Untitled section" })
      focusChatComposer()
    },
    [activeChatTarget, focusChatComposer, resetChatTarget, setChatTarget]
  )

  const targetSelection = useCallback(
    (selectionText: string): void => {
      const preview = selectionText.trim().replace(/\s+/g, " ")
      setChatTarget({ kind: "selection", text: selectionText, preview })
      focusChatComposer()
    },
    [focusChatComposer, setChatTarget]
  )

  const generateSection = useCallback(
    async (node: BlueprintNode, headingLevel: number): Promise<void> => {
      requestOpenChat()
      const title = node.title.trim() || "Untitled section"
      const nextTarget: ChatTarget = { kind: "node", nodeId: node.id, title }
      const action: ChatUserAction = {
        kind: "generate-section",
        label: "Generate section",
        subject: title,
      }
      try {
        await sendAgentMessage(buildGenerateSectionPrompt(node, headingLevel), { target: nextTarget, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [requestOpenChat, sendAgentMessage]
  )

  const generateBranch = useCallback(
    async (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]): Promise<void> => {
      requestOpenChat()
      const title = rootNode.title.trim() || "Branch"
      const nextTarget: ChatTarget = { kind: "branch", nodeId: rootNode.id, title }
      const count = branchNodes.length
      const action: ChatUserAction = {
        kind: "generate-branch",
        label: "Generate branch",
        subject: `${title} (${count} ${count === 1 ? "section" : "sections"})`,
      }
      try {
        await sendAgentMessage(buildGenerateBranchPrompt(rootNode, branchNodes), { target: nextTarget, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [requestOpenChat, sendAgentMessage]
  )

  const generateAll = useCallback(
    async (targetNodes: BlueprintGenerationNode[]): Promise<void> => {
      requestOpenChat()
      const count = targetNodes.length
      const action: ChatUserAction = {
        kind: "generate-all",
        label: "Generate all",
        subject: `${count} ${count === 1 ? "section" : "sections"}`,
      }
      try {
        await sendAgentMessage(buildGenerateAllPrompt(targetNodes), { target: { kind: "article" }, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [requestOpenChat, sendAgentMessage]
  )

  const smoothTransitions = useCallback(
    async (orderedNodes: BlueprintGenerationNode[]): Promise<void> => {
      requestOpenChat()
      const action: ChatUserAction = {
        kind: "smooth-transitions",
        label: "Smooth transitions",
        subject: "Smooth section transitions",
      }
      try {
        await sendAgentMessage(buildSmoothTransitionsPrompt(orderedNodes), { target: { kind: "article" }, action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [requestOpenChat, sendAgentMessage]
  )

  const runArticleCommand = useCallback(
    async (commandId: BlueprintArticleCommandId): Promise<void> => {
      const command = findChatCommand(commandId, { workspaceInitialized: isWorkspaceInitialized })
      if (!command) {
        return
      }
      requestOpenChat()
      const submission = buildChatCommandSubmission({
        command,
        target: { kind: "article" },
        workspaceInitialized: isWorkspaceInitialized,
      })
      try {
        await sendAgentMessage(submission.prompt, { target: { kind: "article" }, action: submission.action })
      } catch {
        // Error surfaced in ChatPane error banner.
      }
    },
    [isWorkspaceInitialized, requestOpenChat, sendAgentMessage]
  )

  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  // Overlay active file's authoritative proposal list onto workspace-scoped SSE-tracked counts for background tabs.
  const pendingProposalsByPath = useMemo(() => {
    const counts: Record<string, number> = {}
    const scopedTracker =
      proposalTrackerByWorkspace.workspacePath === workspacePath ? proposalTrackerByWorkspace.byPath : {}
    for (const [filePath, statuses] of Object.entries(scopedTracker)) {
      const pendingCount = Object.values(statuses).filter(status => status === "pending").length
      if (pendingCount > 0) {
        counts[filePath] = pendingCount
      }
    }

    if (activeFilePath) {
      const activePendingCount = pendingProposals.length
      if (activePendingCount > 0) {
        counts[activeFilePath] = activePendingCount
      } else {
        delete counts[activeFilePath]
      }
    }
    return counts
  }, [activeFilePath, pendingProposals.length, proposalTrackerByWorkspace, workspacePath])

  const isAgentReady = agentStatus?.state === "ready"
  const isAgentBusy = isBusy || isSending

  const blueprintValue = useMemo<ArticleBlueprintContextValue>(
    () => ({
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
      applyArticle,
      refreshArticle,
      clearError: clearArticleError,
    }),
    [
      applyArticle,
      article,
      articleError,
      clearArticleError,
      deleteSection,
      isLoadingArticle,
      isReconcilingArticle,
      isReorderingDraft,
      isSavingArticle,
      reconcileArticle,
      refreshArticle,
      reorderDraft,
      updateBlueprint,
      updateContextPaths,
    ]
  )

  // Memoized independently of `messages` so 60 Hz `agent:delta` frames never re-render WorkspacePane or BlueprintTree.
  const proposalsValue = useMemo<ArticleProposalsContextValue>(
    () => ({
      proposals,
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
    }),
    [
      acceptAllProposals,
      acceptProposal,
      activeChatTarget,
      clearProposalError,
      diffReviewOpen,
      generateAll,
      generateBranch,
      generateSection,
      isAcceptingAllProposals,
      isAgentBusy,
      isAgentReady,
      pendingProposals,
      pendingProposalsByPath,
      processingProposalId,
      proposalError,
      proposals,
      rejectProposal,
      resetChatTarget,
      reviewProposal,
      reviseProposal,
      runArticleCommand,
      selectedProposalId,
      smoothTransitions,
      targetNodeInChat,
      targetSelection,
      toggleChatTargetNode,
    ]
  )

  const historyValue = useMemo<ArticleHistoryContextValue>(
    () => ({
      historyOpen,
      setHistoryOpen: setRawHistoryOpen,
      toggleHistory,
      entries: historyEntries,
      selectedSha: historySelectedSha,
      against: historyAgainst,
      diff: historyDiff,
      isLoadingList: historyIsLoadingList,
      isLoadingDiff: historyIsLoadingDiff,
      isCreatingCheckpoint: historyIsCreatingCheckpoint,
      isRestoring: historyIsRestoring,
      error: historyError,
      statusMessage: historyStatusMessage,
      selectSha: selectHistorySha,
      setAgainst: setHistoryAgainst,
      refreshHistory,
      saveCheckpoint,
      restoreRevision,
      clearError: clearHistoryError,
      clearStatusMessage: clearHistoryStatusMessage,
    }),
    [
      clearHistoryError,
      clearHistoryStatusMessage,
      historyAgainst,
      historyDiff,
      historyEntries,
      historyError,
      historyIsCreatingCheckpoint,
      historyIsLoadingDiff,
      historyIsLoadingList,
      historyIsRestoring,
      historyOpen,
      historySelectedSha,
      historyStatusMessage,
      refreshHistory,
      restoreRevision,
      saveCheckpoint,
      selectHistorySha,
      setHistoryAgainst,
      toggleHistory,
    ]
  )

  const runtimeValue = useMemo<AgentRuntimeContextValue>(
    () => ({
      agentStatus,
      isLoadingStatus,
      isReconnecting,
      refreshStatus: refreshAgentStatus,
      reconnectAgent,
    }),
    [agentStatus, isLoadingStatus, isReconnecting, reconnectAgent, refreshAgentStatus]
  )

  const streamingChatValue = useMemo<StreamingChatContextValue>(
    () => ({
      messages,
      sessionId,
      sessions,
      isLoadingChat,
      isBusy,
      isSending,
      isCancelling,
      isResetting,
      isSwitchingSession,
      error: agentError,
      selectedModel,
      target: activeChatTarget,
      composerFocusNonce,
      composerPrefill,
      selectChatModel,
      togglePinModel,
      resetTarget: resetChatTarget,
      sendMessage: sendAgentMessage,
      cancelTurn: cancelAgentTurn,
      resetSession,
      selectSession,
      deleteSession,
      clearError: clearAgentError,
    }),
    [
      activeChatTarget,
      agentError,
      cancelAgentTurn,
      clearAgentError,
      composerFocusNonce,
      composerPrefill,
      deleteSession,
      isBusy,
      isCancelling,
      isLoadingChat,
      isResetting,
      isSending,
      isSwitchingSession,
      messages,
      resetChatTarget,
      resetSession,
      selectChatModel,
      selectSession,
      selectedModel,
      sendAgentMessage,
      sessionId,
      sessions,
      togglePinModel,
    ]
  )

  return (
    <ArticleBlueprintContext.Provider value={blueprintValue}>
      <ArticleProposalsContext.Provider value={proposalsValue}>
        <ArticleHistoryContext.Provider value={historyValue}>
          <AgentRuntimeContext.Provider value={runtimeValue}>
            <StreamingChatContext.Provider value={streamingChatValue}>
              <ChatOpenRequestContext.Provider value={chatOpenRequestNonce}>{children}</ChatOpenRequestContext.Provider>
            </StreamingChatContext.Provider>
          </AgentRuntimeContext.Provider>
        </ArticleHistoryContext.Provider>
      </ArticleProposalsContext.Provider>
    </ArticleBlueprintContext.Provider>
  )
}

/**
 * Provides scoped per-article Blueprint, Proposals, History, OpenCode Runtime, and Streaming Chat contexts.
 * Isolates high-frequency `agent:delta` message updates to `useStreamingChat()` consumers only.
 */
export function ArticleSessionProvider({
  blueprintValue,
  proposalsValue,
  historyValue,
  runtimeValue,
  streamingChatValue,
  children,
}: ArticleSessionProviderProps) {
  if (blueprintValue && proposalsValue && historyValue && runtimeValue && streamingChatValue) {
    return (
      <ArticleBlueprintContext.Provider value={blueprintValue}>
        <ArticleProposalsContext.Provider value={proposalsValue}>
          <ArticleHistoryContext.Provider value={historyValue}>
            <AgentRuntimeContext.Provider value={runtimeValue}>
              <StreamingChatContext.Provider value={streamingChatValue}>
                <ChatOpenRequestContext.Provider value={0}>{children}</ChatOpenRequestContext.Provider>
              </StreamingChatContext.Provider>
            </AgentRuntimeContext.Provider>
          </ArticleHistoryContext.Provider>
        </ArticleProposalsContext.Provider>
      </ArticleBlueprintContext.Provider>
    )
  }
  return <LiveArticleSessionProvider>{children}</LiveArticleSessionProvider>
}

/** Returns per-article Blueprint & sidecar metadata and mutation actions. */
export function useArticleBlueprint(): ArticleBlueprintContextValue {
  const ctx = useContext(ArticleBlueprintContext)
  if (!ctx) {
    throw new Error("useArticleBlueprint must be used inside an ArticleSessionProvider")
  }
  return ctx
}

/** Returns pending proposals, diff review state, and AI section/selection targeting actions. */
export function useArticleProposals(): ArticleProposalsContextValue {
  const ctx = useContext(ArticleProposalsContext)
  if (!ctx) {
    throw new Error("useArticleProposals must be used inside an ArticleSessionProvider")
  }
  return ctx
}

/** Returns per-article isolated Git timeline state and checkpoint/restore actions. */
export function useArticleHistory(): ArticleHistoryContextValue {
  const ctx = useContext(ArticleHistoryContext)
  if (!ctx) {
    throw new Error("useArticleHistory must be used inside an ArticleSessionProvider")
  }
  return ctx
}

/** Returns low-frequency OpenCode runtime connection status, discovered providers/models, and reconnect actions. */
export function useAgentRuntime(): AgentRuntimeContextValue {
  const ctx = useContext(AgentRuntimeContext)
  if (!ctx) {
    throw new Error("useAgentRuntime must be used inside an ArticleSessionProvider")
  }
  return ctx
}

/** Returns high-frequency streaming chat messages and composer state. Consume only inside `ChatPane`. */
export function useStreamingChat(): StreamingChatContextValue {
  const ctx = useContext(StreamingChatContext)
  if (!ctx) {
    throw new Error("useStreamingChat must be used inside an ArticleSessionProvider")
  }
  return ctx
}

/** Returns a monotonic counter incremented whenever an article action requests the Chat pane to open. */
export function useChatOpenRequestNonce(): number {
  return useContext(ChatOpenRequestContext)
}
