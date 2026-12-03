import crypto from "node:crypto"
import type { AcceptProposalResponse, RejectProposalResponse } from "../shared/api-contracts.js"
import type { EditProposal } from "../shared/domain-types.js"
import type { ArticleStore } from "./article-store.js"
import type { HistoryService } from "./history-service.js"
import { SectionReconciler } from "./section-reconciler.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

const PROPOSALS_DIR_REL = ".loreloom/proposals"
const VALID_PROPOSAL_STATUSES = new Set<EditProposal["status"]>(["pending", "accepted", "rejected"])
const VALID_PROPOSAL_KINDS = new Set<EditProposal["kind"]>(["section", "selection", "full-reorder"])
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/
const MAX_RATIONALE_SUMMARY_LEN = 80

export interface ProposalStoreOptions {
  sseHub?: SseHub
  workspaceService?: WorkspaceService
  articleStore?: ArticleStore
  sectionReconciler?: SectionReconciler
  historyService?: HistoryService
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

function extractLeadingHeadingText(markdown: string): string | null {
  const firstLine = markdown.replaceAll("\r\n", "\n").trimStart().split("\n")[0] ?? ""
  const match = ATX_HEADING_LINE_RE.exec(firstLine)
  if (!match?.[1]) {
    return null
  }
  const heading = match[1].trim()
  return heading.length > 0 ? heading : null
}

function summarizeRationale(rationale: string): string {
  const singleLine = rationale.replace(/\s+/g, " ").trim()
  if (singleLine.length <= MAX_RATIONALE_SUMMARY_LEN) {
    return singleLine
  }
  return `${singleLine.slice(0, MAX_RATIONALE_SUMMARY_LEN - 1)}…`
}

function buildProposalCommitMessage(proposal: EditProposal, label: string): string {
  const summary = summarizeRationale(proposal.rationale)
  return summary ? `AI edit: ${label} (${summary})` : `AI edit: ${label}`
}

function replaceSelectionVerbatim(content: string, originalText: string, proposedText: string): string | null {
  if (!originalText) {
    return null
  }
  const directIdx = content.indexOf(originalText)
  if (directIdx !== -1) {
    return `${content.slice(0, directIdx)}${proposedText}${content.slice(directIdx + originalText.length)}`
  }

  // Fallback for CRLF files when the proposal captured LF line endings.
  if (content.includes("\r\n") && !originalText.includes("\r\n")) {
    const crlfOriginal = originalText.replaceAll("\n", "\r\n")
    const crlfIdx = content.indexOf(crlfOriginal)
    if (crlfIdx !== -1) {
      const crlfProposed = proposedText.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")
      return `${content.slice(0, crlfIdx)}${crlfProposed}${content.slice(crlfIdx + crlfOriginal.length)}`
    }
  }

  return null
}

/**
 * Holds pending and resolved AI edit proposals per article in memory with optional
 * atomic crash-safe persistence under `.loreloom/proposals/<article-id>.json`,
 * applies accepted edits atomically through `SectionReconciler`, `ArticleStore`, and
 * `HistoryService`, and broadcasts lifecycle updates over `SseHub`.
 */
export class ProposalStore {
  private readonly sseHub: SseHub | null
  private readonly workspaceService: WorkspaceService | null
  private readonly articleStore: ArticleStore | null
  private readonly sectionReconciler: SectionReconciler
  private readonly historyService: HistoryService | null
  private readonly proposalsById = new Map<string, EditProposal>()
  private readonly proposalIdsByArticle = new Map<string, string[]>()
  private readonly hydratedArticleIds = new Set<string>()
  private activeWorkspacePath: string | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: ProposalStoreOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.workspaceService = options.workspaceService ?? null
    this.articleStore = options.articleStore ?? null
    this.sectionReconciler = options.sectionReconciler ?? new SectionReconciler()
    this.historyService = options.historyService ?? null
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
      const existing = await this.findProposalByIdLocked(id)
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

