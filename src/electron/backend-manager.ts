import { execFile, spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ServerMode } from "../shared/api-contracts.js"
import type { BackendState, BackendStatus, BackendTarget, WslDistroListResult } from "../shared/desktop-types.js"
import type { RunningServer } from "../server/index.js"
import { startServer } from "../server/index.js"
import { SerialQueue } from "../server/lib/serial-queue.js"
import {
  parseServerReadyLine,
  parseWslDistroList,
  quotePosixShellArg,
  resolveAsarUnpackedPath,
  windowsPathToWslPath,
} from "./wsl-utils.js"

const DEFAULT_WSL_STARTUP_TIMEOUT_MS = 20_000
const DEFAULT_WSL_REACHABILITY_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_PROBE_INTERVAL_MS = 200
const WSL_LIST_TIMEOUT_MS = 8_000
export const CHILD_SHUTDOWN_GRACE_MS = 5_000
const MAX_STDERR_CAPTURE_BYTES = 4_096
const MAX_FORWARDED_CHUNK_CHARS = 1_000

export type BackendLogLevel = "info" | "warn" | "error"

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * Probes `GET /api/health` on the loopback backend URL from the Electron host process.
 * Used after a WSL server announces readiness because WSL2 localhost forwarding (especially
 * in NAT mode with dynamic ports) can lag behind the in-distro listener or fail for Windows-reserved ports.
 */
export function probeBackendHealth(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let parsed: URL
    try {
      parsed = new URL("/api/health", url)
    } catch {
      resolve(false)
      return
    }
    if (parsed.protocol !== "http:") {
      resolve(false)
      return
    }
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      resolve(ok)
    }
    const request = http.get(
      parsed,
      { agent: false, timeout: timeoutMs, headers: { Accept: "application/json" } },
      response => {
        response.resume()
        response.once("end", () => finish(response.statusCode === 200))
        response.once("error", () => finish(false))
      }
    )
    request.once("timeout", () => {
      request.destroy()
      finish(false)
    })
    request.once("error", () => finish(false))
  })
}

/** Lifecycle notification emitted by `BackendManager` on state transitions and unexpected exits. */
export type BackendLifecycleEvent =
  | { type: "state-changed"; state: BackendState }
  | { type: "crashed"; target: BackendTarget; reason: string; state: BackendState }

export interface BackendManagerOptions {
  platform?: NodeJS.Platform
  serverEntryPath?: string
  clientDistDir?: string
  startLocalServer?: (options: { port: number; mode: ServerMode; clientDistDir?: string }) => Promise<RunningServer>
  execWslList?: () => Promise<Buffer | string>
  spawnProcess?: typeof spawn
  startupTimeoutMs?: number
  shutdownGraceMs?: number
  /** Per-attempt timeout for the post-start host reachability probe (`GET /api/health`). */
  probeTimeoutMs?: number
  /** Delay between post-start reachability probe attempts. */
  probeIntervalMs?: number
  /** Total time to wait for a WSL server to become reachable from Windows after LORELOOM_READY. */
  reachabilityTimeoutMs?: number
  /** Injectable reachability probe used by tests. */
  checkBackendReachable?: (url: string, timeoutMs: number) => Promise<boolean>
  /** Optional diagnostics sink for backend lifecycle and child output. */
  onLog?: (level: BackendLogLevel, message: string) => void
  onBackendEvent?: (event: BackendLifecycleEvent) => void
}

interface ActiveBackendHandle {
  target: BackendTarget
  url: string
  port: number
  close: () => Promise<void>
}

function isSameBackendTarget(a: BackendTarget, b: BackendTarget): boolean {
  if (a.kind !== b.kind) {
    return false
  }
  if (a.kind === "wsl" && b.kind === "wsl") {
    return a.distro === b.distro
  }
  return true
}

function normalizeBackendTarget(target: BackendTarget): BackendTarget {
  if (target.kind === "local") {
    return { kind: "local" }
  }
  const distro = target.distro.trim()
  if (!distro || /[\r\n\0]/.test(distro)) {
    throw new Error("Invalid WSL distribution name.")
  }
  return { kind: "wsl", distro }
}

