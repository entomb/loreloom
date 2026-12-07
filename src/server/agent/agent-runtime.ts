import type {
  AgentModelRef,
  AgentModelStatus,
  AgentSettings,
  ChatMessage,
  ChatTokenUsage,
  ChatToolActivity,
} from "../../shared/domain-types.js"
import type { Logger } from "../lib/logger.js"
import { defaultLogger } from "../lib/logger.js"

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const MAX_ERROR_MESSAGE_LENGTH = 500
const SENSITIVE_ERROR_KEY_PATTERN = /auth|token|secret|password|api[-_]?key|credential|cookie|bearer/i

/** Local loopback MCP endpoint details registered dynamically with an agent runtime. */
export interface McpEndpointInfo {
  url: string
  token: string
}

/** Provider record returned by an `AgentRuntime` before catalog enrichment. */
export interface RawRuntimeProvider {
  id: string
  name: string
}

/**
 * Model record returned by an `AgentRuntime` before `ModelCatalogService` enrichment.
 * Uses explicit optional fields so unknown metadata (e.g., omitted cost or status) stays distinct from zero/default values.
 */
export interface RawRuntimeModel {
  id: string
  providerID: string
  name: string
  family?: string
  releaseDate?: string
  status?: AgentModelStatus
  reasoning?: boolean
  supportsTools?: boolean
  contextLimit?: number
  inputCost?: number
  outputCost?: number
}

/** Discriminated Loreloom-owned event union streamed from an `AgentRuntime`. */
export type AgentRuntimeEvent =
  | {
      type: "message.started"
      sessionId: string
      messageId: string
      role: "user" | "assistant"
      error?: string
    }
  | {
      type: "text.delta"
      sessionId: string
      messageId: string
      partId: string
      delta: string
      text: string
    }
  | {
      type: "text.completed"
      sessionId: string
      messageId: string
      partId: string
      text: string
    }
  | {
      type: "tool.updated"
      sessionId: string
      messageId: string
      activity: ChatToolActivity
    }
  | {
      type: "message.usage"
      sessionId: string
      messageId?: string
      tokenUsage: ChatTokenUsage
    }
  | {
      type: "session.idle"
      sessionId: string
    }
  | {
      type: "session.error"
      sessionId: string
      error: string
    }

/** Crash/exit details reported when a supervised runtime child exits unexpectedly after startup. */
export interface RuntimeExitDetail {
  code: number | null
  signal: NodeJS.Signals | null
  reason: string
}

/** Loreloom-owned runtime seam decoupling `AgentService` from OpenCode wire DTOs and child-process mechanics. */
export interface AgentRuntime {
  readonly serverUrl: string
  readonly runtimeVersion: string | null
  isMcpRegistered: () => boolean
  invalidateMcpRegistration?: () => void
  isOwnedSession?: (sessionId: string) => boolean
  unregisterOwnedSession?: (sessionId: string) => void
  clearOwnedSessions?: () => void
  listProvidersAndModels: (directory?: string) => Promise<{
    providers: RawRuntimeProvider[]
    models: RawRuntimeModel[]
    defaults: Record<string, string>
  }>
  createSession: (input: { title: string; directory?: string }) => Promise<{ sessionId: string }>
  listMessages: (sessionId: string, directory?: string) => Promise<ChatMessage[]>
  sendPrompt: (input: {
    sessionId: string
    directory?: string
    system: string
    prompt: string
    model?: AgentModelRef
  }) => Promise<void>
  abortSession: (sessionId: string, directory?: string) => Promise<boolean>
  subscribeEvents: (signal: AbortSignal) => AsyncIterable<AgentRuntimeEvent>
  close: () => Promise<void>
}

/** Parameters passed to a runtime supervisor or test factory when booting or connecting to an `AgentRuntime`. */
export interface AgentRuntimeStartParams {
  binaryPath: string | null
  opencodeUrl: string | null
  mcpEndpoint: McpEndpointInfo | null
  workspacePath: string | null
  onRuntimeExited?: (detail: RuntimeExitDetail) => void
}

/** Factory signature creating an `AgentRuntime` (implemented by an `AgentRuntimeProvider` or test stubs). */
export type AgentRuntimeFactory = (params: AgentRuntimeStartParams) => Promise<AgentRuntime>

