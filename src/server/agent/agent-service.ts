import crypto from "node:crypto"
import type {
  AgentChatResponse,
  AgentStatusResponse,
  CancelChatResponse,
  DeleteChatSessionResponse,
  ResetChatResponse,
  SendChatRequest,
  SendChatResponse,
} from "../../shared/api-contracts.js"
import type {
  AgentModelOption,
  AgentModelRef,
  AgentSettings,
  ArticleSidecar,
  ChatMessage,
  ChatSessionSummary,
  ChatTarget,
} from "../../shared/domain-types.js"
import {
  buildAgentTurnPrompts,
  normalizeChatUserAction,
  normalizeTurnSkillIds,
  USER_MESSAGE_MARKER,
} from "./agent-prompt-builder.js"
import { AgentRuntimeHost } from "./agent-runtime-host.js"
import type { AgentRuntimeEvent, AgentRuntimeFactory, AgentRuntimeProvider, McpEndpointInfo } from "./agent-runtime.js"
import { cloneChatMessage, formatAgentErrorMessage, isAgentNotFoundError } from "./agent-runtime.js"
import type { ArticleStore } from "../articles/article-store.js"
import { AppError } from "../lib/app-error.js"
import type { Logger } from "../lib/logger.js"
import { ModelCatalogService, resolveTurnModel } from "./model-catalog-service.js"
import { OpencodeSupervisor } from "./providers/opencode/opencode-supervisor.js"
import type { ProposalStore } from "../articles/proposal-store.js"
import type { SettingsService } from "../studio/settings-service.js"
import type { SkillsService } from "../studio/skills-service.js"
import type { SseHub } from "../http/sse-hub.js"
import type { WorkspaceLifecycleEvent, WorkspaceService } from "../workspace/workspace-service.js"

const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 120_000
const MAX_TRACKED_MESSAGE_ROLES = 2_000
const MAX_CHAT_SESSIONS_PER_ARTICLE = 20
const MAX_SESSION_TITLE_CHARS = 64
const FALLBACK_SESSION_TITLE = "Untitled chat"

function formatSessionTitle(rawText: string, fallback = FALLBACK_SESSION_TITLE): string {
  const collapsed = rawText.replace(/\s+/g, " ").trim()
  if (!collapsed) return fallback
  return collapsed.length > MAX_SESSION_TITLE_CHARS
    ? `${collapsed.slice(0, MAX_SESSION_TITLE_CHARS - 1).trimEnd()}…`
    : collapsed
}

function deriveSessionTitleFromMessages(messages: readonly ChatMessage[], fallback = FALLBACK_SESSION_TITLE): string {
  const firstUser = messages.find(msg => msg.role === "user")
  if (!firstUser) return fallback
  if (firstUser.action) {
    const actionLabel = firstUser.action.subject
      ? `${firstUser.action.label}: ${firstUser.action.subject}`
      : firstUser.action.label
    return formatSessionTitle(actionLabel, fallback)
  }
  return formatSessionTitle(firstUser.text, fallback)
}

function mergeSessionSummaries(
  existing: readonly ChatSessionSummary[],
  incoming?: ChatSessionSummary
): ChatSessionSummary[] {
  const byId = new Map<string, ChatSessionSummary>()
  for (const item of existing) {
    byId.set(item.id, { ...item })
  }
  if (incoming) {
    const prev = byId.get(incoming.id)
    const shouldKeepPrevTitle =
      prev !== undefined &&
      prev.title.trim().length > 0 &&
      prev.title !== FALLBACK_SESSION_TITLE &&
      prev.title !== "Previous chat"
    byId.set(incoming.id, {
      id: incoming.id,
      title: shouldKeepPrevTitle ? prev.title : incoming.title,
      createdAt: prev ? prev.createdAt : incoming.createdAt,
      updatedAt: incoming.updatedAt,
    })
  }
  return [...byId.values()]
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_CHAT_SESSIONS_PER_ARTICLE)
}

export interface AgentServiceOptions {
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  proposalStore: ProposalStore
  settingsService?: SettingsService
  skillsService?: SkillsService
  modelCatalogService?: ModelCatalogService
  provider?: AgentRuntimeProvider
  supervisor?: OpencodeSupervisor
  logger?: Logger
  sseHub: SseHub
  getMcpEndpoint: () => McpEndpointInfo | null
  runtimeFactory?: AgentRuntimeFactory
  binaryResolver?: () => Promise<string | null>
  opencodeUrl?: string | null
  turnInactivityTimeoutMs?: number
  eventStreamReconnectDelaysMs?: readonly number[]
}

interface ActiveTurnState {
  articlePath: string
  sessionId: string
  assistantMessageId: string
  textParts: Map<string, string>
  cancelled: boolean
  inactivityTimer: NodeJS.Timeout | null
}

interface ArticleThreadState {
  sessionId: string | null
  hydratedFromSessionId: string | null
  messages: ChatMessage[]
}

const generateLocalId = (prefix: string): string => `${prefix}_${crypto.randomBytes(6).toString("hex")}`

function remapMapKeys<V>(
  map: Map<string, V>,
  remap: (path: string) => string | null,
  onRemap?: (value: V, nextPath: string) => void
): void {
  const moved: Array<[string, string, V]> = []
  for (const [key, value] of map.entries()) {
    const nextPath = remap(key)
    if (nextPath !== null) moved.push([key, nextPath, value])
  }
  for (const [oldKey] of moved) map.delete(oldKey)
  for (const [, nextKey, value] of moved) {
    onRemap?.(value, nextKey)
    map.set(nextKey, value)
  }
}