function defaultExecWslList(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "wsl.exe",
      ["-l", "-q"],
      {
        encoding: "buffer",
        windowsHide: true,
        timeout: WSL_LIST_TIMEOUT_MS,
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
      }
    )
  })
}

function terminateChildProcess(child: ChildProcess, platform: NodeJS.Platform, shutdownGraceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }

  return new Promise(resolve => {
    let settled = false
    let stdinGraceTimer: ReturnType<typeof setTimeout> | null = null
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      if (stdinGraceTimer !== null) {
        clearTimeout(stdinGraceTimer)
      }
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer)
      }
      resolve()
    }

    child.once("exit", finish)
    child.once("close", finish)

    const escalateToSigterm = (remainingGraceMs: number): void => {
      if (settled) {
        return
      }
      try {
        child.kill("SIGTERM")
      } catch {
        finish()
        return
      }

      if (settled) {
        return
      }

      forceKillTimer = setTimeout(() => {
        if (settled) {
          return
        }
        if (platform === "win32" && typeof child.pid === "number") {
          // Ensure wsl.exe and any child tree terminate cleanly on Windows without flashing a console.
          execFile("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }, () => {
            finish()
          })
          return
        }
        try {
          child.kill("SIGKILL")
        } catch {
          // Process already exited.
        }
        finish()
      }, remainingGraceMs)
    }

    /*
     * On Windows, `child.kill("SIGTERM")` invokes TerminateProcess on `wsl.exe`, skipping Linux
     * server cleanup. Closing stdin first triggers `--exit-on-stdin-eof` so the server can run
     * `running.close()` (and stop `opencode serve`) cleanly inside the grace window.
     */
    const canSignalStdinEof = Boolean(child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded)
    if (canSignalStdinEof && child.stdin) {
      const stdinGraceMs = Math.max(100, Math.floor(shutdownGraceMs / 2))
      const sigtermGraceMs = Math.max(100, shutdownGraceMs - stdinGraceMs)
      try {
        child.stdin.end()
      } catch {
        // Broken pipe; proceed directly to signal escalation.
        escalateToSigterm(shutdownGraceMs)
        return
      }
      if (settled) {
        return
      }
      stdinGraceTimer = setTimeout(() => {
        escalateToSigterm(sigtermGraceMs)
      }, stdinGraceMs)
      return
    }

    escalateToSigterm(shutdownGraceMs)
  })
}

/**
 * Builds the single-line Bash bootstrap script run inside `wsl.exe -d <distro> -- bash -lc ...`.
 * Checks `PATH` first and then directly scans common Linux Node.js version managers (nvm, XDG nvm,
 * fnm, volta, mise, asdf, nodenv, n, Linuxbrew) so non-interactive shells, zsh/fish setups, unset
 * nvm default aliases, or an older `/usr/bin/node` do not block launching Loreloom when Node 22+
 * is installed. Also ignores Windows DrvFs `/mnt/<drive>/...` shims and prepends the chosen Node
 * binary's directory to `PATH` so global npm CLIs (such as `opencode`) in that toolchain resolve.
 */
