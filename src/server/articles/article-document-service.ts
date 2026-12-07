import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  AcceptAllProposalsRequest,
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  ArticleSidecarResponse,
  DeleteSectionResponse,
  FailedProposalItem,
  HistoryCheckpointResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryListResponse,
  HistoryRestoreResponse,
  ProposalListResponse,
  RejectProposalResponse,
  ReorderDraftResponse,
  WorkspaceFileResponse,
} from "../../shared/api-contracts.js"
import type {
  BlueprintNode,
  EditProposal,
  HistoryEntry,
  ParsedMarkdownSection,
  SectionGutterItem,
} from "../../shared/domain-types.js"
import type { ArticleStore, ReconcileArticleOptions } from "./article-store.js"
import type { HistoryService } from "../workspace/history-service.js"
import { AppError, FileConflictError } from "../lib/app-error.js"
import { KeyedLock } from "../lib/serial-queue.js"
import type { ProposalStore } from "./proposal-store.js"
import type { BlueprintOperation } from "./blueprint-operations.js"
import {
  applyBlueprintOperations as applyBlueprintTreeOperations,
  collectSubtreeIds,
  orderBlueprintNodesPreOrder,
} from "./blueprint-operations.js"
import { ensureSectionHeading, extractLeadingHeadingText } from "./markdown-section-parser.js"
import { SectionReconciler } from "./section-reconciler.js"
import type { SettingsService } from "../studio/settings-service.js"
import type { SseHub } from "../http/sse-hub.js"
import type { WorkspaceService } from "../workspace/workspace-service.js"

const MAX_RATIONALE_SUMMARY_LEN = 80

export interface ArticleDocumentServiceOptions {
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  proposalStore: ProposalStore
  historyService?: HistoryService
  settingsService?: SettingsService
  sectionReconciler?: SectionReconciler
  sseHub?: SseHub
}

export interface SaveDraftParams {
  path: string
  content: string
  expectedHash?: string
  saveSource?: "manual" | "autosave"
  workspacePath?: string
}

export interface UpdateBlueprintParams {
  path: string
  nodes: BlueprintNode[]
  thesis?: string
  expectedRevision?: string
  workspacePath?: string
}

export interface ReorderDraftParams {
  path: string
  expectedHash?: string
  workspacePath?: string
}

export interface DeleteSectionParams {
  path: string
  nodeId: string
  expectedHash?: string
  expectedRevision?: string
  workspacePath?: string
}

export interface RestoreRevisionParams {
  path: string
  sha: string
  expectedHash?: string
  workspacePath?: string
}

export interface AcceptProposalOptions {
  workspacePath?: string
}

export interface ProposeSectionEditParams {
  articlePath: string
  nodeId: string
  markdown: string
  rationale: string
}

export interface ProposeSelectionEditParams {
  articlePath: string
  originalText: string
  replacementText: string
  rationale: string
  occurrenceIndex?: number
  surroundingContext?: string
}

export interface SelectionMatchRange {
  start: number
  end: number
  isLineEndingAdapted: boolean
}

interface PreparedMarkdownMutation {
  changed: boolean
  nextContent?: string
  preSnapshotMessage?: string
  postCommitMessage?: string
  alignNodeTitle?: { nodeId: string; title: string }
  clearStaleNodeId?: string
  ensurePersisted?: boolean
  alwaysBroadcast?: boolean
}

interface MarkdownMutationResult {
  file: WorkspaceFileResponse
  article: ArticleSidecarResponse | null
  changed: boolean
  historyEntry: HistoryEntry | null
  historyWarning?: string
}