/**
 * Coordinates per-article chat threads, persistent OpenCode sessions, one-active-turn guards,
 * turn watchdogs, workspace lifecycle reactions, and SSE event reduction on top of `AgentRuntimeHost`.
 */
export class AgentService {
  private readonly workspaceService: WorkspaceService
  private readonly articleStore: ArticleStore
  private readonly proposalStore: ProposalStore
  private readonly settingsService: SettingsService | null
  private readonly skillsService: SkillsService | null
  private readonly sseHub: SseHub
  private readonly runtimeHost: AgentRuntimeHost
  private readonly turnInactivityTimeoutMs: number

  private unsubscribeWorkspace: (() => void) | null = null
  private activeWorkspacePath: string | null = null
  private readonly threads = new Map<string, ArticleThreadState>()
  private readonly sessionHistoryByPath = new Map<string, ChatSessionSummary[]>()
  private readonly archivedMessagesBySessionId = new Map<string, ChatMessage[]>()
  private readonly activeTurns = new Map<string, ActiveTurnState>()
  private readonly pendingTurnPaths = new Set<string>()
  private readonly sessionToArticlePath = new Map<string, string>()
  private readonly messageRoles = new Map<string, { role: "user" | "assistant"; sessionId: string }>()
  private disposed = false

  constructor(options: AgentServiceOptions) {
    this.workspaceService = options.workspaceService
    this.articleStore = options.articleStore
    this.proposalStore = options.proposalStore
    this.settingsService = options.settingsService ?? null
    this.skillsService = options.skillsService ?? null
    this.sseHub = options.sseHub
    this.turnInactivityTimeoutMs = options.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS

    const provider =
      options.provider ??
      options.supervisor ??
      new OpencodeSupervisor(options.binaryResolver ? { binaryResolver: options.binaryResolver } : undefined)
    this.runtimeHost = new AgentRuntimeHost({
      provider,
      modelCatalogService: options.modelCatalogService ?? new ModelCatalogService(),
      runtimeFactory: options.runtimeFactory,
      explicitUrl: options.opencodeUrl !== undefined ? options.opencodeUrl : (process.env.OPENCODE_URL?.trim() ?? null),
      eventStreamReconnectDelaysMs: options.eventStreamReconnectDelaysMs,
      logger: options.logger,
      getMcpEndpoint: options.getMcpEndpoint,
      getWorkspacePath: () => this.workspaceService.getCurrentWorkspace()?.path ?? null,
      readAgentSettings: () => this.readAgentSettings(),
      onEvent: event => this.handleRuntimeEvent(event),
      onStreamDrop: reason => this.finalizeAllActiveTurns("error", reason),
      onRuntimeExited: detail => {
        this.messageRoles.clear()
        this.finalizeAllActiveTurns("error", detail.reason)
      },
    })

    this.activeWorkspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null
    this.unsubscribeWorkspace = this.workspaceService.subscribe(event => this.handleWorkspaceEvent(event))
  }

  /** Returns current runtime status, available providers/models, recommended default, and active turns. */
  async getStatus(options: { refreshModels?: boolean } = {}): Promise<AgentStatusResponse> {
    this.syncWorkspaceScope()
    return this.runtimeHost.getStatus([...this.activeTurns.keys()], options)
  }

  /** Tears down any active runtime handle and restarts using the latest settings overrides. */
  async reconnect(): Promise<AgentStatusResponse> {
    return this.runtimeHost.reconnect(
      () => {
        for (const turn of this.activeTurns.values()) {
          turn.cancelled = true
          this.finalizeTurn(turn, "cancelled")
        }
        this.pendingTurnPaths.clear()
        this.messageRoles.clear()
      },
      () => [...this.activeTurns.keys()]
    )
  }

  /** Lists available provider/model options with cheap/free flash preference marked. */
  async listModels(): Promise<{ models: AgentModelOption[]; defaultModel: AgentModelRef | null }> {
    const status = await this.getStatus()
    return { models: status.models, defaultModel: status.defaultModel }
  }

  /** Returns per-article chat history, persistent session ID, active turn status, and proposals. */
  async getChatState(articlePath: string): Promise<AgentChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath
    const sessionId = article.sidecar.opencodeSessionId
    const thread = this.getOrCreateThread(posixPath, sessionId)

    if (sessionId) this.sessionToArticlePath.set(sessionId, posixPath)

    // Hydrate historical session messages once when reopening an article with a persisted session.
    if (sessionId && thread.hydratedFromSessionId !== sessionId && thread.messages.length === 0) {
      await this.runtimeHost.ensureStarted()
      if (this.runtimeHost.getRuntime()) await this.hydrateThreadFromSession(posixPath, sessionId, thread)
    }

