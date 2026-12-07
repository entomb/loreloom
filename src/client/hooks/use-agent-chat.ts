import type { MutableRefObject } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  AgentChatResponse,
  AgentStatusResponse,
  RejectProposalResponse,
  SseAgentDeltaPayload,
  SseAgentMessagePayload,
  SseAgentStatusPayload,
  SseAgentToolPayload,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
} from "@shared/api-contracts"
import type {
  AgentModelRef,
  ChatMessage,
  ChatMessageStatus,
  ChatSessionSummary,
  ChatTarget,
  ChatUserAction,
  EditProposal,
} from "@shared/domain-types"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi, useSseReconnect } from "@/lib/api-context"
import { fetchUiStateSafe, patchUiStateSafe } from "@/lib/ui-state-persistence"

const LEGACY_SELECTED_MODEL_STORAGE_KEY = "loreloom:selected-agent-model"
const DEFAULT_TARGET: ChatTarget = { kind: "article" }
const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_PROPOSALS: EditProposal[] = []
const EMPTY_SESSIONS: ChatSessionSummary[] = []
const MAX_CLIENT_SESSION_TITLE_CHARS = 64

function formatClientSessionTitle(rawText: string, fallback = "Untitled chat"): string {
  const collapsed = rawText.replace(/\s+/g, " ").trim()
  if (!collapsed) return fallback
  return collapsed.length > MAX_CLIENT_SESSION_TITLE_CHARS
    ? `${collapsed.slice(0, MAX_CLIENT_SESSION_TITLE_CHARS - 1).trimEnd()}…`
    : collapsed
}

function upsertClientSessionSummary(
  existing: readonly ChatSessionSummary[] | undefined,
  incoming: ChatSessionSummary
): ChatSessionSummary[] {
  const list = existing ?? []
  const prev = list.find(item => item.id === incoming.id)
  const merged: ChatSessionSummary = prev
    ? {
        id: incoming.id,
        title:
          prev.title && prev.title !== "Untitled chat" && prev.title !== "Previous chat" ? prev.title : incoming.title,
        createdAt: prev.createdAt,
        updatedAt: incoming.updatedAt,
      }
    : incoming
  return [merged, ...list.filter(item => item.id !== incoming.id)]
}

function buildChatKey(workspacePath: string | null, filePath: string | null): string | null {
  if (!filePath) {
    return null
  }
  return `${workspacePath ?? ""}\0${filePath}`
}

function isTerminalMessageStatus(status: ChatMessageStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "error"
}

function isTerminalAgentStatus(status: SseAgentStatusPayload["status"]): boolean {
  return status === "idle" || status === "cancelled" || status === "error" || status === "reset"
}

function isWindowsClientPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false
  }
  return /win/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`)
}

function getFallbackOpencodeInstallCommand(): string {
  return isWindowsClientPlatform() ? "npm install -g @opencode/cli" : "curl -fsSL https://opencode.ai/install | bash"
}

function buildErrorAgentStatus(reason: string, setupInstructions: string): AgentStatusResponse {
  return {
    state: "error",
    reason,
    setupInstructions,
    setupCommands: [getFallbackOpencodeInstallCommand(), "opencode auth login"],
    binaryPath: null,
    serverUrl: null,
    runtimeVersion: null,
    mcpStatus: "unavailable",
    providers: [],
    models: [],
    defaultModel: null,
    activeTurnPaths: [],
  }
}

function readLegacyStoredModel(): AgentModelRef | null {
  try {
    const raw = window.localStorage.getItem(LEGACY_SELECTED_MODEL_STORAGE_KEY)
    if (!raw) {
      return null
    }
    const parsed = JSON.parse(raw) as Partial<AgentModelRef>
    if (typeof parsed.providerID === "string" && typeof parsed.modelID === "string") {
      return { providerID: parsed.providerID, modelID: parsed.modelID }
    }
    return null
  } catch {
    return null
  }
}

function upsertMessage(messages: readonly ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const index = messages.findIndex(item => item.id === incoming.id)
  if (index === -1) {
    return [...messages, incoming]
  }
  const existing = messages[index]
  // Never regress a terminal message back to streaming on out-of-order SSE frames.
  if (existing && isTerminalMessageStatus(existing.status) && !isTerminalMessageStatus(incoming.status)) {
    return [...messages]
  }
  const next = [...messages]
  next[index] = incoming
  return next
}

function upsertUserMessageBeforeAssistant(
  messages: readonly ChatMessage[],
  userMessage: ChatMessage,
  assistantMessageId: string
): ChatMessage[] {
  const existingIndex = messages.findIndex(item => item.id === userMessage.id)
  if (existingIndex !== -1) {
    const next = [...messages]
    next[existingIndex] = userMessage
    return next
  }
  const assistantIndex = messages.findIndex(item => item.id === assistantMessageId)
  if (assistantIndex === -1) {
    return [...messages, userMessage]
  }
  const next = [...messages]
  next.splice(assistantIndex, 0, userMessage)
  return next
}

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

interface ExecuteStatusFetchParams {
  api: LoreloomTransport
  refresh: boolean
  silent: boolean
  statusAbortRef: MutableRefObject<AbortController | null>
  statusSeqRef: MutableRefObject<number>
  isMountedRef: MutableRefObject<boolean>
  onStatus: (status: AgentStatusResponse) => void
  onSettled: () => void
}

function executeAgentStatusFetch({
  api,
  refresh,
  silent,
  statusAbortRef,
  statusSeqRef,
  isMountedRef,
  onStatus,
  onSettled,
}: ExecuteStatusFetchParams): { controller: AbortController; promise: Promise<void> } {
  statusAbortRef.current?.abort()
  const controller = new AbortController()
  statusAbortRef.current = controller
  const seq = ++statusSeqRef.current
  const promise = (async () => {
    try {
      const status = await api.getAgentStatus({ refresh }, controller.signal)
      if (!isMountedRef.current || controller.signal.aborted || seq !== statusSeqRef.current) {
        return
      }
      onStatus(status)
    } catch (loadError) {
      if (!isMountedRef.current || controller.signal.aborted || seq !== statusSeqRef.current) {
        return
      }
      onStatus(
        buildErrorAgentStatus(
          loadError instanceof Error ? loadError.message : "Unable to query OpenCode status.",
          `Ensure Loreloom server is running and OpenCode v2 is installed (\`${getFallbackOpencodeInstallCommand()}\`).`
        )
      )
    } finally {
      if (isMountedRef.current && seq === statusSeqRef.current && !silent) {
        onSettled()
      }
    }
  })()
  return { controller, promise }
}

