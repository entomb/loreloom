import crypto from "node:crypto"
import type { RejectProposalResponse } from "../../shared/api-contracts.js"
import type { EditProposal } from "../../shared/domain-types.js"
import { AppError } from "../lib/app-error.js"
import { SerialQueue } from "../lib/serial-queue.js"
import type { SseHub } from "../http/sse-hub.js"
import type {
  WorkspaceEntryDeleteEvent,
  WorkspaceEntryMoveEvent,
  WorkspaceLifecycleEvent,
  WorkspaceService,
} from "../workspace/workspace-service.js"
import { assertValidArticleId, isValidArticleId } from "../workspace/workspace-service.js"

const PROPOSALS_DIR_REL = ".loreloom/proposals"
const VALID_PROPOSAL_STATUSES = new Set<EditProposal["status"]>(["pending", "accepted", "rejected"])
const VALID_PROPOSAL_KINDS = new Set<EditProposal["kind"]>(["section", "selection"])

export interface ProposalStoreOptions {
  sseHub?: SseHub
  workspaceService?: WorkspaceService
}

export interface CreateProposalInput {
  articleId: string | null
  filePath: string
  kind: EditProposal["kind"]
  nodeId: string | null
  originalText: string
  proposedText: string
  rationale: string
  occurrenceIndex?: number
  surroundingContext?: string
}

export interface ListProposalsOptions {
  status?: EditProposal["status"]
}

export interface UpdateProposalStatusOptions {
  filePath?: string
}

function generateProposalId(): string {
  return `prop_${crypto.randomBytes(6).toString("hex")}`
}

