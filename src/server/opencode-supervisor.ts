import { spawn } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { AgentStatusResponse } from "../shared/api-contracts.js"
import type {
  AgentMcpStatus,
  AgentModelOption,
  AgentModelRef,
  AgentProviderSummary,
  AgentSettings,
} from "../shared/domain-types.js"
import type {
  AgentRuntime,
  AgentRuntimeEvent,
  AgentRuntimeFactory,
  AgentRuntimeStartParams,
  McpEndpointInfo,
  RuntimeExitDetail,
} from "./agent-runtime.js"
import {
  AgentRuntimeUnavailableError,
  formatAgentErrorMessage,
  isLoopbackHttpUrl,
  runRuntimeEventStream,
  sanitizeErrorText,
} from "./agent-runtime.js"
import { applyRecommendedModelFlag, buildModelOptions } from "./model-catalog-service.js"
import type { ModelCatalogService } from "./model-catalog-service.js"
import { OpencodeV2Adapter } from "./opencode-v2-adapter.js"

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_VERSION_TIMEOUT_MS = 3_000
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000
const DEFAULT_MAX_CAPTURED_OUTPUT_CHARS = 16_384
const DEFAULT_MCP_TIMEOUT_MS = 15_000

/** Actionable setup guidance surfaced when OpenCode v2 is missing, incompatible, or failed to start. */
export const OPENCODE_SETUP_INSTRUCTIONS =
  "Install or upgrade OpenCode v2 (`curl -fsSL https://opencode.ai/install | bash`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL."

/** Outcome of resolving the OpenCode URL or local binary launch target from settings and environment. */
export type ResolvedLaunchTarget =
  | { ok: true; binaryPath: string | null; opencodeUrl: string | null }
  | { ok: false; state: "unavailable" | "error"; reason: string; binaryPath: string | null }

/** Minimal process spawn signature allowing unit tests to inject fake child processes. */
export type SpawnProcessFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** Injectable platform and home directory overrides for deterministic binary lookup tests. */
export interface ResolveOpencodeBinaryOptions {
  platform?: NodeJS.Platform
  homeDir?: string
}

/** Constructor options for `OpencodeSupervisor`. */
export interface OpencodeSupervisorOptions {
  spawnProcess?: SpawnProcessFn
  platform?: NodeJS.Platform
  binaryResolver?: () => Promise<string | null>
  allocatePort?: () => Promise<number>
  startupTimeoutMs?: number
  versionTimeoutMs?: number
  shutdownGraceMs?: number
  maxCapturedOutputChars?: number
  mcpTimeoutMs?: number
  requestTimeoutMs?: number
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
}

