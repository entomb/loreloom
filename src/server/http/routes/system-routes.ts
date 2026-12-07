import os from "node:os"
import { Router as createExpressRouter } from "express"
import type { Request, Response, Router } from "express"
import { z } from "zod"
import type { HealthResponse, ServerMode, UiStateResponse, UpdateCheckResponse } from "../../../shared/api-contracts.js"
import { agentModelRefSchema, asyncRoute, nonEmptyTrimmedString } from "../schemas.js"
import type { SettingsService } from "../../studio/settings-service.js"
import type { SseHub } from "../sse-hub.js"
import type { UiStateService } from "../../studio/ui-state-service.js"
import type { UpdateService } from "../../studio/update-service.js"

const checkUpdatesBodySchema = z
  .object({
    force: z.boolean().optional().default(false),
    includePrereleases: z.boolean().optional(),
    platform: z.string().trim().min(1).max(64).optional(),
    arch: z.string().trim().min(1).max(64).optional(),
  })
  .default({ force: false })

const workspaceUiStatePatchSchema = z.object({
  openTabs: z.array(nonEmptyTrimmedString).max(100).optional(),
  recentFilePaths: z.array(nonEmptyTrimmedString).max(100).optional(),
  lastActiveFilePath: nonEmptyTrimmedString.nullable().optional(),
})

const diffReviewSplitLayoutSchema = z
  .object({
    "center-editor": z.number().finite().min(0).max(100),
    "center-diff-review": z.number().finite().min(0).max(100),
  })
  .refine(value => value["center-editor"] + value["center-diff-review"] > 0, {
    message: "Diff review split layout panel sizes must sum to a positive number.",
  })

const updateUiStateBodySchema = z.object({
  lastWorkspacePath: nonEmptyTrimmedString.nullable().optional(),
  workspaces: z.record(nonEmptyTrimmedString, workspaceUiStatePatchSchema.nullable()).optional(),
  selectedAgentModel: agentModelRefSchema.nullable().optional(),
  diffReviewSplitLayout: diffReviewSplitLayoutSchema.nullable().optional(),
})

export interface SystemRoutesDeps {
  mode: ServerMode
  startedAtMs: number
  sseHub: SseHub
  settingsService: SettingsService
  updateService: UpdateService
  uiStateService: UiStateService
}

function resolveRuntimeInfo(env: NodeJS.ProcessEnv = process.env): {
  platform: string
  isWsl: boolean
  wslDistro: string | null
} {
  const rawDistro = env.WSL_DISTRO_NAME?.trim() || null
  const isWsl = Boolean(rawDistro || env.WSL_INTEROP?.trim())
  return {
    platform: process.platform,
    isWsl,
    wslDistro: rawDistro,
  }
}

/** Registers health diagnostics, explicit POST update checks, and SSE event stream routes. */
export function createSystemRoutes(deps: SystemRoutesDeps): Router {
  const router = createExpressRouter()

  router.get("/api/health", (_req: Request, res: Response<HealthResponse>) => {
    const runtime = resolveRuntimeInfo()
    res.status(200).json({
      status: "ok",
      app: "loreloom",
      version: deps.updateService.getCurrentVersion(),
      mode: deps.mode,
      uptimeSeconds: Math.floor((Date.now() - deps.startedAtMs) / 1000),
      timestamp: new Date().toISOString(),
      platform: runtime.platform,
      isWsl: runtime.isWsl,
      wslDistro: runtime.wslDistro,
      homePath: os.homedir(),
    })
  })

  router.post(
    "/api/updates/check",
    asyncRoute<UpdateCheckResponse>(async (req, res) => {
      const body = checkUpdatesBodySchema.parse(req.body ?? {})

      let includePrereleases = body.includePrereleases
      if (includePrereleases === undefined) {
        const currentSettings = await deps.settingsService.getSettings().catch(() => null)
        includePrereleases = currentSettings?.settings.updates.includePrereleases ?? false
      }

      const response = await deps.updateService.checkForUpdates({
        force: body.force,
        includePrereleases,
        ...(body.platform ? { platform: body.platform } : {}),
        ...(body.arch ? { arch: body.arch } : {}),
      })
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/ui-state",
    asyncRoute<UiStateResponse>(async (_req, res) => {
      const state = await deps.uiStateService.getState()
      res.status(200).json(state)
    })
  )

  router.put(
    "/api/ui-state",
    asyncRoute<UiStateResponse>(async (req, res) => {
      const patch = updateUiStateBodySchema.parse(req.body ?? {})
      const updated = await deps.uiStateService.updateState(patch)
      res.status(200).json(updated)
    })
  )

  router.get("/api/events", (req: Request, res: Response) => {
    deps.sseHub.handleConnection(req, res)
  })

  return router
}
