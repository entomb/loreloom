import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type {
  BackendState,
  BackendTarget,
  CliPathStatus,
  DesktopOpenFileTarget,
  WslDistroListResult,
} from "../shared/desktop-types.js"
import { MAX_UI_SCALE, MIN_UI_SCALE } from "../shared/settings-schema.js"
import { atomicWriteJsonFile } from "../server/lib/atomic-fs.js"
import type { BackendLifecycleEvent } from "./backend-manager.js"
import { extractWslDistroFromUncPath, windowsPathToWslPath } from "./wsl-utils.js"

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

interface PersistedDesktopState {
  version: 1
  target: BackendTarget
}

/** Narrow persistence contract for reading and saving the preferred Electron backend target. */
export interface DesktopStateStore {
  readTarget: () => Promise<BackendTarget>
  saveTarget: (target: BackendTarget) => Promise<void>
}

/** Narrow Electron BrowserWindow adapter so `DesktopShellController` stays headless and unit-testable. */
export interface DesktopWindowHost {
  loadURL: (url: string) => Promise<void> | void
  sendBackendStateChanged: (state: BackendState) => void
  sendOpenFile: (target: DesktopOpenFileTarget) => void
  openExternal: (url: string) => Promise<void> | void
  showOpenDirectoryDialog: () => Promise<string | null>
  showOpenFileDialog?: () => Promise<string | null>
  setZoomFactor: (factor: number) => void
}

/** Minimal `BackendManager` surface consumed by `DesktopShellController`. */
export interface DesktopBackendSupervisor {
  getState: () => BackendState
  start: (initialTarget?: BackendTarget) => Promise<BackendState>
  switchBackend: (rawTarget: BackendTarget) => Promise<BackendState>
  listWslDistros: () => Promise<WslDistroListResult>
  subscribe: (listener: (event: BackendLifecycleEvent) => void) => () => void
  close: () => Promise<void>
}

/** Optional in-app `PATH` installer contract (used on macOS `.dmg` and Linux `.AppImage`). */
export interface DesktopCliPathInstaller {
  getStatus: () => Promise<CliPathStatus>
  install: () => Promise<CliPathStatus>
}

export interface DesktopShellControllerOptions {
  backendManager: DesktopBackendSupervisor
  stateStore: DesktopStateStore
  windowHost: DesktopWindowHost
  cliPathInstaller?: DesktopCliPathInstaller
  /** Schedules post-IPC navigation (defaults to `setTimeout(fn, 0)` so the IPC reply settles first). */
  scheduleNavigation?: (callback: () => void) => void
  logger?: Pick<Console, "warn">
}

/** Parsed positional CLI open request (Markdown file or workspace folder) with optional `--wsl` distro. */
export interface CliLaunchRequest {
  rawPath: string
  wslDistro: string | null
}

export interface WillNavigateDecision {
  allow: boolean
  openExternal: boolean
}

/** Returns true when `rawPath` ends with `.md` or `.markdown` and contains no NUL bytes. */
export function isSupportedMarkdownFilePath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes("\0")) {
    return false
  }
  const lower = trimmed.toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".markdown")
}

function normalizeCliPathArg(
  rawArg: string,
  options: { workingDirectory?: string; preservePosixPath?: boolean } = {}
): string | null {
  const trimmed = rawArg.trim()
  if (!trimmed || trimmed.includes("\0")) {
    return null
  }
  if (trimmed.toLowerCase().startsWith("file://")) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return null
    }
  }
  if (
    path.isAbsolute(trimmed) ||
    /^(?:\\\\|\/\/)[a-zA-Z0-9._$-]+/.test(trimmed) ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    (options.preservePosixPath && trimmed.startsWith("/"))
  ) {
    return trimmed
  }
  return path.resolve(options.workingDirectory ?? process.cwd(), trimmed)
}

function normalizeFileArg(rawArg: string, workingDirectory?: string): string | null {
  const normalized = normalizeCliPathArg(rawArg, { workingDirectory })
  if (!normalized || !isSupportedMarkdownFilePath(normalized)) {
    return null
  }
  return normalized
}

/**
 * Extracts the first `.md` or `.markdown` file argument from an Electron `argv` array
 * (ignoring executable, app entry script in unpackaged dev runs, and `--flags`).
 */
export function extractMarkdownFileArg(
  argv: readonly string[],
  options: { isPackaged?: boolean; workingDirectory?: string } = {}
): string | null {
  const startIndex = options.isPackaged ? 1 : 2
  for (let index = startIndex; index < argv.length; index += 1) {
    const raw = argv[index]
    if (!raw || raw === "--" || raw.startsWith("-")) {
      continue
    }
    const normalized = normalizeFileArg(raw, options.workingDirectory)
    if (normalized) {
      return normalized
    }
  }
  return null
}