/** Checks whether `candidatePath` exists as a regular file and is executable on the target platform. */
export async function isExecutableFile(
  candidatePath: string,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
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

/** Returns true when a version probe output indicates OpenCode v2.x. */
export function isOpencodeV2Version(version: string | null): boolean {
  return Boolean(version && /(?:^|\s)v?2\./i.test(version))
}

/** Allocates an ephemeral free TCP port strictly on `127.0.0.1`. */
export async function allocateFreeLoopbackPort(): Promise<number> {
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

function appendBoundedOutput(current: string, chunk: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ""
  }
  const combined = `${current}${chunk}`
  if (combined.length <= maxChars) {
    return combined
  }
  return combined.slice(-maxChars)
}

/**
 * Owns OpenCode v2 binary discovery, version probing, child-process supervision, bounded
 * stdio capture, startup/shutdown escalation (POSIX `SIGTERM -> SIGKILL`, Windows `taskkill /T /F`),
 * external loopback server connection, and post-startup crash notification.
 */
export class OpencodeSupervisor {
  private readonly spawnProcess: SpawnProcessFn
  private readonly platform: NodeJS.Platform
  private readonly binaryResolver: () => Promise<string | null>
  private readonly allocatePort: () => Promise<number>
  private readonly startupTimeoutMs: number
  private readonly versionTimeoutMs: number
  private readonly shutdownGraceMs: number
  private readonly maxCapturedOutputChars: number
  private readonly mcpTimeoutMs: number
  private readonly requestTimeoutMs: number | undefined
  private readonly fetchImpl: typeof fetch | undefined
  private readonly env: NodeJS.ProcessEnv

  constructor(options: OpencodeSupervisorOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? spawn
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.binaryResolver = options.binaryResolver ?? (() => resolveOpencodeBinary(this.env, { platform: this.platform }))
    this.allocatePort = options.allocatePort ?? allocateFreeLoopbackPort
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.versionTimeoutMs = options.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
    this.maxCapturedOutputChars = options.maxCapturedOutputChars ?? DEFAULT_MAX_CAPTURED_OUTPUT_CHARS
    this.mcpTimeoutMs = options.mcpTimeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
    this.requestTimeoutMs = options.requestTimeoutMs
    this.fetchImpl = options.fetchImpl
  }

  /** Resolves an installed `opencode` binary via the configured resolver. */
  async resolveBinary(): Promise<string | null> {
    return this.binaryResolver()
  }

  /** Verifies that an explicit binary override exists and is executable on this platform. */
  async isExecutable(candidatePath: string): Promise<boolean> {
    return isExecutableFile(candidatePath, this.platform)
  }

  /**
   * Resolves and validates the launch target (either an external loopback URL or a local OpenCode binary)
   * from settings overrides, explicit URL config, and binary discovery.
   */
  async resolveLaunchTarget(input: {
    urlOverride?: string | null
    binaryOverride?: string | null
    explicitOpencodeUrl?: string | null
    validateBinaryOverride?: boolean
  }): Promise<ResolvedLaunchTarget> {
    const opencodeUrl = input.urlOverride?.trim() || input.explicitOpencodeUrl || null
    if (opencodeUrl) {
      if (!isLoopbackHttpUrl(opencodeUrl)) {
        return {
          ok: false,
          state: "error",
          binaryPath: null,
          reason: `Refusing to connect to non-loopback OpenCode URL "${opencodeUrl}". Only localhost, 127.0.0.1, and ::1 are allowed so Loreloom's MCP Bearer token is never transmitted over the network.`,
        }
      }
      return { ok: true, binaryPath: null, opencodeUrl }
    }

    const trimmedBinaryOverride = input.binaryOverride?.trim() || null
    if (trimmedBinaryOverride) {
      if (input.validateBinaryOverride !== false && !(await this.isExecutable(trimmedBinaryOverride))) {
        return {
          ok: false,
          state: "error",
          binaryPath: trimmedBinaryOverride,
          reason: `Configured OpenCode binary override was not found or is not executable: ${trimmedBinaryOverride}`,
        }
      }
      return { ok: true, binaryPath: trimmedBinaryOverride, opencodeUrl: null }
    }

    const discoveredBin = await this.resolveBinary()
    if (!discoveredBin) {
      return {
        ok: false,
        state: "unavailable",
        binaryPath: null,
        reason: "OpenCode CLI (`opencode`) was not found in PATH or ~/.opencode/bin.",
      }
    }
    return { ok: true, binaryPath: discoveredBin, opencodeUrl: null }
  }

  /**
   * Executes `<binary> --version` with bounded stdout/stderr capture and clean timeout termination.
   * Returns `null` when the binary cannot be executed, times out, or emits no output.
   */
  async readBinaryVersion(candidatePath: string): Promise<string | null> {
    return new Promise(resolve => {
      let output = ""
      let settled = false

      const finish = (value: string | null): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(value)
      }

      let proc: ChildProcess | null = null
      try {
        proc = this.spawnProcess(candidatePath, ["--version"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: this.needsWindowsShell(candidatePath),
        })
      } catch {
        // Windows `spawn` can throw synchronously (e.g. EFTYPE/EINVAL) for non-executable files.
        settled = true
        resolve(null)
        return
      }
      const activeProc = proc

      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settled = true
        void this.terminateProcess(activeProc).finally(() => resolve(null))
      }, this.versionTimeoutMs)
      timer.unref?.()

      const onData = (chunk: Buffer | string): void => {
        if (settled) {
          return
        }
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
        output = appendBoundedOutput(output, text, this.maxCapturedOutputChars)
      }

      activeProc.stdout?.on("data", onData)
      activeProc.stderr?.on("data", onData)
      activeProc.once("error", () => finish(null))
      activeProc.once("close", () => {
        const trimmed = output.trim()
        finish(trimmed.length > 0 ? trimmed : null)
      })
    })
  }

  /**
   * Connects to an external loopback OpenCode v2 server or spawns and supervises a local
   * `opencode serve` child process, returning a ready `AgentRuntime` adapter.
   */
  async startRuntime(params: AgentRuntimeStartParams): Promise<AgentRuntime> {
    if (params.opencodeUrl) {
      return this.connectExternalRuntime(params)
    }
    return this.spawnManagedRuntime(params)
  }

  private async connectExternalRuntime(params: AgentRuntimeStartParams): Promise<AgentRuntime> {
    const opencodeUrl = params.opencodeUrl
    if (!opencodeUrl || !isLoopbackHttpUrl(opencodeUrl)) {
      throw new Error(
        `Refusing to connect to non-loopback OpenCode URL "${opencodeUrl ?? ""}". Only localhost, 127.0.0.1, and ::1 are allowed.`
      )
    }

    const externalPassword = this.env.OPENCODE_SERVER_PASSWORD?.trim() ?? null
    const adapter = new OpencodeV2Adapter({
      baseUrl: opencodeUrl,
      password: externalPassword,
      mcpEndpoint: params.mcpEndpoint,
      mcpTimeoutMs: this.mcpTimeoutMs,
      ...(this.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.requestTimeoutMs } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    })

    // Probe OpenCode v2 compatibility before registering MCP credentials or returning ready.
    const compatibility = await adapter.verifyV2Compatibility(params.workspacePath)
    if (!compatibility.ok) {
      throw new AgentRuntimeUnavailableError(compatibility.reason)
    }
    return adapter
  }

  private async spawnManagedRuntime(params: AgentRuntimeStartParams): Promise<AgentRuntime> {
    if (!params.binaryPath) {
      throw new Error("OpenCode binary path was not resolved.")
    }

    const version = await this.readBinaryVersion(params.binaryPath)
    if (!isOpencodeV2Version(version)) {
      throw new AgentRuntimeUnavailableError(
        `OpenCode v2 is required (found ${version ?? "unknown version"} at ${params.binaryPath}). Upgrade OpenCode to v2.x so Loreloom can enforce session-scoped permissions and MCP proposals.`
      )
    }

    const freePort = await this.allocatePort()
    const pathDelimiter = this.platform === "win32" ? ";" : ":"
    const binDir = path.dirname(params.binaryPath)
    const rawPath = this.env.PATH ?? ""
    const currentPathEntries = rawPath.split(pathDelimiter).filter(Boolean)
    const augmentedPath = currentPathEntries.includes(binDir)
      ? rawPath || binDir
      : [binDir, ...currentPathEntries].join(pathDelimiter)

    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      PATH: augmentedPath,
    }
    // Let private `opencode serve` v2 generate a fresh ephemeral server password; MCP registers via HTTP API.
    delete childEnv.OPENCODE_SERVER_PASSWORD
    delete childEnv.OPENCODE_CONFIG_CONTENT

    const proc = this.spawnProcess(params.binaryPath, ["serve", "--hostname=127.0.0.1", `--port=${freePort}`], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: this.needsWindowsShell(params.binaryPath),
    })

    const startup = await this.awaitStartupReady(proc)

    if (!isLoopbackHttpUrl(startup.serverUrl)) {
      await this.terminateProcess(proc)
      throw new Error(`OpenCode server reported a non-loopback URL: ${startup.serverUrl}`)
    }

    let closingIntentionally = false

    // Detect unexpected post-startup crashes so active turns never wedge in streaming state.
    proc.once("exit", (code, exitSignal) => {
      if (closingIntentionally) {
        return
      }
      const exitDetail = exitSignal ? `signal ${exitSignal}` : `code ${code ?? "unknown"}`
      params.onRuntimeExited?.({
        code,
        signal: exitSignal,
        reason: `OpenCode server exited unexpectedly (${exitDetail}).`,
      })
    })

    return new OpencodeV2Adapter({
      baseUrl: startup.serverUrl,
      runtimeVersion: version,
      password: startup.serverPassword,
      mcpEndpoint: params.mcpEndpoint,
      mcpTimeoutMs: this.mcpTimeoutMs,
      ...(this.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.requestTimeoutMs } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      onClose: async () => {
        closingIntentionally = true
        await this.terminateProcess(proc)
      },
    })
  }

  private async awaitStartupReady(proc: ChildProcess): Promise<{ serverUrl: string; serverPassword: string }> {
    return new Promise((resolve, reject) => {
      let tailOutput = ""
      let pendingLine = ""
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
        void this.terminateProcess(proc).finally(() => {
          reject(new Error(`Timeout waiting for OpenCode server to start after ${this.startupTimeoutMs}ms`))
        })
      }, this.startupTimeoutMs)
      timer.unref?.()

      const scanLine = (line: string): void => {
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

      const maybeResolve = (): void => {
        if (settled || !detectedUrl || !detectedPassword) {
          return
        }
        settled = true
        clearTimeout(timer)
        cleanupStartupListeners()
        resolve({ serverUrl: detectedUrl, serverPassword: detectedPassword })
      }

      const inspectChunk = (chunk: Buffer | string): void => {
        if (settled) {
          return
        }
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
        tailOutput = appendBoundedOutput(tailOutput, text, this.maxCapturedOutputChars)

        const combinedLines = `${pendingLine}${text}`.split(/\r?\n/)
        const nextPending = combinedLines.pop() ?? ""
        for (const line of combinedLines) {
          scanLine(line)
        }
        if (nextPending) {
          scanLine(nextPending)
        }
        // Cap partial line remainder so a newline-free stream cannot grow unboundedly.
        pendingLine =
          nextPending.length > this.maxCapturedOutputChars
            ? nextPending.slice(-this.maxCapturedOutputChars)
            : nextPending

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
        reject(new Error(`OpenCode server exited with code ${code}: ${sanitizeErrorText(tailOutput, 500, "tail")}`))
      }

      proc.stdout?.on("data", inspectChunk)
      proc.stderr?.on("data", inspectChunk)
      proc.once("error", onStartupError)
      proc.once("exit", onStartupExit)
    })
  }

  private needsWindowsShell(binaryPath: string): boolean {
    return this.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)
  }

  /**
   * Terminates a supervised child process cleanly:
   * - On Windows: invokes `taskkill /PID <pid> /T /F` so `.cmd`/`.bat` `cmd.exe` wrappers and their grandchild trees never orphan.
   * - On POSIX: sends `SIGTERM`, waits up to `shutdownGraceMs` for `"exit"`, and escalates to `SIGKILL` if still alive.
   */
  private async terminateProcess(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null) {
      return
    }

    if (this.platform === "win32" && proc.pid) {
      await new Promise<void>(resolve => {
        let done = false
        const finish = (): void => {
          if (done) {
            return
          }
          done = true
          clearTimeout(fallbackTimer)
          proc.off("exit", finish)
          resolve()
        }

        const fallbackTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try {
              proc.kill("SIGKILL")
            } catch {
              // Ignore if process already exited.
            }
          }
          finish()
        }, this.shutdownGraceMs)
        fallbackTimer.unref?.()

        proc.once("exit", finish)

        const killer = this.spawnProcess("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        })
        killer.once("error", () => {
          try {
            proc.kill("SIGKILL")
          } catch {
            // Ignore if process already exited.
          }
          finish()
        })
        killer.once("close", finish)
      })
      return
    }

    await new Promise<void>(resolve => {
      let done = false
      const finish = (): void => {
        if (done) {
          return
        }
        done = true
        clearTimeout(escalationTimer)
        proc.off("exit", finish)
        resolve()
      }

      const escalationTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill("SIGKILL")
          } catch {
            // Ignore if process already exited.
          }
        }
        finish()
      }, this.shutdownGraceMs)
      escalationTimer.unref?.()

      proc.once("exit", finish)

      try {
        proc.kill("SIGTERM")
      } catch {
        finish()
      }
    })
  }
}

const DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000]

/** Options for `AgentRuntimeHost` coordinating runtime connection state, model catalog discovery, and SSE subscription. */
export interface AgentRuntimeHostOptions {
  supervisor: OpencodeSupervisor
  modelCatalogService: ModelCatalogService
  runtimeFactory?: AgentRuntimeFactory
  explicitOpencodeUrl: string | null
  mcpToolCount: number
  eventStreamReconnectDelaysMs?: readonly number[]
  getMcpEndpoint: () => McpEndpointInfo | null
  getWorkspacePath: () => string | null
  readAgentSettings: () => Promise<AgentSettings | null>
  onEvent: (event: AgentRuntimeEvent) => void
  onStreamDrop: (reason: string) => void
  onRuntimeExited: (detail: RuntimeExitDetail) => void
}

/**
 * Manages the active `AgentRuntime` connection lifecycle: lazy startup, reconnect, unexpected-exit
 * recovery, model catalog fusion/refresh, and resilient SSE event stream consumption.
 */
export class AgentRuntimeHost {
  private readonly supervisor: OpencodeSupervisor
  private readonly modelCatalogService: ModelCatalogService
  private readonly runtimeFactory: AgentRuntimeFactory
  private readonly usesDefaultSupervisor: boolean
  private readonly explicitOpencodeUrl: string | null
  private readonly mcpToolCount: number
  private readonly eventStreamReconnectDelaysMs: readonly number[]
  private readonly getMcpEndpoint: () => McpEndpointInfo | null
  private readonly getWorkspacePath: () => string | null
  private readonly readAgentSettings: () => Promise<AgentSettings | null>
  private readonly onEvent: (event: AgentRuntimeEvent) => void
  private readonly onStreamDrop: (reason: string) => void
  private readonly onRuntimeExited: (detail: RuntimeExitDetail) => void

