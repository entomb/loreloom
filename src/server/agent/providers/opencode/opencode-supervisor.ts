import { spawn } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type {
  AgentRuntime,
  AgentRuntimeProvider,
  AgentRuntimeStartParams,
  AgentSetupGuidance,
  AgentSetupGuidanceOptions,
  ResolvedLaunchTarget,
  ResolveLaunchTargetOptions,
} from "../../agent-runtime.js"
import { AgentRuntimeUnavailableError, isLoopbackHttpUrl, sanitizeErrorText } from "../../agent-runtime.js"
import { OpencodeV2Adapter } from "./opencode-v2-adapter.js"

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_VERSION_TIMEOUT_MS = 3_000
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000
const DEFAULT_MAX_CAPTURED_OUTPUT_CHARS = 16_384
const DEFAULT_MCP_TIMEOUT_MS = 15_000

/** Structured platform-aware setup instructions and terminal commands for OpenCode v2. */
export type OpencodeSetupGuidance = AgentSetupGuidance

/** Options used to tailor OpenCode setup instructions to the active backend OS and discovered install. */
export type OpencodeSetupGuidanceOptions = AgentSetupGuidanceOptions

/** Builds OS-appropriate OpenCode v2 install/upgrade instructions and shell commands. */
export function buildOpencodeSetupGuidance(
  platform: NodeJS.Platform = process.platform,
  options: OpencodeSetupGuidanceOptions = {}
): OpencodeSetupGuidance {
  if (platform === "win32") {
    const isLegacyUpgrade = Boolean(options.reason && /OpenCode v2 is required/i.test(options.reason))
    const binaryPath = options.binaryPath ?? ""
    if (isLegacyUpgrade && /[\\/]scoop[\\/]/i.test(binaryPath)) {
      return {
        commands: ["scoop uninstall opencode", "npm install -g @opencode/cli", "opencode auth login"],
        instructions:
          "Remove the Scoop v1 shim (`scoop uninstall opencode`), install OpenCode v2 in PowerShell (`npm install -g @opencode/cli`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL.",
      }
    }
    if (isLegacyUpgrade && /[\\/]chocolatey[\\/]/i.test(binaryPath)) {
      return {
        commands: ["choco uninstall opencode", "npm install -g @opencode/cli", "opencode auth login"],
        instructions:
          "Remove the Chocolatey v1 package (`choco uninstall opencode`), install OpenCode v2 in PowerShell (`npm install -g @opencode/cli`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL.",
      }
    }
    return {
      commands: ["npm install -g @opencode/cli", "opencode auth login"],
      instructions:
        "Install or upgrade OpenCode v2 in PowerShell (`npm install -g @opencode/cli`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL.",
    }
  }

  return {
    commands: ["curl -fsSL https://opencode.ai/install | bash", "opencode auth login"],
    instructions:
      "Install or upgrade OpenCode v2 (`curl -fsSL https://opencode.ai/install | bash`), authenticate at least one provider (`opencode auth login`), and click Retry. You can also point Loreloom at a local loopback v2 server via OPENCODE_URL.",
  }
}

/** Default POSIX setup guidance surfaced when OpenCode v2 is missing, incompatible, or failed to start. */
export const OPENCODE_SETUP_INSTRUCTIONS = buildOpencodeSetupGuidance("linux").instructions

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

const WSL_DRVFS_PATH_PATTERN = /^\/mnt\/[a-zA-Z](?:\/|$)/