interface ExecuteChatFetchParams {
  api: LoreloomTransport
  filePath: string
  targetKey: string
  chatAbortRef: MutableRefObject<AbortController | null>
  chatSeqRef: MutableRefObject<number>
  activeKeyRef: MutableRefObject<string | null>
  isMountedRef: MutableRefObject<boolean>
  onLoaded: (key: string, chat: AgentChatResponse) => void
  onError: (key: string, message: string) => void
}

function executeAgentChatFetch({
  api,
  filePath,
  targetKey,
  chatAbortRef,
  chatSeqRef,
  activeKeyRef,
  isMountedRef,
  onLoaded,
  onError,
}: ExecuteChatFetchParams): { controller: AbortController; promise: Promise<void> } {
  chatAbortRef.current?.abort()
  const controller = new AbortController()
  chatAbortRef.current = controller
  const seq = ++chatSeqRef.current
  const promise = (async () => {
    try {
      const chat = await api.getAgentChat(filePath, controller.signal)
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== chatSeqRef.current ||
        activeKeyRef.current !== targetKey
      ) {
        return
      }
      onLoaded(targetKey, chat)
    } catch (loadError) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== chatSeqRef.current ||
        activeKeyRef.current !== targetKey
      ) {
        return
      }
      onError(targetKey, loadError instanceof Error ? loadError.message : "Failed to load article chat")
    }
  })()
  return { controller, promise }
}

function upsertProposal(proposals: readonly EditProposal[], incoming: EditProposal): EditProposal[] {
  const index = proposals.findIndex(item => item.id === incoming.id)
  if (index === -1) {
    return [...proposals, incoming]
  }
  const next = [...proposals]
  next[index] = incoming
  return next
}

export interface SendChatMessageOptions {
  target?: ChatTarget
  action?: ChatUserAction
  skillIds?: readonly string[]
}

export interface UseAgentChatOptions {
  /** Active workspace path so cross-workspace same-path articles reload cleanly. */
  workspacePath?: string | null
  /** Optional user-configured default model from StudioSettings. */
  defaultModelOverride?: AgentModelRef | null
  /** Lowercased provider IDs disabled in StudioSettings; excluded from selection and automatic fallback. */
  disabledProviders?: readonly string[]
  onProposalAccepted?: (response: AcceptProposalResponse) => void
  onProposalBatchAccepted?: (response: AcceptAllProposalsResponse) => void
  onProposalCreated?: (proposal: EditProposal) => void
}

export interface AgentChatController {
  agentStatus: AgentStatusResponse | null
  isLoadingStatus: boolean
  isReconnecting: boolean
  selectedModel: AgentModelRef | null
  setSelectedModel: (model: AgentModelRef) => void
  messages: ChatMessage[]
  proposals: EditProposal[]
  sessionId: string | null
  sessions: ChatSessionSummary[]
  isLoadingChat: boolean
  isBusy: boolean
  isSending: boolean
  isCancelling: boolean
  isResetting: boolean
  isSwitchingSession: boolean
  processingProposalId: string | null
  isAcceptingAllProposals: boolean
  proposalError: string | null
  error: string | null
  target: ChatTarget
  setTarget: (target: ChatTarget) => void
  resetTarget: () => void
  refreshStatus: () => Promise<void>
  refreshChat: () => Promise<void>
  reconnectAgent: () => Promise<AgentStatusResponse>
  sendMessage: (message: string, options?: SendChatMessageOptions) => Promise<void>
  cancelTurn: () => Promise<void>
  resetSession: () => Promise<void>
  selectSession: (sessionId: string) => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  acceptProposal: (proposalId: string) => Promise<AcceptProposalResponse>
  acceptAllProposals: () => Promise<AcceptAllProposalsResponse>
  rejectProposal: (proposalId: string) => Promise<RejectProposalResponse>
  reportProposalError: (message: string) => void
  clearError: () => void
  clearProposalError: () => void
  handleAgentDelta: (payload: SseAgentDeltaPayload) => void
  handleAgentTool: (payload: SseAgentToolPayload) => void
  handleAgentStatus: (payload: SseAgentStatusPayload) => void
  handleAgentMessage: (payload: SseAgentMessagePayload) => void
  handleProposalCreated: (payload: SseProposalCreatedPayload) => void
  handleProposalUpdated: (payload: SseProposalUpdatedPayload) => void
}

