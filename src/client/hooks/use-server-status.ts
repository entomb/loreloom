import { useEffect, useRef, useState } from "react"
import type {
  HealthResponse,
  SseAgentDeltaPayload,
  SseAgentMessagePayload,
  SseAgentStatusPayload,
  SseAgentToolPayload,
  SseArticleUpdatedPayload,
  SseHistoryUpdatedPayload,
  SseProposalCreatedPayload,
  SseProposalUpdatedPayload,
  SseSettingsUpdatedPayload,
  SseSkillsUpdatedPayload,
  SseWorkspaceChangedPayload,
} from "@shared/api-contracts"
import { loreloomApi } from "@/lib/api"

export type ConnectionState = "connecting" | "connected" | "reconnecting"

export interface UseServerStatusOptions {
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
  onArticleUpdated?: (payload: SseArticleUpdatedPayload) => void
  onHistoryUpdated?: (payload: SseHistoryUpdatedPayload) => void
  onSettingsUpdated?: (payload: SseSettingsUpdatedPayload) => void
  onSkillsUpdated?: (payload: SseSkillsUpdatedPayload) => void
  onAgentDelta?: (payload: SseAgentDeltaPayload) => void
  onAgentTool?: (payload: SseAgentToolPayload) => void
  onAgentStatus?: (payload: SseAgentStatusPayload) => void
  onAgentMessage?: (payload: SseAgentMessagePayload) => void
  onProposalCreated?: (payload: SseProposalCreatedPayload) => void
  onProposalUpdated?: (payload: SseProposalUpdatedPayload) => void
}

export interface ServerStatus {
  connection: ConnectionState
  health: HealthResponse | null
  lastEventAt: string | null
}

/** Tracks local backend health and SSE stream connectivity through the API adapter. */
export function useServerStatus(options: UseServerStatusOptions = {}): ServerStatus {
  const [connection, setConnection] = useState<ConnectionState>("connecting")
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [lastEventAt, setLastEventAt] = useState<string | null>(null)

  const onWorkspaceChangedRef = useRef(options.onWorkspaceChanged)
  const onArticleUpdatedRef = useRef(options.onArticleUpdated)
  const onHistoryUpdatedRef = useRef(options.onHistoryUpdated)
  const onSettingsUpdatedRef = useRef(options.onSettingsUpdated)
  const onSkillsUpdatedRef = useRef(options.onSkillsUpdated)
  const onAgentDeltaRef = useRef(options.onAgentDelta)
  const onAgentToolRef = useRef(options.onAgentTool)
  const onAgentStatusRef = useRef(options.onAgentStatus)
  const onAgentMessageRef = useRef(options.onAgentMessage)
  const onProposalCreatedRef = useRef(options.onProposalCreated)
  const onProposalUpdatedRef = useRef(options.onProposalUpdated)

  useEffect(() => {
    onWorkspaceChangedRef.current = options.onWorkspaceChanged
    onArticleUpdatedRef.current = options.onArticleUpdated
    onHistoryUpdatedRef.current = options.onHistoryUpdated
    onSettingsUpdatedRef.current = options.onSettingsUpdated
    onSkillsUpdatedRef.current = options.onSkillsUpdated
    onAgentDeltaRef.current = options.onAgentDelta
    onAgentToolRef.current = options.onAgentTool
    onAgentStatusRef.current = options.onAgentStatus
    onAgentMessageRef.current = options.onAgentMessage
    onProposalCreatedRef.current = options.onProposalCreated
    onProposalUpdatedRef.current = options.onProposalUpdated
  }, [
    options.onAgentDelta,
    options.onAgentMessage,
    options.onAgentStatus,
    options.onAgentTool,
    options.onArticleUpdated,
    options.onHistoryUpdated,
    options.onProposalCreated,
    options.onProposalUpdated,
    options.onSettingsUpdated,
    options.onSkillsUpdated,
    options.onWorkspaceChanged,
  ])

  useEffect(() => {
    const controller = new AbortController()

    void loreloomApi
      .getHealth(controller.signal)
      .then(response => {
        setHealth(response)
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn("Unable to reach /api/health:", error)
        }
      })

    const unsubscribe = loreloomApi.subscribeEvents({
      onConnected: payload => {
        setConnection("connected")
        setLastEventAt(payload.connectedAt)
      },
      onHeartbeat: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
      },
      onWorkspaceChanged: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onWorkspaceChangedRef.current?.(payload)
      },
      onArticleUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.updatedAt)
        onArticleUpdatedRef.current?.(payload)
      },
      onHistoryUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onHistoryUpdatedRef.current?.(payload)
      },
      onSettingsUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onSettingsUpdatedRef.current?.(payload)
      },
      onSkillsUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onSkillsUpdatedRef.current?.(payload)
      },
      onAgentDelta: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onAgentDeltaRef.current?.(payload)
      },
      onAgentTool: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onAgentToolRef.current?.(payload)
      },
      onAgentStatus: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onAgentStatusRef.current?.(payload)
      },
      onAgentMessage: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onAgentMessageRef.current?.(payload)
      },
      onProposalCreated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onProposalCreatedRef.current?.(payload)
      },
      onProposalUpdated: payload => {
        setConnection("connected")
        setLastEventAt(payload.timestamp)
        onProposalUpdatedRef.current?.(payload)
      },
      onError: () => {
        setConnection("reconnecting")
      },
    })

    return () => {
      controller.abort()
      unsubscribe()
    }
  }, [])

  return { connection, health, lastEventAt }
}
