import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron"
import type { BackendTarget } from "../shared/desktop-types.js"
import { DESKTOP_IPC_CHANNELS } from "../shared/desktop-types.js"
import { BackendManager } from "./backend-manager.js"

const DESKTOP_STATE_FILENAME = "desktop-state.json"
const WINDOW_BACKGROUND_COLOR = "#141210"
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

interface PersistedDesktopState {
  version: 1
  target: BackendTarget
}

function getDesktopStatePath(): string {
  return path.join(app.getPath("userData"), DESKTOP_STATE_FILENAME)
}

function isValidBackendTarget(value: unknown): value is BackendTarget {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.kind === "local") {
    return true
  }
  return record.kind === "wsl" && typeof record.distro === "string" && record.distro.trim().length > 0
}

async function readSavedBackendTarget(): Promise<BackendTarget> {
  try {
    const raw = await fsp.readFile(getDesktopStatePath(), "utf8")
    const parsed = JSON.parse(raw) as Partial<PersistedDesktopState>
    if (isValidBackendTarget(parsed.target)) {
      if (parsed.target.kind === "wsl" && process.platform !== "win32") {
        return { kind: "local" }
      }
      return parsed.target
    }
  } catch {
    // Missing or unreadable desktop state falls back to Local mode.
  }
  return { kind: "local" }
}

async function saveBackendTarget(target: BackendTarget): Promise<void> {
  try {
    const statePath = getDesktopStatePath()
    await fsp.mkdir(path.dirname(statePath), { recursive: true })
    const payload: PersistedDesktopState = { version: 1, target }
    await fsp.writeFile(statePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  } catch (error) {
    console.warn("Unable to persist Electron backend preference:", error)
  }
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function isExternalWebUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !isLoopbackHttpUrl(rawUrl)
  } catch {
    return false
  }
}

function resolveWindowIconPath(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [path.resolve(currentDir, "../../build/icon.png"), path.resolve(process.resourcesPath, "icon.png")]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

function handleProcessSignal(): void {
  app.quit()
}

const singleInstanceLock = app.requestSingleInstanceLock()

if (!singleInstanceLock) {
  app.quit()
} else {
  const backendManager = new BackendManager()
  let mainWindow: BrowserWindow | null = null
  let isQuitting = false
  let cleanupCompleted = false

  const createMainWindow = (backendUrl: string): BrowserWindow => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url))
    const preloadPath = path.join(currentDir, "preload.cjs")
    const iconPath = resolveWindowIconPath()

    const win = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 960,
      minHeight: 640,
      title: "Loreloom",
      backgroundColor: WINDOW_BACKGROUND_COLOR,
      show: false,
      autoHideMenuBar: process.platform !== "darwin",
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    })

    win.once("ready-to-show", () => {
      win.show()
    })

    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null
      }
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalWebUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: "deny" }
    })

    win.webContents.on("will-navigate", (event, url) => {
      if (isLoopbackHttpUrl(url)) {
        return
      }
      event.preventDefault()
      if (isExternalWebUrl(url)) {
        void shell.openExternal(url)
      }
    })

    void win.loadURL(backendUrl)
    mainWindow = win
    return win
  }

  const registerIpcHandlers = (): void => {
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickFolder, async (): Promise<string | null> => {
      const options: Electron.OpenDialogOptions = {
        title: "Open Workspace Folder",
        properties: ["openDirectory"],
      }
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) {
        return null
      }
      return result.filePaths[0] ?? null
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.getBackendState, () => backendManager.getState())

    ipcMain.handle(DESKTOP_IPC_CHANNELS.listWslDistros, () => backendManager.listWslDistros())

    ipcMain.handle(DESKTOP_IPC_CHANNELS.switchBackend, async (_event, rawTarget: unknown) => {
      if (!isValidBackendTarget(rawTarget)) {
        throw new Error("Invalid backend switch target.")
      }
      const previousUrl = backendManager.getState().url
      const nextState = await backendManager.switchBackend(rawTarget)
      await saveBackendTarget(nextState.target)
      if (mainWindow && !mainWindow.isDestroyed() && nextState.url && nextState.url !== previousUrl) {
        // Defer navigation one tick so the IPC response settles cleanly before tearing down the previous renderer.
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            void mainWindow.loadURL(nextState.url)
          }
        }, 0)
      }
      return nextState
    })
  }

  app.on("second-instance", () => {
    if (!mainWindow) {
      return
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.focus()
  })

  app.on("before-quit", event => {
    if (cleanupCompleted) {
      return
    }
    event.preventDefault()
    if (isQuitting) {
      return
    }
    isQuitting = true
    void backendManager
      .close()
      .catch(error => {
        console.error("Failed to close Loreloom backend cleanly:", error)
      })
      .finally(() => {
        cleanupCompleted = true
        app.quit()
      })
  })

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit()
    }
  })

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const currentUrl = backendManager.getState().url
      if (currentUrl) {
        createMainWindow(currentUrl)
      }
    }
  })

  process.on("SIGINT", handleProcessSignal)
  process.on("SIGTERM", handleProcessSignal)

  void app
    .whenReady()
    .then(async () => {
      registerIpcHandlers()

      const savedTarget = await readSavedBackendTarget()
      let state = null
      try {
        state = await backendManager.start(savedTarget)
      } catch (error) {
        if (savedTarget.kind === "wsl") {
          console.warn(
            `Saved WSL backend (${savedTarget.distro}) unavailable on startup; falling back to Local mode:`,
            error
          )
          state = await backendManager.start({ kind: "local" })
          await saveBackendTarget({ kind: "local" })
        } else {
          throw error
        }
      }

      createMainWindow(state.url)
    })
    .catch(error => {
      console.error("Failed to launch Loreloom desktop shell:", error)
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox("Loreloom Failed to Start", message)
      app.quit()
    })
}
