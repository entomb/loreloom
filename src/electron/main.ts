import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from "electron"
import { DESKTOP_IPC_CHANNELS } from "../shared/desktop-types.js"
import type { DesktopErrorReport, DesktopRendererErrorReport, DesktopRetryResult } from "../shared/desktop-types.js"
import { BackendManager } from "./backend-manager.js"
import { CliPathInstaller } from "./cli-path-installer.js"
import { buildCrashScreenUrl } from "./crash-screen.js"
import { DesktopShellController, extractCliLaunchArg, FileDesktopStateStore } from "./desktop-shell-controller.js"
import { DesktopErrorLog } from "./error-log.js"

const DESKTOP_STATE_FILENAME = "desktop-state.json"
const WINDOW_BACKGROUND_COLOR = "#141210"
const MAX_APP_LOAD_ATTEMPTS = 8
const MAX_CLIPBOARD_CHARS = 4_000_000

interface CrashState {
  title: string
  message: string
  details: string
  timestamp: string
}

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

/** Normalizes URLs differing only by a trailing slash so `did-fail-load` matches the loaded backend URL. */
function normalizeLoadUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")
    return `${parsed.origin}${pathname}${parsed.search}`
  } catch {
    return rawUrl.replace(/\/+$/, "")
  }
}

function errorDetails(error: unknown): { message: string; details: string } {
  if (error instanceof Error) {
    return { message: error.message || error.name, details: error.stack ?? "" }
  }
  return { message: String(error), details: "" }
}

function parseRendererErrorReport(raw: unknown): DesktopRendererErrorReport | null {
  if (typeof raw !== "object" || raw === null) {
    return null
  }
  const record = raw as Record<string, unknown>
  const kind = record.kind
  if (kind !== "error" && kind !== "unhandledrejection" && kind !== "boot-timeout") {
    return null
  }
  if (typeof record.message !== "string") {
    return null
  }
  return {
    kind,
    message: record.message.slice(0, 4_000),
    ...(typeof record.stack === "string" ? { stack: record.stack.slice(0, 16_000) } : {}),
    ...(typeof record.source === "string" ? { source: record.source.slice(0, 500) } : {}),
  }
}

function showWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) {
    return
  }
  if (win.isMinimized()) {
    win.restore()
  }
  win.show()
  win.focus()
}

function handleProcessSignal(): void {
  app.quit()
}

const singleInstanceLock = app.requestSingleInstanceLock()