/* oxlint-disable no-template-curly-in-string -- Bash parameter expansions (${var}) are intentional here. */
export function buildWslBootstrapScript(wslServerEntry: string): string {
  const quotedEntry = quotePosixShellArg(wslServerEntry)
  const checkNodeFn = [
    "loreloom_check_node() {",
    'local cand="$1";',
    '[ -n "$cand" ] || return 0;',
    'case "$cand" in /mnt/[a-zA-Z]/*) return 0 ;; esac;',
    'case ":$loreloom_seen:" in *":$cand:"*) return 0 ;; esac;',
    'loreloom_seen="$loreloom_seen:$cand";',
    '[ -x "$cand" ] && [ ! -d "$cand" ] || return 0;',
    "local ver;",
    'ver=$("$cand" -v 2>/dev/null) || return 0;',
    "ver=${ver%%[$'\\r\\n']*};",
    'local clean="${ver#v}";',
    'local maj="${clean%%.*}";',
    'case "$maj" in ""|*[!0-9]*) return 0 ;; esac;',
    'local rest="";',
    'if [ "$clean" != "${clean#*.}" ]; then rest="${clean#*.}"; fi;',
    'local min="${rest%%.*}";',
    'local pat="";',
    'if [ "$rest" != "${rest#*.}" ]; then pat="${rest#*.}"; fi;',
    'pat="${pat%%[^0-9]*}";',
    'case "$min" in ""|*[!0-9]*) min=0 ;; esac;',
    'case "$pat" in ""|*[!0-9]*) pat=0 ;; esac;',
    "local score=$((maj * 1000000 + min * 1000 + pat));",
    'if [ "$score" -gt "$loreloom_best_score" ]; then loreloom_best_score=$score; loreloom_best_maj=$maj; loreloom_best_ver="$ver"; loreloom_best_bin="$cand"; fi;',
    "}",
  ].join(" ")

  const candidateGlobs = [
    '"$HOME"/.nvm/versions/node/*/bin/node',
    '"${XDG_CONFIG_HOME:-$HOME/.config}"/nvm/versions/node/*/bin/node',
    '"$HOME"/.config/nvm/versions/node/*/bin/node',
    '"$HOME"/.fnm/node-versions/*/installation/bin/node',
    '"$HOME"/.fnm/aliases/default/bin/node',
    '"${XDG_DATA_HOME:-$HOME/.local/share}"/fnm/node-versions/*/installation/bin/node',
    '"$HOME"/.local/share/fnm/node-versions/*/installation/bin/node',
    '"$HOME"/.local/share/fnm/aliases/default/bin/node',
    '"${VOLTA_HOME:-$HOME/.volta}"/tools/image/node/*/bin/node',
    '"${VOLTA_HOME:-$HOME/.volta}"/bin/node',
    '"${XDG_DATA_HOME:-$HOME/.local/share}"/mise/installs/node/*/bin/node',
    '"$HOME"/.local/share/mise/installs/node/*/bin/node',
    '"$HOME"/.local/share/mise/shims/node',
    '"${ASDF_DATA_DIR:-$HOME/.asdf}"/installs/nodejs/*/bin/node',
    '"$HOME"/.asdf/shims/node',
    '"${NODENV_ROOT:-$HOME/.nodenv}"/versions/*/bin/node',
    '"${N_PREFIX:-/usr/local}"/n/versions/node/*/bin/node',
    "/home/linuxbrew/.linuxbrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ].join(" ")

  return [
    'loreloom_best_bin=""',
    'loreloom_best_ver=""',
    "loreloom_best_maj=0",
    "loreloom_best_score=-1",
    'loreloom_seen=""',
    checkNodeFn,
    'loreloom_check_node "$(command -v node 2>/dev/null || true)"',
    `if [ "$loreloom_best_maj" -lt 22 ]; then if [ -n "\${NVM_DIR:-}" ]; then for loreloom_cand in "$NVM_DIR"/versions/node/*/bin/node; do loreloom_check_node "$loreloom_cand"; done; fi; if [ -n "\${FNM_DIR:-}" ]; then for loreloom_cand in "$FNM_DIR"/node-versions/*/installation/bin/node "$FNM_DIR"/aliases/default/bin/node; do loreloom_check_node "$loreloom_cand"; done; fi; for loreloom_cand in ${candidateGlobs}; do loreloom_check_node "$loreloom_cand"; done; fi`,
    'if [ "$loreloom_best_maj" -lt 22 ]; then for loreloom_nvm in "$HOME/.nvm/nvm.sh" "${XDG_CONFIG_HOME:-$HOME/.config}/nvm/nvm.sh"; do if [ -s "$loreloom_nvm" ]; then . "$loreloom_nvm" >/dev/null 2>&1 || true; loreloom_check_node "$(command -v node 2>/dev/null || true)"; fi; [ "$loreloom_best_maj" -ge 22 ] && break; done; fi',
    'if [ -z "$loreloom_best_bin" ]; then echo "LORELOOM_WSL_NODE_MISSING: Node.js 22+ is not installed in this WSL distro." >&2; exit 127; fi',
    'if [ "$loreloom_best_maj" -lt 22 ]; then echo "LORELOOM_WSL_NODE_VERSION: Found Node.js $loreloom_best_ver, but Loreloom requires Node.js 22+ inside WSL." >&2; exit 126; fi',
    'loreloom_node_dir="${loreloom_best_bin%/*}"',
    'if [ -n "$loreloom_node_dir" ] && [ "$loreloom_node_dir" != "$loreloom_best_bin" ]; then case ":$PATH:" in *":$loreloom_node_dir:"*) ;; *) export PATH="$loreloom_node_dir:$PATH" ;; esac; fi',
    `exec "$loreloom_best_bin" ${quotedEntry} --port 0 --mode production --exit-on-stdin-eof`,
  ].join("; ")
}
/* oxlint-enable no-template-curly-in-string */

/**
 * Builds the `wsl.exe` argument vector for launching Loreloom inside `distro`.
 * Uses `--exec` (instead of `--`) so `wsl.exe` execs `bash -lc` directly without routing through
 * the distro's default shell, and base64-encodes the bootstrap script behind quote-free
 * `source <(printf %s ... | base64 -d)` so Windows `CreateProcess` never mangles quotes,
 * backslashes, or `$var` expansions while leaving `stdin` intact for `--exit-on-stdin-eof`.
 */
export function buildWslExecArgs(distro: string, wslServerEntry: string): string[] {
  const bootstrapScript = buildWslBootstrapScript(wslServerEntry)
  const encodedBootstrap = Buffer.from(bootstrapScript, "utf8").toString("base64")
  return ["-d", distro, "--exec", "bash", "-lc", `source <(printf %s ${encodedBootstrap} | base64 -d)`]
}

function formatWslStartupError(distro: string, detail: string, stderrText: string): Error {
  const trimmedStderr = stderrText.trim()
  if (trimmedStderr.includes("LORELOOM_WSL_NODE_MISSING")) {
    const extraDetails = trimmedStderr
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.includes("LORELOOM_WSL_NODE_MISSING"))
      .join(" | ")
    const suffix = extraDetails ? ` Details: ${extraDetails.slice(0, 240)}` : ""
    return new Error(
      `Could not start Loreloom in WSL (${distro}): Node.js 22+ is not installed in that distro. Install Node.js 22+ in ${distro} and try again.${suffix}`
    )
  }
  if (trimmedStderr.includes("LORELOOM_WSL_NODE_VERSION")) {
    const versionLine =
      trimmedStderr
        .split(/\r?\n/)
        .find(line => line.includes("LORELOOM_WSL_NODE_VERSION"))
        ?.replace(/^.*LORELOOM_WSL_NODE_VERSION:\s*/, "") ?? "Loreloom requires Node.js 22+ inside WSL."
    return new Error(`Could not start Loreloom in WSL (${distro}): ${versionLine}`)
  }
  const suffix = trimmedStderr ? ` Details: ${trimmedStderr.slice(0, 320)}` : ""
  return new Error(`Could not start Loreloom in WSL (${distro}): ${detail}.${suffix}`)
}