function proposalsRelPath(articleId: string): string {
  const safeId = assertValidArticleId(articleId)
  return `${PROPOSALS_DIR_REL}/${safeId}.json`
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

function isValidProposal(value: unknown): value is EditProposal {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<EditProposal>
  return (
    typeof candidate.id === "string" &&
    isValidArticleId(candidate.articleId) &&
    typeof candidate.filePath === "string" &&
    candidate.filePath.trim().length > 0 &&
    typeof candidate.kind === "string" &&
    VALID_PROPOSAL_KINDS.has(candidate.kind as EditProposal["kind"]) &&
    (candidate.nodeId === null || typeof candidate.nodeId === "string") &&
    typeof candidate.originalText === "string" &&
    typeof candidate.proposedText === "string" &&
    typeof candidate.rationale === "string" &&
    (candidate.occurrenceIndex === undefined ||
      (typeof candidate.occurrenceIndex === "number" &&
        Number.isInteger(candidate.occurrenceIndex) &&
        candidate.occurrenceIndex >= 0)) &&
    (candidate.surroundingContext === undefined || typeof candidate.surroundingContext === "string") &&
    typeof candidate.status === "string" &&
    VALID_PROPOSAL_STATUSES.has(candidate.status as EditProposal["status"]) &&
    typeof candidate.createdAt === "string"
  )
}

/**
 * Single-responsibility repository for pending and resolved AI edit proposals per article.
 * Persists crash-safe JSON snapshots under `.loreloom/proposals/<article-id>.json`,
 * tracks workspace switches/moves/deletes via `WorkspaceService.subscribe`, and broadcasts SSE updates.
 */
export class ProposalStore {
  private readonly sseHub: SseHub | null
  private readonly workspaceService: WorkspaceService | null
  private readonly unsubscribeWorkspace: (() => void) | null
  private readonly proposalsById = new Map<string, EditProposal>()
  private readonly proposalIdsByArticle = new Map<string, string[]>()
  private readonly hydratedArticleIds = new Set<string>()
  private activeWorkspacePath: string | null = null
  private readonly writeQueue = new SerialQueue()

  constructor(options: ProposalStoreOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.workspaceService = options.workspaceService ?? null
    this.activeWorkspacePath = this.workspaceService?.getCurrentWorkspace()?.path ?? null
    this.unsubscribeWorkspace = this.workspaceService
      ? this.workspaceService.subscribe(event => this.handleWorkspaceEvent(event))
      : null
  }

  /** Detaches workspace lifecycle hooks on shutdown. */
  dispose(): void {
    this.unsubscribeWorkspace?.()
  }

  /** Creates a new pending EditProposal, persists it atomically when in an initialized workspace, and broadcasts SSE. */
  async createProposal(input: CreateProposalInput): Promise<EditProposal> {
    const safeArticleId = input.articleId === null ? null : assertValidArticleId(input.articleId)
    const trimmedFilePath = input.filePath.trim()
    if (!trimmedFilePath) {
      throw new AppError("filePath is required to create an edit proposal.", 400)
    }
    if (!VALID_PROPOSAL_KINDS.has(input.kind)) {
      throw new AppError(`Invalid proposal kind: ${String(input.kind)}`, 400)
    }

    return this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      if (safeArticleId !== null) {
        await this.hydrateArticle(safeArticleId)
      }

      const now = new Date().toISOString()
      const proposal: EditProposal = {
        id: generateProposalId(),
        articleId: safeArticleId,
        filePath: trimmedFilePath,
        kind: input.kind,
        nodeId: input.nodeId,
        originalText: input.originalText,
        proposedText: input.proposedText,
        rationale: input.rationale,
        ...(input.occurrenceIndex !== undefined ? { occurrenceIndex: input.occurrenceIndex } : {}),
        ...(input.surroundingContext !== undefined ? { surroundingContext: input.surroundingContext } : {}),
        status: "pending",
        createdAt: now,
      }

      this.storeInMemory(proposal)
      await this.persistArticleProposals(proposal.articleId)

      const workspacePath = this.workspaceService?.getCurrentWorkspace()?.path
      this.sseHub?.broadcast("proposal:created", {
        proposal: { ...proposal },
        filePath: proposal.filePath,
        ...(workspacePath ? { workspacePath } : {}),
        timestamp: now,
      })

      return { ...proposal }
    })
  }

  /** Returns a proposal by ID from in-memory state, or null when not found. */
  getProposal(id: string): EditProposal | null {
    this.syncWorkspaceScope()
    const found = this.proposalsById.get(id)
    return found ? { ...found } : null
  }

  /** Finds a proposal by ID, hydrating persisted `.loreloom/proposals/*.json` files on demand. */
  async findProposal(id: string): Promise<EditProposal | null> {
    const trimmed = id.trim()
    if (!trimmed) {
      return null
    }
    return this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      const found = await this.findProposalByIdLocked(trimmed)
      return found ? { ...found } : null
    })
  }

  /**
   * Lists proposals for an article by either its durable `articleId` (e.g. `art_...`)
   * or its workspace-relative POSIX `filePath`.
   */
  async listProposals(articlePathOrId: string, options: ListProposalsOptions = {}): Promise<EditProposal[]> {
    this.syncWorkspaceScope()
    const trimmed = articlePathOrId.trim()
    if (!trimmed) {
      return []
    }

    const articleId = await this.resolveArticleId(trimmed)
    const seenIds = new Set<string>()
    const matches: EditProposal[] = []

    if (articleId) {
      await this.hydrateArticle(articleId)
      const ids = this.proposalIdsByArticle.get(articleId) ?? []
      for (const id of ids) {
        const item = this.proposalsById.get(id)
        if (!item) {
          continue
        }
        seenIds.add(item.id)
        if (options.status && item.status !== options.status) {
          continue
        }
        matches.push({ ...item })
      }
    }

    // Also include in-memory plain-folder proposals (articleId === null) matching the filePath.
    for (const proposal of this.proposalsById.values()) {
      if (seenIds.has(proposal.id) || proposal.filePath !== trimmed) {
        continue
      }
      if (options.status && proposal.status !== options.status) {
        continue
      }
      matches.push({ ...proposal })
    }
    return matches
  }

  /** Updates the lifecycle status of an existing proposal and broadcasts `proposal:updated` via SSE. */
  async updateStatus(
    id: string,
    status: EditProposal["status"],
    options: UpdateProposalStatusOptions = {}
  ): Promise<EditProposal> {
    if (!VALID_PROPOSAL_STATUSES.has(status)) {
      throw new AppError(`Invalid proposal status: ${status}`, 400)
    }

    return this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      const existing = await this.findProposalByIdLocked(id)
      if (!existing) {
        throw new AppError(`Edit proposal not found: ${id}`, 404)
      }

      const updated: EditProposal = {
        ...existing,
        ...(options.filePath ? { filePath: options.filePath } : {}),
        status,
      }
      this.proposalsById.set(id, updated)
      await this.persistArticleProposals(updated.articleId)

      this.broadcastProposalUpdated(updated)
      return { ...updated }
    })
  }

  /** Rejects a pending EditProposal without modifying the `.md` file or `.loreloom/history.git`. */
  async rejectProposal(proposalId: string): Promise<RejectProposalResponse> {
    const trimmedId = proposalId.trim()
    if (!trimmedId) {
      throw new AppError("Proposal ID is required.", 400)
    }

    return this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      const existing = await this.findProposalByIdLocked(trimmedId)
      if (!existing) {
        throw new AppError(`Edit proposal not found: ${trimmedId}`, 404)
      }
      if (existing.status !== "pending") {
        throw new AppError(`Edit proposal ${trimmedId} is already ${existing.status}.`, 409, "PROPOSAL_CONFLICT")
      }

      const rejected: EditProposal = {
        ...existing,
        status: "rejected",
      }
      this.proposalsById.set(rejected.id, rejected)
      await this.persistArticleProposals(rejected.articleId)

      this.broadcastProposalUpdated(rejected)
      return {
        proposal: { ...rejected },
      }
    })
  }

  private async handleWorkspaceEvent(event: WorkspaceLifecycleEvent): Promise<void> {
    if (
      event.type === "workspace:will-switch" ||
      event.type === "workspace:opened" ||
      event.type === "workspace:closed"
    ) {
      this.clearCache(event.type === "workspace:opened" ? event.workspace.path : null)
      return
    }
    if (event.type === "entry:moved") {
      await this.handleEntryMoved(event)
      return
    }
    if (event.type === "entry:deleted") {
      await this.handleEntryDeleted(event)
    }
  }

  private async handleEntryMoved(event: WorkspaceEntryMoveEvent): Promise<void> {
    await this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      await this.hydrateAllPersistedArticlesLocked()

      const affectedArticleIds = new Set<string>()
      const updatedProposals: EditProposal[] = []

      for (const [id, proposal] of this.proposalsById.entries()) {
        const nextFilePath = remapPath(proposal.filePath, event)
        if (nextFilePath === proposal.filePath) {
          continue
        }
        const remapped: EditProposal = {
          ...proposal,
          filePath: nextFilePath,
        }
        this.proposalsById.set(id, remapped)
        if (remapped.articleId !== null) {
          affectedArticleIds.add(remapped.articleId)
        }
        updatedProposals.push(remapped)
      }

      for (const articleId of affectedArticleIds) {
        await this.persistArticleProposals(articleId)
      }
      for (const updated of updatedProposals) {
        this.broadcastProposalUpdated(updated)
      }
    })
  }

  private async handleEntryDeleted(event: WorkspaceEntryDeleteEvent): Promise<void> {
    await this.writeQueue.enqueue(async () => {
      this.syncWorkspaceScope()
      await this.hydrateAllPersistedArticlesLocked()

      const affectedArticleIds = new Set<string>()
      const removedIds: string[] = []
      for (const [id, proposal] of this.proposalsById.entries()) {
        if (!matchesDeletedPath(proposal.filePath, event.path, event.isDirectory)) {
          continue
        }
        removedIds.push(id)
        if (proposal.articleId !== null) {
          affectedArticleIds.add(proposal.articleId)
        }
      }
      for (const id of removedIds) {
        this.proposalsById.delete(id)
      }

      for (const articleId of affectedArticleIds) {
        const remainingIds = (this.proposalIdsByArticle.get(articleId) ?? []).filter(id => this.proposalsById.has(id))
        if (remainingIds.length === 0) {
          this.proposalIdsByArticle.delete(articleId)
          if (this.workspaceService?.isInitialized()) {
            await this.workspaceService.deleteInternalFile(proposalsRelPath(articleId))
          }
        } else {
          this.proposalIdsByArticle.set(articleId, remainingIds)
          await this.persistArticleProposals(articleId)
        }
      }
    })
  }

  private broadcastProposalUpdated(proposal: EditProposal): void {
    const workspacePath = this.workspaceService?.getCurrentWorkspace()?.path
    this.sseHub?.broadcast("proposal:updated", {
      proposal: { ...proposal },
      filePath: proposal.filePath,
      ...(workspacePath ? { workspacePath } : {}),
      timestamp: new Date().toISOString(),
    })
  }

  private async findProposalByIdLocked(id: string): Promise<EditProposal | null> {
    const cached = this.proposalsById.get(id)
    if (cached) {
      return cached
    }

    await this.hydrateAllPersistedArticlesLocked()
    return this.proposalsById.get(id) ?? null
  }

  private async hydrateAllPersistedArticlesLocked(): Promise<void> {
    if (!this.workspaceService?.isInitialized()) {
      return
    }
    const files = await this.workspaceService.listInternalDir(PROPOSALS_DIR_REL)
    for (const fileName of files) {
      if (!fileName.endsWith(".json")) {
        continue
      }
      const articleId = fileName.slice(0, -".json".length)
      if (isValidArticleId(articleId)) {
        await this.hydrateArticle(articleId)
      }
    }
  }

  private clearCache(nextWorkspacePath: string | null): void {
    this.activeWorkspacePath = nextWorkspacePath
    this.proposalsById.clear()
    this.proposalIdsByArticle.clear()
    this.hydratedArticleIds.clear()
  }

  private syncWorkspaceScope(): void {
    const currentPath = this.workspaceService?.getCurrentWorkspace()?.path ?? null
    if (currentPath !== this.activeWorkspacePath) {
      this.clearCache(currentPath)
    }
  }

  private async resolveArticleId(articlePathOrId: string): Promise<string | null> {
    if (isValidArticleId(articlePathOrId)) {
      return articlePathOrId
    }
    if (!this.workspaceService?.isInitialized()) {
      return null
    }
    try {
      const config = await this.workspaceService.readWorkspaceConfig()
      const mapped = config.articles[articlePathOrId]
      return isValidArticleId(mapped) ? mapped : null
    } catch {
      return null
    }
  }

  private async hydrateArticle(articleId: string): Promise<void> {
    if (!isValidArticleId(articleId)) {
      return
    }
    if (this.hydratedArticleIds.has(articleId)) {
      return
    }
    this.hydratedArticleIds.add(articleId)

    if (!this.workspaceService?.isInitialized()) {
      return
    }

    const raw = await this.workspaceService.readInternalFile(proposalsRelPath(articleId))
    if (!raw) {
      return
    }

    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(parsed)) {
      return
    }

    for (const item of parsed) {
      if (isValidProposal(item) && !this.proposalsById.has(item.id)) {
        this.storeInMemory(item)
      }
    }
  }

  private storeInMemory(proposal: EditProposal): void {
    this.proposalsById.set(proposal.id, proposal)
    if (proposal.articleId !== null) {
      const existingIds = this.proposalIdsByArticle.get(proposal.articleId) ?? []
      if (!existingIds.includes(proposal.id)) {
        existingIds.push(proposal.id)
        this.proposalIdsByArticle.set(proposal.articleId, existingIds)
      }
    }
  }

  private async persistArticleProposals(articleId: string | null): Promise<void> {
    if (!articleId || !this.workspaceService?.isInitialized()) {
      return
    }
    const ids = this.proposalIdsByArticle.get(articleId) ?? []
    const items = ids.map(id => this.proposalsById.get(id)).filter((item): item is EditProposal => item !== undefined)
    await this.workspaceService.atomicWrite(proposalsRelPath(articleId), `${JSON.stringify(items, null, 2)}\n`, {
      allowInternal: true,
    })
  }
}
