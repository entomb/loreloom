import { execFile, spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ServerMode } from "../shared/api-contracts.js"
import type { BackendState, BackendTarget, WslDistroListResult } from "../shared/desktop-types.js"
import type { RunningServer } from "../server/index.js"
import { startServer } from "../server/index.js"
import {
  parseServerReadyLine,
  parseWslDistroList,
  quotePosixShellArg,
  resolveAsarUnpackedPath,
  windowsPathToWslPath,
} from "./wsl-utils.js"

const DEFAULT_WSL_STARTUP_TIMEOUT_MS = 20_000
const WSL_LIST_TIMEOUT_MS = 8_000
const CHILD_SHUTDOWN_GRACE_MS = 3_000
const MAX_STDERR_CAPTURE_BYTES = 4_096

export interface BackendManagerOptions {
  platform?: NodeJS.Platform
  serverEntryPath?: string
  clientDistDir?: string
  startLocalServer?: (options: { port: number; mode: ServerMode; clientDistDir?: string }) => Promise<RunningServer>
  execWslList?: () => Promise<Buffer | string>
  spawnProcess?: typeof spawn
  startupTimeoutMs?: number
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

function terminateChildProcess(child: ChildProcess, platform: NodeJS.Platform): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }

  return new Promise(resolve => {
    let settled = false
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer)
      }
      resolve()
    }

    child.once("exit", finish)
    child.once("close", finish)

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
    }, CHILD_SHUTDOWN_GRACE_MS)
  })
}

function buildWslBootstrapScript(wslServerEntry: string): string {
  const quotedEntry = quotePosixShellArg(wslServerEntry)
  /*
   * Non-interactive `bash -lc` may not source `~/.bashrc` where nvm/fnm/volta live.
   * Probe common user Node managers before verifying Node >= 22 and launching Loreloom.
   */
  return [
    'if ! command -v node >/dev/null 2>&1; then [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; fi',
    'if ! command -v node >/dev/null 2>&1 && [ -d "$HOME/.volta/bin" ]; then export PATH="$HOME/.volta/bin:$PATH"; fi',
    'if ! command -v node >/dev/null 2>&1 && [ -d "$HOME/.local/share/fnm" ]; then export PATH="$HOME/.local/share/fnm:$PATH"; eval "$(fnm env 2>/dev/null)" || true; fi',
    'if ! command -v node >/dev/null 2>&1; then echo "LORELOOM_WSL_NODE_MISSING: Node.js 22+ is not installed in this WSL distro." >&2; exit 127; fi',
    "NODE_MAJOR=$(node -p \"Number(process.versions.node.split('.')[0])\" 2>/dev/null || echo 0)",
    'if [ "$NODE_MAJOR" -lt 22 ]; then echo "LORELOOM_WSL_NODE_VERSION: Found Node.js $(node -v), but Loreloom requires Node.js 22+ inside WSL." >&2; exit 126; fi',
    `exec node ${quotedEntry} --port 0 --mode production`,
  ].join("; ")
}

function formatWslStartupError(distro: string, detail: string, stderrText: string): Error {
  const trimmedStderr = stderrText.trim()
  if (trimmedStderr.includes("LORELOOM_WSL_NODE_MISSING")) {
    return new Error(
      `Could not start Loreloom in WSL (${distro}): Node.js 22+ is not installed in that distro. Install Node.js 22+ in ${distro} and try again.`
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

  private activeBackend: ActiveBackendHandle | null = null
  private switching = false
  private operationQueue: Promise<void> = Promise.resolve()

  constructor(options: BackendManagerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.serverEntryPath = options.serverEntryPath
    this.clientDistDir = options.clientDistDir
    this.startLocalServer = options.startLocalServer ?? (opts => startServer(opts))
    this.execWslList = options.execWslList ?? defaultExecWslList
    this.spawnProcess = options.spawnProcess ?? spawn
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_WSL_STARTUP_TIMEOUT_MS
  }

  /** Returns the current active backend target, loopback URL, and host capabilities. */
  getState(): BackendState {
    return {
      target: this.activeBackend?.target ?? { kind: "local" },
      url: this.activeBackend?.url ?? "",
      port: this.activeBackend?.port ?? 0,
      platform: this.platform,
      wslSupported: this.platform === "win32",
      switching: this.switching,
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

    return this.enqueue(async () => {
      if (this.activeBackend && isSameBackendTarget(this.activeBackend.target, target)) {
        return this.getState()
      }

      this.switching = true
      try {
        const nextBackend =
          target.kind === "local" ? await this.bootLocalBackend() : await this.bootWslBackend(target.distro)
        const previousBackend = this.activeBackend
        this.activeBackend = nextBackend

        if (previousBackend) {
          await previousBackend.close().catch(error => {
            console.warn("Failed to close previous backend cleanly:", error)
          })
        }

        return this.getState()
      } finally {
        this.switching = false
      }
    })
  }

  /** Gracefully stops whichever backend (Local server or WSL child process) is active. */
  async close(): Promise<void> {
    await this.enqueue(async () => {
      const current = this.activeBackend
      this.activeBackend = null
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
    const wslServerEntry = windowsPathToWslPath(unpackedEntry)
    const bootstrapScript = buildWslBootstrapScript(wslServerEntry)

    const child = this.spawnProcess("wsl.exe", ["-d", distro, "--", "bash", "-lc", bootstrapScript], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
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
        void terminateChildProcess(child, this.platform)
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
            settled = true
            cleanupListeners()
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
        // Check any trailing partial stdout line without a newline before reporting failure.
        if (stdoutBuffer) {
          const parsed = parseServerReadyLine(stdoutBuffer)
          if (parsed) {
            settled = true
            cleanupListeners()
            resolve({ url: parsed.url, port: parsed.port })
            return
          }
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

    // Clear active handle if the WSL child exits unexpectedly after startup.
    child.once("exit", () => {
      if (this.activeBackend?.url === ready.url) {
        this.activeBackend = null
      }
    })

    return {
      target: { kind: "wsl", distro },
      url: ready.url,
      port: ready.port,
      close: () => terminateChildProcess(child, this.platform),
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(task, task)
    this.operationQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}