  private runtime: AgentRuntime | null = null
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
  private workspaceModelsStale = false
  private disposed = false

  constructor(options: AgentRuntimeHostOptions) {
    this.supervisor = options.supervisor
    this.modelCatalogService = options.modelCatalogService
    this.usesDefaultSupervisor = options.runtimeFactory === undefined
    this.runtimeFactory = options.runtimeFactory ?? (params => this.supervisor.startRuntime(params))
    this.explicitOpencodeUrl = options.explicitOpencodeUrl
    this.mcpToolCount = options.mcpToolCount
    this.eventStreamReconnectDelaysMs =
      options.eventStreamReconnectDelaysMs && options.eventStreamReconnectDelaysMs.length > 0
        ? options.eventStreamReconnectDelaysMs
        : DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS
    this.getMcpEndpoint = options.getMcpEndpoint
    this.getWorkspacePath = options.getWorkspacePath
    this.readAgentSettings = options.readAgentSettings
    this.onEvent = options.onEvent
    this.onStreamDrop = options.onStreamDrop
    this.onRuntimeExited = options.onRuntimeExited
  }

  getRuntime(): AgentRuntime | null {
    return this.runtime
  }

  getStatusReason(): string | null {
    return this.statusReason
  }

  getModelPool(): {
    models: readonly AgentModelOption[]
    providerDefaults: Record<string, string>
    defaultModel: AgentModelRef | null
  } {
    return {
      models: this.models,
      providerDefaults: this.providerDefaults,
      defaultModel: this.defaultModel,
    }
  }

