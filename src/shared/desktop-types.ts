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

/** Canonical IPC channel names shared between Electron main and preload. */
export const DESKTOP_IPC_CHANNELS = {
  pickFolder: "loreloom:pick-folder",
  getBackendState: "loreloom:backend-state",
  listWslDistros: "loreloom:list-wsl-distros",
  switchBackend: "loreloom:switch-backend",
  backendStateChanged: "loreloom:backend-state-changed",
  setZoomFactor: "loreloom:set-zoom-factor",
} as const

export type DesktopIpcChannelMap = typeof DESKTOP_IPC_CHANNELS

/** Safe Electron desktop bridge exposed via contextBridge at `window.loreloomDesktop`. */
export interface DesktopBridge {
  readonly isElectron: true
  readonly platform: string
  pickFolder: () => Promise<string | null>
  getBackendState: () => Promise<BackendState>
  listWslDistros: () => Promise<WslDistroListResult>
  switchBackend: (target: BackendTarget) => Promise<BackendState>
  setZoomFactor: (factor: number) => Promise<void>
  onBackendStateChanged: (listener: (state: BackendState) => void) => () => void
}
