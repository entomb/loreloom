import crypto from "node:crypto"
import type { EditProposal } from "../shared/domain-types.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

const PROPOSALS_DIR_REL = ".loreloom/proposals"
const VALID_PROPOSAL_STATUSES = new Set<EditProposal["status"]>(["pending", "accepted", "rejected"])
const VALID_PROPOSAL_KINDS = new Set<EditProposal["kind"]>(["section", "selection", "full-reorder"])

export interface ProposalStoreOptions {
  sseHub?: SseHub
  workspaceService?: WorkspaceService
}

export interface CreateProposalInput {
  articleId: string
  filePath: string
  kind: EditProposal["kind"]
  nodeId: string | null
  originalText: string
  proposedText: string
  rationale: string
}

export interface ListProposalsOptions {
  status?: EditProposal["status"]
}

function generateProposalId(): string {
  return `prop_${crypto.randomBytes(6).toString("hex")}`
}

function proposalsRelPath(articleId: string): string {
  return `${PROPOSALS_DIR_REL}/${articleId}.json`
}

function isValidProposal(value: unknown): value is EditProposal {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<EditProposal>
  return (
    typeof candidate.id === "string" &&
    typeof candidate.articleId === "string" &&
    (candidate.filePath === undefined || typeof candidate.filePath === "string") &&
    typeof candidate.kind === "string" &&
    VALID_PROPOSAL_KINDS.has(candidate.kind as EditProposal["kind"]) &&
    (candidate.nodeId === null || typeof candidate.nodeId === "string") &&
    typeof candidate.originalText === "string" &&
    typeof candidate.proposedText === "string" &&
    typeof candidate.rationale === "string" &&
    typeof candidate.status === "string" &&
    VALID_PROPOSAL_STATUSES.has(candidate.status as EditProposal["status"]) &&
    typeof candidate.createdAt === "string"
  )
}

/**
 * Holds pending and resolved AI edit proposals per article in memory with optional
 * atomic crash-safe persistence under `.loreloom/proposals/<article-id>.json`,
 * broadcasting lifecycle updates over `SseHub`.
 */
export class ProposalStore {
  private readonly sseHub: SseHub | null
  private readonly workspaceService: WorkspaceService | null
  private readonly proposalsById = new Map<string, EditProposal>()
  private readonly proposalIdsByArticle = new Map<string, string[]>()
  private readonly hydratedArticleIds = new Set<string>()
  private activeWorkspacePath: string | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: ProposalStoreOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.workspaceService = options.workspaceService ?? null
  }

  /** Creates a new pending EditProposal, persists it atomically when a workspace is open, and broadcasts SSE. */
  async createProposal(input: CreateProposalInput): Promise<EditProposal> {
    if (!input.articleId.trim()) {
      throw new WorkspaceError("articleId is required to create an edit proposal.", 400)
    }
    if (!input.filePath.trim()) {
      throw new WorkspaceError("filePath is required to create an edit proposal.", 400)
    }

    return this.enqueueWrite(async () => {
      this.syncWorkspaceScope()
      await this.hydrateArticle(input.articleId)

      const now = new Date().toISOString()
      const proposal: EditProposal = {
        id: generateProposalId(),
        articleId: input.articleId,
        filePath: input.filePath,
        kind: input.kind,
        nodeId: input.nodeId,
        originalText: input.originalText,
        proposedText: input.proposedText,
        rationale: input.rationale,
        status: "pending",
        createdAt: now,
      }

      this.storeInMemory(proposal)
      await this.persistArticleProposals(proposal.articleId)

      this.sseHub?.broadcast("proposal:created", {
        proposal: { ...proposal },
        filePath: input.filePath,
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
    if (articleId) {
      await this.hydrateArticle(articleId)
      const ids = this.proposalIdsByArticle.get(articleId) ?? []
      return ids
        .map(id => this.proposalsById.get(id))
        .filter((item): item is EditProposal => item !== undefined)
        .filter(item => (options.status ? item.status === options.status : true))
        .map(item => ({ ...item }))
    }

    // Fallback when matching by filePath for in-memory proposals created without workspace config lookup.
    const matches: EditProposal[] = []
    for (const proposal of this.proposalsById.values()) {
      if (proposal.filePath !== trimmed) {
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
  async updateStatus(id: string, status: EditProposal["status"]): Promise<EditProposal> {
    if (!VALID_PROPOSAL_STATUSES.has(status)) {
      throw new WorkspaceError(`Invalid proposal status: ${status}`, 400)
    }

    return this.enqueueWrite(async () => {
      this.syncWorkspaceScope()
      const existing = this.proposalsById.get(id)
      if (!existing) {
        throw new WorkspaceError(`Edit proposal not found: ${id}`, 404)
      }

      const updated: EditProposal = {
        ...existing,
        status,
      }
      this.proposalsById.set(id, updated)
      await this.persistArticleProposals(updated.articleId)

      this.sseHub?.broadcast("proposal:updated", {
        proposal: { ...updated },
        filePath: updated.filePath ?? "",
        timestamp: new Date().toISOString(),
      })

      return { ...updated }
    })
  }

  private syncWorkspaceScope(): void {
    const currentPath = this.workspaceService?.getCurrentWorkspace()?.path ?? null
    if (currentPath !== this.activeWorkspacePath) {
      this.activeWorkspacePath = currentPath
      this.proposalsById.clear()
      this.proposalIdsByArticle.clear()
      this.hydratedArticleIds.clear()
    }
  }

  private async resolveArticleId(articlePathOrId: string): Promise<string | null> {
    if (this.proposalIdsByArticle.has(articlePathOrId) || articlePathOrId.startsWith("art_")) {
      return articlePathOrId
    }
    if (!this.workspaceService?.getCurrentWorkspace()) {
      return null
    }
    try {
      const config = await this.workspaceService.readWorkspaceConfig()
      return config.articles[articlePathOrId] ?? null
    } catch {
      return null
    }
  }

  private async hydrateArticle(articleId: string): Promise<void> {
    if (this.hydratedArticleIds.has(articleId)) {
      return
    }
    this.hydratedArticleIds.add(articleId)

    if (!this.workspaceService?.getCurrentWorkspace()) {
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
    const existingIds = this.proposalIdsByArticle.get(proposal.articleId) ?? []
    if (!existingIds.includes(proposal.id)) {
      existingIds.push(proposal.id)
      this.proposalIdsByArticle.set(proposal.articleId, existingIds)
    }
  }

  private async persistArticleProposals(articleId: string): Promise<void> {
    if (!this.workspaceService?.getCurrentWorkspace()) {
      return
    }
    const ids = this.proposalIdsByArticle.get(articleId) ?? []
    const items = ids.map(id => this.proposalsById.get(id)).filter((item): item is EditProposal => item !== undefined)
    await this.workspaceService.atomicWrite(proposalsRelPath(articleId), `${JSON.stringify(items, null, 2)}\n`, {
      allowInternal: true,
    })
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }
}
