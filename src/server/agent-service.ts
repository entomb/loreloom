import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type {
  AgentChatResponse,
  AgentStatusResponse,
  ArticleSidecarResponse,
  CancelChatResponse,
  ResetChatResponse,
  SendChatRequest,
  SendChatResponse,
} from "../shared/api-contracts.js"
import { CHAT_USER_ACTION_KINDS } from "../shared/domain-types.js"
import type {
  AgentMcpStatus,
  AgentModelOption,
  AgentModelRef,
  AgentModelStatus,
  AgentProviderSummary,
  BlueprintNode,
  ChatMessage,
  ChatTarget,
  ChatToolActivity,
  ChatUserAction,
  ChatUserActionKind,
} from "../shared/domain-types.js"
import type { ArticleStore } from "./article-store.js"
import { LORELOOM_MCP_TOOL_COUNT } from "./loreloom-mcp-server.js"
import { compareModelsNewestFirst, inferModelFamilyGroup, ModelCatalogService } from "./model-catalog-service.js"
import type { Event, McpEndpointInfo, OpencodeClientLike, Part, Provider, ToolPart } from "./opencode-types.js"
import { isLoopbackHttpUrl, OpencodeV2Client } from "./opencode-v2-client.js"
import type { ProposalStore } from "./proposal-store.js"
import type { SectionReconciler } from "./section-reconciler.js"
import type { SettingsService } from "./settings-service.js"
import type { SkillsService } from "./skills-service.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

export type { McpEndpointInfo, OpencodeClientLike } from "./opencode-types.js"

const OPENCODE_STARTUP_TIMEOUT_MS = 15_000
const MCP_TOOL_TIMEOUT_MS = 15_000
const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 120_000
const DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000]
const MAX_STARTUP_OUTPUT_CHARS = 16_384
const MAX_TRACKED_MESSAGE_ROLES = 2_000
const MAX_SKILL_BODY_CHARS = 4_000
const MAX_TOTAL_SKILLS_CHARS = 12_000
const MAX_TURN_SKILL_IDS = 20
const USER_ACTION_MARKER = "[LORELOOM_USER_ACTION]"
const USER_MESSAGE_MARKER = "[LORELOOM_USER_PROMPT]\n"

const VALID_USER_ACTION_KINDS = new Set<ChatUserActionKind>(CHAT_USER_ACTION_KINDS)

class OpencodeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OpencodeUnavailableError"
  }
}

function terminateChildProcess(proc: ChildProcess, force = false): void {
  if (proc.exitCode !== null) {
    return
  }
  if (process.platform === "win32" && proc.pid) {
    // Use taskkill /T /F so cmd.exe wrapper processes for .cmd/.bat shims terminate cleanly with their children.
    const args = ["/PID", String(proc.pid), "/T", ...(force ? ["/F"] : [])]
    const killer = spawn("taskkill", args, { stdio: "ignore", windowsHide: true })
    killer.on("error", () => {
      try {
        proc.kill(force ? "SIGKILL" : "SIGTERM")
      } catch {
        // Ignore if process already exited.
      }
    })
    return
  }
  try {
    proc.kill(force ? "SIGKILL" : "SIGTERM")
  } catch {
    // Ignore if process already exited.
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

function normalizeTurnSkillIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      continue
    }
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    deduped.push(trimmed)
    if (deduped.length >= MAX_TURN_SKILL_IDS) {
      break
    }
  }
  return deduped
}

const PREFERRED_FLASH_MODELS = [
  "glm-5.3-flash",
  "deepseek-v4.1-flash",
  "deepseek-4.1-flash",
  "hy4-flash",
  "mimo-v2.6-flash",
]

const SETUP_INSTRUCTIONS =
  "Install or upgrade OpenCode v2 (`curl -fsSL https://opencode.ai/install | bash`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL."

export interface OpencodeRuntimeHandle {
  client: OpencodeClientLike
  serverUrl: string
  runtimeVersion?: string | null
  close: () => Promise<void> | void
}

export interface OpencodeRuntimeFactoryParams {
  binaryPath: string | null
  opencodeUrl: string | null
  mcpEndpoint: McpEndpointInfo | null
  workspacePath: string | null
}

export type OpencodeRuntimeFactory = (params: OpencodeRuntimeFactoryParams) => Promise<OpencodeRuntimeHandle>

export interface AgentServiceOptions {
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  sectionReconciler?: SectionReconciler
  proposalStore: ProposalStore
  settingsService?: SettingsService
  skillsService?: SkillsService
  modelCatalogService?: ModelCatalogService
  sseHub: SseHub
  getMcpEndpoint: () => McpEndpointInfo | null
  opencodeFactory?: OpencodeRuntimeFactory
  binaryResolver?: () => Promise<string | null>
  opencodeUrl?: string | null
  /** Per-turn inactivity timeout in milliseconds before finalizing a silent turn as error. */
  turnInactivityTimeoutMs?: number
  /** Bounded backoff delays (ms) between automatic OpenCode SSE resubscribe attempts. */
  eventStreamReconnectDelaysMs?: readonly number[]
}

/** Compact enabled-skill payload injected into system instructions when writer enables skills. */
export interface ActiveSkillPromptInput {
  id: string
  name: string
  description: string
  body: string
}

interface ActiveTurnState {
  articlePath: string
  sessionId: string
  assistantMessageId: string
  opencodeAssistantMessageId: string | null
  promptText: string
  /** Ordered map of OpenCode text part ID -> full text so multi-step tool turns concatenate cleanly. */
  textParts: Map<string, string>
  cancelled: boolean
  inactivityTimer: NodeJS.Timeout | null
}

interface ArticleThreadState {
  sessionId: string | null
  hydratedFromSessionId: string | null
  messages: ChatMessage[]
}