/**
 * Extracts a CLI launch target (Markdown file or workspace folder) and optional `--wsl <distro>`
 * flag from an Electron `argv` array. Skips flags and unpackaged dev entry arguments.
 */
export function extractCliLaunchArg(
  argv: readonly string[],
  options: { isPackaged?: boolean; workingDirectory?: string } = {}
): CliLaunchRequest | null {
  const startIndex = options.isPackaged ? 1 : 2
  let wslDistro: string | null = null
  let positionalRaw: string | null = null

  for (let index = startIndex; index < argv.length; index += 1) {
    const raw = argv[index]
    if (!raw) {
      continue
    }
    if (raw === "--wsl") {
      const next = argv[index + 1]?.trim()
      if (next && !next.startsWith("-")) {
        wslDistro = next
        index += 1
      }
      continue
    }
    if (raw.startsWith("--wsl=")) {
      const value = raw.slice("--wsl=".length).trim()
      if (value) {
        wslDistro = value
      }
      continue
    }
    if (raw === "--" || raw.startsWith("-")) {
      continue
    }
    if (!positionalRaw) {
      positionalRaw = raw
    }
  }

  if (!positionalRaw) {
    return null
  }

  const normalized = normalizeCliPathArg(positionalRaw, {
    workingDirectory: options.workingDirectory,
    preservePosixPath: Boolean(wslDistro),
  })
  if (!normalized) {
    return null
  }

  return {
    rawPath: normalized,
    wslDistro: wslDistro ?? extractWslDistroFromUncPath(normalized),
  }
}

async function findNearestLoreloomWorkspace(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir)
  for (let depth = 0; depth < 32; depth += 1) {
    const marker = path.join(current, ".loreloom", "workspace.json")
    try {
      const stat = await fsp.stat(marker)
      if (stat.isFile()) {
        return current
      }
    } catch {
      // No marker at this level; keep walking upward.
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return null
}

/**
 * Resolves an OS-supplied Markdown file or folder path into a workspace + optional relative POSIX
 * file target. Translates Windows/WSL UNC paths when the active backend runs inside WSL.
 */
export async function resolveOpenFileTarget(
  rawFilePath: string,
  backendTarget: BackendTarget,
  workingDirectory?: string
): Promise<DesktopOpenFileTarget | null> {
  const normalized = normalizeCliPathArg(rawFilePath, {
    workingDirectory,
    preservePosixPath: backendTarget.kind === "wsl",
  })
  if (!normalized) {
    return null
  }

  if (backendTarget.kind === "wsl") {
    try {
      const wslPath = windowsPathToWslPath(normalized, { expectedDistro: backendTarget.distro })
      if (isSupportedMarkdownFilePath(wslPath)) {
        const workspacePath = path.posix.dirname(wslPath)
        const relativeFilePath = path.posix.basename(wslPath)
        if (!workspacePath || !relativeFilePath) {
          return null
        }
        return {
          absoluteFilePath: wslPath,
          workspacePath,
          relativeFilePath,
        }
      }

      // Check filesystem stat when accessible (e.g. Windows UNC \\wsl.localhost\...) to reject non-Markdown files.
      try {
        const stat = await fsp.stat(normalized)
        if (stat.isDirectory()) {
          return {
            absoluteFilePath: wslPath,
            workspacePath: wslPath,
            relativeFilePath: null,
          }
        }
        return null
      } catch {
        // If stat is unavailable from the host, allow extensionless folder paths and reject non-Markdown file extensions.
        if (path.posix.extname(wslPath)) {
          return null
        }
        return {
          absoluteFilePath: wslPath,
          workspacePath: wslPath,
          relativeFilePath: null,
        }
      }
    } catch {
      return null
    }
  }

  const absPath = path.resolve(normalized)
  let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null
  try {
    stat = await fsp.stat(absPath)
  } catch {
    return null
  }

  if (stat.isDirectory()) {
    return {
      absoluteFilePath: absPath,
      workspacePath: absPath,
      relativeFilePath: null,
    }
  }

  if (!stat.isFile() || !isSupportedMarkdownFilePath(absPath)) {
    return null
  }

  const parentDir = path.dirname(absPath)
  const ancestorWorkspace = await findNearestLoreloomWorkspace(parentDir)
  const workspacePath = ancestorWorkspace ?? parentDir
  const relativeFilePath = path.relative(workspacePath, absPath).split(path.sep).join("/")
  if (!relativeFilePath || relativeFilePath.startsWith("..")) {
    return null
  }

  return {
    absoluteFilePath: absPath,
    workspacePath,
    relativeFilePath,
  }
}

/** Validates an untrusted value as a Local or named WSL `BackendTarget`. */
export function isValidBackendTarget(value: unknown): value is BackendTarget {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.kind === "local") {
    return true
  }
  return record.kind === "wsl" && typeof record.distro === "string" && record.distro.trim().length > 0
}

function parseUrlOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") {
    return null
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

/** Returns true for non-loopback `http:` or `https:` URLs eligible to open in the OS browser. */
export function isExternalWebUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false
    }
    return !LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Atomically persists the selected Electron backend target (`desktop-state.json`)
 * using temp-file + rename so crashes never corrupt user preferences.
 */
export class FileDesktopStateStore implements DesktopStateStore {
  private readonly filePath: string
  private readonly platform: NodeJS.Platform
  private readonly logger: Pick<Console, "warn">

  constructor(filePath: string, options: { platform?: NodeJS.Platform; logger?: Pick<Console, "warn"> } = {}) {
    this.filePath = filePath
    this.platform = options.platform ?? process.platform
    this.logger = options.logger ?? console
  }

  async readTarget(): Promise<BackendTarget> {
    try {
      const raw = await fsp.readFile(this.filePath, "utf8")
      const parsed = JSON.parse(raw) as Partial<PersistedDesktopState>
      if (isValidBackendTarget(parsed.target)) {
        if (parsed.target.kind === "wsl" && this.platform !== "win32") {
          return { kind: "local" }
        }
        return parsed.target
      }
    } catch {
      // Missing or unreadable desktop state falls back to Local mode.
    }
    return { kind: "local" }
  }

  async saveTarget(target: BackendTarget): Promise<void> {
    try {
      const payload: PersistedDesktopState = { version: 1, target }
      await atomicWriteJsonFile(this.filePath, payload)
    } catch (error) {
      this.logger.warn("Unable to persist Electron backend preference:", error)
    }
  }
}

/**
 * Headless Electron shell coordinator owning backend startup/fallback, exact-origin
 * navigation and IPC guards, strict CSP generation, and WSL crash propagation.
 */
export class DesktopShellController {
  private readonly backendManager: DesktopBackendSupervisor
  private readonly stateStore: DesktopStateStore
  private readonly windowHost: DesktopWindowHost
  private readonly cliPathInstaller: DesktopCliPathInstaller | null
  private readonly scheduleNavigation: (callback: () => void) => void
  private readonly logger: Pick<Console, "warn">
  private readonly unsubscribeBackend: () => void

  private allowedOrigin: string | null = null
  private pendingRawOpenFile: { filePath: string; workingDirectory?: string; wslDistro?: string | null } | null = null
  private pendingOpenFile: DesktopOpenFileTarget | null = null
  private rendererReadyForOpenFile = false

  constructor(options: DesktopShellControllerOptions) {
    this.backendManager = options.backendManager
    this.stateStore = options.stateStore
    this.windowHost = options.windowHost
    this.cliPathInstaller = options.cliPathInstaller ?? null
    this.scheduleNavigation =
      options.scheduleNavigation ??
      (callback => {
        setTimeout(callback, 0)
      })
    this.logger = options.logger ?? console

    this.unsubscribeBackend = this.backendManager.subscribe(event => {
      if (event.type === "crashed") {
        // Keep `allowedOrigin` pinned to the last loaded renderer origin so crash recovery IPC buttons stay authorized.
        this.windowHost.sendBackendStateChanged(event.state)
      }
    })
  }

  /** Returns the currently pinned loopback origin (`http://127.0.0.1:<port>`) or `null` before startup. */
  getAllowedOrigin(): string | null {
    return this.allowedOrigin
  }

  /**
   * Boots the saved backend target, falling back cleanly from unavailable WSL distros
   * to Local mode and persisting the fallback target atomically.
   */
  async start(): Promise<BackendState> {
    const savedTarget = await this.stateStore.readTarget()
    const requestedWslDistro =
      this.backendManager.getState().wslSupported && this.pendingRawOpenFile?.wslDistro
        ? this.pendingRawOpenFile.wslDistro
        : null
    const initialTarget: BackendTarget = requestedWslDistro ? { kind: "wsl", distro: requestedWslDistro } : savedTarget
    const state = await this.bootTargetWithFallback(initialTarget)
    if (requestedWslDistro && state.target.kind === "wsl") {
      await this.stateStore.saveTarget(state.target)
    }
    this.allowedOrigin = parseUrlOrigin(state.url)

    // Resolve any OS file/folder open request received before the backend finished booting.
    if (this.pendingRawOpenFile) {
      const queued = this.pendingRawOpenFile
      this.pendingRawOpenFile = null
      const resolved = await resolveOpenFileTarget(queued.filePath, state.target, queued.workingDirectory)
      if (resolved) {
        this.pendingOpenFile = resolved
      }
    }
    return state
  }

