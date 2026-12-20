/** Selected host environment running Loreloom's local Node.js backend. */
export type BackendTarget = { kind: "local" } | { kind: "wsl"; distro: string }

/** Lifecycle status of the active Electron-managed Loreloom backend. */
export type BackendStatus = "running" | "switching" | "crashed"

/** Active backend status exposed by the Electron main process to the renderer. */
export interface BackendState {
  target: BackendTarget
  url: string
  port: number
  platform: string
  wslSupported: boolean
  switching: boolean
  status: BackendStatus
  crashError: string | null
}

/** Result returned when enumerating installed WSL distributions on Windows. */
export interface WslDistroListResult {
  supported: boolean
  distros: string[]
  error: string | null
}

/** Resolved Markdown file or workspace folder target passed from the OS shell ("Open With" or CLI argument). */
export interface DesktopOpenFileTarget {
  /** Absolute file or folder path in the active backend's filesystem (POSIX path when WSL backend is active). */
  absoluteFilePath: string
  /** Suggested workspace folder (nearest ancestor containing `.loreloom/workspace.json`, parent folder, or target folder). */
  workspacePath: string
  /** Workspace-relative POSIX path to the Markdown file inside `workspacePath`, or `null` when opening a folder. */
  relativeFilePath: string | null
}

/** Status of the optional in-app `loreloom` shell command installation (macOS `.dmg` and Linux `.AppImage`). */
export interface CliPathStatus {
  /** True only on packaged desktop builds without an OS installer PATH hook (macOS, Linux AppImage). */
  supported: boolean
  /** True when a `loreloom` executable is resolvable on `PATH` or installed at the managed symlink path. */
  installed: boolean
  /** Existing or target symlink path (for example `/usr/local/bin/loreloom` or `~/.local/bin/loreloom`). */
  commandPath: string | null
  /** True when installed into a user bin directory (such as `~/.local/bin`) that is not yet in `PATH`. */
  needsPathExport: boolean
}

/** Structured diagnostics shown by the Electron crash recovery screen. */
export interface DesktopErrorReport {
  title: string
  message: string
  details: string
  timestamp: string
  logFilePath: string | null
  logs: string
}

/** Result returned when the crash recovery screen asks the shell to retry startup. */
export interface DesktopRetryResult {
  ok: boolean
  error?: string
}

/** Renderer-originated diagnostic forwarded to the Electron main-process log. */
export interface DesktopRendererErrorReport {
  kind: "error" | "unhandledrejection" | "boot-timeout"
  message: string
  stack?: string
  source?: string
}

/** Canonical IPC channel names shared between Electron main and preload. */
export const DESKTOP_IPC_CHANNELS = {
  pickFolder: "loreloom:pick-folder",
  pickFile: "loreloom:pick-file",
  getBackendState: "loreloom:backend-state",
  listWslDistros: "loreloom:list-wsl-distros",
  switchBackend: "loreloom:switch-backend",
  backendStateChanged: "loreloom:backend-state-changed",
  setZoomFactor: "loreloom:set-zoom-factor",
  consumePendingOpenFile: "loreloom:consume-pending-open-file",
  openFile: "loreloom:open-file",
  getCliPathStatus: "loreloom:get-cli-path-status",
  installCliInPath: "loreloom:install-cli-in-path",
  reportRendererError: "loreloom:report-renderer-error",
  getErrorReport: "loreloom:get-error-report",
  retryFromErrorScreen: "loreloom:retry-from-error-screen",
  copyToClipboard: "loreloom:copy-to-clipboard",
  openLogsFolder: "loreloom:open-logs-folder",
  quitApp: "loreloom:quit-app",
} as const

export type DesktopIpcChannelMap = typeof DESKTOP_IPC_CHANNELS

/** Safe Electron desktop bridge exposed via contextBridge at `window.loreloomDesktop`. */
export interface DesktopBridge {
  readonly isElectron: true
  readonly platform: string
  pickFolder: () => Promise<string | null>
  pickFile?: () => Promise<DesktopOpenFileTarget | null>
  getBackendState: () => Promise<BackendState>
  listWslDistros: () => Promise<WslDistroListResult>
  switchBackend: (target: BackendTarget) => Promise<BackendState>
  setZoomFactor: (factor: number) => Promise<void>
  consumePendingOpenFile: () => Promise<DesktopOpenFileTarget | null>
  onOpenFile: (listener: (target: DesktopOpenFileTarget) => void) => () => void
  onBackendStateChanged: (listener: (state: BackendState) => void) => () => void
  getCliPathStatus?: () => Promise<CliPathStatus>
  installCliInPath?: () => Promise<CliPathStatus>
  /** Reports an uncaught renderer error or boot timeout to the main-process diagnostic log. */
  reportRendererError?: (entry: DesktopRendererErrorReport) => void
  /** Returns the current fatal error details and full diagnostic log for the crash screen. */
  getErrorReport?: () => Promise<DesktopErrorReport>
  /** Retries backend startup / page load after a fatal error. */
  retryFromErrorScreen?: () => Promise<DesktopRetryResult>
  /** Writes text to the OS clipboard from the main process (bypasses renderer permission prompts). */
  copyToClipboard?: (text: string) => Promise<void>
  /** Reveals the main-process log file in the OS file manager. */
  openLogsFolder?: () => Promise<void>
  /** Quits the desktop shell from the crash recovery screen. */
  quitApp?: () => Promise<void>
}