function expandHomeDir(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (trimmed === "~") {
    return os.homedir()
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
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

function normalizeSectionForFreshness(markdown: string): string {
  const withoutBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  return withoutBom
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim()
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

function formatErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function appendWarning(existing: string | undefined, addition: string): string {
  return existing ? `${existing}; ${addition}` : addition
}

/**
 * Finds all non-overlapping verbatim occurrences of `originalText` in `content`,
 * falling back to consistent LF/CRLF line-ending adaptation so proposal creation
 * and proposal acceptance behave identically on LF and CRLF files.
 */
export function findSelectionMatchRanges(content: string, originalText: string): SelectionMatchRange[] {
  if (!originalText) {
    return []
  }

  const collect = (needle: string, isLineEndingAdapted: boolean): SelectionMatchRange[] => {
    const matches: SelectionMatchRange[] = []
    let offset = 0
    while (offset <= content.length - needle.length) {
      const idx = content.indexOf(needle, offset)
      if (idx === -1) {
        break
      }
      matches.push({ start: idx, end: idx + needle.length, isLineEndingAdapted })
      offset = idx + needle.length
    }
    return matches
  }

  const direct = collect(originalText, false)
  if (direct.length > 0) {
    return direct
  }

  const fileUsesCrlf = content.includes("\r\n")
  const adapted = fileUsesCrlf
    ? originalText.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")
    : originalText.replaceAll("\r\n", "\n")

  if (adapted !== originalText) {
    return collect(adapted, true)
  }

  return []
}

function matchContainsSurroundingContext(params: {
  content: string
  match: SelectionMatchRange
  originalText: string
  surroundingContext: string
}): boolean {
  const { content, match, originalText, surroundingContext } = params
  const normalizedContext = surroundingContext.replaceAll("\r\n", "\n").trim()
  if (!normalizedContext) {
    return false
  }
  const normalizedOriginal = originalText.replaceAll("\r\n", "\n")

  // When surroundingContext includes originalText, align exact prefix/suffix directly around this match.
  const alignedOffsets: number[] = []
  let searchFrom = 0
  while (normalizedOriginal.length > 0 && searchFrom <= normalizedContext.length - normalizedOriginal.length) {
    const idx = normalizedContext.indexOf(normalizedOriginal, searchFrom)
    if (idx === -1) {
      break
    }
    alignedOffsets.push(idx)
    searchFrom = idx + 1
  }

  if (alignedOffsets.length > 0) {
    const rawBefore = content.slice(0, match.start).replaceAll("\r\n", "\n")
    const rawAfter = content.slice(match.end).replaceAll("\r\n", "\n")
    for (const offset of alignedOffsets) {
      const expectedBefore = normalizedContext.slice(0, offset)
      const expectedAfter = normalizedContext.slice(offset + normalizedOriginal.length)
      if (rawBefore.endsWith(expectedBefore) && rawAfter.startsWith(expectedAfter)) {
        return true
      }
    }
    return false
  }

  // Otherwise check the immediate surrounding lines/window around this occurrence without spanning faraway matches.
  const windowStart = Math.max(0, match.start - normalizedContext.length - 16)
  const windowEnd = Math.min(content.length, match.end + normalizedContext.length + 16)
  const windowText = content.slice(windowStart, windowEnd).replaceAll("\r\n", "\n")
  return windowText.includes(normalizedContext)
}

function applySelectionReplacement(content: string, match: SelectionMatchRange, proposedText: string): string {
  let replacement = proposedText
  if (match.isLineEndingAdapted) {
    replacement = content.includes("\r\n")
      ? proposedText.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")
      : proposedText.replaceAll("\r\n", "\n")
  }
  return `${content.slice(0, match.start)}${replacement}${content.slice(match.end)}`
}

/**
 * Single top-level server coordinator for all `.md` writes, Blueprint updates, section reorders,
 * AI edit proposal creation/acceptance, and isolated Git history restores.
 *
 * Enforces a strict top-down lock DAG (`ArticleDocumentService -> WorkspaceService -> ArticleStore
 * -> ProposalStore -> HistoryService`) so concurrent mutations never deadlock, every overwrite
 * pre-snapshots dirty on-disk prose, and reconciliation runs once per disk write.
 */
export class ArticleDocumentService {
  private readonly workspaceService: WorkspaceService
  private readonly articleStore: ArticleStore
  private readonly proposalStore: ProposalStore
  private readonly historyService: HistoryService | null
  private readonly settingsService: SettingsService | null
  private readonly sectionReconciler: SectionReconciler
  private readonly articleLock = new KeyedLock()

  constructor(options: ArticleDocumentServiceOptions) {
    this.workspaceService = options.workspaceService
    this.articleStore = options.articleStore
    this.proposalStore = options.proposalStore
    this.historyService = options.historyService ?? null
    this.settingsService = options.settingsService ?? null
    this.sectionReconciler = options.sectionReconciler ?? new SectionReconciler()
  }

  /** Loads and reconciles an article sidecar (preserving lazy sidecar creation). */
  async getArticle(filePath: string): Promise<ArticleSidecarResponse> {
    return this.articleStore.getSidecar(filePath)
  }

  /** Updates attached context paths and optional thesis under the per-article lock. */
  async updateContext(filePath: string, contextPaths: string[], thesis?: string): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Context attachments")
    const posixPath = await this.workspaceService.normalizeRelativePath(filePath)
    return this.articleLock.enqueue(this.lockKey(posixPath), () =>
      this.articleStore.updateContext(posixPath, contextPaths, thesis)
    )
  }

  /**
   * Saves Blueprint Tree edits under the per-article lock with optional workspace fencing
   * and optimistic `expectedRevision` conflict detection (HTTP 409 `BLUEPRINT_CONFLICT`).
   */
  async updateBlueprint(params: UpdateBlueprintParams): Promise<ArticleSidecarResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    this.workspaceService.requireInitialized("Blueprints")
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)
    return this.articleLock.enqueue(this.lockKey(posixPath), () =>
      this.articleStore.updateBlueprint(posixPath, params.nodes, {
        thesis: params.thesis,
        expectedRevision: params.expectedRevision,
      })
    )
  }

  /**
   * Atomically applies structured MCP Blueprint operations under the exact same per-article lock
   * as UI blueprint saves so concurrent edits serialize without lost updates.
   */
  async applyBlueprintOperations(
    filePath: string,
    operations: readonly BlueprintOperation[],
    thesis?: string
  ): Promise<ArticleSidecarResponse> {
    this.workspaceService.requireInitialized("Blueprints")
    const posixPath = await this.workspaceService.normalizeRelativePath(filePath)
    return this.articleLock.enqueue(this.lockKey(posixPath), () =>
      this.articleStore.applyBlueprintOperations(posixPath, operations, thesis)
    )
  }

  /** Explicitly reconciles an article sidecar against disk under the per-article lock. */
  async reconcileArticle(filePath: string, options: ReconcileArticleOptions = {}): Promise<ArticleSidecarResponse> {
    const posixPath = await this.workspaceService.normalizeRelativePath(filePath)
    return this.articleLock.enqueue(this.lockKey(posixPath), () =>
      this.articleStore.reconcileArticle(posixPath, options)
    )
  }

  /**
   * Saves a Markdown draft with workspace fencing, `expectedHash` conflict protection,
   * pre-overwrite dirty snapshot to `.loreloom/history.git`, single-pass reconciliation,
   * and optional post-save auto-checkpoint.
   */
  async saveDraft(params: SaveDraftParams): Promise<WorkspaceFileResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)

    let shouldAutoCheckpoint = false
    if (this.workspaceService.isInitialized() && params.saveSource !== "autosave" && this.settingsService) {
      const currentSettings = await this.settingsService.getSettings().catch(() => null)
      shouldAutoCheckpoint = Boolean(currentSettings?.settings.editor.autoCheckpointOnSave)
    }

    const result = await this.mutateMarkdownDocument({
      posixPath,
      expectedHash: params.expectedHash,
      reconcileOnWrite: true,
      prepare: async currentFile => {
        if (currentFile.content === params.content) {
          return { changed: false }
        }
        return {
          changed: true,
          nextContent: params.content,
          preSnapshotMessage: `Snapshot before save: ${posixPath}`,
          ...(shouldAutoCheckpoint ? { postCommitMessage: `Auto-checkpoint on save: ${posixPath}` } : {}),
        }
      },
    })

    // When content was unchanged on a manual save with auto-checkpoint enabled, still checkpoint if dirty.
    if (!result.changed && shouldAutoCheckpoint && this.historyService) {
      await this.historyService
        .commitFile(result.file.path, `Auto-checkpoint on save: ${result.file.path}`)
        .catch(error => {
          console.warn("Auto-checkpoint on save failed:", formatErrorReason(error))
        })
    }

    return result.file
  }

  /**
   * Deterministically reorders Markdown sections to match the Blueprint Tree under the per-article lock,
   * snapshotting dirty un-checkpointed edits beforehand, writing atomically, reconciling once, and committing.
   */
  async reorderDraft(params: ReorderDraftParams): Promise<ReorderDraftResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    this.workspaceService.requireInitialized("Blueprint draft reordering")
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)

    let unchangedArticle: ArticleSidecarResponse | null = null
    const result = await this.mutateMarkdownDocument({
      posixPath,
      expectedHash: params.expectedHash,
      reconcileOnWrite: true,
      prepare: async currentFile => {
        const beforeArticle = await this.articleStore.getSidecar(posixPath)
        if (!beforeArticle.persisted || beforeArticle.sidecar.nodes.length === 0) {
          unchangedArticle = beforeArticle
          return { changed: false }
        }

        const reorderedMarkdown = this.sectionReconciler.reorderMarkdownSections(
          currentFile.content,
          beforeArticle.sidecar.nodes
        )
        if (reorderedMarkdown === currentFile.content) {
          unchangedArticle = beforeArticle
          return { changed: false }
        }

        return {
          changed: true,
          nextContent: reorderedMarkdown,
          preSnapshotMessage: `Snapshot before reorder: ${posixPath}`,
          postCommitMessage: `Reorder sections in ${posixPath}`,
          ensurePersisted: true,
          alwaysBroadcast: true,
        }
      },
    })

    const article = result.article ?? unchangedArticle ?? (await this.articleStore.getSidecar(posixPath))
    return {
      file: result.file,
      article,
      changed: result.changed,
      ...(result.historyWarning ? { historyWarning: result.historyWarning } : {}),
    }
  }

  /**
   * Atomically deletes a Blueprint section (and its descendants) along with any linked Markdown lines
   * under the per-article lock, snapshotting dirty `.md` edits beforehand and recording a History commit
   * when disk content changes so auto-sync never resurrects deleted headings or stubs.
   */
  async deleteSection(params: DeleteSectionParams): Promise<DeleteSectionResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    this.workspaceService.requireInitialized("Blueprints")
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)

    return this.articleLock.enqueue(this.lockKey(posixPath), async () => {
      const currentFile = await this.workspaceService.readFile(posixPath)
      if (params.expectedHash !== undefined && currentFile.hash !== params.expectedHash) {
        throw new FileConflictError("File was modified externally since it was last loaded.", currentFile)
      }

      const beforeArticle = await this.articleStore.getSidecar(posixPath)
      if (params.expectedRevision !== undefined && beforeArticle.revision !== params.expectedRevision) {
        throw new AppError(
          "Blueprint was modified by another edit. Reload the latest outline before deleting.",
          409,
          "BLUEPRINT_CONFLICT"
        )
      }

      const targetNode = beforeArticle.sidecar.nodes.find(node => node.id === params.nodeId)
      if (!targetNode) {
        throw new AppError(`Blueprint node not found: ${params.nodeId}`, 404, "NOT_FOUND")
      }

      const removeIds = collectSubtreeIds(beforeArticle.sidecar.nodes, params.nodeId)
      const remainingNodes = applyBlueprintTreeOperations(beforeArticle.sidecar.nodes, [
        { op: "remove", nodeId: params.nodeId, removeChildren: true },
      ])
      const nextContent = this.sectionReconciler.removeSectionsFromMarkdown(
        currentFile.content,
        beforeArticle.sidecar.nodes,
        removeIds
      )

      if (nextContent === currentFile.content) {
        const updatedArticle = await this.articleStore.updateBlueprint(posixPath, remainingNodes)
        return {
          file: currentFile,
          article: updatedArticle,
          changed: false,
        }
      }

      let historyWarning: string | undefined = undefined
      const sectionLabel = targetNode.title.trim() || targetNode.id

      if (this.historyService) {
        try {
          await this.historyService.snapshotIfDirty(posixPath, `Snapshot before deleting section: ${sectionLabel}`)
        } catch (error) {
          const message = `Pre-overwrite history snapshot failed: ${formatErrorReason(error)}`
          console.warn(message)
          historyWarning = appendWarning(historyWarning, message)
        }
      }

      const writtenFile = await this.workspaceService.writeFile(posixPath, nextContent, {
        expectedHash: currentFile.hash,
        managed: true,
      })

      // Persist remaining nodes against the newly written `.md` so reconciliation never resurrects deleted headings.
      const updatedArticle = await this.articleStore.updateBlueprint(posixPath, remainingNodes)

      if (this.historyService) {
        try {
          await this.historyService.commitFile(writtenFile.path, `Delete section: ${sectionLabel}`)
        } catch (error) {
          const message = `History checkpoint failed after deleting section in ${writtenFile.path}: ${formatErrorReason(error)}`
          console.warn(message)
          historyWarning = appendWarning(historyWarning, message)
        }
      }

      return {
        file: writtenFile,
        article: updatedArticle,
        changed: true,
        ...(historyWarning ? { historyWarning } : {}),
      }
    })
  }

  /**
   * Restores a historical revision non-destructively under the per-article lock:
   * verifies workspace & `expectedHash`, snapshots any dirty un-checkpointed edits before overwriting,
   * writes historical content atomically, reconciles once, and records a forward restore commit.
   */
  async restoreRevision(params: RestoreRevisionParams): Promise<HistoryRestoreResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    this.workspaceService.requireInitialized("Article history")
    const historyService = this.requireHistoryService()
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)

    let restoredFromSha = ""
    const result = await this.mutateMarkdownDocument({
      posixPath,
      expectedHash: params.expectedHash,
      reconcileOnWrite: true,
      prepare: async () => {
        const snapshot = await historyService.readRevisionSnapshot(posixPath, params.sha)
        restoredFromSha = snapshot.fullSha
        return {
          changed: true,
          nextContent: snapshot.content,
          preSnapshotMessage: `Snapshot before restore: ${posixPath}`,
          postCommitMessage: `Restore ${posixPath} to ${snapshot.shortSha}`,
          alwaysBroadcast: true,
        }
      },
    })

    const article = result.article ?? (await this.articleStore.getSidecar(posixPath))
    return {
      file: result.file,
      article,
      restoredFromSha,
      entry: result.historyEntry,
      ...(result.historyWarning ? { historyWarning: result.historyWarning } : {}),
    }
  }

  /**
   * Accepts a pending EditProposal under the per-article lock:
   * validates section freshness (H1) or disambiguated selection match (H5/NEW-9),
   * snapshots dirty on-disk content beforehand (C1#2/H8), writes atomically, reconciles once (NEW-6),
   * commits post-edit history with non-fatal warning handling (L1), and marks the proposal `accepted`.
   */
  async acceptProposal(proposalId: string, options: AcceptProposalOptions = {}): Promise<AcceptProposalResponse> {
    const trimmedId = proposalId.trim()
    if (!trimmedId) {
      throw new AppError("Proposal ID is required.", 400, "VALIDATION_ERROR")
    }
    await this.assertWorkspaceMatch(options.workspacePath)

    const initialProposal = await this.proposalStore.findProposal(trimmedId)
    if (!initialProposal) {
      throw new AppError(`Edit proposal not found: ${trimmedId}`, 404, "NOT_FOUND")
    }
    if (initialProposal.status !== "pending") {
      throw new AppError(`Edit proposal ${trimmedId} is already ${initialProposal.status}.`, 409, "PROPOSAL_CONFLICT")
    }

    const filePath = await this.resolveProposalFilePath(initialProposal)
    const posixPath = await this.workspaceService.normalizeRelativePath(filePath)

    return this.articleLock.enqueue(this.lockKey(posixPath), async () => {
      const proposal = await this.proposalStore.findProposal(trimmedId)
      if (!proposal) {
        throw new AppError(`Edit proposal not found: ${trimmedId}`, 404, "NOT_FOUND")
      }
      if (proposal.status !== "pending") {
        throw new AppError(`Edit proposal ${trimmedId} is already ${proposal.status}.`, 409, "PROPOSAL_CONFLICT")
      }

      if (proposal.kind === "section" && !this.workspaceService.isInitialized()) {
        this.workspaceService.requireInitialized("Blueprint section edits")
      }

      const currentFile = await this.workspaceService.readFile(posixPath)
      const beforeArticle = await this.articleStore.getSidecar(currentFile.path)

      const applied = this.applySingleProposalToBuffer({
        workingContent: currentFile.content,
        workingNodes: beforeArticle.sidecar.nodes,
        workingSections: beforeArticle.sections,
        workingGutter: beforeArticle.sectionGutter,
        proposal,
        filePath: currentFile.path,
      })

      const isInitialized = this.workspaceService.isInitialized()
      const mutation = await this.executeLockedMarkdownMutation({
        posixPath: currentFile.path,
        currentFile,
        nextContent: applied.nextContent,
        preSnapshotMessage: `Snapshot before AI edit: ${applied.commitLabel}`,
        postCommitMessage: buildProposalCommitMessage(proposal, applied.commitLabel),
        reconcileOnWrite: true,
        alignNodeTitle: applied.alignNodeTitle,
        clearStaleNodeId: applied.clearStaleNodeId,
        ensurePersisted: isInitialized,
        alwaysBroadcast: isInitialized,
      })

      // L1: Always transition the proposal to `accepted` once disk write succeeds; never strand it `pending`.
      const acceptedProposal = await this.proposalStore.updateStatus(proposal.id, "accepted", {
        filePath: mutation.file.path,
      })

      return {
        proposal: acceptedProposal,
        file: mutation.file,
        article: mutation.article ?? (await this.articleStore.getSidecar(mutation.file.path)),
        historyEntry: mutation.historyEntry,
        ...(mutation.historyWarning ? { historyWarning: mutation.historyWarning } : {}),
      }
    })
  }

  /**
   * Accepts all pending EditProposals for one article in a single locked batch:
   * one pre-batch Git snapshot, sequential in-memory application with partial-conflict
   * tolerance, a single atomic disk write + reconcile + history commit, then status updates.
   */
  async acceptAllProposals(params: AcceptAllProposalsRequest): Promise<AcceptAllProposalsResponse> {
    await this.assertWorkspaceMatch(params.workspacePath)
    const posixPath = await this.workspaceService.normalizeRelativePath(params.path)

    return this.articleLock.enqueue(this.lockKey(posixPath), async () => {
      const pending = await this.proposalStore.listProposals(posixPath, { status: "pending" })

      let ordered: EditProposal[] = [...pending]
      const failed: FailedProposalItem[] = []
      if (params.proposalIds !== undefined) {
        const pendingById = new Map(pending.map(item => [item.id, item]))
        ordered = []
        for (const rawId of params.proposalIds) {
          const id = rawId.trim()
          const match = pendingById.get(id)
          if (!match) {
            failed.push({
              proposalId: id,
              error: "Proposal is no longer pending",
              code: "PROPOSAL_CONFLICT",
            })
            continue
          }
          ordered.push(match)
        }
      }

      const currentFile = await this.workspaceService.readFile(posixPath)
      const currentArticle = await this.articleStore.getSidecar(currentFile.path)

      if (ordered.length === 0) {
        return {
          path: posixPath,
          accepted: [],
          failed,
          file: currentFile,
          article: currentArticle,
          historyEntry: null,
        }
      }

      let workingContent = currentFile.content
      let workingNodes: BlueprintNode[] = [...currentArticle.sidecar.nodes]
      let workingSections: ParsedMarkdownSection[] = [...currentArticle.sections]
      let workingGutter: SectionGutterItem[] = [...currentArticle.sectionGutter]
      const appliedProposals: EditProposal[] = []
      const alignedTitles: Array<{ nodeId: string; title: string }> = []
      const clearStaleNodeIds = new Set<string>()

      for (const proposal of ordered) {
        try {
          const applied = this.applySingleProposalToBuffer({
            workingContent,
            workingNodes,
            workingSections,
            workingGutter,
            proposal,
            filePath: currentFile.path,
          })
          const previousContent = workingContent
          workingContent = applied.nextContent
          const alignedTitle = applied.alignNodeTitle
          if (alignedTitle) {
            alignedTitles.push(alignedTitle)
            workingNodes = workingNodes.map(node =>
              node.id === alignedTitle.nodeId ? { ...node, title: alignedTitle.title } : node
            )
          }
          if (applied.clearStaleNodeId) {
            clearStaleNodeIds.add(applied.clearStaleNodeId)
          }
          const reconciled = this.sectionReconciler.reconcile(workingNodes, workingContent, {
            previousMarkdown: previousContent,
            adoptDraftOrder: false,
          })
          workingNodes = [...reconciled.nodes]
          workingSections = [...reconciled.parsed.sections]
          workingGutter = [...reconciled.sectionGutter]
          if (applied.clearStaleNodeId) {
            workingNodes = workingNodes.map(node =>
              node.id === applied.clearStaleNodeId && node.status === "stale" && node.anchor !== null
                ? { ...node, status: "synced" as const }
                : node
            )
          }
          appliedProposals.push(proposal)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const code = error instanceof AppError ? error.code : undefined
          failed.push({
            proposalId: proposal.id,
            error: message,
            ...(code ? { code } : {}),
          })
        }
      }

      if (appliedProposals.length === 0) {
        return {
          path: currentFile.path,
          accepted: [],
          failed,
          file: currentFile,
          article: currentArticle,
          historyEntry: null,
        }
      }

      const isInitialized = this.workspaceService.isInitialized()
      const mutation = await this.executeLockedMarkdownMutation({
        posixPath: currentFile.path,
        currentFile,
        nextContent: workingContent,
        preSnapshotMessage: `Snapshot before accepting ${appliedProposals.length} AI edits`,
        postCommitMessage: `AI batch edit: accepted ${appliedProposals.length} proposals`,
        reconcileOnWrite: true,
        alignNodeTitles: alignedTitles,
        clearStaleNodeIds: [...clearStaleNodeIds],
        ensurePersisted: isInitialized,
        alwaysBroadcast: isInitialized,
      })

      const accepted: EditProposal[] = []
      for (const proposal of appliedProposals) {
        const updated = await this.proposalStore.updateStatus(proposal.id, "accepted", {
          filePath: mutation.file.path,
        })
        accepted.push(updated)
      }

      const article = mutation.article ?? (await this.articleStore.getSidecar(mutation.file.path))
      return {
        path: mutation.file.path,
        accepted,
        failed,
        file: mutation.file,
        article,
        historyEntry: mutation.historyEntry,
        ...(mutation.historyWarning ? { historyWarning: mutation.historyWarning } : {}),
      }
    })
  }

  /** Rejects a pending EditProposal without modifying disk or history. */
  async rejectProposal(proposalId: string): Promise<RejectProposalResponse> {
    return this.proposalStore.rejectProposal(proposalId)
  }

  /** Lists proposals for a validated workspace-relative article path. */
  async listProposals(filePath: string, status?: EditProposal["status"]): Promise<ProposalListResponse> {
    const posixPath = await this.workspaceService.normalizeRelativePath(filePath)
    const proposals = await this.proposalStore.listProposals(posixPath, status ? { status } : undefined)
    return { path: posixPath, proposals }
  }

  /** Lists chronological isolated Git history entries for an article. */
  async listHistory(filePath: string, limit?: number): Promise<HistoryListResponse> {
    return this.requireHistoryService().listHistory(filePath, limit)
  }

  /** Creates a manual checkpoint commit in `.loreloom/history.git`. */
  async checkpointHistory(filePath: string, message?: string): Promise<HistoryCheckpointResponse> {
    return this.requireHistoryService().commitFile(filePath, message)
  }

  /** Returns a historical revision diff (`parent` or `current`) resolving paths across renames. */
  async getRevisionDiff(filePath: string, sha: string, against?: HistoryDiffAgainst): Promise<HistoryDiffResponse> {
    return this.requireHistoryService().getRevisionDiff(filePath, sha, against)
  }

  /** Builds the MCP `get_blueprint` payload in a single file read without duplicating parsing logic. */
  async getBlueprintView(articlePath: string, includeProse = true) {
    this.workspaceService.requireInitialized("Blueprints")
    const { article, preamble } = await this.articleStore.getSidecarWithPreamble(articlePath)
    const gutterByNodeId = new Map(article.sectionGutter.map(item => [item.nodeId, item]))
    const orderedNodes = orderBlueprintNodesPreOrder(article.sidecar.nodes)

    return {
      articlePath: article.sidecar.filePath,
      articleId: article.sidecar.articleId || null,
      articleTitle: article.articleTitle,
      thesis: article.sidecar.thesis,
      ...(includeProse ? { preamble } : {}),
      contextPaths: article.sidecar.contextPaths,
      resolvedContextFiles: article.resolvedContextFiles,
      orderMatchesDraft: article.orderMatchesDraft,
      nodes: orderedNodes.map(node => {
        const gutter = gutterByNodeId.get(node.id)
        const matchedSection =
          gutter && gutter.sectionIndex !== null ? (article.sections[gutter.sectionIndex] ?? null) : null
        const baseNode = {
          id: node.id,
          parentId: node.parentId,
          order: node.order,
          depth: gutter?.depth ?? 0,
          headingLevel:
            node.headingLevel ?? gutter?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2,
          title: node.title,
          prompt: node.prompt,
          status: node.status,
          startLine: gutter?.startLine ?? matchedSection?.startLine ?? null,
          endLine: gutter?.endLine ?? matchedSection?.endLine ?? null,
        }

        if (!includeProse) {
          return baseNode
        }

        const body = matchedSection?.body ?? ""
        return {
          ...baseNode,
          headingText: matchedSection?.headingText ?? node.anchor?.headingText ?? node.title,
          markdown: matchedSection?.rawSection ?? "",
          body,
          wordCount: countWords(body),
        }
      }),
    }
  }

  /** Builds the MCP `get_section` payload directly from the reconciled article snapshot without re-reading disk. */
  async getSectionView(articlePath: string, nodeId: string) {
    this.workspaceService.requireInitialized("Blueprints")
    const article = await this.articleStore.getSidecar(articlePath)
    const node = article.sidecar.nodes.find(item => item.id === nodeId)
    if (!node) {
      throw new AppError(`Blueprint node not found: ${nodeId}`, 404, "NOT_FOUND")
    }

    const parent =
      node.parentId === null ? null : (article.sidecar.nodes.find(item => item.id === node.parentId) ?? null)
    const siblings = article.sidecar.nodes
      .filter(item => item.parentId === node.parentId)
      .toSorted((a, b) => a.order - b.order)
      .map(item => ({
        id: item.id,
        title: item.title,
        order: item.order,
        status: item.status,
        isCurrent: item.id === node.id,
      }))
    const children = article.sidecar.nodes
      .filter(item => item.parentId === node.id)
      .toSorted((a, b) => a.order - b.order)
      .map(item => ({
        id: item.id,
        title: item.title,
        order: item.order,
        status: item.status,
      }))

    const gutterItem = article.sectionGutter.find(item => item.nodeId === node.id) ?? null
    const matchedSection =
      gutterItem && gutterItem.sectionIndex !== null ? (article.sections[gutterItem.sectionIndex] ?? null) : null

    return {
      articlePath: article.sidecar.filePath,
      nodeId: node.id,
      title: node.title,
      prompt: node.prompt,
      status: node.status,
      headingLevel:
        node.headingLevel ?? gutterItem?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2,
      parent: parent ? { id: parent.id, title: parent.title, status: parent.status } : null,
      siblings,
      children,
      markdown: matchedSection?.rawSection ?? "",
      body: matchedSection?.body ?? "",
      startLine: matchedSection?.startLine ?? null,
      endLine: matchedSection?.endLine ?? null,
    }
  }

  /** Creates a pending section EditProposal without modifying disk. */
  async proposeSectionEdit(params: ProposeSectionEditParams) {
    this.workspaceService.requireInitialized("Blueprint section edits")
    const { articlePath, nodeId, markdown, rationale } = params
    const article = await this.articleStore.ensureSidecar(articlePath)
    const node = article.sidecar.nodes.find(item => item.id === nodeId)
    if (!node) {
      throw new AppError(`Blueprint node not found: ${nodeId}`, 404, "NOT_FOUND")
    }

    const gutterItem = article.sectionGutter.find(item => item.nodeId === node.id) ?? null
    const matchedSection =
      gutterItem && gutterItem.sectionIndex !== null ? (article.sections[gutterItem.sectionIndex] ?? null) : null
    const originalText = matchedSection?.rawSection ?? ""
    const targetHeadingLevel =
      node.headingLevel ?? gutterItem?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2
    const targetHeadingText =
      matchedSection?.headingText || node.title || node.anchor?.headingText || "Untitled section"
    const proposedText = ensureSectionHeading(markdown, targetHeadingLevel, targetHeadingText)

    // Supersede older pending section proposals for the same blueprint node so repeated AI passes stay clean.
    const existingPending = await this.proposalStore.listProposals(article.sidecar.articleId, { status: "pending" })
    for (const prior of existingPending) {
      if (prior.kind === "section" && prior.nodeId === node.id) {
        await this.proposalStore.rejectProposal(prior.id)
      }
    }

    const proposal = await this.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: article.sidecar.filePath,
      kind: "section",
      nodeId: node.id,
      originalText,
      proposedText,
      rationale,
    })

    return {
      proposalId: proposal.id,
      status: proposal.status,
      kind: proposal.kind,
      articleId: proposal.articleId,
      articlePath: article.sidecar.filePath,
      nodeId: node.id,
      nodeTitle: node.title,
      rationale: proposal.rationale,
      summary: `Created pending section proposal ${proposal.id} for "${node.title}" (${node.id}). Awaiting writer review — disk file was not modified.`,
    }
  }

  /**
   * Creates a pending selection EditProposal with LF/CRLF parity (NEW-9) and occurrence
   * disambiguation (H5), rejecting ambiguous duplicate passages with HTTP 409 `PROPOSAL_AMBIGUOUS`.
   */
  async proposeSelectionEdit(params: ProposeSelectionEditParams) {
    const { articlePath, originalText, replacementText, rationale, occurrenceIndex, surroundingContext } = params
    const file = await this.workspaceService.readFile(articlePath)
    const matches = findSelectionMatchRanges(file.content, originalText)

    if (matches.length === 0) {
      throw new AppError(
        `originalText was not found verbatim in ${file.path}. Read the article file and pass the exact text to replace.`,
        400,
        "VALIDATION_ERROR"
      )
    }

    let resolvedOccurrenceIndex = 0
    if (matches.length === 1) {
      if (occurrenceIndex !== undefined && occurrenceIndex !== 0) {
        throw new AppError(
          `occurrenceIndex ${occurrenceIndex} is out of range for ${file.path} (found 1 match).`,
          409,
          "PROPOSAL_AMBIGUOUS"
        )
      }
      resolvedOccurrenceIndex = 0
    } else if (occurrenceIndex !== undefined) {
      if (!Number.isInteger(occurrenceIndex) || occurrenceIndex < 0 || occurrenceIndex >= matches.length) {
        throw new AppError(
          `occurrenceIndex ${occurrenceIndex} is out of range for ${file.path} (found ${matches.length} matches).`,
          409,
          "PROPOSAL_AMBIGUOUS"
        )
      }
      resolvedOccurrenceIndex = occurrenceIndex
    } else if (surroundingContext && surroundingContext.trim().length > 0) {
      const contextMatches = matches
        .map((match, index) => ({ match, index }))
        .filter(item =>
          matchContainsSurroundingContext({
            content: file.content,
            match: item.match,
            originalText,
            surroundingContext,
          })
        )
      if (contextMatches.length !== 1 || contextMatches[0] === undefined) {
        throw new AppError(
          `originalText matched ${matches.length} occurrences in ${file.path} and surroundingContext matched ${contextMatches.length}. Pass an explicit 0-based occurrenceIndex or more specific surroundingContext.`,
          409,
          "PROPOSAL_AMBIGUOUS"
        )
      }
      resolvedOccurrenceIndex = contextMatches[0].index
    } else {
      throw new AppError(
        `originalText matched ${matches.length} occurrences in ${file.path}. Pass an explicit 0-based occurrenceIndex or surroundingContext to disambiguate.`,
        409,
        "PROPOSAL_AMBIGUOUS"
      )
    }

    const isInitialized = this.workspaceService.isInitialized()
    const article = isInitialized ? await this.articleStore.ensureSidecar(file.path) : null
    const targetFilePath = article ? article.sidecar.filePath : file.path
    const proposal = await this.proposalStore.createProposal({
      articleId: article ? article.sidecar.articleId : null,
      filePath: targetFilePath,
      kind: "selection",
      nodeId: null,
      originalText,
      proposedText: replacementText,
      rationale,
      occurrenceIndex: resolvedOccurrenceIndex,
      ...(surroundingContext !== undefined ? { surroundingContext } : {}),
    })

    return {
      proposalId: proposal.id,
      status: proposal.status,
      kind: proposal.kind,
      articleId: proposal.articleId,
      articlePath: targetFilePath,
      matchCount: matches.length,
      occurrenceIndex: resolvedOccurrenceIndex,
      rationale: proposal.rationale,
      summary: `Created pending selection proposal ${proposal.id} (${matches.length} match${matches.length === 1 ? "" : "es"} in ${targetFilePath}, targeting occurrence ${resolvedOccurrenceIndex}). Awaiting writer review — disk file was not modified.`,
    }
  }

  private async mutateMarkdownDocument(params: {
    posixPath: string
    expectedHash?: string
    reconcileOnWrite: boolean
    prepare: (currentFile: WorkspaceFileResponse) => Promise<PreparedMarkdownMutation>
  }): Promise<MarkdownMutationResult> {
    const { posixPath, expectedHash, reconcileOnWrite, prepare } = params

    return this.articleLock.enqueue(this.lockKey(posixPath), async () => {
      const currentFile = await this.workspaceService.readFile(posixPath)
      if (expectedHash !== undefined && currentFile.hash !== expectedHash) {
        throw new FileConflictError("File was modified externally since it was last loaded.", currentFile)
      }

      const prepared = await prepare(currentFile)
      if (!prepared.changed || prepared.nextContent === undefined) {
        return {
          file: currentFile,
          article: null,
          changed: false,
          historyEntry: null,
        }
      }

      return this.executeLockedMarkdownMutation({
        posixPath: currentFile.path,
        currentFile,
        nextContent: prepared.nextContent,
        preSnapshotMessage: prepared.preSnapshotMessage ?? `Snapshot before edit: ${currentFile.path}`,
        postCommitMessage: prepared.postCommitMessage,
        reconcileOnWrite,
        alignNodeTitle: prepared.alignNodeTitle,
        clearStaleNodeId: prepared.clearStaleNodeId,
        ensurePersisted: prepared.ensurePersisted,
        alwaysBroadcast: prepared.alwaysBroadcast,
      })
    })
  }

  private async executeLockedMarkdownMutation(params: {
    posixPath: string
    currentFile: WorkspaceFileResponse
    nextContent: string
    preSnapshotMessage: string
    postCommitMessage?: string
    reconcileOnWrite: boolean
    alignNodeTitle?: { nodeId: string; title: string }
    clearStaleNodeId?: string
    alignNodeTitles?: Array<{ nodeId: string; title: string }>
    clearStaleNodeIds?: readonly string[]
    ensurePersisted?: boolean
    alwaysBroadcast?: boolean
  }): Promise<MarkdownMutationResult> {
    const {
      posixPath,
      currentFile,
      nextContent,
      preSnapshotMessage,
      postCommitMessage,
      reconcileOnWrite,
      alignNodeTitle,
      clearStaleNodeId,
      alignNodeTitles,
      clearStaleNodeIds,
      ensurePersisted,
      alwaysBroadcast,
    } = params
    const effectiveAlignTitles: Array<{ nodeId: string; title: string }> = [
      ...(alignNodeTitles ?? []),
      ...(alignNodeTitle ? [alignNodeTitle] : []),
    ]
    const effectiveClearIds: string[] = [...(clearStaleNodeIds ?? []), ...(clearStaleNodeId ? [clearStaleNodeId] : [])]

    let historyWarning: string | undefined = undefined
    const isInitialized = this.workspaceService.isInitialized()

    // C1#2 / H8: Snapshot dirty un-checkpointed on-disk content BEFORE overwriting disk in initialized workspaces.
    if (this.historyService && isInitialized) {
      try {
        await this.historyService.snapshotIfDirty(posixPath, preSnapshotMessage)
      } catch (error) {
        const message = `Pre-overwrite history snapshot failed: ${formatErrorReason(error)}`
        console.warn(message)
        historyWarning = appendWarning(historyWarning, message)
      }
    }

    // Write atomically via WorkspaceService with managed=true so ArticleStore runs exactly one reconcile pass below.
    const writtenFile = await this.workspaceService.writeFile(posixPath, nextContent, {
      expectedHash: currentFile.hash,
      managed: true,
    })

    const article = reconcileOnWrite
      ? await this.articleStore.reconcileAfterWrite({
          posixPath: writtenFile.path,
          content: writtenFile.content,
          previousContent: currentFile.content,
          ...(effectiveAlignTitles.length > 0 ? { alignNodeTitles: effectiveAlignTitles } : {}),
          ...(effectiveClearIds.length > 0 ? { clearStaleNodeIds: effectiveClearIds } : {}),
          ensurePersisted: isInitialized ? ensurePersisted : false,
          alwaysBroadcast: isInitialized ? alwaysBroadcast : false,
        })
      : null

    let historyEntry: HistoryEntry | null = null
    if (postCommitMessage && this.historyService && isInitialized) {
      try {
        const commitResult = await this.historyService.commitFile(writtenFile.path, postCommitMessage)
        historyEntry = commitResult.entry
      } catch (error) {
        // L1: Disk edit and sidecar reconcile already succeeded; surface non-fatal warning instead of throwing.
        const message = `History checkpoint failed after saving ${writtenFile.path}: ${formatErrorReason(error)}`
        console.warn(message)
        historyWarning = appendWarning(historyWarning, message)
      }
    }

    return {
      file: writtenFile,
      article,
      changed: true,
      historyEntry,
      ...(historyWarning ? { historyWarning } : {}),
    }
  }

  /**
   * Canonical single-proposal application shared by `acceptProposal` and `acceptAllProposals`
   * so section freshness (H1) and selection disambiguation (H5) cannot drift between paths.
   */
  private applySingleProposalToBuffer(params: {
    workingContent: string
    workingNodes: readonly BlueprintNode[]
    workingSections: readonly ParsedMarkdownSection[]
    workingGutter: readonly SectionGutterItem[]
    proposal: EditProposal
    filePath: string
  }): {
    nextContent: string
    commitLabel: string
    alignNodeTitle?: { nodeId: string; title: string }
    clearStaleNodeId?: string
  } {
    const { workingContent, workingNodes, workingSections, workingGutter, proposal, filePath } = params
    if (proposal.kind === "section") {
      if (!this.workspaceService.isInitialized()) {
        this.workspaceService.requireInitialized("Blueprint section edits")
      }
      if (!proposal.nodeId) {
        throw new AppError(`Section proposal ${proposal.id} is missing nodeId.`, 400, "VALIDATION_ERROR")
      }
      const targetNode = workingNodes.find(node => node.id === proposal.nodeId)
      if (!targetNode) {
        throw new AppError(`Target blueprint node not found: ${proposal.nodeId}`, 404, "NOT_FOUND")
      }

      // H1: Verify the target section still matches the snapshot captured when the proposal was created.
      const gutterItem = workingGutter.find(item => item.nodeId === targetNode.id) ?? null
      const currentSection =
        gutterItem && gutterItem.sectionIndex !== null ? (workingSections[gutterItem.sectionIndex] ?? null) : null
      const currentRawSection = currentSection?.rawSection ?? ""

      if (normalizeSectionForFreshness(currentRawSection) !== normalizeSectionForFreshness(proposal.originalText)) {
        throw new AppError(
          "Target section changed on disk since this proposal was created. Revise or regenerate this proposal.",
          409,
          "PROPOSAL_STALE"
        )
      }

      let nodesForReplace: readonly BlueprintNode[] = workingNodes
      const proposedHeading = extractLeadingHeadingText(proposal.proposedText)
      let alignNodeTitle: { nodeId: string; title: string } | undefined = undefined
      /*
       * When accepting prose for a previously unanchored (`empty` / `unlinked`) node whose
       * proposed heading text differs from the node title, align the node title in-memory
       * for replacement and apply it atomically during the single post-write reconcile pass.
       */
      if (targetNode.anchor === null && proposedHeading && proposedHeading !== targetNode.title) {
        alignNodeTitle = { nodeId: targetNode.id, title: proposedHeading }
        nodesForReplace = workingNodes.map(node =>
          node.id === targetNode.id ? { ...node, title: proposedHeading } : node
        )
      }

      const nextContent = this.sectionReconciler.replaceSectionContent(
        workingContent,
        nodesForReplace,
        proposal.nodeId,
        proposal.proposedText
      )
      return {
        nextContent,
        commitLabel: proposedHeading ?? (targetNode.title || targetNode.id),
        ...(alignNodeTitle ? { alignNodeTitle } : {}),
        clearStaleNodeId: proposal.nodeId,
      }
    }

    // H5 + NEW-9: Disambiguate selection occurrences consistently across LF and CRLF line endings.
    const targetMatch = this.resolveSelectionTargetForAccept(workingContent, filePath, proposal)
    return {
      nextContent: applySelectionReplacement(workingContent, targetMatch, proposal.proposedText),
      commitLabel: "selection",
    }
  }

  private resolveSelectionTargetForAccept(
    content: string,
    filePath: string,
    proposal: EditProposal
  ): SelectionMatchRange {
    const matches = findSelectionMatchRanges(content, proposal.originalText)
    if (matches.length === 0) {
      throw new AppError(
        "Selected passage no longer matches the file on disk. Revise or regenerate this proposal.",
        409,
        "PROPOSAL_STALE"
      )
    }

    if (matches.length === 1 && matches[0]) {
      if (
        proposal.surroundingContext &&
        !matchContainsSurroundingContext({
          content,
          match: matches[0],
          originalText: proposal.originalText,
          surroundingContext: proposal.surroundingContext,
        })
      ) {
        throw new AppError(
          "Selected passage context changed on disk since this proposal was created. Revise or regenerate this proposal.",
          409,
          "PROPOSAL_STALE"
        )
      }
      if (proposal.occurrenceIndex !== undefined && proposal.occurrenceIndex !== 0 && !proposal.surroundingContext) {
        throw new AppError(
          `Expected occurrence ${proposal.occurrenceIndex} of the selected passage, but only 1 match remains in ${filePath}. Revise or regenerate this proposal.`,
          409,
          "PROPOSAL_STALE"
        )
      }
      return matches[0]
    }

    // Multiple matches exist on disk: require disambiguation via surroundingContext or occurrenceIndex.
    const surroundingContext = proposal.surroundingContext?.trim()
    if (surroundingContext) {
      const contextMatches = matches
        .map((match, index) => ({ match, index }))
        .filter(item =>
          matchContainsSurroundingContext({
            content,
            match: item.match,
            originalText: proposal.originalText,
            surroundingContext,
          })
        )
      if (contextMatches.length === 1 && contextMatches[0]) {
        return contextMatches[0].match
      }
      if (contextMatches.length === 0) {
        throw new AppError(
          "Selected passage context no longer matches the file on disk. Revise or regenerate this proposal.",
          409,
          "PROPOSAL_STALE"
        )
      }
    }

    if (proposal.occurrenceIndex !== undefined) {
      const indexedMatch = matches[proposal.occurrenceIndex]
      if (!indexedMatch) {
        throw new AppError(
          `Selected occurrence ${proposal.occurrenceIndex} no longer exists in ${filePath} (found ${matches.length} matches).`,
          409,
          "PROPOSAL_STALE"
        )
      }
      return indexedMatch
    }

    throw new AppError(
      `Selected passage is ambiguous (${matches.length} occurrences in ${filePath}). Revise or regenerate this proposal with an explicit occurrenceIndex.`,
      409,
      "PROPOSAL_AMBIGUOUS"
    )
  }

  private async resolveProposalFilePath(proposal: EditProposal): Promise<string> {
    if (proposal.filePath.trim().length > 0) {
      return proposal.filePath
    }
    if (proposal.articleId && this.workspaceService.isInitialized()) {
      const config = await this.workspaceService.readWorkspaceConfig()
      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        if (articleId === proposal.articleId) {
          return articlePath
        }
      }
    }
    throw new AppError(`Unable to resolve article file path for proposal ${proposal.id}.`, 404, "NOT_FOUND")
  }

  private async assertWorkspaceMatch(workspacePath: string | undefined): Promise<void> {
    if (workspacePath === undefined) {
      return
    }
    const trimmed = workspacePath.trim()
    if (!trimmed) {
      throw new AppError("workspacePath must be a non-empty string when provided.", 400, "VALIDATION_ERROR")
    }

    const currentWorkspace = this.workspaceService.getCurrentWorkspace()
    const currentRealRoot = this.workspaceService.getRealRoot()
    if (!currentWorkspace || !currentRealRoot) {
      throw new AppError("Workspace mismatch: no workspace is currently open.", 409, "WORKSPACE_MISMATCH")
    }

    const resolvedCandidate = path.resolve(expandHomeDir(trimmed))
    const realCandidate = await fs.realpath(resolvedCandidate).catch(() => resolvedCandidate)
    if (resolvedCandidate !== currentWorkspace.path && realCandidate !== currentRealRoot) {
      throw new AppError(
        "Workspace mismatch: request targets a different workspace than the one currently open.",
        409,
        "WORKSPACE_MISMATCH"
      )
    }
  }

  private requireHistoryService(): HistoryService {
    if (!this.historyService) {
      throw new AppError("HistoryService is not configured on this server.", 500, "INTERNAL_ERROR")
    }
    return this.historyService
  }

  private lockKey(posixPath: string): string {
    return `${this.workspaceService.getRealRoot() ?? ""}::${posixPath}`
  }
}
