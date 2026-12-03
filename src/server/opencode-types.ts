import type { AgentModelRef } from "../shared/domain-types.js"

/** Local loopback MCP endpoint details registered dynamically with OpenCode v2. */
export interface McpEndpointInfo {
  url: string
  token: string
}

/** Input/output modality flags advertised by an OpenCode model. */
export interface OpencodeModelModalities {
  text: boolean
  audio: boolean
  image: boolean
  video: boolean
  pdf: boolean
}

/** Capability metadata for a model exposed by an OpenCode provider. */
export interface OpencodeModelCapabilities {
  temperature: boolean
  reasoning: boolean
  attachment: boolean
  toolcall: boolean
  tools?: boolean
  input: OpencodeModelModalities
  output: OpencodeModelModalities
}

/** Per-token pricing metadata for an OpenCode model. */
export interface OpencodeModelCost {
  input: number
  output: number
  cache: {
    read: number
    write: number
  }
}

/** Token context and output limits for an OpenCode model. */
export interface OpencodeModelLimit {
  context: number
  output: number
}

/** Single model entry returned under a provider from OpenCode. */
export interface OpencodeModelInfo {
  id: string
  providerID: string
  api: {
    id: string
    url: string
    npm: string
  }
  name: string
  family?: string
  release_date?: string
  capabilities: OpencodeModelCapabilities
  cost: OpencodeModelCost
  limit: OpencodeModelLimit
  status: "alpha" | "beta" | "deprecated" | "active"
  options: Record<string, unknown>
  headers: Record<string, string>
}

/** Provider record mapped from OpenCode's `/api/provider` and `/api/model` endpoints. */
export interface Provider {
  id: string
  name: string
  source: "env" | "config" | "custom" | "api"
  env: string[]
  options: Record<string, unknown>
  models: Record<string, OpencodeModelInfo>
}

/** Execution state of a tool-call part in an OpenCode assistant message. */
export type ToolPartState =
  | {
      status: "pending"
      input: Record<string, unknown>
      raw: string
    }
  | {
      status: "running"
      input: Record<string, unknown>
      title?: string
      metadata?: Record<string, unknown>
      time: { start: number }
    }
  | {
      status: "completed"
      input: Record<string, unknown>
      output: string
      title: string
      metadata: Record<string, unknown>
      time: { start: number; end: number }
    }
  | {
      status: "error"
      input: Record<string, unknown>
      error: string
      metadata?: Record<string, unknown>
      time: { start: number; end: number }
    }

/** Tool-invocation content part within an OpenCode message. */
export interface ToolPart {
  id: string
  sessionID: string
  messageID: string
  type: "tool"
  callID: string
  tool: string
  state: ToolPartState
}

/** Text content part within an OpenCode message. */
export interface TextPart {
  id: string
  sessionID: string
  messageID: string
  type: "text"
  text: string
  synthetic?: boolean
  ignored?: boolean
}

/** Content part union translated from OpenCode v2 messages and SSE streams. */
export type Part = TextPart | ToolPart

/** User message metadata returned from an OpenCode session. */
export interface UserMessage {
  id: string
  sessionID: string
  role: "user"
  time: { created: number }
  agent: string
  model: { providerID: string; modelID: string }
}

/** Assistant message metadata returned from an OpenCode session. */
export interface AssistantMessage {
  id: string
  sessionID: string
  role: "assistant"
  time: { created: number; completed?: number }
  parentID: string
  modelID: string
  providerID: string
  mode: string
  path: { cwd: string; root: string }
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  }
  error?: unknown
}

/** Message metadata union returned from OpenCode session history and SSE events. */
export type Message = UserMessage | AssistantMessage

/** Normalized SSE event union consumed by `AgentService`. */
export type Event =
  | {
      type: "message.updated"
      properties: {
        info: Message
      }
    }
  | {
      type: "message.part.updated"
      properties: {
        part: Part
        delta?: string
      }
    }
  | {
      type: "session.idle"
      properties: {
        sessionID: string
      }
    }
  | {
      type: "session.status"
      properties: {
        sessionID: string
        status: { type: string }
      }
    }
  | {
      type: "session.error"
      properties: {
        sessionID?: string
        error?: unknown
      }
    }

/** Narrow client contract implemented by `OpencodeV2Client` and test doubles for `AgentService`. */
export interface OpencodeClientLike {
  config: {
    providers: (options?: { query?: { directory?: string } }) => Promise<{
      data?: { providers: Array<Provider>; default: Record<string, string> }
      error?: unknown
    }>
  }
  session: {
    create: (options?: {
      body?: { title?: string }
      query?: { directory?: string }
    }) => Promise<{ data?: { id: string }; error?: unknown }>
    messages: (options: {
      path: { id: string }
      query?: { directory?: string }
    }) => Promise<{ data?: Array<{ info: Message; parts: Array<Part> }>; error?: unknown }>
    prompt?: (options: {
      path: { id: string }
      query?: { directory?: string }
      body?: {
        model?: AgentModelRef
        system?: string
        parts: Array<{ type: "text"; text: string }>
      }
    }) => Promise<{ data?: { info: Message; parts: Array<Part> }; error?: unknown }>
    promptAsync?: (options: {
      path: { id: string }
      query?: { directory?: string }
      body?: {
        model?: AgentModelRef
        system?: string
        parts: Array<{ type: "text"; text: string }>
      }
    }) => Promise<{ data?: unknown; error?: unknown }>
    abort: (options: {
      path: { id: string }
      query?: { directory?: string }
    }) => Promise<{ data?: boolean; error?: unknown }>
  }
  event: {
    subscribe: (options?: {
      query?: { directory?: string }
      signal?: AbortSignal
    }) => Promise<{ stream: AsyncGenerator<Event, unknown, unknown> }>
  }
  global?: {
    event: (options?: {
      signal?: AbortSignal
    }) => Promise<{ stream: AsyncGenerator<{ directory: string; payload: Event } | Event, unknown, unknown> }>
  }
}