async function collectSortedSubdirBins(baseDir: string, suffixSegments: readonly string[]): Promise<string[]> {
  try {
    const entries = await fs.readdir(baseDir)
    const sorted = entries.toSorted((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    return sorted.map(entry => path.join(baseDir, entry, ...suffixSegments))
  } catch {
    return []
  }
}

/**
 * Returns all discovered executable `opencode` binary candidates in priority order across
 * `OPENCODE_BIN`, `PATH`, and common OS/Node-manager install directories (including XDG `nvm`,
 * `fnm`, `volta`, `mise`, `asdf`, `nodenv`, and Linuxbrew on POSIX, and npm/Scoop/Volta dirs on
 * Windows). On Linux/WSL, native POSIX locations are searched ahead of Windows DrvFs `/mnt/<drive>/`
 * interop entries so Windows npm shims do not shadow native Linux installations.
 */
export async function resolveOpencodeBinaryCandidates(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveOpencodeBinaryOptions = {}
): Promise<string[]> {
  const platform = options.platform ?? process.platform
  const explicitBin = env.OPENCODE_BIN?.trim()
  if (explicitBin && (await isExecutableFile(explicitBin, platform))) {
    return [explicitBin]
  }

  const isWin32 = platform === "win32"
  const primaryNames = isWin32 ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"]
  const fallbackNames = isWin32 ? [] : ["opencode-v1"]
  const candidateDirs: string[] = []
  const deferredWslInteropDirs: string[] = []

  const rawPath = isWin32 ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "")
  const pathDelimiter = isWin32 ? ";" : ":"
  const pathEntries = rawPath.split(pathDelimiter).filter(Boolean)
  for (const entry of pathEntries) {
    if (platform === "linux" && WSL_DRVFS_PATH_PATTERN.test(entry)) {
      deferredWslInteropDirs.push(entry)
    } else {
      candidateDirs.push(entry)
    }
  }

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

    if (localAppData) {
      candidateDirs.push(path.join(localAppData, "Volta", "bin"))
    } else {
      candidateDirs.push(path.join(userProfile, "AppData", "Local", "Volta", "bin"))
    }

    candidateDirs.push(
      path.join(userProfile, ".local", "bin"),
      path.join(userProfile, ".bun", "bin"),
      path.join(userProfile, "scoop", "shims")
    )
  } else {
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config")
    const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share")
    const nvmRoots = [
      env.NVM_DIR?.trim(),
      path.join(homeDir, ".nvm"),
      path.join(xdgConfigHome, "nvm"),
      path.join(homeDir, ".config", "nvm"),
    ].filter((value): value is string => Boolean(value))
    const fnmRoots = [
      env.FNM_DIR?.trim(),
      path.join(homeDir, ".fnm"),
      path.join(xdgDataHome, "fnm"),
      path.join(homeDir, ".local", "share", "fnm"),
    ].filter((value): value is string => Boolean(value))
    const voltaHome = env.VOLTA_HOME?.trim() || path.join(homeDir, ".volta")
    const asdfDir = env.ASDF_DATA_DIR?.trim() || path.join(homeDir, ".asdf")
    const nodenvRoot = env.NODENV_ROOT?.trim() || path.join(homeDir, ".nodenv")

    candidateDirs.push(
      path.join(homeDir, ".opencode", "bin"),
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".bun", "bin"),
      path.join(voltaHome, "bin"),
      path.join(xdgDataHome, "mise", "shims"),
      path.join(homeDir, ".local", "share", "mise", "shims"),
      path.join(asdfDir, "shims"),
      path.join(nodenvRoot, "shims"),
      "/home/linuxbrew/.linuxbrew/bin"
    )

    // Probe versioned Node toolchains (newest first) for npm-installed CLIs in non-login shells.
    const seenManagerDirs = new Set<string>()
    for (const nvmRoot of nvmRoots) {
      const normalizedRoot = path.resolve(nvmRoot)
      if (seenManagerDirs.has(normalizedRoot)) {
        continue
      }
      seenManagerDirs.add(normalizedRoot)
      candidateDirs.push(...(await collectSortedSubdirBins(path.join(normalizedRoot, "versions", "node"), ["bin"])))
    }
    for (const fnmRoot of fnmRoots) {
      const normalizedRoot = path.resolve(fnmRoot)
      if (seenManagerDirs.has(normalizedRoot)) {
        continue
      }
      seenManagerDirs.add(normalizedRoot)
      candidateDirs.push(
        ...(await collectSortedSubdirBins(path.join(normalizedRoot, "node-versions"), ["installation", "bin"]))
      )
    }
    candidateDirs.push(
      ...(await collectSortedSubdirBins(path.join(xdgDataHome, "mise", "installs", "node"), ["bin"])),
      ...(await collectSortedSubdirBins(path.join(asdfDir, "installs", "nodejs"), ["bin"]))
    )

    candidateDirs.push(...deferredWslInteropDirs)
  }

  const seenDirs = new Set<string>()
  const primaryMatches: string[] = []
  const legacyMatches: string[] = []

  for (const dir of candidateDirs) {
    const normalized = path.resolve(dir)
    if (seenDirs.has(normalized)) {
      continue
    }
    seenDirs.add(normalized)

    for (const binName of primaryNames) {
      const candidate = path.join(normalized, binName)
      if (await isExecutableFile(candidate, platform)) {
        primaryMatches.push(candidate)
        break
      }
    }

    for (const binName of fallbackNames) {
      const candidate = path.join(normalized, binName)
      if (await isExecutableFile(candidate, platform)) {
        legacyMatches.push(candidate)
        break
      }
    }
  }

  return primaryMatches.length > 0 ? primaryMatches : legacyMatches
}