  private async bootTargetWithFallback(savedTarget: BackendTarget): Promise<BackendState> {
    try {
      return await this.backendManager.start(savedTarget)
    } catch (error) {
      if (savedTarget.kind === "wsl") {
        this.logger.warn(
          `Saved WSL backend (${savedTarget.distro}) unavailable on startup; falling back to Local mode:`,
          error
        )
        const fallbackState = await this.backendManager.start({ kind: "local" })
        await this.stateStore.saveTarget({ kind: "local" })
        return fallbackState
      }
      throw error
    }
  }

  /** Allows navigation strictly within the exact active backend origin (L5). */
  isAllowedNavigation(rawUrl: string): boolean {
    if (!this.allowedOrigin) {
      return false
    }
    const candidateOrigin = parseUrlOrigin(rawUrl)
    return candidateOrigin !== null && candidateOrigin === this.allowedOrigin
  }

  /** Authorizes IPC calls strictly from frames whose URL matches the active backend origin (NEW-8). */
  isAllowedIpcSender(senderUrl: string | null | undefined): boolean {
    if (!this.allowedOrigin) {
      return false
    }
    const senderOrigin = parseUrlOrigin(senderUrl)
    return senderOrigin !== null && senderOrigin === this.allowedOrigin
  }

  /** Decides whether `will-navigate` should proceed or open an external web URL via the OS shell. */
  handleWillNavigate(url: string): WillNavigateDecision {
    if (this.isAllowedNavigation(url)) {
      return { allow: true, openExternal: false }
    }
    return { allow: false, openExternal: isExternalWebUrl(url) }
  }

  /** Denies in-app popup windows while forwarding external web links to the OS browser. */
  handleWindowOpen(url: string): { action: "deny" } {
    if (isExternalWebUrl(url)) {
      void this.windowHost.openExternal(url)
    }
    return { action: "deny" }
  }