/** Structured platform-aware setup instructions and terminal commands for an agent runtime provider. */
export interface AgentSetupGuidance {
  instructions: string
  commands: string[]
}

/** Options used to tailor provider setup instructions to the active backend OS and discovered install. */
export interface AgentSetupGuidanceOptions {
  binaryPath?: string | null
  reason?: string | null
}

/** Outcome of resolving a runtime URL or local binary launch target from settings and environment. */
export type ResolvedLaunchTarget =
  | { ok: true; binaryPath: string | null; opencodeUrl: string | null }
  | { ok: false; state: "unavailable" | "error"; reason: string; binaryPath: string | null }

/** Input accepted by `AgentRuntimeProvider.resolveLaunchTarget`. */
export interface ResolveLaunchTargetOptions {
  settings?: AgentSettings | null
  urlOverride?: string | null
  binaryOverride?: string | null
  explicitUrl?: string | null
  explicitOpencodeUrl?: string | null
  validateBinaryOverride?: boolean
}

/** Narrow backend provider boundary decoupling `AgentRuntimeHost` from OpenCode process/discovery specifics. */
export interface AgentRuntimeProvider {
  readonly id: string
  readonly displayName: string
  resolveLaunchTarget: (options: ResolveLaunchTargetOptions) => Promise<ResolvedLaunchTarget>
  startRuntime: (params: AgentRuntimeStartParams) => Promise<AgentRuntime>
  getSetupGuidance: (options?: AgentSetupGuidanceOptions) => AgentSetupGuidance
}

/** Error signaling an expected missing or incompatible runtime so `AgentService` reports `state: "unavailable"`. */
export class AgentRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentRuntimeUnavailableError"
  }
}