  markModelsStale(): void {
    if (this.runtime) {
      this.workspaceModelsStale = true
    }
  }

  async ensureStarted(): Promise<void> {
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

  async getStatus(activeTurnPaths: string[], options: { refreshModels?: boolean } = {}): Promise<AgentStatusResponse> {
    if (!this.runtime && !this.disposed && (this.state !== "error" || options.refreshModels === true)) {
      await this.ensureStarted()
    } else if (this.runtime && (options.refreshModels || this.workspaceModelsStale)) {
      this.workspaceModelsStale = false
      await this.refreshModelsSafe()
    } else if (this.runtime && this.models.length > 0) {
      const agentSettings = await this.readAgentSettings()
      this.applyRecommendedDefault(agentSettings?.disabledProviders ?? [])
    }

    return {
      state: this.state,
      reason: this.statusReason,
      setupInstructions: this.state === "unavailable" || this.state === "error" ? OPENCODE_SETUP_INSTRUCTIONS : null,
      binaryPath: this.binaryPath,
      serverUrl: this.runtime?.serverUrl ?? null,
      runtimeVersion: this.runtimeVersion,
      mcpStatus: this.computeMcpStatus(),
      mcpToolCount: this.mcpToolCount,
      providers: this.providers.map(item => ({ ...item })),
      models: this.models.map(item => ({ ...item })),
      defaultModel: this.defaultModel ? { ...this.defaultModel } : null,
      activeTurnPaths,
    }
  }

  async reconnect(beforeClose: () => void, getActiveTurnPaths: () => string[]): Promise<AgentStatusResponse> {
    if (this.disposed) {
      return this.getStatus(getActiveTurnPaths())
    }
    // Wait for any in-flight startup attempt before tearing down so handles never leak.
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined)
    }

