import crypto from "node:crypto"
import type {
  ArticleSidecarResponse,
  ContextPathResolution,
  SseWorkspaceChangedPayload,
} from "../../shared/api-contracts.js"
import type {
  ArticleSidecar,
  BlueprintNode,
  ChatSessionSummary,
  NodeStatus,
  SectionAnchor,
  SectionHeadingLevel,
} from "../../shared/domain-types.js"
import { isSectionHeadingLevel } from "../../shared/domain-types.js"
import { SerialQueue } from "../lib/serial-queue.js"
import type { BlueprintOperation } from "./blueprint-operations.js"
import { applyBlueprintOperations, orderBlueprintNodesPreOrder } from "./blueprint-operations.js"
import { hashSectionBody } from "./markdown-section-parser.js"
import type { ReconcileResult } from "./section-reconciler.js"
import { SectionReconciler } from "./section-reconciler.js"
import type { SseHub } from "../http/sse-hub.js"
import type {
  WorkspaceEntryDeleteEvent,
  WorkspaceEntryMoveEvent,
  WorkspaceFileWriteEvent,
  WorkspaceLifecycleEvent,
  WorkspaceService,
} from "../workspace/workspace-service.js"
import { assertValidArticleId, isValidArticleId, WorkspaceError } from "../workspace/workspace-service.js"

const ARTICLES_DIR_REL = ".loreloom/articles"
const VALID_NODE_STATUSES = new Set<NodeStatus>(["empty", "draft", "synced", "stale", "unlinked"])
const EMPTY_BODY_HASH = hashSectionBody("")

export interface ArticleStoreOptions {
  workspaceService: WorkspaceService
  sseHub?: SseHub
  sectionReconciler?: SectionReconciler
}

export interface ArticleSidecarPatch {
  thesis?: string
  contextPaths?: string[]
  opencodeSessionId?: string | null
  chatSessions?: ChatSessionSummary[]
  nodes?: BlueprintNode[]
}

export interface UpdateBlueprintOptions {
  /** Optional updated article thesis or angle. */
  thesis?: string
  /** Optional optimistic-concurrency revision token expected before saving blueprint edits. */
  expectedRevision?: string
}

export interface ReconcileArticleOptions {
  adoptDraftOrder?: boolean
}

export interface ReconcileAfterWriteParams {
  posixPath: string
  content: string
  previousContent?: string
  /** Optional title alignment applied before reconciling when accepting an unanchored section proposal. */
  alignNodeTitle?: { nodeId: string; title: string }
  /** Optional node ID whose `stale` flag should clear to `synced` once anchored with prose. */
  clearStaleNodeId?: string
  /** Plural title alignments applied before reconciling during batch proposal acceptance. */
  alignNodeTitles?: Array<{ nodeId: string; title: string }>
  /** Plural node IDs whose `stale` flag should clear to `synced` during batch acceptance. */
  clearStaleNodeIds?: readonly string[]
  /** When true, creates and persists a sidecar even if none existed previously. */
  ensurePersisted?: boolean
  /** When true, broadcasts `article:updated` even if sidecar metadata did not change. */
  alwaysBroadcast?: boolean
}

export interface ArticleSidecarWithPreamble {
  article: ArticleSidecarResponse
  preamble: string
}

export interface ResolveContextOptions {
  /** Optional workspace-relative POSIX path to exclude (typically the active article itself). */
  excludePath?: string
}

export interface ResolveContextResult {
  /** Deduplicated, sorted workspace-relative POSIX paths of all resolved Markdown files. */
  files: string[]
  /** Total count of unique resolved Markdown files. */
  totalCount: number
  /** Per-attached-entry breakdown preserving attachment order. */
  resolutions: ContextPathResolution[]
}

function generateArticleId(): string {
  return `art_${crypto.randomBytes(6).toString("hex")}`
}

function sidecarRelPath(articleId: string): string {
  const safeId = assertValidArticleId(articleId)
  return `${ARTICLES_DIR_REL}/${safeId}.json`
}

/** Computes a deterministic optimistic-concurrency revision token for an article's blueprint state. */
export function computeBlueprintRevision(sidecar: ArticleSidecar): string {
  // Virtual (unpersisted) sidecars get ephemeral random node IDs per reconcile; exclude `id` so tokens stay deterministic.
  const payload =
    sidecar.articleId === ""
      ? JSON.stringify({
          virtual: true,
          filePath: sidecar.filePath,
          thesis: sidecar.thesis,
          nodes: sidecar.nodes.map(node => ({
            order: node.order,
            title: node.title,
            prompt: node.prompt,
            status: node.status,
            anchor: node.anchor,
          })),
        })
      : JSON.stringify({
          articleId: sidecar.articleId,
          updatedAt: sidecar.updatedAt,
          thesis: sidecar.thesis,
          nodes: sidecar.nodes,
        })
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16)
}

function remapPath(candidatePath: string, event: WorkspaceEntryMoveEvent): string {
  if (candidatePath === event.from) {
    return event.to
  }
  if (event.isDirectory && candidatePath.startsWith(`${event.from}/`)) {
    return `${event.to}/${candidatePath.slice(event.from.length + 1)}`
  }
  return candidatePath
}

function matchesDeletedPath(candidatePath: string, deletedPath: string, isDirectory: boolean): boolean {
  return candidatePath === deletedPath || (isDirectory && candidatePath.startsWith(`${deletedPath}/`))
}

function isValidChatSessionSummary(value: unknown): value is ChatSessionSummary {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<ChatSessionSummary>
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.title === "string" &&
    typeof candidate.createdAt === "string" &&
    typeof candidate.updatedAt === "string"
  )
}