/**
 * Supervises the active Loreloom backend process for the Electron desktop shell,
 * supporting native in-process Local execution and on-demand Windows WSL switching.
 */
export class BackendManager {
  private readonly platform: NodeJS.Platform
  private readonly serverEntryPath: string | undefined
  private readonly clientDistDir: string | undefined
  private readonly startLocalServer: (options: {
    port: number
    mode: ServerMode
    clientDistDir?: string
  }) => Promise<RunningServer>
  private readonly execWslList: () => Promise<Buffer | string>
  private readonly spawnProcess: typeof spawn
  private readonly startupTimeoutMs: number
  private readonly shutdownGraceMs: number
  private readonly probeTimeoutMs: number
  private readonly probeIntervalMs: number
  private readonly reachabilityTimeoutMs: number
  private readonly checkBackendReachable: (url: string, timeoutMs: number) => Promise<boolean>
  private readonly onLog: (level: BackendLogLevel, message: string) => void

  private activeBackend: ActiveBackendHandle | null = null
  private lastTarget: BackendTarget = { kind: "local" }
  private switching = false
  private status: BackendStatus = "running"
  private crashError: string | null = null
  private readonly listeners = new Set<(event: BackendLifecycleEvent) => void>()
  private readonly operationQueue = new SerialQueue()

