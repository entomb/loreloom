import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SettingsResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
} from "../../shared/api-contracts.js"
import {
  asyncRoute,
  idParamSchema,
  installSkillBodySchema,
  resetSettingsBodySchema,
  skillsSearchQuerySchema,
  updateSettingsBodySchema,
} from "../schemas/api-schemas.js"
import type { SettingsService } from "../settings-service.js"
import type { SkillsService } from "../skills-service.js"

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
    asyncRoute<SettingsResponse>(async (req, res) => {
      const body = resetSettingsBodySchema.parse(req.body ?? {})
      const response = await deps.settingsService.resetSettings(body.scope)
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