function isValidSidecarShape(value: unknown): value is ArticleSidecar {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<ArticleSidecar>
  return (
    candidate.version === 1 &&
    isValidArticleId(candidate.articleId) &&
    typeof candidate.filePath === "string" &&
    typeof candidate.thesis === "string" &&
    Array.isArray(candidate.contextPaths) &&
    (candidate.opencodeSessionId === null || typeof candidate.opencodeSessionId === "string") &&
    (candidate.chatSessions === undefined ||
      (Array.isArray(candidate.chatSessions) && candidate.chatSessions.every(isValidChatSessionSummary))) &&
    Array.isArray(candidate.nodes) &&
    typeof candidate.updatedAt === "string"
  )
}

function isValidAnchor(value: unknown): value is SectionAnchor {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<SectionAnchor>
  return (
    typeof candidate.headingText === "string" &&
    typeof candidate.headingLevel === "number" &&
    Number.isInteger(candidate.headingLevel) &&
    candidate.headingLevel >= 0 &&
    candidate.headingLevel <= 6 &&
    Array.isArray(candidate.headingPath) &&
    candidate.headingPath.every(item => typeof item === "string") &&
    typeof candidate.contentHash === "string"
  )
}

function validateBlueprintNodes(rawNodes: unknown): BlueprintNode[] {
  if (!Array.isArray(rawNodes)) {
    throw new WorkspaceError("nodes must be an array of BlueprintNode items.", 400)
  }

  const seenIds = new Set<string>()
  const validated: BlueprintNode[] = []

  for (const item of rawNodes) {
    if (typeof item !== "object" || item === null) {
      throw new WorkspaceError("Each blueprint node must be an object.", 400)
    }
    const candidate = item as Partial<BlueprintNode>
    const id = typeof candidate.id === "string" ? candidate.id.trim() : ""
    if (!id) {
      throw new WorkspaceError("Each blueprint node must have a non-empty string id.", 400)
    }
    if (seenIds.has(id)) {
      throw new WorkspaceError(`Duplicate blueprint node id: ${id}`, 400)
    }
    seenIds.add(id)

    if (candidate.parentId !== null && typeof candidate.parentId !== "string") {
      throw new WorkspaceError(`Blueprint node ${id} must have parentId of string or null.`, 400)
    }
    if (typeof candidate.order !== "number" || !Number.isFinite(candidate.order)) {
      throw new WorkspaceError(`Blueprint node ${id} must have a finite numeric order.`, 400)
    }
    if (typeof candidate.title !== "string") {
      throw new WorkspaceError(`Blueprint node ${id} must have a string title.`, 400)
    }
    if (typeof candidate.prompt !== "string") {
      throw new WorkspaceError(`Blueprint node ${id} must have a string prompt.`, 400)
    }

    const status: NodeStatus =
      typeof candidate.status === "string" && VALID_NODE_STATUSES.has(candidate.status as NodeStatus)
        ? (candidate.status as NodeStatus)
        : "empty"

    let anchor: SectionAnchor | null = null
    if (candidate.anchor !== null && candidate.anchor !== undefined) {
      if (!isValidAnchor(candidate.anchor)) {
        throw new WorkspaceError(`Blueprint node ${id} has an invalid anchor shape.`, 400)
      }
      anchor = {
        headingText: candidate.anchor.headingText,
        headingLevel: candidate.anchor.headingLevel,
        headingPath: [...candidate.anchor.headingPath],
        contentHash: candidate.anchor.contentHash,
      }
    }

    let headingLevel: SectionHeadingLevel | undefined = undefined
    if (candidate.headingLevel !== undefined) {
      if (!isSectionHeadingLevel(candidate.headingLevel)) {
        throw new WorkspaceError(`Blueprint node ${id} has an invalid headingLevel.`, 400)
      }
      headingLevel = candidate.headingLevel
    }

    validated.push({
      id,
      parentId: candidate.parentId === id ? null : candidate.parentId,
      order: candidate.order,
      title: candidate.title,
      prompt: candidate.prompt,
      ...(headingLevel !== undefined ? { headingLevel } : {}),
      status,
      anchor,
    })
  }

  // Reject dangling cycles and normalize parent references and 0-based sibling order.
  const ordered = orderBlueprintNodesPreOrder(validated)
  const validIds = new Set(ordered.map(node => node.id))
  const siblingCounters = new Map<string | null, number>()

  return ordered.map(node => {
    const safeParentId = node.parentId !== null && validIds.has(node.parentId) ? node.parentId : null
    const order = siblingCounters.get(safeParentId) ?? 0
    siblingCounters.set(safeParentId, order + 1)
    return {
      ...node,
      parentId: safeParentId,
      order,
    }
  })
}

function createVirtualSidecar(filePath: string): ArticleSidecar {
  return {
    version: 1,
    articleId: "",
    filePath,
    thesis: "",
    contextPaths: [],
    opencodeSessionId: null,
    nodes: [],
    updatedAt: "",
  }
}

function nextMonotonicTimestamp(previousUpdatedAt: string | undefined): string {
  const nowMs = Date.now()
  const prevMs = previousUpdatedAt ? Date.parse(previousUpdatedAt) : Number.NaN
  const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs
  return new Date(nextMs).toISOString()
}

/**
 * Sole serialized owner of `.loreloom/workspace.json` article indexing and lazy per-article
 * sidecar metadata (`.loreloom/articles/<article-id>.json`), context resolution, reconciliation,
 * and move/delete remapping.
 */
