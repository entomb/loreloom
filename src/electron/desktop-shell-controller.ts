import fsp from "node:fs/promises"
import type { BackendState, BackendTarget, WslDistroListResult } from "../shared/desktop-types.js"
import { MAX_UI_SCALE, MIN_UI_SCALE } from "../shared/settings-schema.js"
import { atomicWriteJsonFile } from "../server/lib/atomic-fs.js"
import type { BackendLifecycleEvent } from "./backend-manager.js"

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
  openExternal: (url: string) => Promise<void> | void
  showOpenDirectoryDialog: () => Promise<string | null>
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

export interface DesktopShellControllerOptions {
  backendManager: DesktopBackendSupervisor
  stateStore: DesktopStateStore
  windowHost: DesktopWindowHost
  /** Schedules post-IPC navigation (defaults to `setTimeout(fn, 0)` so the IPC reply settles first). */
  scheduleNavigation?: (callback: () => void) => void
  logger?: Pick<Console, "warn">
}

export interface WillNavigateDecision {
  allow: boolean
  openExternal: boolean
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
  private readonly scheduleNavigation: (callback: () => void) => void
  private readonly logger: Pick<Console, "warn">
  private readonly unsubscribeBackend: () => void

  private allowedOrigin: string | null = null

  constructor(options: DesktopShellControllerOptions) {
    this.backendManager = options.backendManager
    this.stateStore = options.stateStore
    this.windowHost = options.windowHost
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
    const state = await this.bootTargetWithFallback(savedTarget)
    this.allowedOrigin = parseUrlOrigin(state.url)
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
      this.scheduleNavigation(() => {
        void this.windowHost.loadURL(nextState.url)
      })
    }

    return nextState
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