if (!singleInstanceLock) {
  app.quit()
} else {
  const errorLog = new DesktopErrorLog({
    filePath: path.join(app.getPath("userData"), "logs", "loreloom-main.log"),
  })
  const backendManager = new BackendManager({
    onLog: (level, message) => {
      errorLog.append(level, "backend", message)
    },
  })
  let mainWindow: BrowserWindow | null = null
  let isQuitting = false
  let cleanupCompleted = false

  let crashState: CrashState | null = null
  let showingCrashScreen = false
  let expectedLoadUrl = ""
  let loadAttempt = 0
  let loadRetryTimer: ReturnType<typeof setTimeout> | null = null
  let loadGeneration = 0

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
          loadAppUrl(mainWindow, url)
        }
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

  const clearLoadRetry = (): void => {
    if (loadRetryTimer !== null) {
      clearTimeout(loadRetryTimer)
      loadRetryTimer = null
    }
  }

  const currentErrorReport = (): DesktopErrorReport => {
    const state: CrashState = crashState ?? {
      title: "Loreloom hit a fatal error",
      message: "The desktop shell entered the error screen unexpectedly.",
      details: "",
      timestamp: new Date().toISOString(),
    }
    const backendState = backendManager.getState()
    const logText = errorLog.toText()
    return {
      title: state.title,
      message: state.message,
      details: state.details,
      timestamp: state.timestamp,
      logFilePath: errorLog.getFilePath(),
      logs: `${logText}\n\n--- Current backend state ---\n${JSON.stringify(backendState, null, 2)}`,
    }
  }

  const showCrashScreen = async (
    title: string,
    message: string,
    details: string,
    preferredWindow?: BrowserWindow
  ): Promise<void> => {
    crashState = { title, message, details, timestamp: new Date().toISOString() }
    clearLoadRetry()
    loadGeneration += 1
    showingCrashScreen = true
    expectedLoadUrl = ""
    errorLog.error("crash-screen", `${title}: ${message}${details ? `\n${details}` : ""}`)

    let win = preferredWindow && !preferredWindow.isDestroyed() ? preferredWindow : mainWindow
    if (!win || win.isDestroyed()) {
      win = createBrowserWindow()
      mainWindow = win
    }
    try {
      await win.loadURL(buildCrashScreenUrl())
    } catch (error) {
      errorLog.error("crash-screen", "Unable to render crash recovery screen", error)
    }
    showWindow(win)
  }

  const loadAppUrl = (win: BrowserWindow, url: string, attempt = 1): void => {
    if (win.isDestroyed()) {
      return
    }
    clearLoadRetry()
    loadGeneration += 1
    showingCrashScreen = false
    expectedLoadUrl = url
    loadAttempt = attempt
    errorLog.info(
      "window",
      attempt === 1 ? `Loading ${url}` : `Retrying ${url} (attempt ${attempt}/${MAX_APP_LOAD_ATTEMPTS})`
    )
    void win.loadURL(url).catch(() => {
      // The did-fail-load handler drives retry/fallback, so just keep the rejected loadURL promise handled.
    })
  }

  const retryStartupFromCrashScreen = async (): Promise<DesktopRetryResult> => {
    const win = mainWindow
    if (!win || win.isDestroyed()) {
      return { ok: false, error: "The Loreloom window is no longer available." }
    }
    errorLog.info("startup", "Retrying startup from crash recovery screen")
    try {
      let state = backendManager.getState()
      if (!state.url || state.status !== "running") {
        state = await controller.start()
      }
      if (!state.url) {
        throw new Error("The backend did not report a loopback URL.")
      }
      crashState = null
      loadAppUrl(win, state.url)
      return { ok: true }
    } catch (error) {
      const { message, details } = errorDetails(error)
      errorLog.error("startup", "Retry from crash screen failed", error)
      crashState = {
        title: "Loreloom failed to start",
        message,
        details,
        timestamp: new Date().toISOString(),
      }
      return { ok: false, error: message }
    }
  }

  const isTrustedRendererMessage = (sender: Electron.WebContents, frameUrl: string | null | undefined): boolean => {
    const win = mainWindow
    if (!win || win.isDestroyed() || sender !== win.webContents) {
      return false
    }
    const url = frameUrl ?? sender.getURL()
    if (showingCrashScreen && url.startsWith("data:text/html")) {
      return true
    }
    return controller.isAllowedIpcSender(url)
  }

  function createBrowserWindow(): BrowserWindow {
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

    let hasLoadedApp = false

    win.once("ready-to-show", () => {
      if (hasLoadedApp && !showingCrashScreen) {
        showWindow(win)
      }
    })

    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null
      }
    })

    win.on("unresponsive", () => {
      errorLog.warn("window", "Loreloom window became unresponsive")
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

    win.webContents.on("did-finish-load", () => {
      if (showingCrashScreen) {
        return
      }
      hasLoadedApp = true
      errorLog.info("window", `Loaded ${win.webContents.getURL()}`)
      showWindow(win)
    })

    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || showingCrashScreen || errorCode === -3) {
        return
      }
      if (normalizeLoadUrl(validatedURL) !== normalizeLoadUrl(expectedLoadUrl)) {
        return
      }
      const url = expectedLoadUrl
      errorLog.error(
        "window",
        `Failed to load ${validatedURL} (${errorCode} ${errorDescription}) on attempt ${loadAttempt}/${MAX_APP_LOAD_ATTEMPTS}`
      )
      if (loadAttempt >= MAX_APP_LOAD_ATTEMPTS) {
        void showCrashScreen(
          "Could not load Loreloom",
          `The app window failed to load ${url} after ${MAX_APP_LOAD_ATTEMPTS} attempts (${errorDescription}, error ${errorCode}).`,
          `URL: ${url}\nError: ${errorDescription} (code ${errorCode})`,
          win
        )
        return
      }
      const nextAttempt = loadAttempt + 1
      const delayMs = Math.min(3_000, 250 * 2 ** (nextAttempt - 2))
      const generation = loadGeneration
      clearLoadRetry()
      loadRetryTimer = setTimeout(() => {
        loadRetryTimer = null
        if (win.isDestroyed() || showingCrashScreen || generation !== loadGeneration || expectedLoadUrl !== url) {
          return
        }
        loadAppUrl(win, url, nextAttempt)
      }, delayMs)
    })

    win.webContents.on("render-process-gone", (_event, details) => {
      if (isQuitting || details.reason === "clean-exit") {
        return
      }
      errorLog.error("renderer", `Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`)
      void showCrashScreen(
        "Loreloom window crashed",
        `The window process exited unexpectedly (${details.reason}, exit code ${details.exitCode}).`,
        "",
        win
      )
    })

    return win
  }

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

    ipcMain.on(DESKTOP_IPC_CHANNELS.reportRendererError, (event, raw: unknown) => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        return
      }
      const report = parseRendererErrorReport(raw)
      if (!report) {
        return
      }
      const source = report.source ? `renderer:${report.kind} @ ${report.source}` : `renderer:${report.kind}`
      errorLog.error(source, report.stack ? `${report.message}\n${report.stack}` : report.message)
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.getErrorReport, event => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        throw new Error("Unauthorized Electron IPC sender origin.")
      }
      return currentErrorReport()
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.retryFromErrorScreen, event => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        throw new Error("Unauthorized Electron IPC sender origin.")
      }
      return retryStartupFromCrashScreen()
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.copyToClipboard, (event, rawText: unknown) => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        throw new Error("Unauthorized Electron IPC sender origin.")
      }
      if (typeof rawText !== "string") {
        throw new Error("Invalid clipboard payload.")
      }
      clipboard.writeText(rawText.slice(0, MAX_CLIPBOARD_CHARS))
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.openLogsFolder, event => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        throw new Error("Unauthorized Electron IPC sender origin.")
      }
      const logFilePath = errorLog.getFilePath()
      if (logFilePath && fs.existsSync(logFilePath)) {
        shell.showItemInFolder(logFilePath)
      } else {
        void shell.openPath(app.getPath("userData"))
      }
    })

    ipcMain.handle(DESKTOP_IPC_CHANNELS.quitApp, event => {
      if (!isTrustedRendererMessage(event.sender, event.senderFrame?.url)) {
        throw new Error("Unauthorized Electron IPC sender origin.")
      }
      app.quit()
    })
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
          errorLog.warn("cli", `Failed to open CLI path in second-instance: ${String(error)}`)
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
    clearLoadRetry()
    void controller
      .close()
      .catch(error => {
        errorLog.error("shutdown", "Failed to close Loreloom backend cleanly", error)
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
      if (showingCrashScreen && crashState) {
        void showCrashScreen(crashState.title, crashState.message, crashState.details)
        return
      }
      const currentUrl = backendManager.getState().url
      if (currentUrl) {
        const win = createBrowserWindow()
        mainWindow = win
        loadAppUrl(win, currentUrl)
      }
    }
  })

  process.on("SIGINT", handleProcessSignal)
  process.on("SIGTERM", handleProcessSignal)

  process.on("uncaughtException", error => {
    errorLog.error("main", "Uncaught exception", error)
    try {
      void showCrashScreen("Loreloom ran into an unexpected error", error.message, error.stack ?? "")
    } catch {
      // Best-effort recovery only.
    }
  })

  process.on("unhandledRejection", reason => {
    errorLog.error("main", "Unhandled promise rejection", reason)
  })

  const startupLaunchArg = extractCliLaunchArg(process.argv, { isPackaged: app.isPackaged })
  if (startupLaunchArg) {
    void controller.queueOpenFileFromPath(startupLaunchArg.rawPath, undefined, {
      wslDistro: startupLaunchArg.wslDistro,
    })
  }

  errorLog.info(
    "startup",
    `Loreloom ${app.getVersion()} starting (packaged=${app.isPackaged}, platform=${process.platform}, electron=${process.versions.electron}, chrome=${process.versions.chrome}, node=${process.versions.node})`
  )
  errorLog.info("startup", `userData=${app.getPath("userData")} logFile=${errorLog.getFilePath() ?? "(memory only)"}`)

  backendManager.subscribe(event => {
    if (event.type === "state-changed") {
      const targetLabel =
        event.state.target.kind === "wsl" ? `wsl:${event.state.target.distro}` : event.state.target.kind
      errorLog.info("backend", `Backend running (${targetLabel}) at ${event.state.url || "(no url)"}`)
    }
  })

  void app
    .whenReady()
    .then(async () => {
      installSessionSecurity()
      registerIpcHandlers()
      let state = backendManager.getState()
      try {
        state = await controller.start()
      } catch (error) {
        const { message, details } = errorDetails(error)
        errorLog.error("startup", "Failed to launch Loreloom backend/shell", error)
        await showCrashScreen("Loreloom failed to start", message, details)
        return
      }
      const win = createBrowserWindow()
      mainWindow = win
      loadAppUrl(win, state.url)
    })
    .catch(error => {
      const { message, details } = errorDetails(error)
      errorLog.error("startup", "Unexpected failure while launching Loreloom", error)
      void showCrashScreen("Loreloom failed to start", message, details)
    })
}