/**
 * Searches `OPENCODE_BIN`, `PATH`, and common user/Node-manager bin directories for an
 * `opencode` binary. Returns the highest-priority executable match or `null` when absent.
 */
export async function resolveOpencodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveOpencodeBinaryOptions = {}
): Promise<string | null> {
  const candidates = await resolveOpencodeBinaryCandidates(env, options)
  return candidates[0] ?? null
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
export class OpencodeSupervisor implements AgentRuntimeProvider {
  readonly id = "opencode"
  readonly displayName = "OpenCode runtime"
  private readonly spawnProcess: SpawnProcessFn
  private readonly platform: NodeJS.Platform
  private readonly binaryResolver: () => Promise<string | null>
  private readonly usesDefaultBinaryDiscovery: boolean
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
    this.usesDefaultBinaryDiscovery = options.binaryResolver === undefined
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

  /** Returns OS-appropriate OpenCode v2 setup instructions and commands for this backend. */
  getSetupGuidance(options: OpencodeSetupGuidanceOptions = {}): OpencodeSetupGuidance {
    return buildOpencodeSetupGuidance(this.platform, options)
  }

  /** Resolves an installed `opencode` binary via the configured resolver. */
  async resolveBinary(): Promise<string | null> {
    if (!this.usesDefaultBinaryDiscovery) {
      return this.binaryResolver()
    }
    const candidates = await resolveOpencodeBinaryCandidates(this.env, { platform: this.platform })
    if (candidates.length <= 1) {
      return candidates[0] ?? null
    }
    // When multiple `opencode` installs exist (for example Scoop v1 alongside npm v2), prefer the first v2 binary.
    for (const candidate of candidates) {
      const version = await this.readBinaryVersion(candidate)
      if (isOpencodeV2Version(version)) {
        return candidate
      }
    }
    return candidates[0] ?? null
  }

  /** Verifies that an explicit binary override exists and is executable on this platform. */
  async isExecutable(candidatePath: string): Promise<boolean> {
    return isExecutableFile(candidatePath, this.platform)
  }

  /**
   * Resolves and validates the launch target (either an external loopback URL or a local OpenCode binary)
   * from settings overrides, explicit URL config, and binary discovery.
   */
  async resolveLaunchTarget(input: ResolveLaunchTargetOptions): Promise<ResolvedLaunchTarget> {
    const rawUrlOverride = input.urlOverride ?? input.settings?.opencodeUrlOverride
    const rawExplicitUrl = input.explicitUrl ?? input.explicitOpencodeUrl
    const opencodeUrl = rawUrlOverride?.trim() || rawExplicitUrl || null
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

    const trimmedBinaryOverride = (input.binaryOverride ?? input.settings?.opencodeBinaryOverride)?.trim() || null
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
        reason:
          this.platform === "win32"
            ? "OpenCode CLI (`opencode`) was not found in PATH or common Windows install folders."
            : "OpenCode CLI (`opencode`) was not found in PATH or ~/.opencode/bin.",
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