export class ArticleStore {
  private readonly workspaceService: WorkspaceService
  private readonly sseHub: SseHub | null
  private readonly sectionReconciler: SectionReconciler
  private readonly unsubscribeWorkspace: () => void
  private readonly lastKnownContent = new Map<string, string>()
  private readonly writeQueue = new SerialQueue()

  constructor(options: ArticleStoreOptions) {
    this.workspaceService = options.workspaceService
    this.sseHub = options.sseHub ?? null
    this.sectionReconciler = options.sectionReconciler ?? new SectionReconciler()
    this.unsubscribeWorkspace = this.workspaceService.subscribe(event => this.handleWorkspaceEvent(event))
  }

  /** Detaches workspace lifecycle hooks on shutdown. */
  dispose(): void {
    this.unsubscribeWorkspace()
  }

  /**
   * Loads and reconciles the sidecar for a Markdown article against current `.md` headings.
   * Preserves lazy creation: when no sidecar exists on disk, returns a virtual reconciled view
   * without creating `.loreloom/articles/` or modifying `.loreloom/workspace.json`.
   */
  async getSidecar(filePath: string): Promise<ArticleSidecarResponse> {
    const { article } = await this.getSidecarWithPreamble(filePath)
    return article
  }

  /** Loads and reconciles the article sidecar along with the parsed Markdown preamble in a single file read. */
  async getSidecarWithPreamble(filePath: string): Promise<ArticleSidecarWithPreamble> {
    const posixPath = await this.requireExistingArticlePath(filePath)
    const file = await this.workspaceService.readFile(posixPath)
    const previousContent = this.lastKnownContent.get(posixPath)
    this.lastKnownContent.set(posixPath, file.content)

    const loaded = this.workspaceService.isInitialized() ? await this.loadPersistedSidecar(posixPath) : null
    if (loaded === null) {
      const reconciled = this.sectionReconciler.reconcile([], file.content, { previousMarkdown: previousContent })
      const virtualSidecar: ArticleSidecar = {
        ...createVirtualSidecar(posixPath),
        nodes: reconciled.nodes,
      }
      return {
        article: await this.buildArticleResponse(virtualSidecar, false, reconciled),
        preamble: reconciled.parsed.preamble,
      }
    }

    const reconciled = this.sectionReconciler.reconcile(loaded.nodes, file.content, {
      previousMarkdown: previousContent,
    })

    if (!reconciled.changed) {
      return {
        article: await this.buildArticleResponse(loaded, true, reconciled),
        preamble: reconciled.parsed.preamble,
      }
    }

    // Persist reconciliation updates atomically under the write queue so disk metadata stays aligned.
    return this.writeQueue.enqueue(async () => {
      const config = await this.workspaceService.readWorkspaceConfig()
      const latestLoaded = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)
      const latestFile = await this.workspaceService.readFile(posixPath)
      this.lastKnownContent.set(posixPath, latestFile.content)

      if (latestLoaded === null) {
        const virtualReconciled = this.sectionReconciler.reconcile([], latestFile.content, {
          previousMarkdown: previousContent,
        })
        return {
          article: await this.buildArticleResponse(
            { ...createVirtualSidecar(posixPath), nodes: virtualReconciled.nodes },
            false,
            virtualReconciled
          ),
          preamble: virtualReconciled.parsed.preamble,
        }
      }

      const latestReconciled = this.sectionReconciler.reconcile(latestLoaded.nodes, latestFile.content, {
        previousMarkdown: previousContent,
      })

      if (!latestReconciled.changed) {
        return {
          article: await this.buildArticleResponse(latestLoaded, true, latestReconciled),
          preamble: latestReconciled.parsed.preamble,
        }
      }

      const persisted = await this.persistSidecar({
        posixPath,
        config,
        existing: latestLoaded,
        patch: { nodes: latestReconciled.nodes },
      })
      return {
        article: await this.buildArticleResponse(persisted, true, latestReconciled),
        preamble: latestReconciled.parsed.preamble,
      }
    })
  }

  /** Lazily persists attached context paths (and optional thesis) for an article. */
  async updateContext(filePath: string, contextPaths: string[], thesis?: string): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Context attachments")
    if (!Array.isArray(contextPaths) || !contextPaths.every(item => typeof item === "string")) {
      throw new WorkspaceError("contextPaths must be an array of workspace-relative paths.", 400)
    }
    if (thesis !== undefined && typeof thesis !== "string") {
      throw new WorkspaceError("thesis must be a string.", 400)
    }

    return this.updateSidecar(filePath, {
      contextPaths,
      ...(thesis !== undefined ? { thesis } : {}),
    })
  }

  /** Lazily persists the per-article OpenCode session ID and optional session history list in `.loreloom/articles/<id>.json`. */
  async setOpencodeSessionId(
    filePath: string,
    sessionId: string | null,
    chatSessions?: ChatSessionSummary[]
  ): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Persistent chat sessions")
    if (sessionId !== null && (typeof sessionId !== "string" || sessionId.trim().length === 0)) {
      throw new WorkspaceError("sessionId must be a non-empty string or null.", 400)
    }
    return this.updateSidecar(filePath, {
      opencodeSessionId: sessionId === null ? null : sessionId.trim(),
      ...(chatSessions !== undefined ? { chatSessions } : {}),
    })
  }

  /** Ensures an article has a persisted sidecar and durable `articleId` on disk. */
  async ensureSidecar(filePath: string): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Article metadata")
    const existing = await this.getSidecar(filePath)
    if (existing.persisted && existing.sidecar.articleId) {
      return existing
    }
    return this.updateSidecar(filePath, {})
  }

  /**
   * Saves Blueprint Tree edits (and optional thesis) lazily to `.loreloom/articles/<id>.json`.
   * Enforces optimistic concurrency via `expectedRevision` when provided and marks linked nodes
   * whose `prompt` changed as `stale` whenever they already have prose in `.md`.
   */
  async updateBlueprint(
    filePath: string,
    nodes: BlueprintNode[],
    thesisOrOptions?: string | UpdateBlueprintOptions
  ): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Blueprints")
    const validatedNodes = validateBlueprintNodes(nodes)
    const options: UpdateBlueprintOptions =
      typeof thesisOrOptions === "string" ? { thesis: thesisOrOptions } : (thesisOrOptions ?? {})
    const thesis = options.thesis
    if (thesis !== undefined && typeof thesis !== "string") {
      throw new WorkspaceError("thesis must be a string.", 400)
    }

    return this.writeQueue.enqueue(async () => {
      const posixPath = await this.requireExistingArticlePath(filePath)
      const file = await this.workspaceService.readFile(posixPath)
      this.lastKnownContent.set(posixPath, file.content)

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)

      if (options.expectedRevision !== undefined) {
        const currentRevision = this.computeCurrentRevision(posixPath, existing, file.content)
        if (options.expectedRevision !== currentRevision) {
          throw new WorkspaceError(
            "Blueprint was modified by another edit. Reload the latest outline before saving.",
            409,
            "BLUEPRINT_CONFLICT"
          )
        }
      }

      return this.persistValidatedBlueprintLocked({
        posixPath,
        fileContent: file.content,
        config,
        existing,
        validatedNodes,
        thesis,
      })
    })
  }

  /**
   * Atomically applies structured Blueprint Tree operations (`add`/`update`/`move`/`remove`)
   * inside `writeQueue` so concurrent UI and MCP edits serialize without lost updates.
   */
  async applyBlueprintOperations(
    filePath: string,
    operations: readonly BlueprintOperation[],
    thesis?: string
  ): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Blueprints")
    if (thesis !== undefined && typeof thesis !== "string") {
      throw new WorkspaceError("thesis must be a string.", 400)
    }

    return this.writeQueue.enqueue(async () => {
      const posixPath = await this.requireExistingArticlePath(filePath)
      const file = await this.workspaceService.readFile(posixPath)
      const previousContent = this.lastKnownContent.get(posixPath)
      this.lastKnownContent.set(posixPath, file.content)

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)
      const baseReconciled = this.sectionReconciler.reconcile(existing?.nodes ?? [], file.content, {
        previousMarkdown: previousContent,
        adoptDraftOrder: false,
      })

      const nextNodes = applyBlueprintOperations(baseReconciled.nodes, operations)
      const validatedNodes = validateBlueprintNodes(nextNodes)

      return this.persistValidatedBlueprintLocked({
        posixPath,
        fileContent: file.content,
        config,
        existing,
        validatedNodes,
        thesis,
      })
    })
  }

  /**
   * Runs a single reconciliation pass after `ArticleDocumentService` writes updated Markdown to disk,
   * optionally aligning an unanchored node title and clearing a lingering `stale` flag in one atomic update.
   */
  async reconcileAfterWrite(params: ReconcileAfterWriteParams): Promise<ArticleSidecarResponse> {
    return this.writeQueue.enqueue(async () => {
      const {
        posixPath,
        content,
        previousContent,
        alignNodeTitle,
        clearStaleNodeId,
        alignNodeTitles,
        clearStaleNodeIds,
        ensurePersisted,
        alwaysBroadcast,
      } = params
      const effectiveAlignTitles = [...(alignNodeTitles ?? []), ...(alignNodeTitle ? [alignNodeTitle] : [])]
      const effectiveClearIds = [...(clearStaleNodeIds ?? []), ...(clearStaleNodeId ? [clearStaleNodeId] : [])]
      const effectivePrevious = previousContent ?? this.lastKnownContent.get(posixPath)
      this.lastKnownContent.set(posixPath, content)

      if (!this.workspaceService.isInitialized()) {
        const virtualReconciled = this.sectionReconciler.reconcile([], content, {
          previousMarkdown: effectivePrevious,
          adoptDraftOrder: false,
        })
        return this.buildArticleResponse(
          { ...createVirtualSidecar(posixPath), nodes: virtualReconciled.nodes },
          false,
          virtualReconciled
        )
      }

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)

      if (existing === null && !ensurePersisted) {
        const virtualReconciled = this.sectionReconciler.reconcile([], content, {
          previousMarkdown: effectivePrevious,
          adoptDraftOrder: false,
        })
        return this.buildArticleResponse(
          { ...createVirtualSidecar(posixPath), nodes: virtualReconciled.nodes },
          false,
          virtualReconciled
        )
      }

      let baseNodes = existing?.nodes ?? []
      let titleAligned = false
      if (effectiveAlignTitles.length > 0) {
        const titleById = new Map(effectiveAlignTitles.map(item => [item.nodeId, item.title]))
        baseNodes = baseNodes.map(node => {
          const nextTitle = titleById.get(node.id)
          if (nextTitle !== undefined && node.anchor === null && node.title !== nextTitle) {
            titleAligned = true
            return { ...node, title: nextTitle }
          }
          return node
        })
      }

      const reconciled = this.sectionReconciler.reconcile(baseNodes, content, {
        previousMarkdown: effectivePrevious,
        adoptDraftOrder: false,
      })

      let finalNodes = reconciled.nodes
      let staleCleared = false
      if (effectiveClearIds.length > 0) {
        const clearIds = new Set(effectiveClearIds)
        finalNodes = reconciled.nodes.map(node => {
          if (clearIds.has(node.id) && node.status === "stale" && node.anchor !== null) {
            staleCleared = true
            return { ...node, status: "synced" as const }
          }
          return node
        })
      }

      const finalReconciled: ReconcileResult = staleCleared
        ? {
            ...reconciled,
            nodes: finalNodes,
            sectionGutter: this.sectionReconciler.buildSectionGutter(
              finalNodes,
              reconciled.parsed,
              reconciled.nodeToSectionIndex
            ),
            changed: true,
          }
        : reconciled

      const mustPersist = existing === null || titleAligned || staleCleared || reconciled.changed
      const sidecar = mustPersist
        ? await this.persistSidecar({
            posixPath,
            config,
            existing,
            patch: { nodes: finalReconciled.nodes },
          })
        : existing

      if (!mustPersist && alwaysBroadcast) {
        this.broadcastArticleUpdated(sidecar.articleId, sidecar.filePath, sidecar.updatedAt || new Date().toISOString())
      }

      return this.buildArticleResponse(sidecar, true, finalReconciled)
    })
  }

  /** Explicitly reconciles an article's blueprint sidecar against the current Markdown file on disk. */
  async reconcileArticle(filePath: string, options: ReconcileArticleOptions = {}): Promise<ArticleSidecarResponse> {
    return this.writeQueue.enqueue(async () => {
      const posixPath = await this.requireExistingArticlePath(filePath)
      const file = await this.workspaceService.readFile(posixPath)
      const previousContent = this.lastKnownContent.get(posixPath)
      this.lastKnownContent.set(posixPath, file.content)

      if (!this.workspaceService.isInitialized()) {
        const virtualReconciled = this.sectionReconciler.reconcile([], file.content, {
          previousMarkdown: previousContent,
          adoptDraftOrder: options.adoptDraftOrder ?? false,
        })
        return this.buildArticleResponse(
          { ...createVirtualSidecar(posixPath), nodes: virtualReconciled.nodes },
          false,
          virtualReconciled
        )
      }

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)

      const reconciled = this.sectionReconciler.reconcile(existing?.nodes ?? [], file.content, {
        previousMarkdown: previousContent,
        adoptDraftOrder: options.adoptDraftOrder ?? false,
      })

      if (existing === null) {
        return this.buildArticleResponse(
          { ...createVirtualSidecar(posixPath), nodes: reconciled.nodes },
          false,
          reconciled
        )
      }

      const sidecar = reconciled.changed
        ? await this.persistSidecar({ posixPath, config, existing, patch: { nodes: reconciled.nodes } })
        : existing
      return this.buildArticleResponse(sidecar, true, reconciled)
    })
  }

  /** Lazily creates or updates a per-article sidecar atomically and indexes it in `.loreloom/workspace.json`. */
  async updateSidecar(filePath: string, patch: ArticleSidecarPatch): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Article metadata")
    return this.writeQueue.enqueue(async () => {
      const posixPath = await this.requireExistingArticlePath(filePath)
      const file = await this.workspaceService.readFile(posixPath)
      this.lastKnownContent.set(posixPath, file.content)

      let normalizedContextPaths: string[] | undefined = undefined
      if (patch.contextPaths !== undefined) {
        normalizedContextPaths = await this.validateContextPaths(patch.contextPaths, posixPath)
      }

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)

      const baseNodes = patch.nodes !== undefined ? validateBlueprintNodes(patch.nodes) : (existing?.nodes ?? [])
      const reconciled = this.sectionReconciler.reconcile(baseNodes, file.content, { adoptDraftOrder: false })

      const persisted = await this.persistSidecar({
        posixPath,
        config,
        existing,
        patch: {
          ...(patch.thesis !== undefined ? { thesis: patch.thesis } : {}),
          ...(normalizedContextPaths !== undefined ? { contextPaths: normalizedContextPaths } : {}),
          ...(patch.opencodeSessionId !== undefined ? { opencodeSessionId: patch.opencodeSessionId } : {}),
          ...(patch.chatSessions !== undefined ? { chatSessions: patch.chatSessions } : {}),
          nodes: reconciled.nodes,
        },
      })

      return this.buildArticleResponse(persisted, true, reconciled)
    })
  }

  /**
   * Resolves attached workspace-relative folders (recursively finding `.md` files) and individual
   * `.md` files safely within the workspace root, returning deduplicated POSIX paths and per-entry counts.
   */
  async resolveContextFiles(
    contextPaths: string[],
    options: ResolveContextOptions = {}
  ): Promise<ResolveContextResult> {
    const excludePath = options.excludePath
    const uniqueFiles = new Set<string>()
    const resolutions: ContextPathResolution[] = []

    for (const rawPath of contextPaths) {
      const entry = await this.workspaceService.statEntry(rawPath)

      if (entry.kind === "missing") {
        resolutions.push({
          path: entry.posixPath,
          kind: "missing",
          resolvedFiles: [],
          fileCount: 0,
        })
        continue
      }

      if (entry.kind === "file") {
        const matched = excludePath && entry.posixPath === excludePath ? [] : [entry.posixPath]
        for (const file of matched) {
          uniqueFiles.add(file)
        }
        resolutions.push({
          path: entry.posixPath,
          kind: "file",
          resolvedFiles: matched,
          fileCount: matched.length,
        })
        continue
      }

      const listedFiles = await this.workspaceService.listMarkdownFilesUnder(entry.posixPath)
      const folderFiles = listedFiles.filter(file => !excludePath || file !== excludePath)
      for (const file of folderFiles) {
        uniqueFiles.add(file)
      }
      resolutions.push({
        path: entry.posixPath,
        kind: "folder",
        resolvedFiles: folderFiles,
        fileCount: folderFiles.length,
      })
    }

    const sortedFiles = [...uniqueFiles].toSorted((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
    )
    return {
      files: sortedFiles,
      totalCount: sortedFiles.length,
      resolutions,
    }
  }

  /**
   * Synchronizes workspace article index entries, sidecar `filePath` values, and any sidecar
   * `contextPaths` referencing a renamed or moved file or folder.
   */
  async handleEntryMoved(event: WorkspaceEntryMoveEvent): Promise<void> {
    // Remap cached content snapshots so subsequent reconciles retain previous body context.
    const remappedCache: Array<[string, string]> = []
    for (const [cachedPath, cachedContent] of this.lastKnownContent.entries()) {
      const nextPath = remapPath(cachedPath, event)
      if (nextPath !== cachedPath) {
        this.lastKnownContent.delete(cachedPath)
        remappedCache.push([nextPath, cachedContent])
      }
    }
    for (const [nextPath, cachedContent] of remappedCache) {
      this.lastKnownContent.set(nextPath, cachedContent)
    }

    if (!this.workspaceService.isInitialized()) {
      return
    }

    await this.writeQueue.enqueue(async () => {
      const config = await this.workspaceService.readWorkspaceConfig()
      const now = nextMonotonicTimestamp(config.updatedAt)

      let indexChanged = false
      const updatedArticles: Record<string, string> = {}
      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        const remapped = remapPath(articlePath, event)
        if (remapped !== articlePath) {
          indexChanged = true
        }
        updatedArticles[remapped] = articleId
      }

      if (indexChanged) {
        await this.workspaceService.writeWorkspaceConfig({
          ...config,
          updatedAt: now,
          articles: updatedArticles,
        })
      }

      const sidecarFiles = await this.workspaceService.listInternalDir(ARTICLES_DIR_REL)
      for (const fileName of sidecarFiles) {
        if (!fileName.endsWith(".json")) {
          continue
        }
        const relPath = `${ARTICLES_DIR_REL}/${fileName}`
        const raw = await this.workspaceService.readInternalFile(relPath)
        if (!raw) {
          continue
        }

        let parsed: unknown = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!isValidSidecarShape(parsed)) {
          continue
        }

        const nextFilePath = remapPath(parsed.filePath, event)
        const nextContextSet = new Set<string>()
        let contextChanged = false

        for (const ctxPath of parsed.contextPaths) {
          const remappedCtx = remapPath(ctxPath, event)
          if (remappedCtx !== ctxPath) {
            contextChanged = true
          }
          if (remappedCtx !== nextFilePath) {
            nextContextSet.add(remappedCtx)
          } else {
            contextChanged = true
          }
        }

        const nextContextPaths = [...nextContextSet]
        if (nextContextPaths.length !== parsed.contextPaths.length) {
          contextChanged = true
        }

        if (nextFilePath === parsed.filePath && !contextChanged) {
          continue
        }

        const nextSidecar: ArticleSidecar = {
          ...parsed,
          filePath: nextFilePath,
          contextPaths: nextContextPaths,
          updatedAt: nextMonotonicTimestamp(parsed.updatedAt),
        }

        await this.workspaceService.atomicWrite(relPath, `${JSON.stringify(nextSidecar, null, 2)}\n`, {
          allowInternal: true,
        })

        this.broadcastArticleUpdated(nextSidecar.articleId, nextSidecar.filePath, nextSidecar.updatedAt)
      }
    })
  }

  /**
   * Cleans up article index entries, orphaned sidecars, and dangling `contextPaths` references
   * when a file or folder is deleted.
   */
  async handleEntryDeleted(event: WorkspaceEntryDeleteEvent): Promise<void> {
    for (const cachedPath of this.lastKnownContent.keys()) {
      if (matchesDeletedPath(cachedPath, event.path, event.isDirectory)) {
        this.lastKnownContent.delete(cachedPath)
      }
    }

    if (!this.workspaceService.isInitialized()) {
      return
    }

    await this.writeQueue.enqueue(async () => {
      const config = await this.workspaceService.readWorkspaceConfig()
      const now = nextMonotonicTimestamp(config.updatedAt)

      const removedArticleIds = new Set<string>()
      const remainingArticles: Record<string, string> = {}
      let indexChanged = false

      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        if (matchesDeletedPath(articlePath, event.path, event.isDirectory)) {
          removedArticleIds.add(articleId)
          indexChanged = true
        } else {
          remainingArticles[articlePath] = articleId
        }
      }

      if (indexChanged) {
        await this.workspaceService.writeWorkspaceConfig({
          ...config,
          updatedAt: now,
          articles: remainingArticles,
        })
      }

      const stillReferencedIds = new Set(Object.values(remainingArticles))
      for (const removedId of removedArticleIds) {
        if (isValidArticleId(removedId) && !stillReferencedIds.has(removedId)) {
          await this.workspaceService.deleteInternalFile(sidecarRelPath(removedId))
        }
      }

      const sidecarFiles = await this.workspaceService.listInternalDir(ARTICLES_DIR_REL)
      for (const fileName of sidecarFiles) {
        if (!fileName.endsWith(".json")) {
          continue
        }
        const relPath = `${ARTICLES_DIR_REL}/${fileName}`
        const raw = await this.workspaceService.readInternalFile(relPath)
        if (!raw) {
          continue
        }

        let parsed: unknown = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!isValidSidecarShape(parsed)) {
          continue
        }

        const filteredContextPaths = parsed.contextPaths.filter(
          ctxPath => !matchesDeletedPath(ctxPath, event.path, event.isDirectory)
        )
        if (filteredContextPaths.length === parsed.contextPaths.length) {
          continue
        }

        const nextSidecar: ArticleSidecar = {
          ...parsed,
          contextPaths: filteredContextPaths,
          updatedAt: nextMonotonicTimestamp(parsed.updatedAt),
        }
        await this.workspaceService.atomicWrite(relPath, `${JSON.stringify(nextSidecar, null, 2)}\n`, {
          allowInternal: true,
        })

        this.broadcastArticleUpdated(nextSidecar.articleId, nextSidecar.filePath, nextSidecar.updatedAt)
      }
    })
  }

  private async handleWorkspaceEvent(event: WorkspaceLifecycleEvent): Promise<void> {
    if (
      event.type === "workspace:will-switch" ||
      event.type === "workspace:opened" ||
      event.type === "workspace:closed"
    ) {
      // Clear cached Markdown snapshots on workspace transitions so Pass 2b never leaks prose across workspaces.
      this.lastKnownContent.clear()
      return
    }
    if (event.type === "entry:moved") {
      await this.handleEntryMoved(event)
      return
    }
    if (event.type === "entry:deleted") {
      await this.handleEntryDeleted(event)
      return
    }
    if (event.type === "file:written") {
      await this.handleFileWritten(event)
      return
    }
    if (event.type === "files:changed") {
      await this.handleWorkspaceFilesChanged(event.payload)
    }
  }

  private async handleFileWritten(event: WorkspaceFileWriteEvent): Promise<void> {
    if (event.managed) {
      return
    }
    const previousContent = event.previousContent ?? this.lastKnownContent.get(event.path)
    this.lastKnownContent.set(event.path, event.file.content)
    await this.reconcilePersistedOnDiskChange(event.path, event.file.content, previousContent)
  }

  private async handleWorkspaceFilesChanged(payload: SseWorkspaceChangedPayload): Promise<void> {
    for (const item of payload.events) {
      if (item.type !== "change" && item.type !== "add") {
        continue
      }
      if (!/\.(md|markdown)$/i.test(item.path)) {
        continue
      }

      const previousContent = this.lastKnownContent.get(item.path)
      let currentFileContent: string | null = null
      try {
        const file = await this.workspaceService.readFile(item.path)
        currentFileContent = file.content
        this.lastKnownContent.set(item.path, file.content)
      } catch {
        continue
      }

      await this.reconcilePersistedOnDiskChange(item.path, currentFileContent, previousContent)
    }
  }

  private async reconcilePersistedOnDiskChange(
    posixPath: string,
    markdownContent: string,
    previousMarkdown?: string
  ): Promise<void> {
    await this.writeQueue.enqueue(async () => {
      if (!this.workspaceService.isInitialized()) {
        return
      }
      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)
      if (!existing) {
        // Respect lazy sidecar creation: do not create `.loreloom/articles/` for unindexed `.md` files.
        return
      }

      const reconciled = this.sectionReconciler.reconcile(existing.nodes, markdownContent, {
        previousMarkdown,
        adoptDraftOrder: false,
      })
      if (!reconciled.changed) {
        return
      }

      await this.persistSidecar({
        posixPath,
        config,
        existing,
        patch: { nodes: reconciled.nodes },
      })
    })
  }

  private computeCurrentRevision(posixPath: string, existing: ArticleSidecar | null, markdownContent: string): string {
    if (existing !== null) {
      return computeBlueprintRevision(existing)
    }
    const virtualReconciled = this.sectionReconciler.reconcile([], markdownContent, { adoptDraftOrder: false })
    return computeBlueprintRevision({
      ...createVirtualSidecar(posixPath),
      nodes: virtualReconciled.nodes,
    })
  }

  private async persistValidatedBlueprintLocked(params: {
    posixPath: string
    fileContent: string
    config: Awaited<ReturnType<WorkspaceService["readWorkspaceConfig"]>>
    existing: ArticleSidecar | null
    validatedNodes: BlueprintNode[]
    thesis?: string
  }): Promise<ArticleSidecarResponse> {
    const { posixPath, fileContent, config, existing, validatedNodes, thesis } = params
    const existingById = new Map((existing?.nodes ?? []).map(node => [node.id, node]))

    // Pre-reconcile incoming nodes against current Markdown to know which nodes already have prose.
    const probe = this.sectionReconciler.reconcile(validatedNodes, fileContent, { adoptDraftOrder: false })

    const preparedNodes: BlueprintNode[] = validatedNodes.map(incoming => {
      const previous = existingById.get(incoming.id)
      const promptChanged = previous !== undefined && previous.prompt !== incoming.prompt
      const mappedSectionIndex = probe.nodeToSectionIndex[incoming.id]
      const mappedSection =
        mappedSectionIndex !== undefined ? (probe.parsed.sections[mappedSectionIndex] ?? null) : null
      const hasProse =
        (mappedSection !== null && mappedSection.contentHash !== EMPTY_BODY_HASH) ||
        (previous?.anchor !== null && previous?.anchor !== undefined && previous.anchor.contentHash !== EMPTY_BODY_HASH)

      if (promptChanged && hasProse) {
        return {
          ...incoming,
          status: "stale",
        }
      }
      return incoming
    })

    const reconciled = this.sectionReconciler.reconcile(preparedNodes, fileContent, { adoptDraftOrder: false })
    const persisted = await this.persistSidecar({
      posixPath,
      config,
      existing,
      patch: {
        nodes: reconciled.nodes,
        ...(thesis !== undefined ? { thesis } : {}),
      },
    })

    return this.buildArticleResponse(persisted, true, reconciled)
  }

  private async persistSidecar(params: {
    posixPath: string
    config: Awaited<ReturnType<WorkspaceService["readWorkspaceConfig"]>>
    existing: ArticleSidecar | null
    patch: ArticleSidecarPatch
  }): Promise<ArticleSidecar> {
    this.workspaceService.requireInitialized("Article metadata")
    const { posixPath, config, existing, patch } = params
    const now = nextMonotonicTimestamp(existing?.updatedAt)
    const existingId = existing?.articleId || config.articles[posixPath]
    const articleId = isValidArticleId(existingId) ? existingId : generateArticleId()
    const nextChatSessions = patch.chatSessions !== undefined ? patch.chatSessions : existing?.chatSessions
    const nextSidecar: ArticleSidecar = {
      version: 1,
      articleId,
      filePath: posixPath,
      thesis: patch.thesis !== undefined ? patch.thesis : (existing?.thesis ?? ""),
      contextPaths: patch.contextPaths !== undefined ? patch.contextPaths : (existing?.contextPaths ?? []),
      opencodeSessionId:
        patch.opencodeSessionId !== undefined ? patch.opencodeSessionId : (existing?.opencodeSessionId ?? null),
      ...(nextChatSessions && nextChatSessions.length > 0 ? { chatSessions: nextChatSessions } : {}),
      nodes: patch.nodes !== undefined ? patch.nodes : (existing?.nodes ?? []),
      updatedAt: now,
    }

    // Persist the sidecar before indexing it so workspace.json never references a missing file.
    await this.workspaceService.atomicWrite(sidecarRelPath(articleId), `${JSON.stringify(nextSidecar, null, 2)}\n`, {
      allowInternal: true,
    })

    if (config.articles[posixPath] !== articleId) {
      config.articles[posixPath] = articleId
      config.updatedAt = now
      await this.workspaceService.writeWorkspaceConfig(config)
    }

    this.broadcastArticleUpdated(nextSidecar.articleId, nextSidecar.filePath, nextSidecar.updatedAt)

    return nextSidecar
  }

  private broadcastArticleUpdated(articleId: string, filePath: string, updatedAt: string): void {
    const workspacePath = this.workspaceService.getCurrentWorkspace()?.path
    this.sseHub?.broadcast("article:updated", {
      articleId,
      filePath,
      ...(workspacePath ? { workspacePath } : {}),
      updatedAt,
    })
  }

  private async buildArticleResponse(
    sidecar: ArticleSidecar,
    persisted: boolean,
    reconciled: ReconcileResult
  ): Promise<ArticleSidecarResponse> {
    const resolved = await this.resolveContextFiles(sidecar.contextPaths, { excludePath: sidecar.filePath })
    return {
      sidecar,
      revision: computeBlueprintRevision(sidecar),
      persisted,
      resolvedContextFiles: resolved.files,
      contextResolutions: resolved.resolutions,
      articleTitle: reconciled.parsed.title,
      sections: reconciled.parsed.sections,
      sectionGutter: reconciled.sectionGutter,
      orderMatchesDraft: reconciled.orderMatchesDraft,
    }
  }

  private async requireExistingArticlePath(filePath: string): Promise<string> {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new WorkspaceError("Article path is required.", 400)
    }

    const entry = await this.workspaceService.statEntry(filePath)
    if (entry.kind === "missing") {
      throw new WorkspaceError(`Article file not found: ${filePath}`, 404)
    }
    if (entry.kind !== "file") {
      throw new WorkspaceError(`Article path must point to a Markdown (.md) file: ${filePath}`, 400)
    }
    return entry.posixPath
  }

  private async validateContextPaths(rawPaths: string[], activeArticlePath: string): Promise<string[]> {
    const seen = new Set<string>()
    const normalized: string[] = []

    for (const rawPath of rawPaths) {
      const trimmed = rawPath.trim()
      if (!trimmed) {
        continue
      }

      const entry = await this.workspaceService.statEntry(trimmed)
      if (entry.kind === "missing") {
        throw new WorkspaceError(`Context path not found: ${rawPath}`, 404)
      }
      if (entry.posixPath === activeArticlePath || seen.has(entry.posixPath)) {
        continue
      }

      seen.add(entry.posixPath)
      normalized.push(entry.posixPath)
    }

    return normalized
  }

  private async loadPersistedSidecar(posixPath: string): Promise<ArticleSidecar | null> {
    const config = await this.workspaceService.readWorkspaceConfig()
    return this.loadPersistedSidecarFromConfig(posixPath, config.articles)
  }

  private async loadPersistedSidecarFromConfig(
    posixPath: string,
    articleIndex: Record<string, string>
  ): Promise<ArticleSidecar | null> {
    const articleId = articleIndex[posixPath]
    if (!isValidArticleId(articleId)) {
      return null
    }

    const raw = await this.workspaceService.readInternalFile(sidecarRelPath(articleId))
    if (raw === null) {
      return null
    }

    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new WorkspaceError(`Article sidecar metadata is corrupted: ${articleId}`, 500)
    }

    if (!isValidSidecarShape(parsed)) {
      throw new WorkspaceError(`Article sidecar metadata has an invalid format: ${articleId}`, 500)
    }

    return {
      ...parsed,
      filePath: posixPath,
    }
  }
}