    const proposals = await this.proposalStore.listProposals(article.sidecar.articleId || posixPath)
    const activeTurn = this.activeTurns.get(posixPath) ?? null
    const effectiveSessionId = thread.sessionId ?? sessionId
    const sessions = this.resolveSessionsForArticle(posixPath, article.sidecar, effectiveSessionId, thread.messages)
    return {
      path: posixPath,
      articleId: article.sidecar.articleId || null,
      sessionId: effectiveSessionId,
      sessions,
      isBusy: activeTurn !== null,
      activeMessageId: activeTurn?.assistantMessageId ?? null,
      messages: thread.messages.map(cloneChatMessage),
      proposals,
    }
  }

  /**
   * Sends a user message for an article, enforcing one active turn per article, persisting
   * `opencodeSessionId` lazily, assembling context/blueprint prompts, and streaming over `SseHub`.
   */
  async sendMessage(request: SendChatRequest): Promise<SendChatResponse> {
    this.syncWorkspaceScope()
    const messageText = typeof request.message === "string" ? request.message.trim() : ""
    if (!messageText) throw new AppError("Chat message cannot be empty.", 400)

    const workspaceAtStart = this.activeWorkspacePath
    const article = await this.articleStore.getSidecar(request.path)
    const posixPath = article.sidecar.filePath

    // Synchronously reserve the per-article turn slot before further awaits to prevent concurrent-send races.
    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new AppError("An agent turn is already active for this article. Cancel or wait for it to finish.", 409)
    }
    this.pendingTurnPaths.add(posixPath)

    try {
      await this.runtimeHost.ensureStarted()
      const runtime = this.runtimeHost.getRuntime()
      if (!runtime) {
        throw new AppError(
          this.runtimeHost.getStatusReason() ??
            "OpenCode runtime is unavailable. Install and authenticate OpenCode to start chatting.",
          503
        )
      }

      const agentSettings = await this.readAgentSettings()
      this.assertWorkspaceStable(workspaceAtStart)

      const target: ChatTarget = request.target ?? { kind: "article" }
      const workspaceInitialized = this.workspaceService.isInitialized()
      if (!workspaceInitialized && (target.kind === "node" || target.kind === "branch")) {
        this.workspaceService.requireInitialized("Blueprint section targeting")
      }
      const action = normalizeChatUserAction(request.action)
      const modelPool = this.runtimeHost.getModelPool()
      const selectedModel = resolveTurnModel({
        requestedModel: request.model,
        configuredDefault: agentSettings?.defaultModel ?? null,
        models: modelPool.models,
        providerDefaults: modelPool.providerDefaults,
        fallbackDefault: modelPool.defaultModel,
        disabledProviders: agentSettings?.disabledProviders ?? [],
      })
      const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null

      // Reuse an in-memory session in plain-folder mode, or rotate persisted sessions not created by this runtime.
      const existingThreadSessionId = this.threads.get(posixPath)?.sessionId ?? null
      let sessionId = article.sidecar.opencodeSessionId ?? existingThreadSessionId
      const requiresHardenedRotation =
        sessionId !== null && Boolean(runtime.isOwnedSession && !runtime.isOwnedSession(sessionId))
      if (!sessionId || requiresHardenedRotation) {
        sessionId = await this.createAndPersistSession(posixPath, workspacePath)
      } else if (workspaceInitialized && article.sidecar.opencodeSessionId === null) {
        // Persist a previously in-memory plain-folder session once the workspace is initialized.
        await this.articleStore.setOpencodeSessionId(posixPath, sessionId)
      }

      const turnSkillIds = normalizeTurnSkillIds(request.skillIds)
      const activeSkills = this.skillsService
        ? await this.skillsService.getActiveSkills(turnSkillIds).catch(() => [])
        : []
      this.assertWorkspaceStable(workspaceAtStart)

      const thread = this.getOrCreateThread(posixPath, sessionId)
      thread.sessionId = sessionId
      thread.hydratedFromSessionId = sessionId
      this.sessionToArticlePath.set(sessionId, posixPath)

      const now = new Date().toISOString()
      const sessionTitle = formatSessionTitle(
        action ? (action.subject ? `${action.label}: ${action.subject}` : action.label) : messageText
      )
      const nextSessions = mergeSessionSummaries(
        this.resolveSessionsForArticle(posixPath, article.sidecar, sessionId, thread.messages),
        { id: sessionId, title: sessionTitle, createdAt: now, updatedAt: now }
      )
      this.sessionHistoryByPath.set(posixPath, nextSessions)
      if (workspaceInitialized) {
        await this.articleStore.setOpencodeSessionId(posixPath, sessionId, nextSessions)
      }
      const assistantMessageId = generateLocalId("msg_a")
      const userMessage: ChatMessage = {
        id: generateLocalId("msg_u"),
        role: "user",
        text: messageText,
        createdAt: now,
        completedAt: now,
        status: "completed",
        model: selectedModel,
        target,
        ...(action ? { action } : {}),
        tools: [],
      }
      const assistantMessage: ChatMessage = {
        id: assistantMessageId,
        role: "assistant",
        text: "",
        createdAt: now,
        status: "streaming",
        model: selectedModel,
        target,
        tools: [],
      }
      thread.messages.push(userMessage, assistantMessage)

      const turn: ActiveTurnState = {
        articlePath: posixPath,
        sessionId,
        assistantMessageId,
        textParts: new Map(),
        cancelled: false,
        inactivityTimer: null,
      }
      this.activeTurns.set(posixPath, turn)
      this.armTurnWatchdog(turn)

      this.broadcastMessage({ path: posixPath, sessionId, message: userMessage, timestamp: now })
      this.broadcastMessage({ path: posixPath, sessionId, message: assistantMessage, timestamp: now })
      this.sseHub.broadcast("agent:status", {
        path: posixPath,
        sessionId,
        isBusy: true,
        messageId: assistantMessageId,
        status: "busy",
        timestamp: now,
      })

      const { system, prompt } = buildAgentTurnPrompts({
        workspacePath,
        workspaceInitialized,
        article,
        target,
        userMessage: messageText,
        action,
        customSystemInstructions: agentSettings?.customSystemInstructions,
        activeSkills: activeSkills.map(({ skill, body }) => ({ ...skill, body })),
      })

      void this.dispatchTurnPrompt(turn, { workspacePath, system, prompt, model: selectedModel })
      return {
        path: posixPath,
        sessionId,
        userMessage: cloneChatMessage(userMessage),
        assistantMessageId,
        isBusy: true,
      }
    } finally {
      this.pendingTurnPaths.delete(posixPath)
    }
  }

  /** Cancels an active turn for the given article via `runtime.abortSession(...)`. */
  async cancelTurn(articlePath: string): Promise<CancelChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath
    const turn = this.activeTurns.get(posixPath)
    if (!turn) return { path: posixPath, cancelled: false }

    turn.cancelled = true
    const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? undefined
    const runtime = this.runtimeHost.getRuntime()
    if (runtime) {
      await runtime.abortSession(turn.sessionId, workspacePath).catch(error => {
        console.warn("OpenCode session abort failed:", error)
      })
    }

    this.finalizeTurn(turn, "cancelled")
    return { path: posixPath, cancelled: true }
  }

  /** Resets an article's chat session, rejecting with 409 while a turn is active. */
  async resetSession(articlePath: string): Promise<ResetChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath

    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new AppError(
        "Cannot reset chat session while an agent turn is active. Cancel or wait for it to finish.",
        409
      )
    }

    const existingThread = this.threads.get(posixPath)
    const previousSessionId = article.sidecar.opencodeSessionId ?? existingThread?.sessionId ?? null
    if (previousSessionId) {
      if (existingThread && existingThread.messages.length > 0) {
        this.archivedMessagesBySessionId.set(previousSessionId, existingThread.messages.map(cloneChatMessage))
      }
      const existingSessions = this.resolveSessionsForArticle(
        posixPath,
        article.sidecar,
        previousSessionId,
        existingThread?.messages ?? []
      )
      this.sessionHistoryByPath.set(posixPath, existingSessions)
      if (this.workspaceService.isInitialized() && (article.persisted || article.sidecar.opencodeSessionId !== null)) {
        await this.articleStore.setOpencodeSessionId(posixPath, null, existingSessions)
      }
    } else if (
      this.workspaceService.isInitialized() &&
      (article.persisted || article.sidecar.opencodeSessionId !== null)
    ) {
      await this.articleStore.setOpencodeSessionId(posixPath, null)
    }

    if (this.activeTurns.size === 0) this.messageRoles.clear()
    this.threads.delete(posixPath)

    this.sseHub.broadcast("agent:status", {
      path: posixPath,
      sessionId: null,
      isBusy: false,
      messageId: null,
      status: "reset",
      timestamp: new Date().toISOString(),
    })
    return { path: posixPath, previousSessionId, reset: true }
  }

  /** Switches the active per-article chat thread to a previously saved session and hydrates its messages. */
  async selectSession(articlePath: string, targetSessionId: string): Promise<AgentChatResponse> {
    this.syncWorkspaceScope()
    const normalizedId = typeof targetSessionId === "string" ? targetSessionId.trim() : ""
    if (!normalizedId) throw new AppError("sessionId is required.", 400)

    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath

    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new AppError(
        "Cannot switch chat sessions while an agent turn is active. Cancel or wait for it to finish.",
        409
      )
    }

    const existingThread = this.threads.get(posixPath)
    const currentSessionId = article.sidecar.opencodeSessionId ?? existingThread?.sessionId ?? null
    const sessions = this.resolveSessionsForArticle(
      posixPath,
      article.sidecar,
      currentSessionId,
      existingThread?.messages ?? []
    )
    if (!sessions.some(item => item.id === normalizedId)) {
      throw new AppError(`Chat session not found for ${posixPath}.`, 404)
    }

    if (currentSessionId && currentSessionId !== normalizedId && existingThread && existingThread.messages.length > 0) {
      this.archivedMessagesBySessionId.set(currentSessionId, existingThread.messages.map(cloneChatMessage))
    }

    this.sessionHistoryByPath.set(posixPath, sessions)
    if (this.workspaceService.isInitialized()) {
      await this.articleStore.setOpencodeSessionId(posixPath, normalizedId, sessions)
    }

    const cachedMessages = this.archivedMessagesBySessionId.get(normalizedId)
    const nextThread: ArticleThreadState = {
      sessionId: normalizedId,
      hydratedFromSessionId: cachedMessages ? normalizedId : null,
      messages: cachedMessages ? cachedMessages.map(cloneChatMessage) : [],
    }
    this.threads.set(posixPath, nextThread)
    this.sessionToArticlePath.set(normalizedId, posixPath)

    if (nextThread.hydratedFromSessionId !== normalizedId) {
      await this.runtimeHost.ensureStarted()
      if (this.runtimeHost.getRuntime()) {
        await this.hydrateThreadFromSession(posixPath, normalizedId, nextThread)
      }
    }

    this.sseHub.broadcast("agent:status", {
      path: posixPath,
      sessionId: normalizedId,
      isBusy: false,
      messageId: null,
      status: "idle",
      timestamp: new Date().toISOString(),
    })

    const proposals = await this.proposalStore.listProposals(article.sidecar.articleId || posixPath)
    return {
      path: posixPath,
      articleId: article.sidecar.articleId || null,
      sessionId: normalizedId,
      sessions,
      isBusy: false,
      activeMessageId: null,
      messages: nextThread.messages.map(cloneChatMessage),
      proposals,
    }
  }

  /** Removes a saved chat session from an article's session history, clearing the active thread if selected. */
  async deleteSession(articlePath: string, targetSessionId: string): Promise<DeleteChatSessionResponse> {
    this.syncWorkspaceScope()
    const normalizedId = typeof targetSessionId === "string" ? targetSessionId.trim() : ""
    if (!normalizedId) throw new AppError("sessionId is required.", 400)

    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath

    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new AppError(
        "Cannot delete a chat session while an agent turn is active. Cancel or wait for it to finish.",
        409
      )
    }

    const existingThread = this.threads.get(posixPath)
    const currentSessionId = article.sidecar.opencodeSessionId ?? existingThread?.sessionId ?? null
    const existingSessions = this.resolveSessionsForArticle(
      posixPath,
      article.sidecar,
      currentSessionId,
      existingThread?.messages ?? []
    )
    const nextSessions = existingSessions.filter(item => item.id !== normalizedId)
    const deletingActive = currentSessionId === normalizedId
    const nextActiveSessionId = deletingActive ? null : currentSessionId

    this.archivedMessagesBySessionId.delete(normalizedId)
    this.evictSessions([normalizedId])
    this.sessionHistoryByPath.set(posixPath, nextSessions)

    if (deletingActive) {
      this.threads.delete(posixPath)
      if (this.activeTurns.size === 0) this.messageRoles.clear()
    }

    if (
      this.workspaceService.isInitialized() &&
      (article.persisted ||
        article.sidecar.opencodeSessionId !== null ||
        (article.sidecar.chatSessions?.length ?? 0) > 0)
    ) {
      await this.articleStore.setOpencodeSessionId(posixPath, nextActiveSessionId, nextSessions)
    }

    if (deletingActive) {
      this.sseHub.broadcast("agent:status", {
        path: posixPath,
        sessionId: null,
        isBusy: false,
        messageId: null,
        status: "reset",
        timestamp: new Date().toISOString(),
      })
    }

    return {
      path: posixPath,
      sessionId: normalizedId,
      activeSessionId: nextActiveSessionId,
      sessions: nextSessions,
    }
  }

  /** Aborts active turns and clears workspace-scoped session/thread caches on workspace switch. */
  async handleWorkspaceSwitch(): Promise<void> {
    await this.switchWorkspaceScope(this.workspaceService.getCurrentWorkspace()?.path ?? null)
  }

  /** Returns the current count of tracked message-role entries (for bounded-memory verification in tests). */
  getTrackedMessageRoleCount(): number {
    return this.messageRoles.size
  }

  /** Unsubscribes from workspace events, clears timers, and shuts down the runtime cleanly. */
  async close(): Promise<void> {
    this.disposed = true
    this.unsubscribeWorkspace?.()
    this.unsubscribeWorkspace = null
    for (const turn of this.activeTurns.values()) this.clearTurnWatchdog(turn)
    this.activeTurns.clear()
    this.pendingTurnPaths.clear()
    this.messageRoles.clear()
    await this.runtimeHost.close()
  }

  private assertWorkspaceStable(workspaceAtStart: string | null): void {
    if (this.disposed || this.activeWorkspacePath !== workspaceAtStart) {
      throw new AppError("Workspace changed before agent turn could start.", 409)
    }
  }

  private async switchWorkspaceScope(
    nextPath: string | null,
    previousPath: string | null = this.activeWorkspacePath
  ): Promise<void> {
    this.activeWorkspacePath = nextPath
    await this.abortAndClearScope(previousPath)
    if (nextPath) this.runtimeHost.markModelsStale()
  }

  private async handleWorkspaceEvent(event: WorkspaceLifecycleEvent): Promise<void> {
    if (this.disposed) return
    if (event.type === "workspace:will-switch") {
      const prev = event.previousWorkspace?.path ?? this.activeWorkspacePath
      if (prev !== event.nextPath) await this.switchWorkspaceScope(event.nextPath, prev)
    } else if (event.type === "workspace:opened") {
      this.activeWorkspacePath = event.workspace.path
    } else if (event.type === "workspace:initialized") {
      this.activeWorkspacePath = event.workspace.path
      // Refresh OpenCode's MCP tool catalog on the next turn so Blueprint tools become available immediately.
      this.runtimeHost.getRuntime()?.invalidateMcpRegistration?.()
    } else if (event.type === "workspace:closed") {
      await this.switchWorkspaceScope(null, event.previousWorkspace?.path ?? this.activeWorkspacePath)
    } else if (event.type === "entry:moved") {
      this.remapMovedEntries(event.from, event.to, event.isDirectory)
    } else if (event.type === "entry:deleted") {
      this.cleanupDeletedEntries(event.path, event.isDirectory, event.workspacePath)
    }
  }

  private remapMovedEntries(from: string, to: string, isDirectory: boolean): void {
    const remap = (p: string): string | null => {
      if (p === from) return to
      return isDirectory && p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : null
    }
    remapMapKeys(this.threads, remap)
    remapMapKeys(this.sessionHistoryByPath, remap)
    remapMapKeys(this.activeTurns, remap, (turn, nextPath) => {
      turn.articlePath = nextPath
    })
    const pendingSnapshot = [...this.pendingTurnPaths]
    for (const pendingPath of pendingSnapshot) {
      const nextPath = remap(pendingPath)
      if (nextPath !== null) {
        this.pendingTurnPaths.delete(pendingPath)
        this.pendingTurnPaths.add(nextPath)
      }
    }
    for (const [sessionId, articlePath] of this.sessionToArticlePath.entries()) {
      const nextPath = remap(articlePath)
      if (nextPath !== null) this.sessionToArticlePath.set(sessionId, nextPath)
    }
  }

  private cleanupDeletedEntries(deletedPath: string, isDirectory: boolean, workspacePath: string): void {
    const matches = (p: string): boolean =>
      isDirectory ? p === deletedPath || p.startsWith(`${deletedPath}/`) : p === deletedPath
    const runtime = this.runtimeHost.getRuntime()

    for (const [articlePath, turn] of this.activeTurns.entries()) {
      if (!matches(articlePath)) continue
      turn.cancelled = true
      this.finalizeTurn(turn, "cancelled")
      if (runtime) void runtime.abortSession(turn.sessionId, workspacePath || undefined).catch(() => undefined)
    }

    const sessionsToEvict = new Set<string>()
    for (const [articlePath, thread] of this.threads.entries()) {
      if (!matches(articlePath)) continue
      if (thread.sessionId) sessionsToEvict.add(thread.sessionId)
      this.threads.delete(articlePath)
    }
    for (const [articlePath, history] of this.sessionHistoryByPath.entries()) {
      if (!matches(articlePath)) continue
      for (const item of history) {
        sessionsToEvict.add(item.id)
        this.archivedMessagesBySessionId.delete(item.id)
      }
      this.sessionHistoryByPath.delete(articlePath)
    }
    for (const [sessionId, articlePath] of this.sessionToArticlePath.entries()) {
      if (matches(articlePath)) sessionsToEvict.add(sessionId)
    }
    this.evictSessions(sessionsToEvict)
    for (const pendingPath of this.pendingTurnPaths) {
      if (matches(pendingPath)) this.pendingTurnPaths.delete(pendingPath)
    }
  }

  private evictSessions(sessionIds: Iterable<string>): void {
    const runtime = this.runtimeHost.getRuntime()
    for (const sessionId of sessionIds) {
      this.sessionToArticlePath.delete(sessionId)
      this.clearMessageRolesForSession(sessionId)
      runtime?.unregisterOwnedSession?.(sessionId)
    }
  }

  private syncWorkspaceScope(): void {
    const currentPath = this.workspaceService.getCurrentWorkspace()?.path ?? null
    if (currentPath !== this.activeWorkspacePath) void this.switchWorkspaceScope(currentPath)
  }

  private async abortAndClearScope(previousWorkspacePath: string | null): Promise<void> {
    const turnsToAbort = [...this.activeTurns.values()]
    const runtime = this.runtimeHost.getRuntime()
    for (const turn of turnsToAbort) {
      turn.cancelled = true
      this.finalizeTurn(turn, "cancelled")
    }
    this.threads.clear()
    this.sessionHistoryByPath.clear()
    this.archivedMessagesBySessionId.clear()
    this.activeTurns.clear()
    this.pendingTurnPaths.clear()
    this.sessionToArticlePath.clear()
    this.messageRoles.clear()
    runtime?.clearOwnedSessions?.()
    if (!runtime || turnsToAbort.length === 0) return
    await Promise.allSettled(
      turnsToAbort.map(turn =>
        runtime.abortSession(turn.sessionId, previousWorkspacePath ?? undefined).catch(error => {
          console.warn(`OpenCode session abort failed on workspace switch (${turn.sessionId}):`, error)
        })
      )
    )
  }

  private resolveSessionsForArticle(
    posixPath: string,
    sidecar: ArticleSidecar,
    activeSessionId: string | null,
    activeMessages: readonly ChatMessage[]
  ): ChatSessionSummary[] {
    const base =
      sidecar.chatSessions && sidecar.chatSessions.length > 0
        ? sidecar.chatSessions
        : (this.sessionHistoryByPath.get(posixPath) ?? [])
    let merged = mergeSessionSummaries(base)
    if (activeSessionId && !merged.some(item => item.id === activeSessionId)) {
      const firstTimestamp = (activeMessages[0]?.createdAt ?? sidecar.updatedAt) || new Date().toISOString()
      const lastTimestamp = activeMessages.at(-1)?.createdAt ?? firstTimestamp
      merged = mergeSessionSummaries(merged, {
        id: activeSessionId,
        title: deriveSessionTitleFromMessages(activeMessages, "Previous chat"),
        createdAt: firstTimestamp,
        updatedAt: lastTimestamp,
      })
    }
    return merged
  }

  private getOrCreateThread(posixPath: string, sessionId: string | null): ArticleThreadState {
    let thread = this.threads.get(posixPath)
    if (!thread) {
      thread = { sessionId, hydratedFromSessionId: null, messages: [] }
      this.threads.set(posixPath, thread)
    }
    return thread
  }

  private async readAgentSettings(): Promise<AgentSettings | null> {
    return (
      this.settingsService
        ?.getSettings()
        .then(res => res.settings.agent)
        .catch(() => null) ?? null
    )
  }

  private async createAndPersistSession(posixPath: string, workspacePath: string | null): Promise<string> {
    const runtime = this.runtimeHost.getRuntime()
    if (!runtime) throw new AppError("OpenCode runtime is unavailable.", 503)
    const created = await runtime
      .createSession({ title: `Loreloom: ${posixPath}`, ...(workspacePath ? { directory: workspacePath } : {}) })
      .catch(error => {
        throw new AppError(`Failed to create OpenCode session: ${formatAgentErrorMessage(error)}`, 502)
      })
    if (!created.sessionId) throw new AppError("Failed to create OpenCode session: empty response", 502)
    if (this.workspaceService.isInitialized()) {
      await this.articleStore.setOpencodeSessionId(posixPath, created.sessionId)
    }
    return created.sessionId
  }

  private async hydrateThreadFromSession(
    posixPath: string,
    sessionId: string,
    thread: ArticleThreadState
  ): Promise<void> {
    const runtime = this.runtimeHost.getRuntime()
    if (!runtime) return
    thread.hydratedFromSessionId = sessionId
    try {
      const hydrated = await runtime.listMessages(sessionId, this.workspaceService.getCurrentWorkspace()?.path)
      if (thread.messages.length === 0 && hydrated.length > 0) thread.messages = hydrated
    } catch (error) {
      console.warn(`Unable to hydrate OpenCode session ${sessionId} for ${posixPath}:`, error)
    }
  }

  private async dispatchTurnPrompt(
    turn: ActiveTurnState,
    params: { workspacePath: string | null; system: string; prompt: string; model?: AgentModelRef }
  ): Promise<void> {
    const sendWithSession = async (sessionId: string): Promise<void> => {
      const runtime = this.runtimeHost.getRuntime()
      if (!runtime) throw new Error("OpenCode runtime is unavailable.")
      await runtime.sendPrompt({
        sessionId,
        ...(params.workspacePath ? { directory: params.workspacePath } : {}),
        system: params.system,
        prompt: params.prompt,
        ...(params.model ? { model: params.model } : {}),
      })
    }

    try {
      try {
        await sendWithSession(turn.sessionId)
      } catch (firstError) {
        if (!isAgentNotFoundError(firstError) || turn.cancelled) throw firstError
        // Recover cleanly when a previously persisted OpenCode session no longer exists on the server.
        const staleSessionId = turn.sessionId
        const freshSessionId = await this.createAndPersistSession(turn.articlePath, params.workspacePath)
        this.sessionToArticlePath.delete(staleSessionId)
        turn.sessionId = freshSessionId
        this.sessionToArticlePath.set(freshSessionId, turn.articlePath)
        const thread = this.threads.get(turn.articlePath)
        if (thread) {
          thread.sessionId = freshSessionId
          thread.hydratedFromSessionId = freshSessionId
        }
        const existingHistory = this.sessionHistoryByPath.get(turn.articlePath) ?? []
        const staleEntry = existingHistory.find(item => item.id === staleSessionId)
        const rotatedHistory = mergeSessionSummaries(
          existingHistory.filter(item => item.id !== staleSessionId),
          {
            id: freshSessionId,
            title: staleEntry?.title ?? deriveSessionTitleFromMessages(thread?.messages ?? []),
            createdAt: staleEntry?.createdAt ?? new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        )
        this.sessionHistoryByPath.set(turn.articlePath, rotatedHistory)
        if (this.workspaceService.isInitialized()) {
          await this.articleStore.setOpencodeSessionId(turn.articlePath, freshSessionId, rotatedHistory)
        }
        await sendWithSession(freshSessionId)
      }
    } catch (error) {
      if (!turn.cancelled && this.activeTurns.get(turn.articlePath) === turn) {
        this.finalizeTurn(turn, "error", formatAgentErrorMessage(error))
      }
    }
  }

  private recordMessageRole(messageId: string, role: "user" | "assistant", sessionId: string): void {
    if (this.messageRoles.size >= MAX_TRACKED_MESSAGE_ROLES && !this.messageRoles.has(messageId)) {
      const oldestKey = this.messageRoles.keys().next().value
      if (oldestKey !== undefined) this.messageRoles.delete(oldestKey)
    }
    this.messageRoles.set(messageId, { role, sessionId })
  }

  private clearMessageRolesForSession(sessionId: string): void {
    for (const [messageId, entry] of this.messageRoles.entries()) {
      if (entry.sessionId === sessionId) this.messageRoles.delete(messageId)
    }
  }

  private resolveTurnForMessageEvent(
    sessionId: string,
    messageId: string
  ): { turn: ActiveTurnState; message: ChatMessage; knownRole: "user" | "assistant" | undefined } | null {
    const turn = this.findActiveTurnBySession(sessionId)
    if (!turn || turn.cancelled) return null
    const knownRole = this.messageRoles.get(messageId)?.role
    if (knownRole === "user") return null
    const message = this.threads.get(turn.articlePath)?.messages.find(msg => msg.id === turn.assistantMessageId) ?? null
    return message ? { turn, message, knownRole } : null
  }

  private handleRuntimeEvent(event: AgentRuntimeEvent): void {
    switch (event.type) {
      case "message.started": {
        this.recordMessageRole(event.messageId, event.role, event.sessionId)
        const turn = this.findActiveTurnBySession(event.sessionId)
        if (!turn || event.role !== "assistant") return
        if (event.error) this.finalizeTurn(turn, "error", event.error)
        else this.armTurnWatchdog(turn)
        return
      }
      case "text.delta":
      case "text.completed": {
        const resolved = this.resolveTurnForMessageEvent(event.sessionId, event.messageId)
        if (!resolved) return
        const { turn, message, knownRole } = resolved
        if (knownRole === undefined && event.text.includes(USER_MESSAGE_MARKER)) {
          this.recordMessageRole(event.messageId, "user", event.sessionId)
          return
        }
        this.armTurnWatchdog(turn)
        const previousPartText = turn.textParts.get(event.partId) ?? ""
        const eventDelta = event.type === "text.delta" ? event.delta : ""
        const nextPartText = event.text || (eventDelta ? `${previousPartText}${eventDelta}` : previousPartText)
        if (nextPartText === previousPartText) return

        const previousCombined = message.text
        turn.textParts.set(event.partId, nextPartText)
        const nextCombined = [...turn.textParts.values()].filter(chunk => chunk.length > 0).join("\n\n")
        const delta =
          eventDelta ||
          (nextCombined.startsWith(previousCombined) ? nextCombined.slice(previousCombined.length) : nextCombined)

        message.text = nextCombined
        this.sseHub.broadcast("agent:delta", {
          path: turn.articlePath,
          sessionId: turn.sessionId,
          messageId: turn.assistantMessageId,
          delta,
          text: message.text,
          timestamp: new Date().toISOString(),
        })
        return
      }
      case "tool.updated": {
        const resolved = this.resolveTurnForMessageEvent(event.sessionId, event.messageId)
        if (!resolved) return
        const { turn, message } = resolved
        this.armTurnWatchdog(turn)
        const index = message.tools.findIndex(item => item.callId === event.activity.callId)
        if (index === -1) message.tools.push(event.activity)
        else message.tools[index] = event.activity
        this.sseHub.broadcast("agent:tool", {
          path: turn.articlePath,
          sessionId: turn.sessionId,
          messageId: turn.assistantMessageId,
          tool: event.activity,
          timestamp: new Date().toISOString(),
        })
        return
      }
      case "message.usage": {
        const turn = this.findActiveTurnBySession(event.sessionId)
        if (!turn) return
        const message = this.threads.get(turn.articlePath)?.messages.find(msg => msg.id === turn.assistantMessageId)
        if (!message) return
        message.tokenUsage = event.tokenUsage
        this.broadcastMessage({
          path: turn.articlePath,
          sessionId: turn.sessionId,
          message,
          timestamp: new Date().toISOString(),
        })
        return
      }
      case "session.idle":
      case "session.error": {
        const turn = this.findActiveTurnBySession(event.sessionId)
        if (!turn) return
        if (event.type === "session.idle") {
          this.finalizeTurn(turn, turn.cancelled ? "cancelled" : "completed")
        } else {
          this.finalizeTurn(turn, turn.cancelled ? "cancelled" : "error", event.error || "Agent session error")
        }
      }
    }
  }

  private findActiveTurnBySession(sessionId: string): ActiveTurnState | null {
    const articlePath = this.sessionToArticlePath.get(sessionId)
    if (articlePath) {
      const turn = this.activeTurns.get(articlePath)
      if (turn && turn.sessionId === sessionId) return turn
    }
    for (const turn of this.activeTurns.values()) {
      if (turn.sessionId === sessionId) return turn
    }
    return null
  }

  private armTurnWatchdog(turn: ActiveTurnState): void {
    this.clearTurnWatchdog(turn)
    if (!Number.isFinite(this.turnInactivityTimeoutMs) || this.turnInactivityTimeoutMs <= 0) return
    const timeoutMs = this.turnInactivityTimeoutMs
    const timeoutLabel = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`
    turn.inactivityTimer = setTimeout(() => {
      turn.inactivityTimer = null
      if (this.activeTurns.get(turn.articlePath) !== turn || turn.cancelled) return
      const runtime = this.runtimeHost.getRuntime()
      if (runtime) {
        void runtime
          .abortSession(turn.sessionId, this.workspaceService.getCurrentWorkspace()?.path)
          .catch(() => undefined)
      }
      this.finalizeTurn(turn, "error", `Agent turn timed out after ${timeoutLabel} of inactivity.`)
    }, timeoutMs)
    turn.inactivityTimer.unref?.()
  }

  private clearTurnWatchdog(turn: ActiveTurnState): void {
    if (turn.inactivityTimer !== null) {
      clearTimeout(turn.inactivityTimer)
      turn.inactivityTimer = null
    }
  }

  private finalizeAllActiveTurns(finalStatus: "completed" | "cancelled" | "error", error?: string): void {
    // JS Map iterators safely handle deleting the current entry during iteration.
    for (const turn of this.activeTurns.values()) this.finalizeTurn(turn, finalStatus, error)
  }

  private finalizeTurn(turn: ActiveTurnState, finalStatus: "completed" | "cancelled" | "error", error?: string): void {
    this.clearTurnWatchdog(turn)
    if (this.activeTurns.get(turn.articlePath) !== turn) return
    this.activeTurns.delete(turn.articlePath)
    // Evict message role entries for the finished turn's session so long-lived sessions never leak memory.
    this.clearMessageRolesForSession(turn.sessionId)

    const now = new Date().toISOString()
    const message = this.threads.get(turn.articlePath)?.messages.find(msg => msg.id === turn.assistantMessageId) ?? null
    if (message) {
      message.status = finalStatus
      message.completedAt = now
      if (error) message.error = error
      this.broadcastMessage({ path: turn.articlePath, sessionId: turn.sessionId, message, timestamp: now })
    }

    this.sseHub.broadcast("agent:status", {
      path: turn.articlePath,
      sessionId: turn.sessionId,
      isBusy: false,
      messageId: turn.assistantMessageId,
      status: finalStatus === "completed" ? "idle" : finalStatus,
      ...(error ? { error } : {}),
      timestamp: now,
    })
  }

  private broadcastMessage(payload: {
    path: string
    sessionId: string
    message: ChatMessage
    timestamp: string
  }): void {
    this.sseHub.broadcast("agent:message", { ...payload, message: cloneChatMessage(payload.message) })
  }
}

export { AgentService as AgentSessionCoordinator }