  /**
   * Accepts a pending EditProposal: applies the section or selection diff atomically to disk,
   * reconciles the article's Blueprint sidecar to `synced`, records an isolated Git commit in
   * `.loreloom/history.git`, marks the proposal `accepted`, and broadcasts SSE updates.
   */
  async acceptProposal(proposalId: string): Promise<AcceptProposalResponse> {
    const trimmedId = proposalId.trim()
    if (!trimmedId) {
      throw new WorkspaceError("Proposal ID is required.", 400)
    }

    return this.enqueueWrite(async () => {
      this.syncWorkspaceScope()
      const proposal = await this.findProposalByIdLocked(trimmedId)
      if (!proposal) {
        throw new WorkspaceError(`Edit proposal not found: ${trimmedId}`, 404)
      }
      if (proposal.status !== "pending") {
        throw new WorkspaceError(`Edit proposal ${trimmedId} is already ${proposal.status}.`, 409)
      }

      if (!this.workspaceService || !this.articleStore || !this.historyService) {
        throw new WorkspaceError("ProposalStore is not configured with workspace, article, and history services.", 500)
      }

      const filePath = await this.resolveProposalFilePath(proposal)
      const currentFile = await this.workspaceService.readFile(filePath)
      const beforeArticle = await this.articleStore.getSidecar(currentFile.path)

      let updatedMarkdown = currentFile.content
      let commitLabel = currentFile.path

      if (proposal.kind === "section") {
        if (!proposal.nodeId) {
          throw new WorkspaceError(`Section proposal ${proposal.id} is missing nodeId.`, 400)
        }
        const targetNode = beforeArticle.sidecar.nodes.find(node => node.id === proposal.nodeId)
        if (!targetNode) {
          throw new WorkspaceError(`Target blueprint node not found: ${proposal.nodeId}`, 404)
        }

        let nodesForReplace = beforeArticle.sidecar.nodes
        const proposedHeading = extractLeadingHeadingText(proposal.proposedText)
        /*
         * When accepting prose for a previously unanchored (`empty` / `unlinked`) node whose
         * proposed heading text differs from the node title, align the node title before writing
         * so reconciliation links this exact node ID instead of creating a duplicate section.
         */
        if (targetNode.anchor === null && proposedHeading && proposedHeading !== targetNode.title) {
          const alignedNodes = beforeArticle.sidecar.nodes.map(node =>
            node.id === targetNode.id ? { ...node, title: proposedHeading } : node
          )
          const updatedSidecar = await this.articleStore.updateBlueprint(currentFile.path, alignedNodes)
          nodesForReplace = updatedSidecar.sidecar.nodes
        }

        updatedMarkdown = this.sectionReconciler.replaceSectionContent(
          currentFile.content,
          nodesForReplace,
          proposal.nodeId,
          proposal.proposedText
        )
        commitLabel = proposedHeading ?? (targetNode.title || targetNode.id)
      } else if (proposal.kind === "selection") {
        const replaced = replaceSelectionVerbatim(currentFile.content, proposal.originalText, proposal.proposedText)
        if (replaced === null) {
          throw new WorkspaceError(
            "Selected passage no longer matches the file on disk. Revise or regenerate this proposal.",
            409
          )
        }
        updatedMarkdown = replaced
        commitLabel = "selection"
      } else {
        updatedMarkdown = proposal.proposedText
        commitLabel = "reorder"
      }

      const writtenFile = await this.workspaceService.writeFile(currentFile.path, updatedMarkdown, {
        expectedHash: currentFile.hash,
      })

      let reconciledArticle = await this.articleStore.reconcileArticle(writtenFile.path)

      // Ensure accepting a section proposal clears a lingering `stale` flag when prose is present.
      if (proposal.kind === "section" && proposal.nodeId) {
        const matchedNode = reconciledArticle.sidecar.nodes.find(node => node.id === proposal.nodeId)
        if (matchedNode && matchedNode.status === "stale" && matchedNode.anchor !== null) {
          const syncedNodes = reconciledArticle.sidecar.nodes.map(node =>
            node.id === proposal.nodeId ? { ...node, status: "synced" as const } : node
          )
          reconciledArticle = await this.articleStore.updateBlueprint(writtenFile.path, syncedNodes)
        }
      }

      if (reconciledArticle.sidecar.updatedAt === beforeArticle.sidecar.updatedAt) {
        this.sseHub?.broadcast("article:updated", {
          articleId: reconciledArticle.sidecar.articleId || proposal.articleId,
          filePath: writtenFile.path,
          updatedAt: reconciledArticle.sidecar.updatedAt || new Date().toISOString(),
        })
      }

      const commitMessage = buildProposalCommitMessage(proposal, commitLabel)
      const historyResult = await this.historyService.commitFile(writtenFile.path, commitMessage)

      const acceptedProposal: EditProposal = {
        ...proposal,
        filePath: writtenFile.path,
        status: "accepted",
      }
      this.proposalsById.set(acceptedProposal.id, acceptedProposal)
      await this.persistArticleProposals(acceptedProposal.articleId)

      this.sseHub?.broadcast("proposal:updated", {
        proposal: { ...acceptedProposal },
        filePath: writtenFile.path,
        timestamp: new Date().toISOString(),
      })

      return {
        proposal: { ...acceptedProposal },
        file: writtenFile,
        article: reconciledArticle,
        historyEntry: historyResult.entry,
      }
    })
  }

