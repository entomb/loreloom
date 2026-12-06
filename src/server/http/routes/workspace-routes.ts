import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import { z } from "zod"
import type {
  CreateFolderResponse,
  DeleteEntryResponse,
  DirectoryBrowseResponse,
  MoveEntryResponse,
  ResolveTargetResponse,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../../../shared/api-contracts.js"
import type { AgentService } from "../../agent/agent-service.js"
import type { ArticleDocumentService } from "../../articles/article-document-service.js"
import {
  asyncRoute,
  booleanQueryFlag,
  filePathQuerySchema,
  nonEmptyTrimmedString,
  optionalPositiveIntQuery,
  optionalQueryString,
} from "../schemas.js"
import type { WorkspaceService } from "../../workspace/workspace-service.js"

const browseDirectoryQuerySchema = z.object({
  path: optionalQueryString,
})

const openWorkspaceBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

const workspaceAssetQuerySchema = z.object({
  src: nonEmptyTrimmedString,
  from: optionalQueryString,
})

const workspaceSearchQuerySchema = z.object({
  q: z.string().optional().default(""),
  caseSensitive: booleanQueryFlag,
  maxResults: optionalPositiveIntQuery,
})

const writeFileBodySchema = z.object({
  path: nonEmptyTrimmedString,
  content: z.string(),
  expectedHash: z.string().optional(),
  saveSource: z.enum(["manual", "autosave"]).optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

const createFileBodySchema = z.object({
  path: nonEmptyTrimmedString,
  content: z.string().optional().default(""),
})

const createFolderBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

const moveEntryBodySchema = z.object({
  from: nonEmptyTrimmedString,
  to: nonEmptyTrimmedString,
})

export interface WorkspaceRoutesDeps {
  workspaceService: WorkspaceService
  articleDocumentService: ArticleDocumentService
  agentService: AgentService
}

/** Registers local directory browsing and workspace filesystem CRUD/search routes. */
export function createWorkspaceRoutes(deps: WorkspaceRoutesDeps): Router {
  const router = createExpressRouter()

  router.get(
    "/api/fs/browse",
    asyncRoute<DirectoryBrowseResponse>(async (req, res) => {
      const query = browseDirectoryQuerySchema.parse(req.query)
      const result = await deps.workspaceService.browseDirectory(query.path)
      res.status(200).json(result)
    })
  )

  router.get(
    "/api/workspace",
    asyncRoute<WorkspaceStateResponse>(async (_req, res) => {
      const state = await deps.workspaceService.getState()
      res.status(200).json(state)
    })
  )

  router.post(
    "/api/workspace/resolve-target",
    asyncRoute<ResolveTargetResponse>(async (req, res) => {
      const body = openWorkspaceBodySchema.parse(req.body ?? {})
      const resolved = await deps.workspaceService.resolveTargetPath(body.path)
      res.status(200).json(resolved)
    })
  )

  router.get(
    "/api/workspace/asset",
    asyncRoute(async (req, res) => {
      const query = workspaceAssetQuerySchema.parse(req.query)
      const asset = await deps.workspaceService.resolveImageAsset(query.src, query.from)
      res.setHeader("Content-Type", asset.contentType)
      res.setHeader("Cache-Control", "no-cache")
      if (asset.isSvg) {
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      }
      await new Promise<void>((resolve, reject) => {
        res.sendFile(asset.absolutePath, err => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })
    })
  )

  router.post(
    "/api/workspace/open",
    asyncRoute<WorkspaceStateResponse>(async (req, res) => {
      const body = openWorkspaceBodySchema.parse(req.body ?? {})
      const previousRealRoot = deps.workspaceService.getRealRoot()
      const state = await deps.workspaceService.openWorkspace(body.path)
      const nextRealRoot = deps.workspaceService.getRealRoot()
      if (previousRealRoot !== nextRealRoot) {
        await deps.agentService.handleWorkspaceSwitch()
      }
      res.status(200).json(state)
    })
  )

  router.post(
    "/api/workspace/initialize",
    asyncRoute<WorkspaceStateResponse>(async (_req, res) => {
      const state = await deps.workspaceService.initializeWorkspace()
      res.status(200).json(state)
    })
  )

  router.get(
    "/api/workspace/file",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const query = filePathQuerySchema.parse(req.query)
      const file = await deps.workspaceService.readFile(query.path)
      res.status(200).json(file)
    })
  )

  router.get(
    "/api/workspace/search",
    asyncRoute<WorkspaceSearchResponse>(async (req, res) => {
      const query = workspaceSearchQuerySchema.parse(req.query)
      const result = await deps.workspaceService.searchWorkspace(query.q, {
        caseSensitive: query.caseSensitive,
        ...(query.maxResults !== undefined ? { maxResults: query.maxResults } : {}),
      })
      res.status(200).json(result)
    })
  )

  router.put(
    "/api/workspace/file",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const body = writeFileBodySchema.parse(req.body ?? {})
      const file = await deps.articleDocumentService.saveDraft({
        path: body.path,
        content: body.content,
        expectedHash: body.expectedHash,
        saveSource: body.saveSource,
        workspacePath: body.workspacePath,
      })
      res.status(200).json(file)
    })
  )

  router.post(
    "/api/workspace/files",
    asyncRoute<WorkspaceFileResponse>(async (req, res) => {
      const body = createFileBodySchema.parse(req.body ?? {})
      const file = await deps.workspaceService.createFile(body.path, body.content)
      res.status(201).json(file)
    })
  )

  router.post(
    "/api/workspace/folders",
    asyncRoute<CreateFolderResponse>(async (req, res) => {
      const body = createFolderBodySchema.parse(req.body ?? {})
      const folder = await deps.workspaceService.createFolder(body.path)
      res.status(201).json(folder)
    })
  )

  router.post(
    "/api/workspace/move",
    asyncRoute<MoveEntryResponse>(async (req, res) => {
      const body = moveEntryBodySchema.parse(req.body ?? {})
      const moved = await deps.workspaceService.moveEntry(body.from, body.to)
      res.status(200).json(moved)
    })
  )

  router.delete(
    "/api/workspace/entry",
    asyncRoute<DeleteEntryResponse>(async (req, res) => {
      const query = filePathQuerySchema.parse(req.query)
      const deleted = await deps.workspaceService.deleteEntry(query.path)
      res.status(200).json(deleted)
    })
  )

  return router
}