function generateLocalId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`
}

const MAX_ERROR_MESSAGE_LENGTH = 500
const SENSITIVE_ERROR_KEY_PATTERN = /auth|token|secret|password|api[-_]?key|credential|cookie|bearer/i

function sanitizeErrorText(raw: string, maxLength = MAX_ERROR_MESSAGE_LENGTH): string {
  const redacted = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/(server\s+password\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
  if (redacted.length <= maxLength) {
    return redacted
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
 * Extracts a concise, credential-safe error message from arbitrary OpenCode SDK, HTTP,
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

function getErrorMessage(error: unknown): string {
  return formatAgentErrorMessage(error)
}

function isOpencodeV2Version(version: string | null): boolean {
  return Boolean(version && /(?:^|\s)v?2\./i.test(version))
}

async function isExecutableFile(candidatePath: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const stat = await fs.stat(candidatePath)
    if (!stat.isFile()) {
      return false
    }
    if (platform === "win32") {
      return true
    }
    await fs.access(candidatePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function needsWindowsShell(binaryPath: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)
}

async function readBinaryVersion(candidatePath: string): Promise<string | null> {
  return new Promise(resolve => {
    let output = ""
    const proc = spawn(candidatePath, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: needsWindowsShell(candidatePath),
    })
    const timer = setTimeout(() => {
      proc.kill("SIGTERM")
      resolve(null)
    }, 3000)

    proc.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    proc.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    proc.on("error", () => {
      clearTimeout(timer)
      resolve(null)
    })
    proc.on("close", () => {
      clearTimeout(timer)
      const trimmed = output.trim()
      resolve(trimmed.length > 0 ? trimmed : null)
    })
  })
}

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.unref()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address ? address.port : 0
      probe.close(closeError => {
        if (closeError) {
          reject(closeError)
          return
        }
        resolve(port)
      })
    })
  })
}

/** Injectable platform and home directory overrides for deterministic binary lookup tests. */
export interface ResolveOpencodeBinaryOptions {
  platform?: NodeJS.Platform
  homeDir?: string
}

/**
 * Searches `OPENCODE_BIN`, `PATH`, and common user bin directories (`~/.opencode/bin`,
 * `~/.local/bin`, `~/.bun/bin`, `~/.nvm/versions/node/<ver>/bin`, plus Windows
 * `%USERPROFILE%\\.opencode\\bin`, `%LOCALAPPDATA%\\opencode\\bin`, and `%APPDATA%\\npm`)
 * for an `opencode` binary. Prefers the primary `opencode` installation (v2 or v1) and
 * falls back to `opencode-v1` on POSIX when `opencode` is absent.
 */
export async function resolveOpencodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveOpencodeBinaryOptions = {}
): Promise<string | null> {
  const platform = options.platform ?? process.platform
  const explicitBin = env.OPENCODE_BIN?.trim()
  if (explicitBin && (await isExecutableFile(explicitBin, platform))) {
    return explicitBin
  }

  const isWin32 = platform === "win32"
  const primaryNames = isWin32 ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"]
  const fallbackNames = isWin32 ? [] : ["opencode-v1"]
  const candidateDirs: string[] = []

  const rawPath = isWin32 ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "")
  const pathDelimiter = isWin32 ? ";" : ":"
  const pathEntries = rawPath.split(pathDelimiter).filter(Boolean)
  candidateDirs.push(...pathEntries)

  const homeDir = options.homeDir ?? (isWin32 ? env.USERPROFILE?.trim() || os.homedir() : os.homedir())

  if (isWin32) {
    const userProfile = env.USERPROFILE?.trim() || homeDir
    candidateDirs.push(path.join(userProfile, ".opencode", "bin"))

    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) {
      candidateDirs.push(path.join(localAppData, "opencode", "bin"))
    } else {
      candidateDirs.push(path.join(userProfile, "AppData", "Local", "opencode", "bin"))
    }

    const appData = env.APPDATA?.trim()
    if (appData) {
      candidateDirs.push(path.join(appData, "npm"))
    } else {
      candidateDirs.push(path.join(userProfile, "AppData", "Roaming", "npm"))
    }

    candidateDirs.push(path.join(userProfile, ".local", "bin"), path.join(userProfile, ".bun", "bin"))
  } else {
    candidateDirs.push(
      path.join(homeDir, ".opencode", "bin"),
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".bun", "bin")
    )

    // Include nvm node bin directories (newest version first) for non-login shells.
    const nvmDir = path.join(homeDir, ".nvm", "versions", "node")
    try {
      const versions = await fs.readdir(nvmDir)
      const sortedVersions = versions.toSorted((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const version of sortedVersions) {
        candidateDirs.push(path.join(nvmDir, version, "bin"))
      }
    } catch {
      // ~/.nvm is optional; ignore when absent.
    }
  }

  const seenDirs = new Set<string>()
  let legacyFallback: string | null = null

  for (const dir of candidateDirs) {
    const normalized = path.resolve(dir)
    if (seenDirs.has(normalized)) {
      continue
    }
    seenDirs.add(normalized)

    for (const binName of primaryNames) {
      const candidate = path.join(normalized, binName)
      if (await isExecutableFile(candidate, platform)) {
        return candidate
      }
    }

    if (!legacyFallback) {
      for (const binName of fallbackNames) {
        const candidate = path.join(normalized, binName)
        if (await isExecutableFile(candidate, platform)) {
          legacyFallback = candidate
          break
        }
      }
    }
  }

  return legacyFallback
}

function isFreeModel(modelId: string, cost?: { input?: number; output?: number }): boolean {
  const lower = modelId.toLowerCase()
  if (lower.includes(":free") || lower.endsWith("-free") || lower.includes("/free")) {
    return true
  }
  return Boolean(cost && cost.input === 0 && cost.output === 0)
}

function chooseDefaultModelFromPool(
  models: readonly AgentModelOption[],
  providerDefaults: Record<string, string>
): AgentModelRef | null {
  if (models.length === 0) {
    return null
  }

  // Prefer built-in free OpenCode flash models first so first-run works without extra provider billing.
  for (const preferred of PREFERRED_FLASH_MODELS) {
    const builtInFreeMatch = models.find(
      item => item.free && item.providerID === "opencode" && item.modelID.toLowerCase().includes(preferred)
    )
    if (builtInFreeMatch) {
      return { providerID: builtInFreeMatch.providerID, modelID: builtInFreeMatch.modelID }
    }
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const freeMatch = models.find(item => item.free && item.modelID.toLowerCase().includes(preferred))
    if (freeMatch) {
      return { providerID: freeMatch.providerID, modelID: freeMatch.modelID }
    }
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const match = models.find(item => item.modelID.toLowerCase().includes(preferred))
    if (match) {
      return { providerID: match.providerID, modelID: match.modelID }
    }
  }

  const freeFlash = models.find(item => item.free && item.modelID.toLowerCase().includes("flash"))
  if (freeFlash) {
    return { providerID: freeFlash.providerID, modelID: freeFlash.modelID }
  }

  const anyFree = models.find(item => item.free)
  if (anyFree) {
    return { providerID: anyFree.providerID, modelID: anyFree.modelID }
  }

  const anyFlash = models.find(item => {
    const lower = item.modelID.toLowerCase()
    return lower.includes("flash") || lower.includes("mini") || lower.includes("haiku")
  })
  if (anyFlash) {
    return { providerID: anyFlash.providerID, modelID: anyFlash.modelID }
  }

  for (const [providerID, modelID] of Object.entries(providerDefaults)) {
    const match = models.find(item => item.providerID === providerID && item.modelID === modelID)
    if (match) {
      return { providerID: match.providerID, modelID: match.modelID }
    }
  }

  const first = models[0]
  return first ? { providerID: first.providerID, modelID: first.modelID } : null
}

/**
 * Selects a cheap/free flash default model when available, skipping models belonging to
 * `disabledProviders` unless every discovered provider is disabled.
 */
export function selectDefaultModel(
  models: readonly AgentModelOption[],
  providerDefaults: Record<string, string> = {},
  disabledProviders: readonly string[] = []
): AgentModelRef | null {
  if (models.length === 0) {
    return null
  }

  const disabledSet = new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean))
  if (disabledSet.size > 0) {
    const enabledModels = models.filter(item => !disabledSet.has(item.providerID.trim().toLowerCase()))
    if (enabledModels.length > 0) {
      return chooseDefaultModelFromPool(enabledModels, providerDefaults)
    }
  }

  // Fall back to the full pool only when every provider is disabled.
  return chooseDefaultModelFromPool(models, providerDefaults)
}

function formatToolTitle(toolName: string, stateTitle?: string): string {
  if (stateTitle && stateTitle.trim().length > 0) {
    return stateTitle.trim()
  }
  const cleanName = toolName.replace(/^loreloom[_:-]/i, "")
  switch (cleanName) {
    case "get_blueprint": {
      return "Read blueprint"
    }
    case "update_blueprint": {
      return "Update blueprint"
    }
    case "get_section": {
      return "Read section"
    }
    case "propose_section_edit": {
      return "Propose section edit"
    }
    case "propose_selection_edit": {
      return "Propose selection edit"
    }
    case "read_skill": {
      return "Read skill"
    }
    case "websearch":
    case "web_search":
    case "webfetch": {
      return "Search web"
    }
    case "read": {
      return "Read file"
    }
    case "glob":
    case "grep": {
      return "Search workspace"
    }
    default: {
      return cleanName.replace(/[_-]+/g, " ")
    }
  }
}

function summarizeUnknown(value: unknown, maxLength = 240): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  let text = ""
  if (typeof value === "string") {
    text = value.trim()
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      return undefined
    }
  }
  if (!text) {
    return undefined
  }
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function mapToolPartToActivity(part: ToolPart): ChatToolActivity {
  const nowIso = new Date().toISOString()
  const state = part.state
  const inputSummary = summarizeUnknown(state.input)

  if (state.status === "pending") {
    return {
      callId: part.callID,
      tool: part.tool,
      title: formatToolTitle(part.tool),
      status: "pending",
      inputSummary,
      startedAt: nowIso,
    }
  }

  if (state.status === "running") {
    return {
      callId: part.callID,
      tool: part.tool,
      title: formatToolTitle(part.tool, state.title),
      status: "running",
      inputSummary,
      startedAt: new Date(state.time.start).toISOString(),
    }
  }

  if (state.status === "completed") {
    return {
      callId: part.callID,
      tool: part.tool,
      title: formatToolTitle(part.tool, state.title),
      status: "completed",
      inputSummary,
      outputSummary: summarizeUnknown(state.output),
      startedAt: new Date(state.time.start).toISOString(),
      completedAt: new Date(state.time.end).toISOString(),
    }
  }

  return {
    callId: part.callID,
    tool: part.tool,
    title: formatToolTitle(part.tool),
    status: "error",
    inputSummary,
    error: state.error,
    startedAt: new Date(state.time.start).toISOString(),
    completedAt: new Date(state.time.end).toISOString(),
  }
}

function normalizeChatUserAction(raw: unknown): ChatUserAction | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined
  }
  const candidate = raw as Partial<ChatUserAction>
  if (typeof candidate.kind !== "string" || !VALID_USER_ACTION_KINDS.has(candidate.kind as ChatUserActionKind)) {
    return undefined
  }
  const label = typeof candidate.label === "string" ? candidate.label.trim() : ""
  if (!label) {
    return undefined
  }
  const subject = typeof candidate.subject === "string" ? candidate.subject.trim() : ""
  return {
    kind: candidate.kind as ChatUserActionKind,
    label,
    ...(subject ? { subject } : {}),
  }
}

function extractUserPromptAndAction(rawText: string): { text: string; action?: ChatUserAction } {
  const markerIndex = rawText.indexOf(USER_MESSAGE_MARKER)
  if (markerIndex === -1) {
    return { text: rawText.trim() }
  }

  // Only inspect Loreloom's structured header preceding USER_MESSAGE_MARKER so user prose cannot spoof action pills.
  const headerBlock = rawText.slice(0, markerIndex)
  const text = rawText.slice(markerIndex + USER_MESSAGE_MARKER.length).trim()
  let action: ChatUserAction | undefined = undefined

  const actionIndex = headerBlock.lastIndexOf(USER_ACTION_MARKER)
  if (actionIndex !== -1) {
    const afterMarker = headerBlock.slice(actionIndex + USER_ACTION_MARKER.length)
    const lineEnd = afterMarker.indexOf("\n")
    const rawJson = (lineEnd === -1 ? afterMarker : afterMarker.slice(0, lineEnd)).trim()
    if (rawJson) {
      try {
        action = normalizeChatUserAction(JSON.parse(rawJson))
      } catch {
        action = undefined
      }
    }
  }

  return action ? { text, action } : { text }
}

function formatBlueprintTreeSummary(nodes: readonly BlueprintNode[]): string {
  if (nodes.length === 0) {
    return "(No blueprint sections defined yet.)"
  }

  const childrenByParent = new Map<string | null, BlueprintNode[]>()
  for (const node of nodes) {
    const list = childrenByParent.get(node.parentId) ?? []
    list.push(node)
    childrenByParent.set(node.parentId, list)
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.order - b.order)
  }

  const lines: string[] = []
  const visit = (parentId: string | null, depth: number): void => {
    const children = childrenByParent.get(parentId) ?? []
    for (const node of children) {
      const indent = "  ".repeat(depth)
      const promptPreview = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      lines.push(`${indent}- [${node.id}] (${node.status}) ${node.title}${promptPreview}`)
      visit(node.id, depth + 1)
    }
  }
  visit(null, 0)
  return lines.join("\n")
}

function formatTargetScopeSummary(target: ChatTarget): string {
  switch (target.kind) {
    case "article": {
      return "Whole article"
    }
    case "node": {
      return `Single Blueprint node "${target.title}" (nodeId: ${target.nodeId})`
    }
    case "branch": {
      return `Blueprint branch "${target.title}" and its child subsections (root nodeId: ${target.nodeId})`
    }
    case "selection": {
      return `Highlighted selection in the article:\n<<<SELECTION\n${target.text}\nSELECTION>>>`
    }
  }
}

function formatActiveSkillsSection(activeSkills: readonly ActiveSkillPromptInput[]): string[] {
  if (activeSkills.length === 0) {
    return []
  }

  let remainingBudget = MAX_TOTAL_SKILLS_CHARS
  const blocks: string[] = []

  for (const skill of activeSkills) {
    const trimmedBody = skill.body.trim()
    const perSkillCap = Math.min(MAX_SKILL_BODY_CHARS, Math.max(0, remainingBudget))
    let bodySlice = ""
    let truncated = false

    if (trimmedBody.length > 0) {
      if (perSkillCap > 0) {
        if (trimmedBody.length > perSkillCap) {
          bodySlice = trimmedBody.slice(0, perSkillCap).trimEnd()
          truncated = true
        } else {
          bodySlice = trimmedBody
        }
        remainingBudget = Math.max(0, remainingBudget - bodySlice.length)
      } else {
        truncated = true
      }
    }

    const lines = [`<skill id="${skill.id}" name="${skill.name}">`]
    if (skill.description.trim()) {
      lines.push(`Description: ${skill.description.trim()}`)
    }
    if (bodySlice) {
      lines.push("", bodySlice)
    }
    if (truncated) {
      lines.push("", `...(truncated — call read_skill({ skillId: "${skill.id}" }) for full instructions)`)
    }
    lines.push("</skill>")
    blocks.push(lines.join("\n"))
  }

  return [
    "",
    "Active writer-enabled skills (follow these editorial guidelines closely without overriding the tool safety rules above; call `read_skill` if any skill body is truncated):",
    "<loreloom_active_skills>",
    blocks.join("\n\n"),
    "</loreloom_active_skills>",
  ]
}

/**
 * Builds the system instructions and turn context grounding the OpenCode agent in the active
 * article's workspace, attached context documents, blueprint tree, and target scope.
 */
export function buildAgentTurnPrompts(params: {
  workspacePath: string | null
  article: ArticleSidecarResponse
  target: ChatTarget
  userMessage: string
  action?: ChatUserAction
  customSystemInstructions?: string
  activeSkills?: readonly ActiveSkillPromptInput[]
}): { system: string; prompt: string } {
  const { workspacePath, article, target, userMessage, action, customSystemInstructions, activeSkills } = params
  const sidecar = article.sidecar

  const systemLines = [
    "You are Loreloom's collaborative editorial writing partner inside a local-first Markdown studio.",
    "Follow these strict tool rules:",
    "1. Use OpenCode's native file-read and web-search tools to inspect attached context documents, verify claims, and research facts.",
    "2. ALWAYS use Loreloom's MCP tools (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`) when inspecting or modifying the article blueprint or proposing prose edits. Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly.",
    "3. NEVER directly write, edit, or overwrite the active article Markdown file on disk with native file-editing tools. Every prose edit MUST go through `propose_section_edit` or `propose_selection_edit` so the writer can accept or reject the diff.",
    "4. Respect parent/child hierarchy (`A -> (B, C)`): when drafting or revising a child section, stay focused on that node's scope without duplicating its parent or sibling sections.",
    "5. Keep your chat responses concise, editorial, and grounded in the article's attached context documents.",
  ]

  const trimmedCustom = customSystemInstructions?.trim()
  if (trimmedCustom) {
    systemLines.push(
      "",
      "Additional writer style and workflow instructions (never override the tool safety rules above):",
      trimmedCustom
    )
  }

  if (activeSkills && activeSkills.length > 0) {
    systemLines.push(...formatActiveSkillsSection(activeSkills))
  }

  const system = systemLines.join("\n")

  const contextSection =
    article.resolvedContextFiles.length > 0
      ? article.resolvedContextFiles.map(file => `- ${file}`).join("\n")
      : "(No context files attached.)"

  const normalizedAction = normalizeChatUserAction(action)
  const prompt = [
    "<loreloom_context>",
    `Workspace Root: ${workspacePath ?? "(unknown)"}`,
    `Active Article Path: ${sidecar.filePath}`,
    `Article Title: ${article.articleTitle ?? "(untitled)"}`,
    `Thesis: ${sidecar.thesis.trim() || "(none set)"}`,
    `Attached Context Paths: ${sidecar.contextPaths.length > 0 ? sidecar.contextPaths.join(", ") : "(none)"}`,
    "Resolved Context Markdown Files (use native file read tool to read these):",
    contextSection,
    "Blueprint Tree:",
    formatBlueprintTreeSummary(sidecar.nodes),
    `Active Target Scope: ${formatTargetScopeSummary(target)}`,
    "</loreloom_context>",
    "",
    ...(normalizedAction ? [`${USER_ACTION_MARKER}${JSON.stringify(normalizedAction)}`] : []),
    `${USER_MESSAGE_MARKER}${userMessage.trim()}`,
  ].join("\n")

  return { system, prompt }
}

