import { Router as createExpressRouter } from "express"
import type { Router } from "express"
import type {
  AgentChatResponse,
  AgentStatusResponse,
  CancelChatResponse,
  ResetChatResponse,
  SendChatResponse,
} from "../../shared/api-contracts.js"
import type { AgentService } from "../agent-service.js"
import type { LoreloomMcpServer } from "../loreloom-mcp-server.js"
import {
  agentPathBodySchema,
  agentStatusQuerySchema,
  asyncRoute,
  filePathQuerySchema,
  sendChatBodySchema,
} from "../schemas/api-schemas.js"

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

  return router
}
