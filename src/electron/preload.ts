import { contextBridge, ipcRenderer } from "electron"
import type { IpcRendererEvent } from "electron"
import type {
  BackendState,
  BackendTarget,
  CliPathStatus,
  DesktopBridge,
  DesktopErrorReport,
  DesktopIpcChannelMap,
  DesktopOpenFileTarget,
  DesktopRendererErrorReport,
  DesktopRetryResult,
  WslDistroListResult,
} from "../shared/desktop-types.js"

/*
 * Keep channel literals compile-time checked against DESKTOP_IPC_CHANNELS without runtime
 * relative imports so this preload runs cleanly with Electron sandbox: true.
 */
const CHANNELS: DesktopIpcChannelMap = {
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
}

const desktopBridge: DesktopBridge = {
  isElectron: true,
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke(CHANNELS.pickFolder) as Promise<string | null>,
  pickFile: () => ipcRenderer.invoke(CHANNELS.pickFile) as Promise<DesktopOpenFileTarget | null>,
  getBackendState: () => ipcRenderer.invoke(CHANNELS.getBackendState) as Promise<BackendState>,
  listWslDistros: () => ipcRenderer.invoke(CHANNELS.listWslDistros) as Promise<WslDistroListResult>,
  switchBackend: (target: BackendTarget) => ipcRenderer.invoke(CHANNELS.switchBackend, target) as Promise<BackendState>,
  setZoomFactor: (factor: number) => ipcRenderer.invoke(CHANNELS.setZoomFactor, factor) as Promise<void>,
  consumePendingOpenFile: () =>
    ipcRenderer.invoke(CHANNELS.consumePendingOpenFile) as Promise<DesktopOpenFileTarget | null>,
  getCliPathStatus: () => ipcRenderer.invoke(CHANNELS.getCliPathStatus) as Promise<CliPathStatus>,
  installCliInPath: () => ipcRenderer.invoke(CHANNELS.installCliInPath) as Promise<CliPathStatus>,
  reportRendererError: (entry: DesktopRendererErrorReport) => {
    ipcRenderer.send(CHANNELS.reportRendererError, entry)
  },
  getErrorReport: () => ipcRenderer.invoke(CHANNELS.getErrorReport) as Promise<DesktopErrorReport>,
  retryFromErrorScreen: () => ipcRenderer.invoke(CHANNELS.retryFromErrorScreen) as Promise<DesktopRetryResult>,
  copyToClipboard: (text: string) => ipcRenderer.invoke(CHANNELS.copyToClipboard, text) as Promise<void>,
  openLogsFolder: () => ipcRenderer.invoke(CHANNELS.openLogsFolder) as Promise<void>,
  quitApp: () => ipcRenderer.invoke(CHANNELS.quitApp) as Promise<void>,
  onOpenFile: (listener: (target: DesktopOpenFileTarget) => void) => {
    const wrapped = (_event: IpcRendererEvent, target: DesktopOpenFileTarget): void => {
      listener(target)
    }
    ipcRenderer.on(CHANNELS.openFile, wrapped)
    return () => {
      ipcRenderer.removeListener(CHANNELS.openFile, wrapped)
    }
  },
  onBackendStateChanged: (listener: (state: BackendState) => void) => {
    const wrapped = (_event: IpcRendererEvent, state: BackendState): void => {
      listener(state)
    }
    ipcRenderer.on(CHANNELS.backendStateChanged, wrapped)
    return () => {
      ipcRenderer.removeListener(CHANNELS.backendStateChanged, wrapped)
    }
  },
}

contextBridge.exposeInMainWorld("loreloomDesktop", desktopBridge)