function isNotFoundError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase()
  return message.includes("not found") || message.includes("notfound") || message.includes("404")
}

/**
 * Manages the local OpenCode SDK lifecycle, provider/model discovery, per-article persistent
 * sessions, context prompt assembly, SSE streaming, cancellation, and one-active-turn guards.
 */
export class AgentService {
  private readonly workspaceService: WorkspaceService
  private readonly articleStore: ArticleStore
  private readonly proposalStore: ProposalStore
  private readonly settingsService: SettingsService | null
  private readonly skillsService: SkillsService | null
  private readonly modelCatalogService: ModelCatalogService
  private readonly sseHub: SseHub
  private readonly getMcpEndpoint: () => McpEndpointInfo | null
  private readonly opencodeFactory: OpencodeRuntimeFactory
  private readonly usesDefaultFactory: boolean
  private readonly binaryResolver: () => Promise<string | null>
  private readonly explicitOpencodeUrl: string | null
  private readonly turnInactivityTimeoutMs: number
  private readonly eventStreamReconnectDelaysMs: readonly number[]

  private runtime: OpencodeRuntimeHandle | null = null
  private startPromise: Promise<void> | null = null
  private eventStreamAbort: AbortController | null = null
  private state: AgentStatusResponse["state"] = "unavailable"
  private statusReason: string | null = null
  private binaryPath: string | null = null
  private runtimeVersion: string | null = null
  private providers: AgentProviderSummary[] = []
  private models: AgentModelOption[] = []
  private providerDefaults: Record<string, string> = {}
  private defaultModel: AgentModelRef | null = null

  private activeWorkspacePath: string | null = null
  private workspaceModelsStale = false
  private readonly threads = new Map<string, ArticleThreadState>()
  private readonly activeTurns = new Map<string, ActiveTurnState>()
  private readonly pendingTurnPaths = new Set<string>()
  private readonly sessionToArticlePath = new Map<string, string>()
  private readonly messageRoles = new Map<string, { role: "user" | "assistant"; sessionId: string }>()
  private disposed = false

  constructor(options: AgentServiceOptions) {
    this.workspaceService = options.workspaceService
    this.articleStore = options.articleStore
    this.proposalStore = options.proposalStore
    this.settingsService = options.settingsService ?? null
    this.skillsService = options.skillsService ?? null
    this.modelCatalogService = options.modelCatalogService ?? new ModelCatalogService()
    this.sseHub = options.sseHub
    this.getMcpEndpoint = options.getMcpEndpoint
    this.binaryResolver = options.binaryResolver ?? (() => resolveOpencodeBinary())
    this.explicitOpencodeUrl =
      options.opencodeUrl !== undefined ? options.opencodeUrl : (process.env.OPENCODE_URL?.trim() ?? null)
    this.turnInactivityTimeoutMs = options.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS
    this.eventStreamReconnectDelaysMs =
      options.eventStreamReconnectDelaysMs && options.eventStreamReconnectDelaysMs.length > 0
        ? options.eventStreamReconnectDelaysMs
        : DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS
    this.usesDefaultFactory = options.opencodeFactory === undefined
    this.opencodeFactory = options.opencodeFactory ?? (params => this.createDefaultRuntime(params))
  }

  /**
   * Returns current OpenCode runtime status, available providers/models, recommended default model,
   * and active turns. Lazily starts OpenCode when installed, or returns a structured `unavailable`
   * response with setup instructions if the binary is absent.
   */
  async getStatus(options: { refreshModels?: boolean } = {}): Promise<AgentStatusResponse> {
    this.syncWorkspaceScope()

    if (!this.runtime && !this.disposed) {
      await this.ensureRuntimeSafe()
    } else if (this.runtime && (options.refreshModels || this.workspaceModelsStale)) {
      this.workspaceModelsStale = false
      await this.refreshModelsSafe()
    } else if (this.runtime && this.models.length > 0) {
      this.applyRecommendedDefault(await this.readDisabledProviders())
    }

    return {
      state: this.state,
      reason: this.statusReason,
      setupInstructions: this.state === "unavailable" || this.state === "error" ? SETUP_INSTRUCTIONS : null,
      binaryPath: this.binaryPath,
      serverUrl: this.runtime?.serverUrl ?? null,
      runtimeVersion: this.runtimeVersion,
      mcpStatus: this.computeMcpStatus(),
      mcpToolCount: LORELOOM_MCP_TOOL_COUNT,
      providers: this.providers.map(item => ({ ...item })),
      models: this.models.map(item => ({ ...item })),
      defaultModel: this.defaultModel ? { ...this.defaultModel } : null,
      activeTurnPaths: [...this.activeTurns.keys()],
    }
  }

