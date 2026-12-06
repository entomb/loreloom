import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron"
import { DESKTOP_IPC_CHANNELS } from "../shared/desktop-types.js"
import { BackendManager } from "./backend-manager.js"
import { CliPathInstaller } from "./cli-path-installer.js"
import { DesktopShellController, extractCliLaunchArg, FileDesktopStateStore } from "./desktop-shell-controller.js"

const DESKTOP_STATE_FILENAME = "desktop-state.json"
const WINDOW_BACKGROUND_COLOR = "#141210"

function resolveWindowIconPath(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(currentDir, "../../src/electron/assets/icon.png"),
    path.resolve(process.resourcesPath, "icon.png"),
  ]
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

  const stateStore = new FileDesktopStateStore(path.join(app.getPath("userData"), DESKTOP_STATE_FILENAME))
  const cliPathInstaller = new CliPathInstaller({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  })
  const controller = new DesktopShellController({
    backendManager,
    stateStore,
    cliPathInstaller,
    windowHost: {
      loadURL: url => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          return mainWindow.loadURL(url)
        }
        return undefined
      },
      sendBackendStateChanged: state => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(DESKTOP_IPC_CHANNELS.backendStateChanged, state)
        }
      },
      sendOpenFile: target => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) {
            mainWindow.restore()
          }
          mainWindow.focus()
          mainWindow.webContents.send(DESKTOP_IPC_CHANNELS.openFile, target)
        }
      },
      openExternal: url => shell.openExternal(url),
      showOpenDirectoryDialog: async () => {
        const options: Electron.OpenDialogOptions = {
          title: "Open Folder",
          properties: ["openDirectory"],
        }
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, options)
          : await dialog.showOpenDialog(options)
        if (result.canceled || result.filePaths.length === 0) {
          return null
        }
        return result.filePaths[0] ?? null
      },
      showOpenFileDialog: async () => {
        const options: Electron.OpenDialogOptions = {
          title: "Open Markdown File",
          properties: ["openFile"],
          filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
        }
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, options)
          : await dialog.showOpenDialog(options)
        if (result.canceled || result.filePaths.length === 0) {
          return null
        }
        return result.filePaths[0] ?? null
      },
      setZoomFactor: factor => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.setZoomFactor(factor)
        }
      },
    },
  })

  const installSessionSecurity = (): void => {
    // Deny all browser permission requests (camera, microphone, geolocation, notifications, etc.).
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })

    // Attach strict Content-Security-Policy headers to responses served by the active loopback backend.
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const csp = controller.buildContentSecurityPolicy()
      if (!csp || !controller.isAllowedNavigation(details.url)) {
        callback({ responseHeaders: details.responseHeaders })
        return
      }

      const nextHeaders: Record<string, string | string[]> = {}
      if (details.responseHeaders) {
        for (const [key, value] of Object.entries(details.responseHeaders)) {
          if (key.toLowerCase() !== "content-security-policy") {
            nextHeaders[key] = value
          }
        }
      }
      nextHeaders["Content-Security-Policy"] = [csp]
      callback({ responseHeaders: nextHeaders })
    })
  }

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

    win.webContents.setWindowOpenHandler(({ url }) => controller.handleWindowOpen(url))

    win.webContents.on("will-navigate", (event, url) => {
      const decision = controller.handleWillNavigate(url)
      if (decision.allow) {
        return
      }
      event.preventDefault()
      if (decision.openExternal) {
        void shell.openExternal(url)
      }
    })

    // Confirm before discarding unsaved edits when the renderer cancels `beforeunload`.
    win.webContents.on("will-prevent-unload", event => {
      const choice = dialog.showMessageBoxSync(win, {
        type: "warning",
        buttons: ["Discard Changes", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        title: "Unsaved Changes",
        message: "You have unsaved changes.",
        detail: "Your latest edits have not been saved to disk. Close without saving?",
      })
      if (choice === 0) {
        event.preventDefault()
      }
    })

    void win.loadURL(backendUrl)
    mainWindow = win
    return win
  }

  const registerIpcHandlers = (): void => {
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickFolder, event => controller.handlePickFolder(event.senderFrame?.url))
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickFile, event => controller.handlePickFile(event.senderFrame?.url))
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getBackendState, event =>
      controller.handleGetBackendState(event.senderFrame?.url)
    )
    ipcMain.handle(DESKTOP_IPC_CHANNELS.listWslDistros, event =>
      controller.handleListWslDistros(event.senderFrame?.url)
    )
    ipcMain.handle(DESKTOP_IPC_CHANNELS.switchBackend, (event, rawTarget: unknown) =>
      controller.handleSwitchBackend(event.senderFrame?.url, rawTarget)
    )
    ipcMain.handle(DESKTOP_IPC_CHANNELS.setZoomFactor, (event, rawFactor: unknown) => {
      controller.handleSetZoomFactor(event.senderFrame?.url, rawFactor)
    })
    ipcMain.handle(DESKTOP_IPC_CHANNELS.consumePendingOpenFile, event =>
      controller.handleConsumePendingOpenFile(event.senderFrame?.url)
    )
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getCliPathStatus, event =>
      controller.handleGetCliPathStatus(event.senderFrame?.url)
    )
    ipcMain.handle(DESKTOP_IPC_CHANNELS.installCliInPath, event =>
      controller.handleInstallCliInPath(event.senderFrame?.url)
    )
  }

  // Register macOS Finder "Open With" handler before `whenReady` so cold-start file opens are captured.
  app.on("open-file", (event, filePath) => {
    event.preventDefault()
    void controller.queueOpenFileFromPath(filePath)
  })

  app.on("second-instance", (_event, commandLine, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore()
      }
      mainWindow.focus()
    }
    const launchArg = extractCliLaunchArg(commandLine, {
      isPackaged: app.isPackaged,
      workingDirectory,
    })
    if (launchArg) {
      void controller
        .queueOpenFileFromPath(launchArg.rawPath, workingDirectory, { wslDistro: launchArg.wslDistro })
        .catch(error => {
          console.warn("Failed to open CLI path in second-instance:", error)
        })
    }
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
    void controller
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

  const startupLaunchArg = extractCliLaunchArg(process.argv, { isPackaged: app.isPackaged })
  if (startupLaunchArg) {
    void controller.queueOpenFileFromPath(startupLaunchArg.rawPath, undefined, {
      wslDistro: startupLaunchArg.wslDistro,
    })
  }

  void app
    .whenReady()
    .then(async () => {
      installSessionSecurity()
      registerIpcHandlers()
      const state = await controller.start()
      createMainWindow(state.url)
    })
    .catch(error => {
      console.error("Failed to launch Loreloom desktop shell:", error)
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox("Loreloom Failed to Start", message)
      app.quit()
    })
}
