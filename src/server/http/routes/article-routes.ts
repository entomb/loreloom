import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import { z } from "zod"
import type {
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  ArticleSidecarResponse,
  DeleteSectionResponse,
  HistoryCheckpointResponse,
  HistoryDiffResponse,
  HistoryListResponse,
  HistoryRestoreResponse,
  ProposalListResponse,
  RejectProposalResponse,
  ReorderDraftResponse,
} from "../../../shared/api-contracts.js"
import type { BlueprintNode, SectionAnchor } from "../../../shared/domain-types.js"
import type { ArticleDocumentService } from "../../articles/article-document-service.js"
import {
  asyncRoute,
  filePathQuerySchema,
  idParamSchema,
  nonEmptyTrimmedString,
  optionalPositiveIntQuery,
} from "../schemas.js"

const updateArticleContextBodySchema = z.object({
  path: nonEmptyTrimmedString,
  contextPaths: z.array(z.string()),
  thesis: z.string().optional(),
})

const sectionHeadingLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
])

const sectionAnchorSchema: z.ZodType<SectionAnchor> = z.object({
  headingText: z.string(),
  headingLevel: z.number().int().min(0).max(6),
  headingPath: z.array(z.string()),
  contentHash: z.string(),
})

const blueprintNodeSchema: z.ZodType<BlueprintNode> = z.object({
  id: nonEmptyTrimmedString,
  parentId: nonEmptyTrimmedString.nullable(),
  order: z.number().int().min(0),
  title: z.string(),
  prompt: z.string(),
  headingLevel: sectionHeadingLevelSchema.optional(),
  status: z.enum(["empty", "draft", "synced", "stale", "unlinked"]),
  anchor: sectionAnchorSchema.nullable(),
})

const updateArticleBlueprintBodySchema = z.object({
  path: nonEmptyTrimmedString,
  nodes: z.array(blueprintNodeSchema),
  thesis: z.string().optional(),
  expectedRevision: nonEmptyTrimmedString.optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const reorderDraftBodySchema = z.object({
  path: nonEmptyTrimmedString,
  expectedHash: z.string().optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const deleteSectionBodySchema = z.object({
  path: nonEmptyTrimmedString,
  nodeId: nonEmptyTrimmedString,
  expectedHash: z.string().optional(),
  expectedRevision: nonEmptyTrimmedString.optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const reconcileArticleBodySchema = z.object({
  path: nonEmptyTrimmedString,
  adoptDraftOrder: z.boolean().optional(),
})

const historyListQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  limit: optionalPositiveIntQuery,
})

const historyCheckpointBodySchema = z.object({
  path: nonEmptyTrimmedString,
  message: z.string().optional(),
})

const historyDiffQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  sha: nonEmptyTrimmedString,
  against: z.preprocess(
    value => (value === "" || value === undefined ? undefined : value),
    z.enum(["parent", "current"]).optional()
  ),
})

const historyRestoreBodySchema = z.object({
  path: nonEmptyTrimmedString,
  sha: nonEmptyTrimmedString,
  expectedHash: z.string().optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const acceptProposalBodySchema = z
  .object({
    workspacePath: nonEmptyTrimmedString.optional(),
  })
  .default({})

const acceptAllProposalsBodySchema = z.object({
  path: nonEmptyTrimmedString,
  proposalIds: z.array(nonEmptyTrimmedString).min(1).optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const listProposalsQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  status: z.preprocess(
    value => (value === "" || value === undefined ? undefined : value),
    z.enum(["pending", "accepted", "rejected"]).optional()
  ),
})

export interface ArticleRoutesDeps {
  articleDocumentService: ArticleDocumentService
}

/** Registers article sidecar, isolated Git history, and edit proposal routes backed by `ArticleDocumentService`. */
export function createArticleRoutes(deps: ArticleRoutesDeps): Router {
  const router = createExpressRouter()

  router.get(
    "/api/article",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const query = filePathQuerySchema.parse(req.query)
      const response = await deps.articleDocumentService.getArticle(query.path)
      res.status(200).json(response)
    })
  )

  router.put(
    "/api/article/context",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = updateArticleContextBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.updateContext(body.path, body.contextPaths, body.thesis)
      res.status(200).json(response)
    })
  )

  router.put(
    "/api/article/blueprint",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = updateArticleBlueprintBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.updateBlueprint({
        path: body.path,
        nodes: body.nodes,
        thesis: body.thesis,
        expectedRevision: body.expectedRevision,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/article/reorder-draft",
    asyncRoute<ReorderDraftResponse>(async (req, res) => {
      const body = reorderDraftBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.reorderDraft({
        path: body.path,
        expectedHash: body.expectedHash,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/article/delete-section",
    asyncRoute<DeleteSectionResponse>(async (req, res) => {
      const body = deleteSectionBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.deleteSection({
        path: body.path,
        nodeId: body.nodeId,
        expectedHash: body.expectedHash,
        expectedRevision: body.expectedRevision,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/article/reconcile",
    asyncRoute<ArticleSidecarResponse>(async (req, res) => {
      const body = reconcileArticleBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.reconcileArticle(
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
      const response = await deps.articleDocumentService.listHistory(query.path, query.limit)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/history/checkpoint",
    asyncRoute<HistoryCheckpointResponse>(async (req, res) => {
      const body = historyCheckpointBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.checkpointHistory(body.path, body.message)
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/history/diff",
    asyncRoute<HistoryDiffResponse>(async (req, res) => {
      const query = historyDiffQuerySchema.parse(req.query)
      const response = await deps.articleDocumentService.getRevisionDiff(query.path, query.sha, query.against)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/history/restore",
    asyncRoute<HistoryRestoreResponse>(async (req, res) => {
      const body = historyRestoreBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.restoreRevision({
        path: body.path,
        sha: body.sha,
        expectedHash: body.expectedHash,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/proposals",
    asyncRoute<ProposalListResponse>(async (req, res) => {
      const query = listProposalsQuerySchema.parse(req.query)
      const response = await deps.articleDocumentService.listProposals(query.path, query.status)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/proposals/accept-all",
    asyncRoute<AcceptAllProposalsResponse>(async (req, res) => {
      const body = acceptAllProposalsBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.acceptAllProposals({
        path: body.path,
        proposalIds: body.proposalIds,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/proposals/:id/accept",
    asyncRoute<AcceptProposalResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const body = acceptProposalBodySchema.parse(req.body ?? {})
      const response = await deps.articleDocumentService.acceptProposal(params.id, {
        workspacePath: body.workspacePath,
      })
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/proposals/:id/reject",
    asyncRoute<RejectProposalResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const response = await deps.articleDocumentService.rejectProposal(params.id)
      res.status(200).json(response)
    })
  )

  return router
}