/**
 * Manages OpenCode runtime status, persisted model selection, per-article chat threads,
 * active turn cancellation, pending proposals with accept/reject actions, and live SSE streaming updates.
 */
export function useAgentChat(activeFilePath: string | null, options: UseAgentChatOptions = {}): AgentChatController {
  const api = useLoreloomApi()
  const workspacePath = options.workspacePath ?? null
  const activeKey = buildChatKey(workspacePath, activeFilePath)

  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(null)
  const [isLoadingStatus, setIsLoadingStatus] = useState(true)
  const [isReconnecting, setIsReconnecting] = useState(false)
  const [storedModel, setStoredModel] = useState<AgentModelRef | null>(() => readLegacyStoredModel())
  const hasUserSelectedModelRef = useRef(false)

  const [loadedChat, setLoadedChat] = useState<AgentChatResponse | null>(null)
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [isSending, setIsSending] = useState(false)
  const [isCancelling, setIsCancelling] = useState(false)
  const [isResetting, setIsResetting] = useState(false)
  const [isSwitchingSession, setIsSwitchingSession] = useState(false)
  const [processingProposalId, setProcessingProposalId] = useState<string | null>(null)
  const [isAcceptingAllProposals, setIsAcceptingAllProposals] = useState(false)
  const [proposalErrorState, setProposalErrorState] = useState<{ key: string | null; message: string } | null>(null)
  const [errorState, setErrorState] = useState<{ key: string | null; message: string } | null>(null)
  const [targetState, setTargetState] = useState<{ key: string | null; target: ChatTarget }>({
    key: activeKey,
    target: DEFAULT_TARGET,
  })

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const workspacePathRef = useRef<string | null>(workspacePath)
  const activeKeyRef = useRef<string | null>(activeKey)
  const loadedKeyRef = useRef<string | null>(loadedKey)
  const onProposalAcceptedRef = useRef(options.onProposalAccepted)
  const onProposalBatchAcceptedRef = useRef(options.onProposalBatchAccepted)
  const onProposalCreatedRef = useRef(options.onProposalCreated)
  const statusSeqRef = useRef(0)
  const statusAbortRef = useRef<AbortController | null>(null)
  const chatSeqRef = useRef(0)
  const chatAbortRef = useRef<AbortController | null>(null)
  const sendingLockRef = useRef(false)
  const terminalMessageIdsRef = useRef<Set<string>>(new Set())
  const unscopedTerminalSeqRef = useRef(0)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      statusSeqRef.current += 1
      chatSeqRef.current += 1
      abortControllerRef(statusAbortRef)
      abortControllerRef(chatAbortRef)
    }
  }, [])

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
    workspacePathRef.current = workspacePath
    activeKeyRef.current = activeKey
  }, [activeFilePath, activeKey, workspacePath])

  useEffect(() => {
    loadedKeyRef.current = loadedKey
  }, [loadedKey])

  useEffect(() => {
    onProposalAcceptedRef.current = options.onProposalAccepted
    onProposalBatchAcceptedRef.current = options.onProposalBatchAccepted
    onProposalCreatedRef.current = options.onProposalCreated
  }, [options.onProposalAccepted, options.onProposalBatchAccepted, options.onProposalCreated])

  const handleStatusSettled = useCallback((): void => {
    setIsLoadingStatus(false)
  }, [])

  const handleChatLoaded = useCallback((targetKey: string, chat: AgentChatResponse): void => {
    const terminalIds = new Set<string>()
    for (const msg of chat.messages) {
      if (isTerminalMessageStatus(msg.status)) {
        terminalIds.add(msg.id)
      }
    }
    terminalMessageIdsRef.current = terminalIds
    loadedKeyRef.current = targetKey
    setLoadedChat(chat)
    setLoadedKey(targetKey)
    setErrorState(prev => (prev?.key === targetKey ? null : prev))
    setProposalErrorState(prev => (prev?.key === targetKey ? null : prev))
  }, [])

  const handleChatLoadError = useCallback((targetKey: string, message: string): void => {
    loadedKeyRef.current = targetKey
    setLoadedKey(targetKey)
    setErrorState({ key: targetKey, message })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void fetchUiStateSafe(api, controller.signal).then(uiState => {
      if (!isMountedRef.current || controller.signal.aborted || hasUserSelectedModelRef.current) {
        return
      }
      if (uiState?.selectedAgentModel) {
        setStoredModel(uiState.selectedAgentModel)
      }
    })
    return () => {
      controller.abort()
    }
  }, [api])

  useEffect(() => {
    const { controller } = executeAgentStatusFetch({
      api,
      refresh: false,
      silent: false,
      statusAbortRef,
      statusSeqRef,
      isMountedRef,
      onStatus: setAgentStatus,
      onSettled: handleStatusSettled,
    })
    return () => {
      controller.abort()
    }
  }, [api, handleStatusSettled])

  useEffect(() => {
    terminalMessageIdsRef.current = new Set()
    unscopedTerminalSeqRef.current = 0
    if (!activeFilePath || !activeKey) {
      abortControllerRef(chatAbortRef)
      chatSeqRef.current += 1
      return
    }
    const { controller } = executeAgentChatFetch({
      api,
      filePath: activeFilePath,
      targetKey: activeKey,
      chatAbortRef,
      chatSeqRef,
      activeKeyRef,
      isMountedRef,
      onLoaded: handleChatLoaded,
      onError: handleChatLoadError,
    })
    return () => {
      controller.abort()
    }
  }, [activeFilePath, activeKey, api, handleChatLoadError, handleChatLoaded])

  // Silently re-sync runtime status and active chat after a dropped SSE stream recovers.
  const handleSseReconnect = useCallback((): void => {
    void executeAgentStatusFetch({
      api,
      refresh: false,
      silent: true,
      statusAbortRef,
      statusSeqRef,
      isMountedRef,
      onStatus: setAgentStatus,
      onSettled: handleStatusSettled,
    }).promise
    const currentPath = activeFilePathRef.current
    const currentKey = activeKeyRef.current
    if (currentPath && currentKey) {
      void executeAgentChatFetch({
        api,
        filePath: currentPath,
        targetKey: currentKey,
        chatAbortRef,
        chatSeqRef,
        activeKeyRef,
        isMountedRef,
        onLoaded: handleChatLoaded,
        onError: handleChatLoadError,
      }).promise
    }
  }, [api, handleChatLoadError, handleChatLoaded, handleStatusSettled])

  useSseReconnect(handleSseReconnect)

  const disabledProviderSet = useMemo(
    () => new Set((options.disabledProviders ?? []).map(id => id.trim().toLowerCase()).filter(Boolean)),
    [options.disabledProviders]
  )

  const selectedModel = useMemo((): AgentModelRef | null => {
    const isProviderDisabled = (providerID: string): boolean => disabledProviderSet.has(providerID.trim().toLowerCase())

    const allModels = agentStatus?.models ?? []
    if (allModels.length === 0) {
      if (storedModel && !isProviderDisabled(storedModel.providerID)) {
        return storedModel
      }
      if (options.defaultModelOverride && !isProviderDisabled(options.defaultModelOverride.providerID)) {
        return options.defaultModelOverride
      }
      if (agentStatus?.defaultModel && !isProviderDisabled(agentStatus.defaultModel.providerID)) {
        return agentStatus.defaultModel
      }
      return null
    }

    const enabledModels = allModels.filter(item => !isProviderDisabled(item.providerID))
    if (enabledModels.length === 0) {
      return null
    }

    const isAvailableEnabled = (candidate: AgentModelRef): boolean =>
      enabledModels.some(item => item.providerID === candidate.providerID && item.modelID === candidate.modelID)

    if (storedModel && isAvailableEnabled(storedModel)) {
      return storedModel
    }
    if (options.defaultModelOverride && isAvailableEnabled(options.defaultModelOverride)) {
      return options.defaultModelOverride
    }
    if (agentStatus?.defaultModel && isAvailableEnabled(agentStatus.defaultModel)) {
      return agentStatus.defaultModel
    }

    // Fall back to the best enabled default model when the previously selected provider was disabled.
    const fallback =
      enabledModels.find(item => item.recommended) ??
      enabledModels.find(item => item.free && item.modelID.toLowerCase().includes("flash")) ??
      enabledModels.find(item => item.free) ??
      enabledModels[0]
    return fallback ? { providerID: fallback.providerID, modelID: fallback.modelID } : null
  }, [agentStatus, disabledProviderSet, options.defaultModelOverride, storedModel])

  const setSelectedModel = useCallback(
    (model: AgentModelRef): void => {
      hasUserSelectedModelRef.current = true
      setStoredModel(model)
      void patchUiStateSafe(api, { selectedAgentModel: model })
    },
    [api]
  )

  const target: ChatTarget = activeKey && targetState.key === activeKey ? targetState.target : DEFAULT_TARGET

  const setTarget = useCallback((nextTarget: ChatTarget): void => {
    setTargetState({ key: activeKeyRef.current, target: nextTarget })
  }, [])

  const resetTarget = useCallback((): void => {
    setTargetState({ key: activeKeyRef.current, target: DEFAULT_TARGET })
  }, [])

  const refreshStatus = useCallback(async (): Promise<void> => {
    setIsLoadingStatus(true)
    await executeAgentStatusFetch({
      api,
      refresh: true,
      silent: false,
      statusAbortRef,
      statusSeqRef,
      isMountedRef,
      onStatus: setAgentStatus,
      onSettled: handleStatusSettled,
    }).promise
  }, [api, handleStatusSettled])

  const refreshChat = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    const currentKey = activeKeyRef.current
    if (!currentPath || !currentKey) {
      return
    }
    await executeAgentChatFetch({
      api,
      filePath: currentPath,
      targetKey: currentKey,
      chatAbortRef,
      chatSeqRef,
      activeKeyRef,
      isMountedRef,
      onLoaded: handleChatLoaded,
      onError: handleChatLoadError,
    }).promise
  }, [api, handleChatLoadError, handleChatLoaded])

  const reconnectAgent = useCallback(async (): Promise<AgentStatusResponse> => {
    statusAbortRef.current?.abort()
    const seq = ++statusSeqRef.current
    setIsReconnecting(true)
    try {
      const nextStatus = await api.reconnectAgent()
      if (isMountedRef.current && seq === statusSeqRef.current) {
        setAgentStatus(nextStatus)
      }
      return nextStatus
    } catch (reconnectError) {
      const fallback = buildErrorAgentStatus(
        reconnectError instanceof Error ? reconnectError.message : "Unable to reconnect to OpenCode.",
        `Verify your OpenCode binary/URL override or install OpenCode v2 (\`${getFallbackOpencodeInstallCommand()}\`).`
      )
      if (isMountedRef.current && seq === statusSeqRef.current) {
        setAgentStatus(fallback)
      }
      return fallback
    } finally {
      if (isMountedRef.current) {
        setIsReconnecting(false)
      }
    }
  }, [api])

  const sendMessage = useCallback(
    async (rawText: string, sendOptions: SendChatMessageOptions = {}): Promise<void> => {
      if (sendingLockRef.current) {
        return
      }
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      const trimmed = rawText.trim()
      if (!currentPath || !currentKey || !trimmed) {
        return
      }

      const { target: targetOverride, action, skillIds } = sendOptions
      // `/help` questions are independent of any sticky selection or section target in the pane.
      const effectiveTarget = action?.kind === "help" ? DEFAULT_TARGET : (targetOverride ?? target)
      if (targetOverride && action?.kind !== "help") {
        setTargetState({ key: currentKey, target: targetOverride })
      }

      const normalizedSkillIds = [...new Set((skillIds ?? []).map(id => id.trim()).filter(Boolean))]
      const unscopedTerminalAtSend = unscopedTerminalSeqRef.current

      sendingLockRef.current = true
      setIsSending(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const response = await api.sendAgentMessage({
          path: currentPath,
          message: trimmed,
          ...(selectedModel ? { model: selectedModel } : {}),
          target: effectiveTarget,
          ...(action ? { action } : {}),
          ...(normalizedSkillIds.length > 0 ? { skillIds: normalizedSkillIds } : {}),
        })

        if (isMountedRef.current && activeKeyRef.current === currentKey && activeFilePathRef.current === currentPath) {
          setLoadedChat(previous => {
            const base: AgentChatResponse =
              previous && previous.path === currentPath && loadedKeyRef.current === currentKey
                ? previous
                : {
                    path: currentPath,
                    articleId: null,
                    sessionId: response.sessionId,
                    isBusy: false,
                    activeMessageId: null,
                    messages: [],
                    proposals: [],
                  }

            const existingAssistant = base.messages.find(msg => msg.id === response.assistantMessageId)
            // Monotonic turn guard: never re-wedge isBusy or revert to streaming if SSE already completed this turn.
            const assistantAlreadyTerminal =
              terminalMessageIdsRef.current.has(response.assistantMessageId) ||
              (existingAssistant !== undefined && isTerminalMessageStatus(existingAssistant.status)) ||
              unscopedTerminalSeqRef.current > unscopedTerminalAtSend

            let nextMessages = upsertUserMessageBeforeAssistant(
              base.messages,
              response.userMessage,
              response.assistantMessageId
            )

            if (!assistantAlreadyTerminal && !nextMessages.some(msg => msg.id === response.assistantMessageId)) {
              nextMessages = [
                ...nextMessages,
                {
                  id: response.assistantMessageId,
                  role: "assistant",
                  text: "",
                  createdAt: response.userMessage.createdAt,
                  status: "streaming",
                  model: selectedModel ?? undefined,
                  target: effectiveTarget,
                  tools: [],
                },
              ]
            }

            const nextIsBusy = assistantAlreadyTerminal ? false : response.isBusy
            const nextSessionTitle = formatClientSessionTitle(
              action ? (action.subject ? `${action.label}: ${action.subject}` : action.label) : trimmed
            )
            const nextSessions = upsertClientSessionSummary(base.sessions, {
              id: response.sessionId,
              title: nextSessionTitle,
              createdAt: response.userMessage.createdAt,
              updatedAt: response.userMessage.createdAt,
            })
            return {
              ...base,
              sessionId: response.sessionId,
              sessions: nextSessions,
              isBusy: nextIsBusy,
              activeMessageId: nextIsBusy ? response.assistantMessageId : null,
              messages: nextMessages,
            }
          })
          loadedKeyRef.current = currentKey
          setLoadedKey(currentKey)
        }
      } catch (sendError) {
        const msg = sendError instanceof Error ? sendError.message : "Failed to send message"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message: msg })
        }
        throw new Error(msg, { cause: sendError })
      } finally {
        sendingLockRef.current = false
        if (isMountedRef.current) {
          setIsSending(false)
        }
      }
    },
    [api, selectedModel, target]
  )

  const acceptProposal = useCallback(
    async (proposalId: string): Promise<AcceptProposalResponse> => {
      const requestKey = activeKeyRef.current
      setProcessingProposalId(proposalId)
      setProposalErrorState(prev => (prev?.key === requestKey ? null : prev))
      try {
        const response = await api.acceptProposal(proposalId)
        const isStillActiveDocument =
          isMountedRef.current &&
          requestKey !== null &&
          activeKeyRef.current === requestKey &&
          activeFilePathRef.current === response.proposal.filePath
        if (isStillActiveDocument) {
          setLoadedChat(previous => {
            if (!previous || previous.path !== response.proposal.filePath || loadedKeyRef.current !== requestKey) {
              return previous
            }
            return {
              ...previous,
              proposals: upsertProposal(previous.proposals, response.proposal),
            }
          })
          onProposalAcceptedRef.current?.(response)
        }
        return response
      } catch (acceptError) {
        const msg = acceptError instanceof Error ? acceptError.message : "Failed to accept edit proposal"
        if (isMountedRef.current && requestKey !== null && activeKeyRef.current === requestKey) {
          setProposalErrorState({ key: requestKey, message: msg })
        }
        throw new Error(msg, { cause: acceptError })
      } finally {
        if (isMountedRef.current) {
          setProcessingProposalId(current => (current === proposalId ? null : current))
        }
      }
    },
    [api]
  )

  const acceptAllProposals = useCallback(async (): Promise<AcceptAllProposalsResponse> => {
    const requestKey = activeKeyRef.current
    const currentPath = activeFilePathRef.current
    if (!currentPath || !requestKey) {
      throw new Error("No active article to accept proposals for.")
    }
    setIsAcceptingAllProposals(true)
    setProposalErrorState(prev => (prev?.key === requestKey ? null : prev))
    try {
      const response = await api.acceptAllProposals(currentPath)
      const isStillActiveDocument =
        isMountedRef.current && activeKeyRef.current === requestKey && activeFilePathRef.current === response.path
      if (isStillActiveDocument) {
        setLoadedChat(previous => {
          if (!previous || previous.path !== response.path || loadedKeyRef.current !== requestKey) {
            return previous
          }
          let nextProposals = previous.proposals
          for (const acceptedProposal of response.accepted) {
            nextProposals = upsertProposal(nextProposals, acceptedProposal)
          }
          return { ...previous, proposals: nextProposals }
        })
        if (response.accepted.length > 0) {
          if (onProposalBatchAcceptedRef.current) {
            onProposalBatchAcceptedRef.current(response)
          } else if (onProposalAcceptedRef.current) {
            const first = response.accepted[0]
            if (first) {
              onProposalAcceptedRef.current({
                proposal: first,
                file: response.file,
                article: response.article,
                historyEntry: response.historyEntry,
                ...(response.historyWarning ? { historyWarning: response.historyWarning } : {}),
              })
            }
          }
        }
        if (response.failed.length > 0) {
          const acceptedCount = response.accepted.length
          const failedCount = response.failed.length
          setProposalErrorState({
            key: requestKey,
            message: `Accepted ${acceptedCount} ${acceptedCount === 1 ? "edit" : "edits"}. ${failedCount} could not be applied and remains pending.`,
          })
        }
      }
      return response
    } catch (acceptAllError) {
      const msg = acceptAllError instanceof Error ? acceptAllError.message : "Failed to accept edit proposals"
      if (isMountedRef.current && activeKeyRef.current === requestKey) {
        setProposalErrorState({ key: requestKey, message: msg })
      }
      throw new Error(msg, { cause: acceptAllError })
    } finally {
      if (isMountedRef.current) {
        setIsAcceptingAllProposals(false)
      }
    }
  }, [api])

  const rejectProposal = useCallback(
    async (proposalId: string): Promise<RejectProposalResponse> => {
      const requestKey = activeKeyRef.current
      setProcessingProposalId(proposalId)
      setProposalErrorState(prev => (prev?.key === requestKey ? null : prev))
      try {
        const response = await api.rejectProposal(proposalId)
        const isStillActiveDocument =
          isMountedRef.current &&
          requestKey !== null &&
          activeKeyRef.current === requestKey &&
          activeFilePathRef.current === response.proposal.filePath
        if (isStillActiveDocument) {
          setLoadedChat(previous => {
            if (!previous || previous.path !== response.proposal.filePath || loadedKeyRef.current !== requestKey) {
              return previous
            }
            return {
              ...previous,
              proposals: upsertProposal(previous.proposals, response.proposal),
            }
          })
        }
        return response
      } catch (rejectError) {
        const msg = rejectError instanceof Error ? rejectError.message : "Failed to reject edit proposal"
        if (isMountedRef.current && requestKey !== null && activeKeyRef.current === requestKey) {
          setProposalErrorState({ key: requestKey, message: msg })
        }
        throw new Error(msg, { cause: rejectError })
      } finally {
        if (isMountedRef.current) {
          setProcessingProposalId(current => (current === proposalId ? null : current))
        }
      }
    },
    [api]
  )

  const cancelTurn = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    const currentKey = activeKeyRef.current
    if (!currentPath || !currentKey) {
      return
    }
    setIsCancelling(true)
    try {
      await api.cancelAgentTurn(currentPath)
    } catch (cancelError) {
      if (isMountedRef.current && activeKeyRef.current === currentKey) {
        setErrorState({
          key: currentKey,
          message: cancelError instanceof Error ? cancelError.message : "Failed to cancel turn",
        })
      }
    } finally {
      if (isMountedRef.current) {
        setIsCancelling(false)
      }
    }
  }, [api])

  const resetSession = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    const currentKey = activeKeyRef.current
    if (!currentPath || !currentKey) {
      return
    }
    setIsResetting(true)
    setErrorState(prev => (prev?.key === currentKey ? null : prev))
    try {
      await api.resetAgentChat(currentPath)
      if (isMountedRef.current && activeKeyRef.current === currentKey) {
        terminalMessageIdsRef.current = new Set()
        unscopedTerminalSeqRef.current += 1
        setLoadedChat(previous => {
          if (!previous || previous.path !== currentPath || loadedKeyRef.current !== currentKey) {
            return previous
          }
          let nextSessions = previous.sessions ?? []
          if (previous.sessionId && !nextSessions.some(item => item.id === previous.sessionId)) {
            const firstUser = previous.messages.find(msg => msg.role === "user")
            const fallbackTitle = firstUser
              ? formatClientSessionTitle(
                  firstUser.action
                    ? firstUser.action.subject
                      ? `${firstUser.action.label}: ${firstUser.action.subject}`
                      : firstUser.action.label
                    : firstUser.text,
                  "Previous chat"
                )
              : "Previous chat"
            const ts = previous.messages.at(-1)?.createdAt ?? new Date().toISOString()
            nextSessions = upsertClientSessionSummary(nextSessions, {
              id: previous.sessionId,
              title: fallbackTitle,
              createdAt: previous.messages[0]?.createdAt ?? ts,
              updatedAt: ts,
            })
          }
          return {
            ...previous,
            sessionId: null,
            sessions: nextSessions,
            isBusy: false,
            activeMessageId: null,
            messages: [],
          }
        })
      }
    } catch (resetError) {
      const msg = resetError instanceof Error ? resetError.message : "Failed to reset chat session"
      if (isMountedRef.current && activeKeyRef.current === currentKey) {
        setErrorState({ key: currentKey, message: msg })
      }
      throw new Error(msg, { cause: resetError })
    } finally {
      if (isMountedRef.current) {
        setIsResetting(false)
      }
    }
  }, [api])

  const selectSession = useCallback(
    async (targetSessionId: string): Promise<void> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey || !targetSessionId.trim()) {
        return
      }
      setIsSwitchingSession(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const chat = await api.selectAgentSession(currentPath, targetSessionId)
        if (isMountedRef.current && activeKeyRef.current === currentKey && activeFilePathRef.current === currentPath) {
          terminalMessageIdsRef.current = new Set()
          unscopedTerminalSeqRef.current += 1
          loadedKeyRef.current = currentKey
          setLoadedKey(currentKey)
          setLoadedChat(chat)
        }
      } catch (switchError) {
        const msg = switchError instanceof Error ? switchError.message : "Failed to switch chat session"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message: msg })
        }
        throw new Error(msg, { cause: switchError })
      } finally {
        if (isMountedRef.current) {
          setIsSwitchingSession(false)
        }
      }
    },
    [api]
  )

  const deleteSession = useCallback(
    async (targetSessionId: string): Promise<void> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey || !targetSessionId.trim()) {
        return
      }
      setIsSwitchingSession(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const result = await api.deleteAgentSession(currentPath, targetSessionId)
        if (isMountedRef.current && activeKeyRef.current === currentKey && activeFilePathRef.current === currentPath) {
          setLoadedChat(previous => {
            if (!previous || previous.path !== currentPath || loadedKeyRef.current !== currentKey) {
              return previous
            }
            const deletedActive = previous.sessionId === targetSessionId
            if (deletedActive) {
              terminalMessageIdsRef.current = new Set()
              unscopedTerminalSeqRef.current += 1
            }
            return {
              ...previous,
              sessionId: result.activeSessionId,
              sessions: result.sessions,
              ...(deletedActive ? { isBusy: false, activeMessageId: null, messages: [] } : {}),
            }
          })
        }
      } catch (deleteError) {
        const msg = deleteError instanceof Error ? deleteError.message : "Failed to delete chat session"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message: msg })
        }
        throw new Error(msg, { cause: deleteError })
      } finally {
        if (isMountedRef.current) {
          setIsSwitchingSession(false)
        }
      }
    },
    [api]
  )

  const clearError = useCallback((): void => {
    setErrorState(null)
  }, [])

  const reportProposalError = useCallback((message: string): void => {
    setProposalErrorState({ key: activeKeyRef.current, message })
  }, [])

  const clearProposalError = useCallback((): void => {
    setProposalErrorState(null)
  }, [])

  const handleAgentDelta = useCallback((payload: SseAgentDeltaPayload): void => {
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.path) {
      return
    }
    if (terminalMessageIdsRef.current.has(payload.messageId)) {
      return
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.path || loadedKeyRef.current !== currentKey) {
        return previous
      }
      const existingIndex = previous.messages.findIndex(item => item.id === payload.messageId)
      if (existingIndex !== -1) {
        const existing = previous.messages[existingIndex]
        if (existing && isTerminalMessageStatus(existing.status)) {
          return previous
        }
      }
      const nextMessages = [...previous.messages]
      if (existingIndex === -1) {
        nextMessages.push({
          id: payload.messageId,
          role: "assistant",
          text: payload.text,
          createdAt: payload.timestamp,
          status: "streaming",
          tools: [],
        })
      } else {
        const current = nextMessages[existingIndex]
        if (current) {
          nextMessages[existingIndex] = {
            ...current,
            text: payload.text,
            status: "streaming",
          }
        }
      }
      return {
        ...previous,
        sessionId: payload.sessionId,
        isBusy: true,
        activeMessageId: payload.messageId,
        messages: nextMessages,
      }
    })
  }, [])

  const handleAgentTool = useCallback((payload: SseAgentToolPayload): void => {
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.path) {
      return
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.path || loadedKeyRef.current !== currentKey) {
        return previous
      }
      const existingIndex = previous.messages.findIndex(item => item.id === payload.messageId)
      const nextMessages = [...previous.messages]
      if (existingIndex === -1) {
        nextMessages.push({
          id: payload.messageId,
          role: "assistant",
          text: "",
          createdAt: payload.timestamp,
          status: terminalMessageIdsRef.current.has(payload.messageId) ? "completed" : "streaming",
          tools: [payload.tool],
        })
      } else {
        const current = nextMessages[existingIndex]
        if (current) {
          const toolIndex = current.tools.findIndex(tool => tool.callId === payload.tool.callId)
          const nextTools = [...current.tools]
          if (toolIndex === -1) {
            nextTools.push(payload.tool)
          } else {
            nextTools[toolIndex] = payload.tool
          }
          nextMessages[existingIndex] = {
            ...current,
            tools: nextTools,
          }
        }
      }
      return {
        ...previous,
        sessionId: payload.sessionId,
        messages: nextMessages,
      }
    })
  }, [])

  const handleAgentStatus = useCallback((payload: SseAgentStatusPayload): void => {
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.path) {
      return
    }
    if (payload.status === "reset") {
      terminalMessageIdsRef.current = new Set()
      unscopedTerminalSeqRef.current += 1
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      setLoadedChat(previous => {
        if (!previous || previous.path !== payload.path || loadedKeyRef.current !== currentKey) {
          return previous
        }
        return {
          ...previous,
          sessionId: null,
          isBusy: false,
          activeMessageId: null,
          messages: [],
        }
      })
      return
    }
    if (isTerminalAgentStatus(payload.status)) {
      if (payload.messageId) {
        terminalMessageIdsRef.current.add(payload.messageId)
      } else {
        unscopedTerminalSeqRef.current += 1
      }
    } else if (payload.isBusy && payload.messageId && terminalMessageIdsRef.current.has(payload.messageId)) {
      // Ignore late "busy" status for a message that already reached a terminal state.
      return
    }
    if (payload.status === "error" && payload.error) {
      setErrorState({ key: currentKey, message: payload.error })
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.path || loadedKeyRef.current !== currentKey) {
        return previous
      }
      return {
        ...previous,
        sessionId: payload.sessionId ?? previous.sessionId,
        isBusy: payload.isBusy,
        activeMessageId: payload.isBusy ? payload.messageId : null,
      }
    })
  }, [])

  const handleAgentMessage = useCallback((payload: SseAgentMessagePayload): void => {
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.path) {
      return
    }
    if (isTerminalMessageStatus(payload.message.status)) {
      terminalMessageIdsRef.current.add(payload.message.id)
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.path || loadedKeyRef.current !== currentKey) {
        return previous
      }
      return {
        ...previous,
        sessionId: payload.sessionId,
        messages: upsertMessage(previous.messages, payload.message),
      }
    })
  }, [])

  const handleProposalCreated = useCallback((payload: SseProposalCreatedPayload): void => {
    if (payload.workspacePath && workspacePathRef.current && payload.workspacePath !== workspacePathRef.current) {
      return
    }
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.filePath) {
      return
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.filePath || loadedKeyRef.current !== currentKey) {
        return previous
      }
      return {
        ...previous,
        proposals: upsertProposal(previous.proposals, payload.proposal),
      }
    })
    onProposalCreatedRef.current?.(payload.proposal)
  }, [])

  const handleProposalUpdated = useCallback((payload: SseProposalUpdatedPayload): void => {
    if (payload.workspacePath && workspacePathRef.current && payload.workspacePath !== workspacePathRef.current) {
      return
    }
    const currentKey = activeKeyRef.current
    if (!currentKey || activeFilePathRef.current !== payload.filePath) {
      return
    }
    setLoadedChat(previous => {
      if (!previous || previous.path !== payload.filePath || loadedKeyRef.current !== currentKey) {
        return previous
      }
      return {
        ...previous,
        proposals: upsertProposal(previous.proposals, payload.proposal),
      }
    })
  }, [])

  const activeChat = activeKey && loadedKey === activeKey && loadedChat?.path === activeFilePath ? loadedChat : null
  const isLoadingChat = Boolean(activeKey && loadedKey !== activeKey)
  const visibleError = activeKey && errorState?.key === activeKey ? errorState.message : null
  const visibleProposalError = activeKey && proposalErrorState?.key === activeKey ? proposalErrorState.message : null

  return {
    agentStatus,
    isLoadingStatus,
    isReconnecting,
    selectedModel,
    setSelectedModel,
    messages: activeChat?.messages ?? EMPTY_MESSAGES,
    proposals: activeChat?.proposals ?? EMPTY_PROPOSALS,
    sessionId: activeChat?.sessionId ?? null,
    sessions: activeChat?.sessions ?? EMPTY_SESSIONS,
    isLoadingChat,
    isBusy: activeChat?.isBusy ?? false,
    isSending,
    isCancelling,
    isResetting,
    isSwitchingSession,
    processingProposalId,
    isAcceptingAllProposals,
    proposalError: visibleProposalError,
    error: visibleError,
    target,
    setTarget,
    resetTarget,
    refreshStatus,
    refreshChat,
    reconnectAgent,
    sendMessage,
    cancelTurn,
    resetSession,
    selectSession,
    deleteSession,
    acceptProposal,
    acceptAllProposals,
    rejectProposal,
    reportProposalError,
    clearError,
    clearProposalError,
    handleAgentDelta,
    handleAgentTool,
    handleAgentStatus,
    handleAgentMessage,
    handleProposalCreated,
    handleProposalUpdated,
  }
}
