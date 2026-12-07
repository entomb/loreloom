import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import { z } from "zod"
import type {
  AgentChatResponse,
  AgentStatusResponse,
  CancelChatResponse,
  DeleteChatSessionResponse,
  ResetChatResponse,
  SendChatResponse,
} from "../../../shared/api-contracts.js"
import type { ChatTarget, ChatUserAction } from "../../../shared/domain-types.js"
import { CHAT_USER_ACTION_KINDS } from "../../../shared/domain-types.js"
import type { AgentService } from "../../agent/agent-service.js"
import type { LoreloomMcpServer } from "../../agent/mcp-server.js"
import {
  agentModelRefSchema,
  asyncRoute,
  booleanQueryFlag,
  filePathQuerySchema,
  nonEmptyTrimmedString,
} from "../schemas.js"

const MAX_CHAT_TURN_SKILL_IDS = 20

const agentStatusQuerySchema = z.object({
  refresh: booleanQueryFlag,
})

const chatTargetSchema: z.ZodType<ChatTarget> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("article") }),
  z.object({
    kind: z.literal("node"),
    nodeId: z.string().trim().min(1),
    title: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("branch"),
    nodeId: z.string().trim().min(1),
    title: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("selection"),
    text: z.string().min(1),
    preview: z.string().optional(),
  }),
])

const chatUserActionSchema: z.ZodType<ChatUserAction> = z.object({
  kind: z.enum(CHAT_USER_ACTION_KINDS),
  label: z.string().trim().min(1),
  subject: z.string().optional(),
})

const turnSkillIdsSchema = z
  .array(
    z.string().refine(value => !value.includes("\0") && value.trim().length > 0, {
      message: "Invalid skillIds[]: expected a non-empty string.",
    })
  )
  .transform(items => {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of items) {
      const trimmed = item.trim()
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        deduped.push(trimmed)
        if (deduped.length >= MAX_CHAT_TURN_SKILL_IDS) {
          break
        }
      }
    }
    return deduped
  })

const sendChatBodySchema = z.object({
  path: nonEmptyTrimmedString,
  message: z.string().refine(value => value.trim().length > 0, "Message is required."),
  model: agentModelRefSchema.optional(),
  target: chatTargetSchema.optional(),
  action: chatUserActionSchema.optional(),
  skillIds: turnSkillIdsSchema.optional(),
})

const agentPathBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

const selectSessionBodySchema = z.object({
  path: nonEmptyTrimmedString,
  sessionId: nonEmptyTrimmedString,
})

const deleteSessionQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  sessionId: nonEmptyTrimmedString,
})

export interface AgentRoutesDeps {
  agentService: AgentService
  mcpServer: LoreloomMcpServer
}

/** Registers OpenCode agent lifecycle/chat routes and the Bearer-authenticated MCP endpoint. */
export function createAgentRoutes(deps: AgentRoutesDeps): Router {
  const router = createExpressRouter()

  router.all("/api/mcp", deps.mcpServer.createExpressHandler())

  router.get(
    "/api/agent/status",
    asyncRoute<AgentStatusResponse>(async (req, res) => {
      const query = agentStatusQuerySchema.parse(req.query)
      const status = await deps.agentService.getStatus({ refreshModels: query.refresh })
      res.status(200).json(status)
    })
  )

  router.post(
    "/api/agent/reconnect",
    asyncRoute<AgentStatusResponse>(async (_req, res) => {
      const status = await deps.agentService.reconnect()
      res.status(200).json(status)
    })
  )

  router.get(
    "/api/agent/chat",
    asyncRoute<AgentChatResponse>(async (req, res) => {
      const query = filePathQuerySchema.parse(req.query)
      const chat = await deps.agentService.getChatState(query.path)
      res.status(200).json(chat)
    })
  )

  router.post(
    "/api/agent/chat",
    asyncRoute<SendChatResponse>(async (req, res) => {
      const body = sendChatBodySchema.parse(req.body ?? {})
      const response = await deps.agentService.sendMessage({
        path: body.path,
        message: body.message,
        ...(body.model ? { model: body.model } : {}),
        ...(body.target ? { target: body.target } : {}),
        ...(body.action ? { action: body.action } : {}),
        ...(body.skillIds && body.skillIds.length > 0 ? { skillIds: body.skillIds } : {}),
      })
      res.status(202).json(response)
    })
  )

  router.post(
    "/api/agent/cancel",
    asyncRoute<CancelChatResponse>(async (req, res) => {
      const body = agentPathBodySchema.parse(req.body ?? {})
      const response = await deps.agentService.cancelTurn(body.path)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/agent/reset",
    asyncRoute<ResetChatResponse>(async (req, res) => {
      const body = agentPathBodySchema.parse(req.body ?? {})
      const response = await deps.agentService.resetSession(body.path)
      res.status(200).json(response)
    })
  )

  router.post(
    "/api/agent/session/select",
    asyncRoute<AgentChatResponse>(async (req, res) => {
      const body = selectSessionBodySchema.parse(req.body ?? {})
      const response = await deps.agentService.selectSession(body.path, body.sessionId)
      res.status(200).json(response)
    })
  )

  router.delete(
    "/api/agent/session",
    asyncRoute<DeleteChatSessionResponse>(async (req, res) => {
      const query = deleteSessionQuerySchema.parse(req.query)
      const response = await deps.agentService.deleteSession(query.path, query.sessionId)
      res.status(200).json(response)
    })
  )

  return router
}
