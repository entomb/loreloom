import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import { z } from "zod"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SettingsResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
  UpdateSettingsRequest,
} from "../../../shared/api-contracts.js"
import { asyncRoute, idParamSchema, nonEmptyTrimmedString } from "../schemas.js"
import type { SettingsService } from "../../studio/settings-service.js"
import { parseSettingsPatch } from "../../studio/settings-service.js"
import type { SkillsService } from "../../studio/skills-service.js"

const updateSettingsBodySchema = z
  .record(z.string(), z.unknown())
  .transform((raw): UpdateSettingsRequest => parseSettingsPatch(raw, { strict: true }))

const skillsSearchQuerySchema = z.object({
  q: z.string().optional().default(""),
})

const installSkillBodySchema = z.object({
  packageRef: nonEmptyTrimmedString,
  enable: z.boolean().optional().default(true),
})

export interface SettingsSkillsRoutesDeps {
  settingsService: SettingsService
  skillsService: SkillsService
}

/** Registers studio settings and Agent Skills discovery/search/install/removal routes. */
export function createSettingsSkillsRoutes(deps: SettingsSkillsRoutesDeps): Router {
  const router = createExpressRouter()

  router.get(
    "/api/settings",
    asyncRoute<SettingsResponse>(async (_req, res) => {
      const response = await deps.settingsService.getSettings()
      res.status(200).json(response)
    })
  )

  router.put(
    "/api/settings",
    asyncRoute<SettingsResponse>(async (req, res) => {
      const body = updateSettingsBodySchema.parse(req.body)
      const response = await deps.settingsService.updateSettings(body)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/settings/reset",
    asyncRoute<SettingsResponse>(async (_req, res) => {
      const response = await deps.settingsService.resetSettings()
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/skills",
    asyncRoute<SkillsListResponse>(async (_req, res) => {
      const response = await deps.skillsService.listSkills()
      res.status(200).json(response)
    })
  )

  router.get(
    "/api/skills/search",
    asyncRoute<SkillsSearchResponse>(async (req, res) => {
      const query = skillsSearchQuerySchema.parse(req.query)
      const response = await deps.skillsService.searchRemoteSkills(query.q)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/skills/install",
    asyncRoute<InstallSkillResponse>(async (req, res) => {
      const body = installSkillBodySchema.parse(req.body ?? {})
      const response = await deps.skillsService.installRemoteSkill(body.packageRef, body.enable)
      res.status(201).json(response)
    })
  )

  router.get(
    "/api/skills/:id/content",
    asyncRoute<SkillContentResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const response = await deps.skillsService.readSkill(params.id)
      res.status(200).json(response)
    })
  )

  router.delete(
    "/api/skills/:id",
    asyncRoute<RemoveSkillResponse>(async (req, res) => {
      const params = idParamSchema.parse(req.params)
      const response = await deps.skillsService.removeSkill(params.id)
      res.status(200).json(response)
    })
  )

  return router
}
