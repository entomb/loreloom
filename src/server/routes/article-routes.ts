import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import type {
  AcceptProposalResponse,
  ArticleSidecarResponse,
  HistoryCheckpointResponse,
  HistoryDiffResponse,
  HistoryListResponse,
  HistoryRestoreResponse,
  ProposalListResponse,
  RejectProposalResponse,
  ReorderDraftResponse,
} from "../../shared/api-contracts.js"
import type { ArticleStore } from "../article-store.js"
import type { HistoryService } from "../history-service.js"
import type { ProposalStore } from "../proposal-store.js"
import {
  asyncRoute,
  filePathQuerySchema,
  historyCheckpointBodySchema,
  historyDiffQuerySchema,
  historyListQuerySchema,
  historyRestoreBodySchema,
  idParamSchema,
  listProposalsQuerySchema,
  reconcileArticleBodySchema,
  reorderDraftBodySchema,
  updateArticleBlueprintBodySchema,
  updateArticleContextBodySchema,
} from "../schemas/api-schemas.js"
import type { WorkspaceService } from "../workspace-service.js"

export interface ArticleRoutesDeps {
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
}

/** Registers article sidecar, isolated Git history, and edit proposal routes. */
export function createArticleRoutes(deps: ArticleRoutesDeps): Router {
  const router = createExpressRouter()

  router.get(
    "/api/article",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const query = filePathQuerySchema.parse(req.query)
      const response = await deps.articleStore.getSidecar(query.path)
      res.status(200).json(response)
    })
  )

  router.put(
    "/api/article/context",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = updateArticleContextBodySchema.parse(req.body ?? {})
      const response = await deps.articleStore.updateContext(body.path, body.contextPaths, body.thesis)
      res.status(200).json(response)
    })
  )

  router.put(
    "/api/article/blueprint",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = updateArticleBlueprintBodySchema.parse(req.body ?? {})
      const response = await deps.articleStore.updateBlueprint(body.path, body.nodes, body.thesis)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/article/reorder-draft",
    asyncRoute<ReorderDraftResponse>(async (req, res) => {
      const body = reorderDraftBodySchema.parse(req.body ?? {})
      const response = await deps.articleStore.reorderDraft(
        body.path,
        body.expectedHash !== undefined ? { expectedHash: body.expectedHash } : undefined
      )
      if (response.changed) {
        await deps.historyService.commitFile(response.file.path, `Reorder sections in ${response.file.path}`)
      }
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/article/reconcile",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = reconcileArticleBodySchema.parse(req.body ?? {})
      const response = await deps.articleStore.reconcileArticle(
        body.path,
        body.adoptDraftOrder !== undefined ? { adoptDraftOrder: body.adoptDraftOrder } : undefined
      )
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/history",
    asyncRoute<HistoryListResponse>(async (req, res) => {
      const query = historyListQuerySchema.parse(req.query)
      const response = await deps.historyService.listHistory(query.path, query.limit)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/history/checkpoint",
    asyncRoute<HistoryCheckpointResponse>(async (req, res) => {
      const body = historyCheckpointBodySchema.parse(req.body ?? {})
      const response = await deps.historyService.commitFile(body.path, body.message)
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/history/diff",
    asyncRoute<HistoryDiffResponse>(async (req, res) => {
      const query = historyDiffQuerySchema.parse(req.query)
      const response = await deps.historyService.getRevisionDiff(query.path, query.sha, query.against)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/history/restore",
    asyncRoute<HistoryRestoreResponse>(async (req, res) => {
      const body = historyRestoreBodySchema.parse(req.body ?? {})
      const response = await deps.historyService.restoreRevision(body.path, body.sha)
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/proposals",
    asyncRoute<ProposalListResponse>(async (req, res) => {
      const query = listProposalsQuerySchema.parse(req.query)
      const posixPath = await deps.workspaceService.normalizeRelativePath(query.path)
      const proposals = await deps.proposalStore.listProposals(
        posixPath,
        query.status ? { status: query.status } : undefined
      )
      res.status(200).json({ path: posixPath, proposals })
    })
  )

  router.post(
    "/api/proposals/:id/accept",
    asyncRoute<AcceptProposalResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const response = await deps.proposalStore.acceptProposal(params.id)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/proposals/:id/reject",
    asyncRoute<RejectProposalResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const response = await deps.proposalStore.rejectProposal(params.id)
      res.status(200).json(response)
    })
  )

  return router
}
