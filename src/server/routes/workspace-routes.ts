import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import type {
  CreateFolderResponse,
  DeleteEntryResponse,
  DirectoryBrowseResponse,
  MoveEntryResponse,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../../shared/api-contracts.js"
import type { AgentService } from "../agent-service.js"
import type { HistoryService } from "../history-service.js"
import {
  asyncRoute,
  browseDirectoryQuerySchema,
  createFileBodySchema,
  createFolderBodySchema,
  filePathQuerySchema,
  moveEntryBodySchema,
  openWorkspaceBodySchema,
  workspaceSearchQuerySchema,
  writeFileBodySchema,
} from "../schemas/api-schemas.js"
import type { SettingsService } from "../settings-service.js"
import type { WorkspaceService } from "../workspace-service.js"

export interface WorkspaceRoutesDeps {
  workspaceService: WorkspaceService
  settingsService: SettingsService
  historyService: HistoryService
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
      const file = await deps.workspaceService.writeFile(
        body.path,
        body.content,
        body.expectedHash !== undefined ? { expectedHash: body.expectedHash } : undefined
      )
      if (body.saveSource !== "autosave") {
        const currentSettings = await deps.settingsService.getSettings().catch(() => null)
        if (currentSettings?.settings.editor.autoCheckpointOnSave) {
          await deps.historyService.commitFile(file.path, `Auto-checkpoint on save: ${file.path}`)
        }
      }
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