    beforeClose()
    this.stopEventStream()

    const runtimeToClose = this.runtime
    this.resetRuntimeState("unavailable", null, null)
    this.workspaceModelsStale = false

    if (runtimeToClose) {
      await runtimeToClose.close().catch(error => {
        console.warn("Failed to close previous OpenCode runtime during reconnect:", error)
      })
    }

    return this.getStatus(getActiveTurnPaths(), { refreshModels: true })
  }

  async close(): Promise<void> {
    this.disposed = true
    this.stopEventStream()
    const runtimeToClose = this.runtime
    this.runtime = null
    if (runtimeToClose) {
      await runtimeToClose.close().catch(error => {
        console.warn("Failed to close OpenCode runtime cleanly:", error)
      })
    }
  }

  private computeMcpStatus(): AgentMcpStatus {
    if (this.state !== "ready" || !this.runtime) {
      return "unavailable"
    }
    if (!this.getMcpEndpoint()) {
      return "not-configured"
    }
    return this.runtime.isMcpRegistered() ? "connected" : "registered"
  }

  private async startRuntime(): Promise<void> {
    this.state = "starting"
    this.statusReason = null

    try {
      const agentSettings = await this.readAgentSettings()
      const launchTarget = await this.supervisor.resolveLaunchTarget({
        urlOverride: agentSettings?.opencodeUrlOverride,
        binaryOverride: agentSettings?.opencodeBinaryOverride,
        explicitOpencodeUrl: this.explicitOpencodeUrl,
        validateBinaryOverride: this.usesDefaultSupervisor,
      })

      if (!launchTarget.ok) {
        this.resetRuntimeState(launchTarget.state, launchTarget.reason, launchTarget.binaryPath)
        return
      }
      this.binaryPath = launchTarget.binaryPath

      let startedRuntime: AgentRuntime | null = null
      const runtime = await this.runtimeFactory({
        binaryPath: launchTarget.binaryPath,
        opencodeUrl: launchTarget.opencodeUrl,
        mcpEndpoint: this.getMcpEndpoint(),
        workspacePath: this.getWorkspacePath(),
        onRuntimeExited: detail => {
          if (startedRuntime) {
            this.handleRuntimeExited(startedRuntime, detail)
          }
        },
      })
      startedRuntime = runtime

      if (this.disposed) {
        await runtime.close()
        return
      }

      this.runtime = runtime
      this.runtimeVersion = runtime.runtimeVersion
      await this.refreshModelsSafe()
      // Guard in case the supervised child exited while refreshModelsSafe() was awaiting.
      if (this.disposed || this.runtime !== runtime) {
        return
      }
      this.state = "ready"
      this.statusReason = null
      this.startEventSubscription(runtime)
    } catch (error) {
      const state = error instanceof AgentRuntimeUnavailableError ? "unavailable" : "error"
      const reason =
        error instanceof AgentRuntimeUnavailableError
          ? formatAgentErrorMessage(error)
          : `Failed to start OpenCode runtime: ${formatAgentErrorMessage(error)}`
      this.resetRuntimeState(state, reason, this.binaryPath)
    }
  }

  private resetRuntimeState(state: "unavailable" | "error", reason: string | null, binaryPath: string | null): void {
    this.binaryPath = binaryPath
    this.runtime = null
    this.runtimeVersion = null
    this.state = state
    this.statusReason = reason
    this.providers = []
    this.models = []
    this.providerDefaults = {}
    this.defaultModel = null
  }

  private handleRuntimeExited(exitedRuntime: AgentRuntime, detail: RuntimeExitDetail): void {
    if (this.disposed || this.runtime !== exitedRuntime) {
      return
    }
    this.stopEventStream()
    this.runtime = null
    this.state = "error"
    this.statusReason = detail.reason
    this.onRuntimeExited(detail)
  }

  private async refreshModelsSafe(): Promise<void> {
    if (!this.runtime) {
      return
    }
    try {
      const workspacePath = this.getWorkspacePath() ?? undefined
      const agentSettings = await this.readAgentSettings()
      const allowRemoteFetch = agentSettings?.enrichModelsFromCatalog === true
      const [discovered, catalog] = await Promise.all([
        this.runtime.listProvidersAndModels(workspacePath),
        this.modelCatalogService.getCatalog({ allowRemoteFetch }).catch(() => null),
      ])

      const fused = buildModelOptions({ providers: discovered.providers, models: discovered.models, catalog })
      this.providers = fused.providers
      this.providerDefaults = { ...discovered.defaults }
      this.models = fused.models
      this.applyRecommendedDefault(agentSettings?.disabledProviders ?? [])
    } catch (error) {
      console.warn("Unable to list OpenCode models:", error)
    }
  }

  private applyRecommendedDefault(disabledProviders: readonly string[]): void {
    const applied = applyRecommendedModelFlag(this.models, this.providerDefaults, disabledProviders)
    this.defaultModel = applied.defaultModel
    this.models = applied.models
  }

  private stopEventStream(): void {
    if (this.eventStreamAbort) {
      this.eventStreamAbort.abort()
      this.eventStreamAbort = null
    }
  }

  private startEventSubscription(runtime: AgentRuntime): void {
    this.stopEventStream()
    const abortController = new AbortController()
    this.eventStreamAbort = abortController
    void runRuntimeEventStream({
      runtime,
      signal: abortController.signal,
      reconnectDelaysMs: this.eventStreamReconnectDelaysMs,
      shouldContinue: () => !this.disposed && this.runtime === runtime,
      onEvent: this.onEvent,
      onStreamDrop: this.onStreamDrop,
      onReconnectExhausted: reason => {
        this.state = "error"
        this.statusReason = reason
      },
    })
  }
}