  constructor(options: BackendManagerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.serverEntryPath = options.serverEntryPath
    this.clientDistDir = options.clientDistDir
    this.startLocalServer = options.startLocalServer ?? (opts => startServer(opts))
    this.execWslList = options.execWslList ?? defaultExecWslList
    this.spawnProcess = options.spawnProcess ?? spawn
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_WSL_STARTUP_TIMEOUT_MS
    this.shutdownGraceMs = options.shutdownGraceMs ?? CHILD_SHUTDOWN_GRACE_MS
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    this.reachabilityTimeoutMs = options.reachabilityTimeoutMs ?? DEFAULT_WSL_REACHABILITY_TIMEOUT_MS
    this.checkBackendReachable = options.checkBackendReachable ?? probeBackendHealth
    this.onLog = options.onLog ?? (() => undefined)
    if (options.onBackendEvent) {
      this.listeners.add(options.onBackendEvent)
    }
  }

  private log(level: BackendLogLevel, message: string): void {
    try {
      this.onLog(level, message)
    } catch {
      // Diagnostics must never break backend lifecycle handling.
    }
  }

  /** Subscribes to backend state transitions and unexpected WSL crash events. */
  subscribe(listener: (event: BackendLifecycleEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Returns the current active backend target, loopback URL, status, and host capabilities. */
  getState(): BackendState {
    return {
      target: this.activeBackend?.target ?? this.lastTarget,
      url: this.activeBackend?.url ?? "",
      port: this.activeBackend?.port ?? 0,
      platform: this.platform,
      wslSupported: this.platform === "win32",
      switching: this.switching,
      status: this.status,
      crashError: this.crashError,
    }
  }

  private emitEvent(event: BackendLifecycleEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.warn("BackendManager listener failed:", error)
      }
    }
  }

  /** Lists installed WSL distributions on Windows; returns `supported: false` on macOS/Linux. */
  async listWslDistros(): Promise<WslDistroListResult> {
    if (this.platform !== "win32") {
      return {
        supported: false,
        distros: [],
        error: null,
      }
    }

    try {
      const output = await this.execWslList()
      return {
        supported: true,
        distros: parseWslDistroList(output),
        error: null,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to list WSL distributions"
      return {
        supported: true,
        distros: [],
        error: message,
      }
    }
  }

  /** Starts the initial backend target (defaulting to Local mode). */
  async start(initialTarget: BackendTarget = { kind: "local" }): Promise<BackendState> {
    return this.switchBackend(initialTarget)
  }

  /**
   * Switches to a Local or WSL backend target. Boots the new backend before tearing down the
   * previous one so a failed WSL boot never leaves the desktop window without a live server.
   */
  async switchBackend(rawTarget: BackendTarget): Promise<BackendState> {
    const target = normalizeBackendTarget(rawTarget)
    if (target.kind === "wsl" && this.platform !== "win32") {
      throw new Error("WSL backend is only available on Windows.")
    }

    return this.operationQueue.enqueue(async () => {
      if (this.activeBackend && isSameBackendTarget(this.activeBackend.target, target)) {
        return this.getState()
      }

      const previousStatus = this.status
      const previousCrashError = this.crashError
      this.switching = true
      this.status = "switching"
      try {
        const nextBackend =
          target.kind === "local" ? await this.bootLocalBackend() : await this.bootWslBackend(target.distro)
        const previousBackend = this.activeBackend
        this.activeBackend = nextBackend
        this.lastTarget = nextBackend.target
        this.status = "running"
        this.crashError = null

        if (previousBackend) {
          await previousBackend.close().catch(error => {
            console.warn("Failed to close previous backend cleanly:", error)
          })
        }

        this.switching = false
        const nextState = this.getState()
        this.emitEvent({ type: "state-changed", state: nextState })
        return nextState
      } catch (error) {
        this.switching = false
        this.status = this.activeBackend ? "running" : previousStatus
        this.crashError = this.activeBackend ? null : previousCrashError
        throw error
      }
    })
  }

  /** Gracefully stops whichever backend (Local server or WSL child process) is active. */
  async close(): Promise<void> {
    await this.operationQueue.enqueue(async () => {
      const current = this.activeBackend
      this.activeBackend = null
      this.switching = false
      this.crashError = null
      if (current) {
        await current.close()
      }
    })
  }

  private resolveUnpackedServerEntry(): string {
    if (this.serverEntryPath) {
      return resolveAsarUnpackedPath(this.serverEntryPath)
    }
    const currentDir = path.dirname(fileURLToPath(import.meta.url))
    const candidate = path.resolve(currentDir, "../server/index.js")
    const unpacked = resolveAsarUnpackedPath(candidate)
    if (fs.existsSync(unpacked)) {
      return unpacked
    }
    return candidate
  }

  private resolveClientDistDir(): string | undefined {
    if (this.clientDistDir) {
      return this.clientDistDir
    }
    const currentDir = path.dirname(fileURLToPath(import.meta.url))
    const candidate = path.resolve(currentDir, "../client")
    const unpacked = resolveAsarUnpackedPath(candidate)
    if (fs.existsSync(path.join(unpacked, "index.html"))) {
      return unpacked
    }
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate
    }
    return undefined
  }