  /**
   * Builds a strict Content-Security-Policy header pinned to the active loopback backend origin.
   * Fonts are self-hosted; `script-src` allows inline only for the `index.html` zero-flash theme boot script.
   */
  buildContentSecurityPolicy(): string | null {
    if (!this.allowedOrigin) {
      return null
    }
    return [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self'",
      "img-src 'self' data: blob:",
      `connect-src 'self' ${this.allowedOrigin}`,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join("; ")
  }

  async handlePickFolder(senderUrl: string | null | undefined): Promise<string | null> {
    this.assertAllowedIpcSender(senderUrl)
    return this.windowHost.showOpenDirectoryDialog()
  }

  async handlePickFile(senderUrl: string | null | undefined): Promise<DesktopOpenFileTarget | null> {
    this.assertAllowedIpcSender(senderUrl)
    if (!this.windowHost.showOpenFileDialog) {
      return null
    }
    const selectedPath = await this.windowHost.showOpenFileDialog()
    if (!selectedPath) {
      return null
    }
    return resolveOpenFileTarget(selectedPath, this.backendManager.getState().target)
  }

  handleGetBackendState(senderUrl: string | null | undefined): BackendState {
    this.assertAllowedIpcSender(senderUrl)
    return this.backendManager.getState()
  }

  async handleListWslDistros(senderUrl: string | null | undefined): Promise<WslDistroListResult> {
    this.assertAllowedIpcSender(senderUrl)
    return this.backendManager.listWslDistros()
  }

  async handleSwitchBackend(senderUrl: string | null | undefined, rawTarget: unknown): Promise<BackendState> {
    this.assertAllowedIpcSender(senderUrl)
    if (!isValidBackendTarget(rawTarget)) {
      throw new Error("Invalid backend switch target.")
    }

    const previousUrl = this.backendManager.getState().url
    const nextState = await this.backendManager.switchBackend(rawTarget)
    await this.stateStore.saveTarget(nextState.target)

    // Pin the new allowed origin before navigating so `will-navigate` and CSP allow the new port immediately.
    const nextOrigin = parseUrlOrigin(nextState.url)
    if (nextOrigin) {
      this.allowedOrigin = nextOrigin
    }

    if (nextState.url && nextState.url !== previousUrl) {
      this.rendererReadyForOpenFile = false
      this.scheduleNavigation(() => {
        void this.windowHost.loadURL(nextState.url)
      })
    }

    return nextState
  }

  /**
   * Queues or immediately forwards an OS "Open With" / CLI file or folder request to the renderer.
   * Safe to call before `start()` (e.g. macOS cold-launch `open-file` events). When a WSL path or
   * `--wsl <distro>` is passed on Windows while another backend is active, switches to that distro.
   */
  async queueOpenFileFromPath(
    rawFilePath: string,
    workingDirectory?: string,
    options: { wslDistro?: string | null } = {}
  ): Promise<DesktopOpenFileTarget | null> {
    const targetWslDistro = options.wslDistro?.trim() || extractWslDistroFromUncPath(rawFilePath)
    if (!this.allowedOrigin) {
      this.pendingRawOpenFile = { filePath: rawFilePath, workingDirectory, wslDistro: targetWslDistro }
      return null
    }

    const currentState = this.backendManager.getState()
    if (
      targetWslDistro &&
      currentState.wslSupported &&
      (currentState.target.kind !== "wsl" || currentState.target.distro.toLowerCase() !== targetWslDistro.toLowerCase())
    ) {
      const previousUrl = currentState.url
      const nextState = await this.backendManager.switchBackend({ kind: "wsl", distro: targetWslDistro })
      await this.stateStore.saveTarget(nextState.target)
      const nextOrigin = parseUrlOrigin(nextState.url)
      if (nextOrigin) {
        this.allowedOrigin = nextOrigin
      }
      const target = await resolveOpenFileTarget(rawFilePath, nextState.target, workingDirectory)
      if (target) {
        this.pendingOpenFile = target
      }
      if (nextState.url && nextState.url !== previousUrl) {
        this.rendererReadyForOpenFile = false
        this.scheduleNavigation(() => {
          void this.windowHost.loadURL(nextState.url)
        })
      }
      return target
    }

    const target = await resolveOpenFileTarget(rawFilePath, currentState.target, workingDirectory)
    if (!target) {
      return null
    }
    if (this.rendererReadyForOpenFile) {
      this.windowHost.sendOpenFile(target)
    } else {
      this.pendingOpenFile = target
    }
    return target
  }

  /** Returns optional in-app `PATH` CLI status for authorized renderer frames. */
  async handleGetCliPathStatus(senderUrl: string | null | undefined): Promise<CliPathStatus> {
    this.assertAllowedIpcSender(senderUrl)
    if (!this.cliPathInstaller) {
      return { supported: false, installed: false, commandPath: null, needsPathExport: false }
    }
    return this.cliPathInstaller.getStatus()
  }

  /** Installs the packaged `loreloom` CLI symlink into `PATH` on macOS / Linux AppImage. */
  async handleInstallCliInPath(senderUrl: string | null | undefined): Promise<CliPathStatus> {
    this.assertAllowedIpcSender(senderUrl)
    if (!this.cliPathInstaller) {
      throw new Error("In-app PATH installation is not supported in this build.")
    }
    return this.cliPathInstaller.install()
  }

  /** Atomically consumes any pending startup file-open target once the authorized renderer mounts. */
  handleConsumePendingOpenFile(senderUrl: string | null | undefined): DesktopOpenFileTarget | null {
    this.assertAllowedIpcSender(senderUrl)
    this.rendererReadyForOpenFile = true
    const target = this.pendingOpenFile
    this.pendingOpenFile = null
    return target
  }

  /** Applies a clamped native Chromium zoom factor (`0.5`–`2.0`) for authorized renderer frames. */
  handleSetZoomFactor(senderUrl: string | null | undefined, rawFactor: unknown): void {
    this.assertAllowedIpcSender(senderUrl)
    if (typeof rawFactor !== "number" || !Number.isFinite(rawFactor)) {
      throw new Error("Invalid zoom factor.")
    }
    const minFactor = MIN_UI_SCALE / 100
    const maxFactor = MAX_UI_SCALE / 100
    const clamped = Math.max(minFactor, Math.min(maxFactor, rawFactor))
    this.windowHost.setZoomFactor(clamped)
  }

  /** Stops the backend and releases event subscriptions cleanly on app quit. */
  async close(): Promise<void> {
    this.unsubscribeBackend()
    await this.backendManager.close()
  }

  private assertAllowedIpcSender(senderUrl: string | null | undefined): void {
    if (!this.isAllowedIpcSender(senderUrl)) {
      throw new Error("Unauthorized Electron IPC sender origin.")
    }
  }
}