  /** Rejects a pending EditProposal without modifying the `.md` file or `.loreloom/history.git`. */
  async rejectProposal(proposalId: string): Promise<RejectProposalResponse> {
    const trimmedId = proposalId.trim()
    if (!trimmedId) {
      throw new WorkspaceError("Proposal ID is required.", 400)
    }

    return this.enqueueWrite(async () => {
      this.syncWorkspaceScope()
      const existing = await this.findProposalByIdLocked(trimmedId)
      if (!existing) {
        throw new WorkspaceError(`Edit proposal not found: ${trimmedId}`, 404)
      }
      if (existing.status !== "pending") {
        throw new WorkspaceError(`Edit proposal ${trimmedId} is already ${existing.status}.`, 409)
      }

      const rejected: EditProposal = {
        ...existing,
        status: "rejected",
      }
      this.proposalsById.set(rejected.id, rejected)
      await this.persistArticleProposals(rejected.articleId)

      this.sseHub?.broadcast("proposal:updated", {
        proposal: { ...rejected },
        filePath: rejected.filePath ?? "",
        timestamp: new Date().toISOString(),
      })

      return {
        proposal: { ...rejected },
      }
    })
  }

  private async findProposalByIdLocked(id: string): Promise<EditProposal | null> {
    const cached = this.proposalsById.get(id)
    if (cached) {
      return cached
    }

    if (!this.workspaceService?.getCurrentWorkspace()) {
      return null
    }

    // Hydrate persisted proposal files on demand so accept/reject survives server restarts.
    const files = await this.workspaceService.listInternalDir(PROPOSALS_DIR_REL)
    for (const fileName of files) {
      if (!fileName.endsWith(".json")) {
        continue
      }
      const articleId = fileName.slice(0, -".json".length)
      if (articleId) {
        await this.hydrateArticle(articleId)
      }
    }

    return this.proposalsById.get(id) ?? null
  }

  private async resolveProposalFilePath(proposal: EditProposal): Promise<string> {
    if (proposal.filePath && proposal.filePath.trim().length > 0) {
      return proposal.filePath
    }
    if (this.workspaceService?.getCurrentWorkspace()) {
      const config = await this.workspaceService.readWorkspaceConfig()
      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        if (articleId === proposal.articleId) {
          return articlePath
        }
      }
    }
    throw new WorkspaceError(`Unable to resolve article file path for proposal ${proposal.id}.`, 404)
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