  private async bootLocalBackend(): Promise<ActiveBackendHandle> {
    const clientDistDir = this.resolveClientDistDir()
    const running = await this.startLocalServer({
      port: 0,
      mode: "production",
      ...(clientDistDir ? { clientDistDir } : {}),
    })
    const url = `http://${running.host}:${running.port}`
    return {
      target: { kind: "local" },
      url,
      port: running.port,
      close: () => running.close(),
    }
  }

  private async bootWslBackend(distro: string): Promise<ActiveBackendHandle> {
    const unpackedEntry = this.resolveUnpackedServerEntry()
    const wslServerEntry = windowsPathToWslPath(unpackedEntry, { expectedDistro: distro })
    const wslArgs = buildWslExecArgs(distro, wslServerEntry)

    const child = this.spawnProcess("wsl.exe", wslArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    // Prevent unhandled EPIPE errors if the child exits while stdin is closing.
    child.stdin?.on("error", () => {
      // Ignore broken-pipe write errors on shutdown.
    })

    const ready = await new Promise<{ url: string; port: number }>((resolve, reject) => {
      let settled = false
      let stdoutBuffer = ""
      let stderrCapture = ""

      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settled = true
        cleanupListeners()
        void terminateChildProcess(child, this.platform, this.shutdownGraceMs)
        reject(
          formatWslStartupError(
            distro,
            `timed out after ${Math.round(this.startupTimeoutMs / 1000)}s waiting for LORELOOM_READY (verify Node.js 22+ is installed in this distro)`,
            stderrCapture
          )
        )
      }, this.startupTimeoutMs)

      const cleanupListeners = (): void => {
        clearTimeout(timer)
        child.stdout?.off("data", onStdout)
        child.stderr?.off("data", onStderr)
        child.off("error", onError)
        child.off("exit", onExit)
      }

      const onStdout = (chunk: Buffer): void => {
        if (settled) {
          return
        }
        stdoutBuffer += chunk.toString("utf8")
        const lines = stdoutBuffer.split(/\r?\n/)
        stdoutBuffer = lines.pop() ?? ""
        for (const line of lines) {
          const parsed = parseServerReadyLine(line)
          if (parsed) {
            if (child.exitCode !== null || child.signalCode !== null) {
              settled = true
              cleanupListeners()
              const exitDetail = child.signalCode
                ? `terminated by signal ${child.signalCode}`
                : `exited with code ${child.exitCode ?? "unknown"}`
              reject(formatWslStartupError(distro, exitDetail, stderrCapture))
              return
            }
            settled = true
            cleanupListeners()
            // Resume streams so post-startup child logs drain without backpressuring the WSL server (L6).
            child.stdout?.resume()
            child.stderr?.resume()
            resolve({ url: parsed.url, port: parsed.port })
            return
          }
        }
      }

      const onStderr = (chunk: Buffer): void => {
        if (stderrCapture.length < MAX_STDERR_CAPTURE_BYTES) {
          stderrCapture += chunk.toString("utf8")
          if (stderrCapture.length > MAX_STDERR_CAPTURE_BYTES) {
            stderrCapture = stderrCapture.slice(0, MAX_STDERR_CAPTURE_BYTES)
          }
        }
      }

      const onError = (error: Error): void => {
        if (settled) {
          return
        }
        settled = true
        cleanupListeners()
        reject(formatWslStartupError(distro, error.message, stderrCapture))
      }

      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) {
          return
        }
        settled = true
        cleanupListeners()
        const exitDetail = signal ? `terminated by signal ${signal}` : `exited with code ${code ?? "unknown"}`
        reject(formatWslStartupError(distro, exitDetail, stderrCapture))
      }