/** Validates that a URL targets a local loopback HTTP/HTTPS endpoint without embedded credentials. */
export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false
    }
    if (parsed.username || parsed.password) {
      return false
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Redacts auth tokens and server passwords and bounds length for safe UI/log error strings. */
export function sanitizeErrorText(
  raw: string,
  maxLength = MAX_ERROR_MESSAGE_LENGTH,
  keep: "head" | "tail" = "head"
): string {
  const redacted = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/(server\s+password\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
  if (redacted.length <= maxLength) {
    return redacted
  }
  if (keep === "tail") {
    return `…${redacted.slice(-(maxLength - 1))}`
  }
  return `${redacted.slice(0, maxLength - 1)}…`
}

function safeJsonStringifyError(value: unknown): string | null {
  const seen = new WeakSet<object>()
  try {
    const serialized = JSON.stringify(value, (key, nested: unknown) => {
      if (key && SENSITIVE_ERROR_KEY_PATTERN.test(key)) {
        return "[REDACTED]"
      }
      if (typeof nested === "bigint") {
        return nested.toString()
      }
      if (typeof nested === "object" && nested !== null) {
        if (seen.has(nested)) {
          return "[Circular]"
        }
        seen.add(nested)
      }
      return nested
    })
    if (!serialized || serialized === "{}" || serialized === "[]") {
      return null
    }
    return serialized
  } catch {
    return null
  }
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  return null
}

/**
 * Extracts a concise, credential-safe error message from arbitrary runtime, HTTP,
 * or structured error values without falling back to `"[object Object]"`.
 */
export function formatAgentErrorMessage(error: unknown, depth = 0): string {
  if (error === null || error === undefined) {
    return "Unknown agent error"
  }
  if (error instanceof Error) {
    const text = readNonEmptyString(error.message) ?? readNonEmptyString(error.name) ?? "Agent error"
    return sanitizeErrorText(text)
  }
  if (typeof error === "string") {
    return sanitizeErrorText(error) || "Unknown agent error"
  }
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
    return String(error)
  }
  if (typeof error === "object" && depth < 4) {
    const record = error as Record<string, unknown>

    if (typeof record.data === "object" && record.data !== null) {
      const dataMessage = readNonEmptyString((record.data as Record<string, unknown>).message)
      if (dataMessage) {
        return sanitizeErrorText(dataMessage)
      }
    }

    if (record.error !== undefined && record.error !== error) {
      const nestedErrorStr = readNonEmptyString(record.error)
      if (nestedErrorStr) {
        return sanitizeErrorText(nestedErrorStr)
      }
      if (typeof record.error === "object" && record.error !== null) {
        const nestedFormatted = formatAgentErrorMessage(record.error, depth + 1)
        if (nestedFormatted && nestedFormatted !== "Unexpected agent error") {
          return nestedFormatted
        }
      }
    }

    const directMessage =
      readNonEmptyString(record.message) ?? readNonEmptyString(record.detail) ?? readNonEmptyString(record.reason)
    if (directMessage) {
      return sanitizeErrorText(directMessage)
    }

    if (typeof record.response === "object" && record.response !== null) {
      const bodyText = readNonEmptyString((record.response as Record<string, unknown>).body)
      if (bodyText) {
        return sanitizeErrorText(bodyText)
      }
    }

    const tagOrName =
      readNonEmptyString(record["_tag"]) ?? readNonEmptyString(record.type) ?? readNonEmptyString(record.name)
    if (tagOrName) {
      const status = typeof record.status === "number" ? ` (${record.status})` : ""
      return sanitizeErrorText(`${tagOrName}${status}`)
    }

    const serialized = safeJsonStringifyError(record)
    if (serialized) {
      return sanitizeErrorText(serialized)
    }
    return "Unexpected agent error"
  }

  return "Unexpected agent error"
}

/** Returns true when a runtime error indicates a missing/expired remote session (404 / NotFound). */
export function isAgentNotFoundError(error: unknown): boolean {
  const message = formatAgentErrorMessage(error).toLowerCase()
  return message.includes("not found") || message.includes("notfound") || message.includes("404")
}

/** Shallow-clones a `ChatMessage` and its nested action/tool records for safe external return or SSE broadcast. */
export function cloneChatMessage(msg: ChatMessage): ChatMessage {
  return {
    ...msg,
    ...(msg.action ? { action: { ...msg.action } } : {}),
    tools: msg.tools.map(tool => ({ ...tool })),
  }
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** Options controlling resilient event stream consumption with bounded reconnect backoff. */
export interface RunRuntimeEventStreamOptions {
  runtime: AgentRuntime
  signal: AbortSignal
  reconnectDelaysMs: readonly number[]
  shouldContinue: () => boolean
  onEvent: (event: AgentRuntimeEvent) => void
  onStreamDrop: (reason: string) => void
  onReconnectExhausted: (reason: string) => void
  logger?: Logger
}

/**
 * Consumes `runtime.subscribeEvents(signal)` with bounded reconnect backoff, notifying callers
 * immediately on unexpected drops so active turns never wedge in streaming state.
 */
export async function runRuntimeEventStream(options: RunRuntimeEventStreamOptions): Promise<void> {
  const { runtime, signal, reconnectDelaysMs, shouldContinue, onEvent, onStreamDrop, onReconnectExhausted } = options
  const logger = options.logger ?? defaultLogger.child("agent")
  let consecutiveDrops = 0

  while (!signal.aborted && shouldContinue()) {
    let streamError: unknown = null
    try {
      for await (const event of runtime.subscribeEvents(signal)) {
        if (signal.aborted || !shouldContinue()) {
          return
        }
        consecutiveDrops = 0
        onEvent(event)
      }
    } catch (error) {
      streamError = error
    }

    if (signal.aborted || !shouldContinue()) {
      return
    }

    const dropReason = streamError
      ? `OpenCode event stream disconnected: ${formatAgentErrorMessage(streamError)}`
      : "OpenCode event stream closed unexpectedly."
    logger.warn(dropReason)
    onStreamDrop(dropReason)

    const delayIndex = consecutiveDrops
    consecutiveDrops += 1
    if (consecutiveDrops > reconnectDelaysMs.length) {
      onReconnectExhausted(`${dropReason} Exhausted event stream reconnect attempts.`)
      return
    }

    const backoffMs = reconnectDelaysMs[Math.min(delayIndex, reconnectDelaysMs.length - 1)] ?? 500
    await waitWithAbort(backoffMs, signal)
  }
}