  /**
   * Tears down any active OpenCode runtime handle and re-probes/restarts using the latest
   * `SettingsService` binary/URL overrides, returning fresh runtime health and provider metadata.
   */
  async reconnect(): Promise<AgentStatusResponse> {
    if (this.disposed) {
      return this.getStatus()
    }

    // Wait for any in-flight startup attempt before tearing down so handles never leak.
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined)
    }

    const turnsToCancel = [...this.activeTurns.values()]
    for (const turn of turnsToCancel) {
      turn.cancelled = true
      this.finalizeTurn(turn, "cancelled")
    }
    this.pendingTurnPaths.clear()
    this.messageRoles.clear()

    if (this.eventStreamAbort) {
      this.eventStreamAbort.abort()
      this.eventStreamAbort = null
    }

    const runtimeToClose = this.runtime
    this.runtime = null
    this.runtimeVersion = null
    this.binaryPath = null
    this.providers = []
    this.models = []
    this.providerDefaults = {}
    this.defaultModel = null
    this.statusReason = null
    this.state = "unavailable"
    this.workspaceModelsStale = false

    if (runtimeToClose) {
      try {
        await runtimeToClose.close()
      } catch (error) {
        console.warn("Failed to close previous OpenCode runtime during reconnect:", error)
      }
    }

    return this.getStatus({ refreshModels: true })
  }

  /** Lists available OpenCode provider/model options with cheap/free flash preference marked. */
  async listModels(): Promise<{ models: AgentModelOption[]; defaultModel: AgentModelRef | null }> {
    const status = await this.getStatus()
    return {
      models: status.models,
      defaultModel: status.defaultModel,
    }
  }

  /**
   * Returns the per-article chat history, persistent session ID, active turn status,
   * and proposals for the given workspace-relative article path.
   */
  async getChatState(articlePath: string): Promise<AgentChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath
    const sessionId = article.sidecar.opencodeSessionId
    const thread = this.getOrCreateThread(posixPath, sessionId)

    if (sessionId) {
      this.sessionToArticlePath.set(sessionId, posixPath)
    }

    // Hydrate historical session messages once when reopening an article with a persisted session.
    if (sessionId && thread.hydratedFromSessionId !== sessionId && thread.messages.length === 0) {
      await this.ensureRuntimeSafe()
      if (this.runtime) {
        await this.hydrateThreadFromSession(posixPath, sessionId, thread)
      }
    }

    const proposalKey = article.sidecar.articleId || posixPath
    const proposals = await this.proposalStore.listProposals(proposalKey)
    const activeTurn = this.activeTurns.get(posixPath) ?? null

    return {
      path: posixPath,
      articleId: article.sidecar.articleId || null,
      sessionId: thread.sessionId ?? sessionId,
      isBusy: activeTurn !== null,
      activeMessageId: activeTurn?.assistantMessageId ?? null,
      messages: thread.messages.map(msg => ({
        ...msg,
        ...(msg.action ? { action: { ...msg.action } } : {}),
        tools: msg.tools.map(tool => ({ ...tool })),
      })),
      proposals,
    }
  }

  /**
   * Sends a user message for an article, enforcing one active turn per article, creating and
   * persisting `opencodeSessionId` lazily, assembling context/blueprint prompts, and streaming
   * live deltas and tool activity over `SseHub`.
   */
  async sendMessage(request: SendChatRequest): Promise<SendChatResponse> {
    this.syncWorkspaceScope()
    const messageText = typeof request.message === "string" ? request.message.trim() : ""
    if (!messageText) {
      throw new WorkspaceError("Chat message cannot be empty.", 400)
    }

    const workspaceAtStart = this.activeWorkspacePath
    const article = await this.articleStore.getSidecar(request.path)
    const posixPath = article.sidecar.filePath

    // Synchronously reserve the per-article turn slot before any further awaits to prevent concurrent-send races.
    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new WorkspaceError(
        "An agent turn is already active for this article. Cancel or wait for it to finish.",
        409
      )
    }
    this.pendingTurnPaths.add(posixPath)

    try {
      await this.ensureRuntimeSafe()
      if (!this.runtime) {
        throw new WorkspaceError(
          this.statusReason ?? "OpenCode runtime is unavailable. Install and authenticate OpenCode to start chatting.",
          503
        )
      }

      const currentSettings = this.settingsService
        ? await this.settingsService
            .getSettings()
            .then(res => res.settings)
            .catch(() => null)
        : null

      if (this.disposed || this.activeWorkspacePath !== workspaceAtStart) {
        throw new WorkspaceError("Workspace changed before agent turn could start.", 409)
      }

      const target: ChatTarget = request.target ?? { kind: "article" }
      const action = normalizeChatUserAction(request.action)
      const disabledProviders = currentSettings?.agent.disabledProviders ?? []
      const disabledProviderSet = new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean))
      const configuredDefault = currentSettings?.agent.defaultModel ?? null
      const enabledConfiguredDefault =
        configuredDefault && !disabledProviderSet.has(configuredDefault.providerID.trim().toLowerCase())
          ? configuredDefault
          : null
      const autoDefault =
        this.models.length > 0
          ? selectDefaultModel(this.models, this.providerDefaults, disabledProviders)
          : this.defaultModel
      const selectedModel = request.model ?? enabledConfiguredDefault ?? autoDefault ?? undefined
      const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null

      // Ensure durable session ID persisted in `.loreloom/articles/<id>.json`.
      // Rotate persisted sessions not created by this hardened v2 client so static deny rules always apply.
      let sessionId = article.sidecar.opencodeSessionId
      const requiresHardenedRotation =
        sessionId !== null &&
        this.runtime.client instanceof OpencodeV2Client &&
        !this.runtime.client.isOwnedSession(sessionId)
      if (!sessionId || requiresHardenedRotation) {
        sessionId = await this.createAndPersistSession(posixPath, workspacePath)
      }

      const turnSkillIds = normalizeTurnSkillIds(request.skillIds)
      const activeSkills = this.skillsService
        ? await this.skillsService.getActiveSkills(turnSkillIds).catch(() => [])
        : []

      if (this.disposed || this.activeWorkspacePath !== workspaceAtStart) {
        throw new WorkspaceError("Workspace changed before agent turn could start.", 409)
      }

      const thread = this.getOrCreateThread(posixPath, sessionId)
      thread.sessionId = sessionId
      thread.hydratedFromSessionId = sessionId
      this.sessionToArticlePath.set(sessionId, posixPath)

      const now = new Date().toISOString()
      const userMessage: ChatMessage = {
        id: generateLocalId("msg_u"),
        role: "user",
        text: messageText,
        createdAt: now,
        completedAt: now,
        status: "completed",
        model: selectedModel,
        target,
        ...(action ? { action } : {}),
        tools: [],
      }

      const assistantMessageId = generateLocalId("msg_a")
      const assistantMessage: ChatMessage = {
        id: assistantMessageId,
        role: "assistant",
        text: "",
        createdAt: now,
        status: "streaming",
        model: selectedModel,
        target,
        tools: [],
      }

      thread.messages.push(userMessage, assistantMessage)

      const turn: ActiveTurnState = {
        articlePath: posixPath,
        sessionId,
        assistantMessageId,
        opencodeAssistantMessageId: null,
        promptText: messageText,
        textParts: new Map(),
        cancelled: false,
        inactivityTimer: null,
      }
      this.activeTurns.set(posixPath, turn)
      this.armTurnWatchdog(turn)

      this.sseHub.broadcast("agent:message", {
        path: posixPath,
        sessionId,
        message: {
          ...userMessage,
          ...(userMessage.action ? { action: { ...userMessage.action } } : {}),
          tools: [],
        },
        timestamp: now,
      })
      this.sseHub.broadcast("agent:message", {
        path: posixPath,
        sessionId,
        message: { ...assistantMessage, tools: [] },
        timestamp: now,
      })
      this.sseHub.broadcast("agent:status", {
        path: posixPath,
        sessionId,
        isBusy: true,
        messageId: assistantMessageId,
        status: "busy",
        timestamp: now,
      })

      const { system, prompt } = buildAgentTurnPrompts({
        workspacePath,
        article,
        target,
        userMessage: messageText,
        action,
        customSystemInstructions: currentSettings?.agent.customSystemInstructions,
        activeSkills: activeSkills.map(item => ({
          id: item.skill.id,
          name: item.skill.name,
          description: item.skill.description,
          body: item.body,
        })),
      })

      // Dispatch asynchronously so the HTTP response returns promptly while SSE carries live streaming.
      void this.dispatchTurnPrompt(turn, {
        workspacePath,
        system,
        prompt,
        model: selectedModel,
      })

      return {
        path: posixPath,
        sessionId,
        userMessage: {
          ...userMessage,
          ...(userMessage.action ? { action: { ...userMessage.action } } : {}),
          tools: [],
        },
        assistantMessageId,
        isBusy: true,
      }
    } finally {
      this.pendingTurnPaths.delete(posixPath)
    }
  }

  /** Cancels an active turn for the given article via `client.session.abort(...)`. */
  async cancelTurn(articlePath: string): Promise<CancelChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath
    const turn = this.activeTurns.get(posixPath)
    if (!turn) {
      return { path: posixPath, cancelled: false }
    }

    turn.cancelled = true
    const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null

    if (this.runtime) {
      try {
        await this.runtime.client.session.abort({
          path: { id: turn.sessionId },
          ...(workspacePath ? { query: { directory: workspacePath } } : {}),
        })
      } catch (error) {
        console.warn("OpenCode session abort failed:", error)
      }
    }

    this.finalizeTurn(turn, "cancelled")
    return { path: posixPath, cancelled: true }
  }

  /**
   * Resets an article's chat session so the next message starts a clean OpenCode thread.
   * Rejects with 409 when a turn is currently active for that article.
   */
  async resetSession(articlePath: string): Promise<ResetChatResponse> {
    this.syncWorkspaceScope()
    const article = await this.articleStore.getSidecar(articlePath)
    const posixPath = article.sidecar.filePath

    if (this.activeTurns.has(posixPath) || this.pendingTurnPaths.has(posixPath)) {
      throw new WorkspaceError(
        "Cannot reset chat session while an agent turn is active. Cancel or wait for it to finish.",
        409
      )
    }

    const existingThread = this.threads.get(posixPath)
    const previousSessionId = article.sidecar.opencodeSessionId ?? existingThread?.sessionId ?? null

    // Clear the persisted session ID only when a sidecar already exists or holds a session ID to preserve lazy creation.
    if (article.persisted || article.sidecar.opencodeSessionId !== null) {
      await this.articleStore.setOpencodeSessionId(posixPath, null)
    }

    if (previousSessionId) {
      this.sessionToArticlePath.delete(previousSessionId)
      this.clearMessageRolesForSession(previousSessionId)
      if (this.runtime?.client instanceof OpencodeV2Client) {
        this.runtime.client.unregisterOwnedSession(previousSessionId)
      }
    }
    if (existingThread?.sessionId && existingThread.sessionId !== previousSessionId) {
      this.sessionToArticlePath.delete(existingThread.sessionId)
      this.clearMessageRolesForSession(existingThread.sessionId)
      if (this.runtime?.client instanceof OpencodeV2Client) {
        this.runtime.client.unregisterOwnedSession(existingThread.sessionId)
      }
    }
    if (this.activeTurns.size === 0) {
      this.messageRoles.clear()
    }
    this.threads.delete(posixPath)

    this.sseHub.broadcast("agent:status", {
      path: posixPath,
      sessionId: null,
      isBusy: false,
      messageId: null,
      status: "reset",
      timestamp: new Date().toISOString(),
    })

    return {
      path: posixPath,
      previousSessionId,
      reset: true,
    }
  }

  /**
   * Aborts all active OpenCode turns and clears workspace-scoped session/thread caches
   * when Loreloom switches to a different local workspace.
   */
  async handleWorkspaceSwitch(): Promise<void> {
    const currentPath = this.workspaceService.getCurrentWorkspace()?.path ?? null
    const previousPath = this.activeWorkspacePath
    this.activeWorkspacePath = currentPath
    await this.abortAndClearScope(previousPath)
    if (this.runtime && currentPath) {
      this.workspaceModelsStale = true
    }
  }

  /** Closes the event stream and shuts down any spawned `opencode serve` child process cleanly. */
  async close(): Promise<void> {
    this.disposed = true
    if (this.eventStreamAbort) {
      this.eventStreamAbort.abort()
      this.eventStreamAbort = null
    }

    for (const turn of this.activeTurns.values()) {
      this.clearTurnWatchdog(turn)
    }

    const runtimeToClose = this.runtime
    this.runtime = null
    this.activeTurns.clear()
    this.pendingTurnPaths.clear()
    this.messageRoles.clear()

    if (runtimeToClose) {
      try {
        await runtimeToClose.close()
      } catch (error) {
        console.warn("Failed to close OpenCode runtime cleanly:", error)
      }
    }
  }

  private syncWorkspaceScope(): void {
    const currentPath = this.workspaceService.getCurrentWorkspace()?.path ?? null
    if (currentPath !== this.activeWorkspacePath) {
      const previousPath = this.activeWorkspacePath
      this.activeWorkspacePath = currentPath
      void this.abortAndClearScope(previousPath)
      if (this.runtime && currentPath) {
        this.workspaceModelsStale = true
      }
    }
  }

  private async abortAndClearScope(previousWorkspacePath: string | null): Promise<void> {
    const turnsToAbort = [...this.activeTurns.values()]
    const runtime = this.runtime

    for (const turn of turnsToAbort) {
      turn.cancelled = true
      this.finalizeTurn(turn, "cancelled")
    }

    this.threads.clear()
    this.activeTurns.clear()
    this.pendingTurnPaths.clear()
    this.sessionToArticlePath.clear()
    this.messageRoles.clear()

    if (runtime?.client instanceof OpencodeV2Client) {
      runtime.client.clearOwnedSessions()
    }

    if (runtime && turnsToAbort.length > 0) {
      await Promise.allSettled(
        turnsToAbort.map(async turn => {
          try {
            await runtime.client.session.abort({
              path: { id: turn.sessionId },
              ...(previousWorkspacePath ? { query: { directory: previousWorkspacePath } } : {}),
            })
          } catch (error) {
            console.warn(`OpenCode session abort failed on workspace switch (${turn.sessionId}):`, error)
          }
        })
      )
    }
  }

  private getOrCreateThread(posixPath: string, sessionId: string | null): ArticleThreadState {
    let thread = this.threads.get(posixPath)
    if (!thread) {
      thread = {
        sessionId,
        hydratedFromSessionId: null,
        messages: [],
      }
      this.threads.set(posixPath, thread)
    }
    return thread
  }

  private async ensureRuntimeSafe(): Promise<void> {
    if (this.runtime || this.disposed) {
      return
    }
    if (this.startPromise) {
      await this.startPromise
      return
    }

    this.startPromise = this.startRuntime()
    try {
      await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  private computeMcpStatus(): AgentMcpStatus {
    if (this.state !== "ready" || !this.runtime) {
      return "unavailable"
    }
    if (!this.getMcpEndpoint()) {
      return "not-configured"
    }
    if (this.runtime.client instanceof OpencodeV2Client) {
      return this.runtime.client.isMcpRegistered() ? "connected" : "registered"
    }
    return "registered"
  }

  private async startRuntime(): Promise<void> {
    this.state = "starting"
    this.statusReason = null

    try {
      const currentSettings = this.settingsService
        ? await this.settingsService
            .getSettings()
            .then(res => res.settings)
            .catch(() => null)
        : null

      const urlOverride = currentSettings?.agent.opencodeUrlOverride?.trim() || null
      const binaryOverride = currentSettings?.agent.opencodeBinaryOverride?.trim() || null
      const opencodeUrl = urlOverride ?? this.explicitOpencodeUrl

      let discoveredBin: string | null = null
      if (!opencodeUrl) {
        if (binaryOverride) {
          if (this.usesDefaultFactory && !(await isExecutableFile(binaryOverride))) {
            this.binaryPath = binaryOverride
            this.runtimeVersion = null
            this.state = "error"
            this.statusReason = `Configured OpenCode binary override was not found or is not executable: ${binaryOverride}`
            this.providers = []
            this.models = []
            this.providerDefaults = {}
            this.defaultModel = null
            return
          }
          discoveredBin = binaryOverride
        } else {
          discoveredBin = await this.binaryResolver()
        }
        this.binaryPath = discoveredBin
        if (!discoveredBin) {
          this.runtimeVersion = null
          this.state = "unavailable"
          this.statusReason = "OpenCode CLI (`opencode`) was not found in PATH or ~/.opencode/bin."
          this.providers = []
          this.models = []
          this.providerDefaults = {}
          this.defaultModel = null
          return
        }
      } else {
        if (!isLoopbackHttpUrl(opencodeUrl)) {
          this.binaryPath = null
          this.runtime = null
          this.runtimeVersion = null
          this.state = "error"
          this.statusReason = `Refusing to connect to non-loopback OpenCode URL "${opencodeUrl}". Only localhost, 127.0.0.1, and ::1 are allowed so Loreloom's MCP Bearer token is never transmitted over the network.`
          this.providers = []
          this.models = []
          this.providerDefaults = {}
          this.defaultModel = null
          return
        }
        this.binaryPath = null
      }

      const handle = await this.opencodeFactory({
        binaryPath: discoveredBin,
        opencodeUrl,
        mcpEndpoint: this.getMcpEndpoint(),
        workspacePath: this.workspaceService.getCurrentWorkspace()?.path ?? null,
      })

      if (this.disposed) {
        await handle.close()
        return
      }

      this.runtime = handle
      this.runtimeVersion = handle.runtimeVersion ?? null
      await this.refreshModelsSafe()
      this.state = "ready"
      this.statusReason = null
      this.startEventSubscription(handle.client)
    } catch (error) {
      this.runtime = null
      this.runtimeVersion = null
      if (error instanceof OpencodeUnavailableError) {
        this.state = "unavailable"
        this.statusReason = getErrorMessage(error)
      } else {
        this.state = "error"
        this.statusReason = `Failed to start OpenCode runtime: ${getErrorMessage(error)}`
      }
      this.providers = []
      this.models = []
      this.providerDefaults = {}
      this.defaultModel = null
    }
  }

  private async createDefaultRuntime(params: OpencodeRuntimeFactoryParams): Promise<OpencodeRuntimeHandle> {
    if (params.opencodeUrl) {
      if (!isLoopbackHttpUrl(params.opencodeUrl)) {
        throw new Error(
          `Refusing to connect to non-loopback OpenCode URL "${params.opencodeUrl}". Only localhost, 127.0.0.1, and ::1 are allowed.`
        )
      }
      const externalPassword = process.env.OPENCODE_SERVER_PASSWORD?.trim() ?? null
      const v2Client = new OpencodeV2Client({
        baseUrl: params.opencodeUrl,
        password: externalPassword,
        mcpEndpoint: params.mcpEndpoint,
        mcpTimeoutMs: MCP_TOOL_TIMEOUT_MS,
      })
      // Probe OpenCode v2 compatibility before registering MCP credentials or returning ready.
      const compatibility = await v2Client.verifyV2Compatibility(params.workspacePath)
      if (!compatibility.ok) {
        throw new OpencodeUnavailableError(compatibility.reason)
      }
      return {
        client: v2Client,
        serverUrl: params.opencodeUrl,
        close: () => undefined,
      }
    }

    if (!params.binaryPath) {
      throw new Error("OpenCode binary path was not resolved.")
    }

    const version = await readBinaryVersion(params.binaryPath)
    if (!isOpencodeV2Version(version)) {
      throw new OpencodeUnavailableError(
        `OpenCode v2 is required (found ${version ?? "unknown version"} at ${params.binaryPath}). Upgrade OpenCode to v2.x so Loreloom can enforce session-scoped permissions and MCP proposals.`
      )
    }

    const freePort = await allocateFreeLoopbackPort()
    const binDir = path.dirname(params.binaryPath)
    const currentPathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
    const augmentedPath = currentPathEntries.includes(binDir)
      ? (process.env.PATH ?? binDir)
      : [binDir, ...currentPathEntries].join(path.delimiter)

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: augmentedPath,
    }
    // Let private `opencode serve` v2 generate a fresh ephemeral server password; MCP registers via HTTP API.
    delete childEnv.OPENCODE_SERVER_PASSWORD
    delete childEnv.OPENCODE_CONFIG_CONTENT

    const proc = spawn(params.binaryPath, ["serve", "--hostname=127.0.0.1", `--port=${freePort}`], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: needsWindowsShell(params.binaryPath),
    })

    const startup = await new Promise<{ serverUrl: string; serverPassword: string }>((resolve, reject) => {
      let combinedOutput = ""
      let settled = false
      let detectedUrl: string | null = null
      let detectedPassword: string | null = null

      const cleanupStartupListeners = (): void => {
        proc.stdout?.off("data", inspectChunk)
        proc.stderr?.off("data", inspectChunk)
        proc.off("error", onStartupError)
        proc.off("exit", onStartupExit)
        // Keep draining pipes after startup so child output cannot block on a full OS pipe buffer.
        proc.stdout?.resume()
        proc.stderr?.resume()
      }

      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settled = true
        cleanupStartupListeners()
        terminateChildProcess(proc, true)
        reject(new Error(`Timeout waiting for OpenCode server to start after ${OPENCODE_STARTUP_TIMEOUT_MS}ms`))
      }, OPENCODE_STARTUP_TIMEOUT_MS)

      const maybeResolve = (): void => {
        if (settled || !detectedUrl || !detectedPassword) {
          return
        }
        settled = true
        clearTimeout(timer)
        cleanupStartupListeners()
        resolve({ serverUrl: detectedUrl, serverPassword: detectedPassword })
      }

      const inspectChunk = (chunk: Buffer): void => {
        if (settled) {
          return
        }
        combinedOutput += chunk.toString("utf8")
        if (combinedOutput.length > MAX_STARTUP_OUTPUT_CHARS) {
          combinedOutput = combinedOutput.slice(-MAX_STARTUP_OUTPUT_CHARS)
        }
        const lines = combinedOutput.split(/\r?\n/)
        for (const line of lines) {
          if (!detectedUrl) {
            const urlMatch = /(?:opencode\s+)?server listening on\s+(https?:\/\/[^\s]+)/i.exec(line)
            if (urlMatch?.[1]) {
              detectedUrl = urlMatch[1]
            }
          }
          if (!detectedPassword) {
            const passwordMatch = /server password\s+([^\s]+)/i.exec(line)
            if (passwordMatch?.[1]) {
              detectedPassword = passwordMatch[1]
            }
          }
        }
        maybeResolve()
      }

      const onStartupError = (err: Error): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        cleanupStartupListeners()
        reject(err)
      }

      const onStartupExit = (code: number | null): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        cleanupStartupListeners()
        reject(new Error(`OpenCode server exited with code ${code}: ${sanitizeErrorText(combinedOutput)}`))
      }

      proc.stdout?.on("data", inspectChunk)
      proc.stderr?.on("data", inspectChunk)
      proc.once("error", onStartupError)
      proc.once("exit", onStartupExit)
    })

    if (!isLoopbackHttpUrl(startup.serverUrl)) {
      terminateChildProcess(proc, true)
      throw new Error(`OpenCode server reported a non-loopback URL: ${startup.serverUrl}`)
    }

    const client = new OpencodeV2Client({
      baseUrl: startup.serverUrl,
      password: startup.serverPassword,
      mcpEndpoint: params.mcpEndpoint,
      mcpTimeoutMs: MCP_TOOL_TIMEOUT_MS,
    })

    let closingIntentionally = false
    const handle: OpencodeRuntimeHandle = {
      client,
      serverUrl: startup.serverUrl,
      runtimeVersion: version,
      close: async () => {
        closingIntentionally = true
        if (proc.exitCode !== null || proc.killed) {
          return
        }
        await new Promise<void>(resolve => {
          const killTimer = setTimeout(() => {
            if (proc.exitCode === null) {
              terminateChildProcess(proc, true)
            }
            resolve()
          }, 3000)
          proc.once("exit", () => {
            clearTimeout(killTimer)
            resolve()
          })
          terminateChildProcess(proc, process.platform === "win32")
        })
      },
    }

    // Detect unexpected post-startup crashes so active turns never wedge in streaming state.
    proc.once("exit", (code, exitSignal) => {
      if (closingIntentionally || this.disposed || this.runtime !== handle) {
        return
      }
      if (this.eventStreamAbort) {
        this.eventStreamAbort.abort()
        this.eventStreamAbort = null
      }
      const exitDetail = exitSignal ? `signal ${exitSignal}` : `code ${code ?? "unknown"}`
      const crashReason = `OpenCode server exited unexpectedly (${exitDetail}).`
      this.runtime = null
      this.state = "error"
      this.statusReason = crashReason
      this.messageRoles.clear()
      this.finalizeAllActiveTurns("error", crashReason)
    })

    return handle
  }

  private async refreshModelsSafe(): Promise<void> {
    if (!this.runtime) {
      return
    }
    try {
      const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null
      const agentSettings = this.settingsService
        ? await this.settingsService
            .getSettings()
            .then(res => res.settings.agent)
            .catch(() => null)
        : null
      const allowRemoteFetch = agentSettings?.enrichModelsFromCatalog === true
      const [result, catalog] = await Promise.all([
        this.runtime.client.config.providers(workspacePath ? { query: { directory: workspacePath } } : undefined),
        this.modelCatalogService.getCatalog({ allowRemoteFetch }).catch(() => null),
      ])
      const providers = result.data?.providers ?? []
      const providerDefaults = result.data?.default ?? {}

      const options: AgentModelOption[] = []
      const providerSummaries: AgentProviderSummary[] = []
      for (const provider of providers) {
        const providerModels = Object.values(provider.models ?? {})
        let freeModelCount = 0
        for (const model of providerModels) {
          const isFree = isFreeModel(model.id, model.cost)
          if (isFree) {
            freeModelCount += 1
          }

          const rawModel = model as Provider["models"][string] & {
            family?: unknown
            release_date?: unknown
            capabilities?: Provider["models"][string]["capabilities"] & { tools?: boolean }
          }
          const metaOptions = (rawModel.options ?? {}) as Record<string, unknown>
          const catalogMeta = catalog?.lookup(provider.id, model.id) ?? null

          const runtimeReleaseDate =
            typeof rawModel.release_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawModel.release_date.trim())
              ? rawModel.release_date.trim()
              : null
          const releaseDate = runtimeReleaseDate ?? catalogMeta?.releaseDate ?? null

          const runtimeRawFamily =
            typeof rawModel.family === "string" && rawModel.family.trim().length > 0 ? rawModel.family.trim() : null
          const rawFamily = runtimeRawFamily ?? catalogMeta?.rawFamily ?? null
          const displayName = model.name || model.id
          const family = inferModelFamilyGroup({
            modelID: model.id,
            name: displayName,
            rawFamily,
            providerID: provider.id,
          })

          // Preserve explicit runtime status, otherwise let models.dev lifecycle status refine defaulted "active".
          const hasExplicitStatus = metaOptions.loreloomHasStatus !== false
          const runtimeStatus =
            rawModel.status === "alpha" ||
            rawModel.status === "beta" ||
            rawModel.status === "deprecated" ||
            rawModel.status === "active"
              ? (rawModel.status as AgentModelStatus)
              : undefined
          const status: AgentModelStatus =
            hasExplicitStatus && runtimeStatus && runtimeStatus !== "active"
              ? runtimeStatus
              : (catalogMeta?.status ?? runtimeStatus ?? "active")

          const hasExplicitReasoning = metaOptions.loreloomHasReasoning !== false
          const runtimeReasoning =
            hasExplicitReasoning && typeof rawModel.capabilities?.reasoning === "boolean"
              ? rawModel.capabilities.reasoning
              : undefined
          const reasoning = runtimeReasoning ?? catalogMeta?.reasoning ?? false

          const hasExplicitTools = metaOptions.loreloomHasTools !== false
          const rawTools = rawModel.capabilities?.toolcall ?? rawModel.capabilities?.tools
          const runtimeTools = hasExplicitTools && typeof rawTools === "boolean" ? rawTools : undefined
          const supportsTools = runtimeTools ?? catalogMeta?.supportsTools ?? true

          const hasExplicitContextLimit = metaOptions.loreloomHasContextLimit !== false
          const runtimeContextLimit =
            hasExplicitContextLimit && typeof rawModel.limit?.context === "number" && rawModel.limit.context > 0
              ? rawModel.limit.context
              : null
          const contextLimit = runtimeContextLimit ?? catalogMeta?.contextLimit ?? null

          const hasExplicitCost = metaOptions.loreloomHasCost !== false
          const runtimeInputCost =
            hasExplicitCost && typeof rawModel.cost?.input === "number" && Number.isFinite(rawModel.cost.input)
              ? rawModel.cost.input
              : null
          const runtimeOutputCost =
            hasExplicitCost && typeof rawModel.cost?.output === "number" && Number.isFinite(rawModel.cost.output)
              ? rawModel.cost.output
              : null
          const inputCost = runtimeInputCost ?? catalogMeta?.inputCost ?? null
          const outputCost = runtimeOutputCost ?? catalogMeta?.outputCost ?? null

          options.push({
            providerID: provider.id,
            modelID: model.id,
            providerName: provider.name || provider.id,
            name: displayName,
            free: isFree,
            releaseDate,
            family,
            rawFamily,
            status,
            reasoning,
            supportsTools,
            contextLimit,
            inputCost,
            outputCost,
          })
        }
        providerSummaries.push({
          id: provider.id,
          name: provider.name || provider.id,
          modelCount: providerModels.length,
          freeModelCount,
        })
      }

      providerSummaries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
      this.providers = providerSummaries

      options.sort(compareModelsNewestFirst)

      this.providerDefaults = { ...providerDefaults }
      this.models = options
      this.applyRecommendedDefault(agentSettings?.disabledProviders ?? [])
    } catch (error) {
      console.warn("Unable to list OpenCode models:", error)
    }
  }

  private async readDisabledProviders(): Promise<string[]> {
    if (!this.settingsService) {
      return []
    }
    return this.settingsService
      .getSettings()
      .then(res => res.settings.agent.disabledProviders)
      .catch(() => [])
  }

  private applyRecommendedDefault(disabledProviders: readonly string[]): void {
    const recommended = selectDefaultModel(this.models, this.providerDefaults, disabledProviders)
    this.defaultModel = recommended
    this.models = this.models.map(item => ({
      ...item,
      recommended: Boolean(
        recommended && item.providerID === recommended.providerID && item.modelID === recommended.modelID
      ),
    }))
  }

  private async createAndPersistSession(posixPath: string, workspacePath: string | null): Promise<string> {
    if (!this.runtime) {
      throw new WorkspaceError("OpenCode runtime is unavailable.", 503)
    }

    const created = await this.runtime.client.session.create({
      body: { title: `Loreloom: ${posixPath}` },
      ...(workspacePath ? { query: { directory: workspacePath } } : {}),
    })
    const sessionId = created.data?.id
    if (!sessionId) {
      throw new WorkspaceError(
        `Failed to create OpenCode session: ${created.error ? getErrorMessage(created.error) : "empty response"}`,
        502
      )
    }

    await this.articleStore.setOpencodeSessionId(posixPath, sessionId)
    return sessionId
  }

  private async hydrateThreadFromSession(
    posixPath: string,
    sessionId: string,
    thread: ArticleThreadState
  ): Promise<void> {
    if (!this.runtime) {
      return
    }
    thread.hydratedFromSessionId = sessionId

    try {
      const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null
      const result = await this.runtime.client.session.messages({
        path: { id: sessionId },
        ...(workspacePath ? { query: { directory: workspacePath } } : {}),
      })
      if (!result.data) {
        return
      }

      const hydrated: ChatMessage[] = []
      for (const entry of result.data) {
        const info = entry.info
        const textParts = entry.parts
          .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text" && !part.synthetic)
          .map(part => part.text)
          .filter(text => text.length > 0)
          .join("\n\n")

        const toolParts = entry.parts
          .filter((part): part is ToolPart => part.type === "tool")
          .map(mapToolPartToActivity)

        const createdAt = new Date(info.time.created).toISOString()
        if (info.role === "user") {
          const parsedUser = extractUserPromptAndAction(textParts)
          hydrated.push({
            id: info.id,
            role: "user",
            text: parsedUser.text,
            createdAt,
            completedAt: createdAt,
            status: "completed",
            model: info.model,
            ...(parsedUser.action ? { action: parsedUser.action } : {}),
            tools: [],
          })
        } else {
          const completedAt = info.time.completed ? new Date(info.time.completed).toISOString() : undefined
          const errorMessage = info.error ? getErrorMessage(info.error) : undefined
          hydrated.push({
            id: info.id,
            role: "assistant",
            text: textParts,
            createdAt,
            completedAt,
            status: errorMessage ? "error" : "completed",
            ...(errorMessage ? { error: errorMessage } : {}),
            model: { providerID: info.providerID, modelID: info.modelID },
            tools: toolParts,
          })
        }
      }

      // Only populate if no newer messages were appended while awaiting hydration.
      if (thread.messages.length === 0 && hydrated.length > 0) {
        thread.messages = hydrated
      }
    } catch (error) {
      console.warn(`Unable to hydrate OpenCode session ${sessionId} for ${posixPath}:`, error)
    }
  }

  private async dispatchTurnPrompt(
    turn: ActiveTurnState,
    params: {
      workspacePath: string | null
      system: string
      prompt: string
      model?: AgentModelRef
    }
  ): Promise<void> {
    if (!this.runtime) {
      this.finalizeTurn(turn, "error", "OpenCode runtime disconnected before turn started.")
      return
    }

    const sendWithSession = async (sessionId: string): Promise<{ syncParts?: Part[]; syncError?: string }> => {
      if (!this.runtime) {
        throw new Error("OpenCode runtime is unavailable.")
      }
      const options = {
        path: { id: sessionId },
        ...(params.workspacePath ? { query: { directory: params.workspacePath } } : {}),
        body: {
          ...(params.model ? { model: params.model } : {}),
          system: params.system,
          parts: [{ type: "text" as const, text: params.prompt }],
        },
      }

      if (this.runtime.client.session.promptAsync) {
        const res = await this.runtime.client.session.promptAsync(options)
        if (res && "error" in res && res.error) {
          throw new Error(getErrorMessage(res.error))
        }
        return {}
      }

      if (this.runtime.client.session.prompt) {
        const res = await this.runtime.client.session.prompt(options)
        if (res.error) {
          throw new Error(getErrorMessage(res.error))
        }
        return {
          syncParts: res.data?.parts,
          syncError:
            res.data?.info.role === "assistant" && res.data.info.error
              ? getErrorMessage(res.data.info.error)
              : undefined,
        }
      }

      throw new Error("OpenCode client does not support prompt or promptAsync.")
    }

    try {
      let outcome: { syncParts?: Part[]; syncError?: string } = {}
      try {
        outcome = await sendWithSession(turn.sessionId)
      } catch (firstError) {
        // Recover cleanly when a previously persisted OpenCode session no longer exists on the server.
        if (isNotFoundError(firstError) && !turn.cancelled) {
          const freshSessionId = await this.createAndPersistSession(turn.articlePath, params.workspacePath)
          this.sessionToArticlePath.delete(turn.sessionId)
          turn.sessionId = freshSessionId
          this.sessionToArticlePath.set(freshSessionId, turn.articlePath)
          const thread = this.threads.get(turn.articlePath)
          if (thread) {
            thread.sessionId = freshSessionId
            thread.hydratedFromSessionId = freshSessionId
          }
          outcome = await sendWithSession(freshSessionId)
        } else {
          throw firstError
        }
      }

      if (turn.cancelled) {
        return
      }

      // If synchronous `prompt()` returned parts directly (e.g., stub client without SSE idle), apply & finalize.
      if (outcome.syncParts) {
        this.applySyncPartsToTurn(turn, outcome.syncParts)
        if (outcome.syncError) {
          this.finalizeTurn(turn, "error", outcome.syncError)
        } else if (this.activeTurns.get(turn.articlePath) === turn) {
          this.finalizeTurn(turn, "completed")
        }
      }
    } catch (error) {
      if (!turn.cancelled && this.activeTurns.get(turn.articlePath) === turn) {
        this.finalizeTurn(turn, "error", getErrorMessage(error))
      }
    }
  }

  private applySyncPartsToTurn(turn: ActiveTurnState, parts: readonly Part[]): void {
    const message = this.findAssistantMessage(turn)
    if (!message) {
      return
    }
    const now = new Date().toISOString()

    for (const part of parts) {
      if (part.type === "text" && !part.synthetic && !part.ignored) {
        const previousCombined = message.text
        turn.textParts.set(part.id, part.text)
        const nextCombined = this.joinTurnTextParts(turn)
        if (nextCombined !== previousCombined) {
          const delta = nextCombined.startsWith(previousCombined)
            ? nextCombined.slice(previousCombined.length)
            : nextCombined
          message.text = nextCombined
          this.sseHub.broadcast("agent:delta", {
            path: turn.articlePath,
            sessionId: turn.sessionId,
            messageId: turn.assistantMessageId,
            delta,
            text: message.text,
            timestamp: now,
          })
        }
      } else if (part.type === "tool") {
        const activity = mapToolPartToActivity(part)
        this.upsertToolActivity(message, activity)
        this.sseHub.broadcast("agent:tool", {
          path: turn.articlePath,
          sessionId: turn.sessionId,
          messageId: turn.assistantMessageId,
          tool: activity,
          timestamp: now,
        })
      }
    }
  }

  private startEventSubscription(client: OpencodeClientLike): void {
    if (this.eventStreamAbort) {
      this.eventStreamAbort.abort()
    }
    const abortController = new AbortController()
    this.eventStreamAbort = abortController

    void this.consumeEventStream(client, abortController.signal)
  }

  private async consumeEventStream(client: OpencodeClientLike, signal: AbortSignal): Promise<void> {
    let consecutiveDrops = 0

    while (!signal.aborted && !this.disposed && this.runtime?.client === client) {
      let streamError: unknown = null
      try {
        const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null
        const subscription = client.global?.event
          ? await client.global.event({ signal })
          : await client.event.subscribe({
              ...(workspacePath ? { query: { directory: workspacePath } } : {}),
              signal,
            })

        for await (const rawEvent of subscription.stream) {
          if (signal.aborted || this.disposed) {
            return
          }
          consecutiveDrops = 0
          const event: Event =
            typeof rawEvent === "object" && rawEvent !== null && "payload" in rawEvent
              ? (rawEvent as { payload: Event }).payload
              : (rawEvent as Event)
          this.handleOpencodeEvent(event)
        }
      } catch (error) {
        streamError = error
      }

      if (signal.aborted || this.disposed || this.runtime?.client !== client) {
        return
      }

      const dropReason = streamError
        ? `OpenCode event stream disconnected: ${getErrorMessage(streamError)}`
        : "OpenCode event stream closed unexpectedly."
      console.warn(dropReason)

      // Finalize any active turns immediately so an unexpected SSE drop never wedges the UI.
      this.finalizeAllActiveTurns("error", dropReason)

      const delayIndex = consecutiveDrops
      consecutiveDrops += 1
      if (consecutiveDrops > this.eventStreamReconnectDelaysMs.length) {
        this.state = "error"
        this.statusReason = `${dropReason} Exhausted event stream reconnect attempts.`
        return
      }

      const backoffMs =
        this.eventStreamReconnectDelaysMs[Math.min(delayIndex, this.eventStreamReconnectDelaysMs.length - 1)] ?? 500
      await waitWithAbort(backoffMs, signal)
    }
  }

  private recordMessageRole(messageId: string, role: "user" | "assistant", sessionId: string): void {
    if (this.messageRoles.size >= MAX_TRACKED_MESSAGE_ROLES && !this.messageRoles.has(messageId)) {
      const oldestKey = this.messageRoles.keys().next().value
      if (oldestKey !== undefined) {
        this.messageRoles.delete(oldestKey)
      }
    }
    this.messageRoles.set(messageId, { role, sessionId })
  }

  private clearMessageRolesForSession(sessionId: string): void {
    for (const [messageId, entry] of this.messageRoles.entries()) {
      if (entry.sessionId === sessionId) {
        this.messageRoles.delete(messageId)
      }
    }
  }

  private handleOpencodeEvent(event: Event): void {
    if (!event || typeof event !== "object" || !("type" in event)) {
      return
    }

    if (event.type === "message.updated") {
      const info = event.properties.info
      this.recordMessageRole(info.id, info.role, info.sessionID)
      const turn = this.findActiveTurnBySession(info.sessionID)
      if (!turn || info.role !== "assistant") {
        return
      }
      turn.opencodeAssistantMessageId = info.id
      if (info.error) {
        this.finalizeTurn(turn, "error", getErrorMessage(info.error))
      } else {
        this.armTurnWatchdog(turn)
      }
      return
    }

    if (event.type === "message.part.updated") {
      const { part, delta } = event.properties
      const turn = this.findActiveTurnBySession(part.sessionID)
      if (!turn || turn.cancelled) {
        return
      }

      const knownRole = this.messageRoles.get(part.messageID)?.role
      if (knownRole === "user") {
        return
      }

      const message = this.findAssistantMessage(turn)
      if (!message) {
        return
      }

      const now = new Date().toISOString()

      if (part.type === "text") {
        if (part.synthetic || part.ignored) {
          return
        }
        // Ignore the echoed user prompt if `message.updated` hasn't arrived yet.
        if (knownRole === undefined && part.text.includes(USER_MESSAGE_MARKER)) {
          this.recordMessageRole(part.messageID, "user", part.sessionID)
          return
        }

        this.armTurnWatchdog(turn)
        turn.opencodeAssistantMessageId = part.messageID
        const previousPartText = turn.textParts.get(part.id) ?? ""
        const nextPartText =
          part.text.length > 0
            ? part.text
            : typeof delta === "string" && delta.length > 0
              ? `${previousPartText}${delta}`
              : previousPartText

        if (nextPartText === previousPartText) {
          return
        }

        const previousCombined = message.text
        turn.textParts.set(part.id, nextPartText)
        const nextCombined = this.joinTurnTextParts(turn)
        const computedDelta =
          typeof delta === "string" && delta.length > 0
            ? delta
            : nextCombined.startsWith(previousCombined)
              ? nextCombined.slice(previousCombined.length)
              : nextCombined

        message.text = nextCombined
        this.sseHub.broadcast("agent:delta", {
          path: turn.articlePath,
          sessionId: turn.sessionId,
          messageId: turn.assistantMessageId,
          delta: computedDelta,
          text: message.text,
          timestamp: now,
        })
        return
      }

      if (part.type === "tool") {
        this.armTurnWatchdog(turn)
        turn.opencodeAssistantMessageId = part.messageID
        const activity = mapToolPartToActivity(part)
        this.upsertToolActivity(message, activity)
        this.sseHub.broadcast("agent:tool", {
          path: turn.articlePath,
          sessionId: turn.sessionId,
          messageId: turn.assistantMessageId,
          tool: activity,
          timestamp: now,
        })
      }
      return
    }

    if (event.type === "session.idle") {
      const turn = this.findActiveTurnBySession(event.properties.sessionID)
      if (turn) {
        this.finalizeTurn(turn, turn.cancelled ? "cancelled" : "completed")
      }
      return
    }

    if (event.type === "session.status") {
      const turn = this.findActiveTurnBySession(event.properties.sessionID)
      if (turn) {
        if (event.properties.status.type === "idle") {
          this.finalizeTurn(turn, turn.cancelled ? "cancelled" : "completed")
        } else {
          this.armTurnWatchdog(turn)
        }
      }
      return
    }

    if (event.type === "session.error") {
      const sessionId = event.properties.sessionID
      if (!sessionId) {
        return
      }
      const turn = this.findActiveTurnBySession(sessionId)
      if (turn) {
        const errMsg = event.properties.error ? getErrorMessage(event.properties.error) : "Agent session error"
        this.finalizeTurn(turn, turn.cancelled ? "cancelled" : "error", errMsg)
      }
    }
  }

  private findActiveTurnBySession(sessionId: string): ActiveTurnState | null {
    const articlePath = this.sessionToArticlePath.get(sessionId)
    if (articlePath) {
      const turn = this.activeTurns.get(articlePath)
      if (turn && turn.sessionId === sessionId) {
        return turn
      }
    }
    for (const turn of this.activeTurns.values()) {
      if (turn.sessionId === sessionId) {
        return turn
      }
    }
    return null
  }

  private findAssistantMessage(turn: ActiveTurnState): ChatMessage | null {
    const thread = this.threads.get(turn.articlePath)
    if (!thread) {
      return null
    }
    return thread.messages.find(msg => msg.id === turn.assistantMessageId) ?? null
  }

  private upsertToolActivity(message: ChatMessage, activity: ChatToolActivity): void {
    const index = message.tools.findIndex(item => item.callId === activity.callId)
    if (index === -1) {
      message.tools.push(activity)
    } else {
      message.tools[index] = activity
    }
  }

  private armTurnWatchdog(turn: ActiveTurnState): void {
    this.clearTurnWatchdog(turn)
    if (!Number.isFinite(this.turnInactivityTimeoutMs) || this.turnInactivityTimeoutMs <= 0) {
      return
    }
    const timeoutMs = this.turnInactivityTimeoutMs
    const timeoutLabel = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`
    turn.inactivityTimer = setTimeout(() => {
      turn.inactivityTimer = null
      if (this.activeTurns.get(turn.articlePath) !== turn || turn.cancelled) {
        return
      }
      const workspacePath = this.workspaceService.getCurrentWorkspace()?.path ?? null
      if (this.runtime) {
        void this.runtime.client.session
          .abort({
            path: { id: turn.sessionId },
            ...(workspacePath ? { query: { directory: workspacePath } } : {}),
          })
          .catch(() => undefined)
      }
      this.finalizeTurn(turn, "error", `Agent turn timed out after ${timeoutLabel} of inactivity.`)
    }, timeoutMs)
    turn.inactivityTimer.unref?.()
  }

  private clearTurnWatchdog(turn: ActiveTurnState): void {
    if (turn.inactivityTimer !== null) {
      clearTimeout(turn.inactivityTimer)
      turn.inactivityTimer = null
    }
  }

  private finalizeAllActiveTurns(finalStatus: "completed" | "cancelled" | "error", error?: string): void {
    const turns = [...this.activeTurns.values()]
    for (const turn of turns) {
      this.finalizeTurn(turn, finalStatus, error)
    }
  }

  private finalizeTurn(turn: ActiveTurnState, finalStatus: "completed" | "cancelled" | "error", error?: string): void {
    this.clearTurnWatchdog(turn)
    if (this.activeTurns.get(turn.articlePath) !== turn) {
      return
    }
    this.activeTurns.delete(turn.articlePath)

    const now = new Date().toISOString()
    const message = this.findAssistantMessage(turn)
    if (message) {
      message.status = finalStatus
      message.completedAt = now
      if (error) {
        message.error = error
      }
      this.sseHub.broadcast("agent:message", {
        path: turn.articlePath,
        sessionId: turn.sessionId,
        message: { ...message, tools: message.tools.map(tool => ({ ...tool })) },
        timestamp: now,
      })
    }

    this.sseHub.broadcast("agent:status", {
      path: turn.articlePath,
      sessionId: turn.sessionId,
      isBusy: false,
      messageId: turn.assistantMessageId,
      status: finalStatus === "completed" ? "idle" : finalStatus,
      ...(error ? { error } : {}),
      timestamp: now,
    })
  }

  private joinTurnTextParts(turn: ActiveTurnState): string {
    return [...turn.textParts.values()].filter(chunk => chunk.length > 0).join("\n\n")
  }
}