      child.stdout?.on("data", onStdout)
      child.stderr?.on("data", onStderr)
      child.once("error", onError)
      child.once("exit", onExit)
    })

    // Guard against a child exiting between LORELOOM_READY resolution and microtask continuation (NEW-8).
    if (child.exitCode !== null || child.signalCode !== null) {
      const exitDetail = child.signalCode
        ? `terminated by signal ${child.signalCode}`
        : `exited with code ${child.exitCode ?? "unknown"}`
      throw formatWslStartupError(distro, exitDetail, "")
    }

    /*
     * WSL2 localhost forwarding (NAT mode) is asynchronous and can reject Windows-reserved ports.
     * Poll `/api/health` from the Windows host before handing the URL to Electron so the window
     * never navigates to a loopback port that is not reachable yet (which produced a blank error page).
     */
    try {
      const attempts = await this.waitForBackendReachable(distro, child, ready.url)
      if (attempts > 1) {
        this.log("info", `WSL backend (${distro}) reachable after ${attempts} probe attempts: ${ready.url}`)
      }
    } catch (error) {
      await terminateChildProcess(child, this.platform, this.shutdownGraceMs)
      throw error
    }

    // Forward post-startup child output into the main diagnostic log so crash reports retain server context.
    const forwardChunk = (streamLabel: string, level: BackendLogLevel, chunk: Buffer): void => {
      const text = chunk.toString("utf8").trim()
      if (!text) {
        return
      }
      const clipped = text.length > MAX_FORWARDED_CHUNK_CHARS ? `${text.slice(0, MAX_FORWARDED_CHUNK_CHARS)}...` : text
      this.log(level, `[wsl:${distro} ${streamLabel}] ${clipped}`)
    }
    child.stdout?.on("data", (chunk: Buffer) => forwardChunk("stdout", "info", chunk))
    child.stderr?.on("data", (chunk: Buffer) => forwardChunk("stderr", "warn", chunk))

    let intentionalClose = false
    const handle: ActiveBackendHandle = {
      target: { kind: "wsl", distro },
      url: ready.url,
      port: ready.port,
      close: () => {
        intentionalClose = true
        return terminateChildProcess(child, this.platform, this.shutdownGraceMs)
      },
    }

    // Clear active handle and surface crash state if the WSL child exits unexpectedly after startup (§6-E2).
    child.once("exit", (code, signal) => {
      if (intentionalClose) {
        return
      }
      if (this.activeBackend === handle) {
        this.activeBackend = null
        this.lastTarget = handle.target
        this.status = "crashed"
        const reason = signal
          ? `WSL backend (${distro}) terminated by signal ${signal}.`
          : `WSL backend (${distro}) exited unexpectedly (code ${code ?? "unknown"}).`
        this.crashError = reason
        this.log("error", reason)
        this.emitEvent({
          type: "crashed",
          target: handle.target,
          reason,
          state: this.getState(),
        })
      }
    })

    return handle
  }

  /**
   * Polls the announced backend URL from the Electron host until `/api/health` responds, the child
   * exits, or the reachability deadline elapses.
   */
  private async waitForBackendReachable(distro: string, child: ChildProcess, url: string): Promise<number> {
    const deadline = Date.now() + this.reachabilityTimeoutMs
    let attempts = 0
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const exitDetail = child.signalCode
          ? `terminated by signal ${child.signalCode}`
          : `exited with code ${child.exitCode ?? "unknown"}`
        throw formatWslStartupError(distro, exitDetail, "")
      }
      attempts += 1
      let reachable = false
      try {
        reachable = await this.checkBackendReachable(url, this.probeTimeoutMs)
      } catch {
        reachable = false
      }
      if (reachable) {
        return attempts
      }
      if (Date.now() >= deadline) {
        throw formatWslStartupError(
          distro,
          `server announced ${url} but it did not become reachable from Windows after ${Math.round(this.reachabilityTimeoutMs / 1000)}s (WSL localhost forwarding may be disabled or the port may be reserved by Windows)`,
          ""
        )
      }
      await delay(Math.max(0, Math.min(this.probeIntervalMs, deadline - Date.now())))
    }
  }
}
