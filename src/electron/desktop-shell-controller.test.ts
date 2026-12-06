import { spawnSync } from "node:child_process"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  BackendState,
  BackendTarget,
  CliPathStatus,
  DesktopOpenFileTarget,
  WslDistroListResult,
} from "../shared/desktop-types.js"
import type { BackendLifecycleEvent } from "./backend-manager.js"
import type { DesktopBackendSupervisor, DesktopStateStore, DesktopWindowHost } from "./desktop-shell-controller.js"
import {
  DesktopShellController,
  extractCliLaunchArg,
  extractMarkdownFileArg,
  FileDesktopStateStore,
  resolveOpenFileTarget,
} from "./desktop-shell-controller.js"

function makeBackendState(overrides: Partial<BackendState> = {}): BackendState {
  return {
    target: { kind: "local" },
    url: "http://127.0.0.1:41001",
    port: 41001,
    platform: "win32",
    wslSupported: true,
    switching: false,
    status: "running",
    crashError: null,
    ...overrides,
  }
}

function createFakeBackendSupervisor(initialState?: BackendState): {
  supervisor: DesktopBackendSupervisor
  setState: (state: BackendState) => void
  emit: (event: BackendLifecycleEvent) => void
  startMock: ReturnType<typeof vi.fn<(target?: BackendTarget) => Promise<BackendState>>>
  switchMock: ReturnType<typeof vi.fn<(target: BackendTarget) => Promise<BackendState>>>
  listMock: ReturnType<typeof vi.fn<() => Promise<WslDistroListResult>>>
  closeMock: ReturnType<typeof vi.fn<() => Promise<void>>>
} {
  let state = initialState ?? makeBackendState({ url: "", port: 0 })
  const listeners = new Set<(event: BackendLifecycleEvent) => void>()

  const startMock = vi.fn<(target?: BackendTarget) => Promise<BackendState>>(async target => {
    const next = makeBackendState({
      target: target ?? { kind: "local" },
      url: "http://127.0.0.1:41001",
      port: 41001,
    })
    state = next
    return next
  })

  const switchMock = vi.fn<(target: BackendTarget) => Promise<BackendState>>(async target => {
    const port = target.kind === "wsl" ? 42002 : 41002
    const next = makeBackendState({
      target,
      url: `http://127.0.0.1:${port}`,
      port,
    })
    state = next
    return next
  })

  const listMock = vi.fn<() => Promise<WslDistroListResult>>(async () => ({
    supported: true,
    distros: ["Ubuntu"],
    error: null,
  }))

  const closeMock = vi.fn<() => Promise<void>>(async () => undefined)

  const supervisor: DesktopBackendSupervisor = {
    getState: () => state,
    start: startMock,
    switchBackend: switchMock,
    listWslDistros: listMock,
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close: closeMock,
  }

  return {
    supervisor,
    setState: next => {
      state = next
    },
    emit: event => {
      for (const listener of listeners) {
        listener(event)
      }
    },
    startMock,
    switchMock,
    listMock,
    closeMock,
  }
}

function createFakeWindowHost(): {
  host: DesktopWindowHost
  loadedUrls: string[]
  sentStates: BackendState[]
  sentOpenFiles: DesktopOpenFileTarget[]
  openedExternal: string[]
  zoomFactors: number[]
} {
  const loadedUrls: string[] = []
  const sentStates: BackendState[] = []
  const sentOpenFiles: DesktopOpenFileTarget[] = []
  const openedExternal: string[] = []
  const zoomFactors: number[] = []
  return {
    host: {
      loadURL: url => {
        loadedUrls.push(url)
      },
      sendBackendStateChanged: state => {
        sentStates.push(state)
      },
      sendOpenFile: target => {
        sentOpenFiles.push(target)
      },
      openExternal: url => {
        openedExternal.push(url)
      },
      showOpenDirectoryDialog: async () => "/tmp/chosen-workspace",
      setZoomFactor: factor => {
        zoomFactors.push(factor)
      },
    },
    loadedUrls,
    sentStates,
    sentOpenFiles,
    openedExternal,
    zoomFactors,
  }
}

describe("DesktopShellController & FileDesktopStateStore", () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fsp.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("restores saved WSL target and falls back cleanly to Local while persisting Local atomically", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-desktop-state-"))
    tempDirs.push(tmpDir)
    const stateFile = path.join(tmpDir, "desktop-state.json")
    const stateStore = new FileDesktopStateStore(stateFile, {
      platform: "win32",
      logger: { warn: vi.fn<(...args: unknown[]) => void>() },
    })

    await stateStore.saveTarget({ kind: "wsl", distro: "Ubuntu" })
    expect(await stateStore.readTarget()).toEqual({ kind: "wsl", distro: "Ubuntu" })

    const backend = createFakeBackendSupervisor()
    backend.startMock
      .mockRejectedValueOnce(new Error("WSL distro Ubuntu is stopped"))
      .mockResolvedValueOnce(
        makeBackendState({ target: { kind: "local" }, url: "http://127.0.0.1:41100", port: 41100 })
      )

    const windowHost = createFakeWindowHost()
    const controller = new DesktopShellController({
      backendManager: backend.supervisor,
      stateStore,
      windowHost: windowHost.host,
      scheduleNavigation: fn => fn(),
      logger: { warn: vi.fn<(...args: unknown[]) => void>() },
    })

    const booted = await controller.start()
    expect(booted.target).toEqual({ kind: "local" })
    expect(booted.url).toBe("http://127.0.0.1:41100")
    expect(controller.getAllowedOrigin()).toBe("http://127.0.0.1:41100")
    expect(backend.startMock).toHaveBeenNthCalledWith(1, { kind: "wsl", distro: "Ubuntu" })
    expect(backend.startMock).toHaveBeenNthCalledWith(2, { kind: "local" })

    // Fallback target was persisted atomically to disk.
    expect(await stateStore.readTarget()).toEqual({ kind: "local" })
    const rawOnDisk = JSON.parse(await fsp.readFile(stateFile, "utf8")) as { version: number; target: BackendTarget }
    expect(rawOnDisk).toEqual({ version: 1, target: { kind: "local" } })

    // Non-Windows platforms ignore saved WSL targets safely.
    await stateStore.saveTarget({ kind: "wsl", distro: "Ubuntu" })
    const linuxStore = new FileDesktopStateStore(stateFile, {
      platform: "linux",
      logger: { warn: vi.fn<(...args: unknown[]) => void>() },
    })
    expect(await linuxStore.readTarget()).toEqual({ kind: "local" })

    await controller.close()
  })

  it("pins navigation and IPC sender authorization strictly to the active backend origin (L5, NEW-8)", async () => {
    const backend = createFakeBackendSupervisor()
    const stateStore: DesktopStateStore = {
      readTarget: async () => ({ kind: "local" }),
      saveTarget: async () => undefined,
    }
    const windowHost = createFakeWindowHost()
    const controller = new DesktopShellController({
      backendManager: backend.supervisor,
      stateStore,
      windowHost: windowHost.host,
      scheduleNavigation: fn => fn(),
    })

    // Before boot, nothing is authorized.
    expect(controller.isAllowedNavigation("http://127.0.0.1:41001/")).toBe(false)
    expect(controller.isAllowedIpcSender("http://127.0.0.1:41001/")).toBe(false)
    expect(controller.buildContentSecurityPolicy()).toBeNull()

    await controller.start()

    // Exact active origin allowed.
    expect({
      rootAllowed: controller.isAllowedNavigation("http://127.0.0.1:41001/"),
      eventsAllowed: controller.isAllowedNavigation("http://127.0.0.1:41001/api/events"),
    }).toEqual({ rootAllowed: true, eventsAllowed: true })
    expect(controller.handleWillNavigate("http://127.0.0.1:41001/draft")).toEqual({
      allow: true,
      openExternal: false,
    })

    // Different loopback port, scheme, and external origins rejected.
    expect(controller.isAllowedNavigation("http://127.0.0.1:9999/")).toBe(false)
    expect(controller.isAllowedNavigation("http://localhost:41001/")).toBe(false)
    expect(controller.isAllowedNavigation("https://127.0.0.1:41001/")).toBe(false)
    expect(controller.isAllowedNavigation("file:///etc/passwd")).toBe(false)
    expect(controller.isAllowedNavigation("https://example.com/docs")).toBe(false)

    expect(controller.handleWillNavigate("http://127.0.0.1:9999/")).toEqual({
      allow: false,
      openExternal: false,
    })
    expect(controller.handleWillNavigate("https://example.com/docs")).toEqual({
      allow: false,
      openExternal: true,
    })

    // Strict CSP pinned to active origin.
    const csp = controller.buildContentSecurityPolicy()
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("font-src 'self'")
    expect(csp).toContain("img-src 'self' data: blob:")
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:41001")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")

    // IPC sender guard enforces exact active origin on every handler.
    const validSender = "http://127.0.0.1:41001/"
    expect({
      valid: controller.isAllowedIpcSender(validSender),
      wrongPort: controller.isAllowedIpcSender("http://127.0.0.1:9999/"),
      external: controller.isAllowedIpcSender("https://evil.example/"),
      missing: controller.isAllowedIpcSender(undefined),
    }).toEqual({ valid: true, wrongPort: false, external: false, missing: false })

    expect(await controller.handlePickFolder(validSender)).toBe("/tmp/chosen-workspace")
    expect(controller.handleGetBackendState(validSender).url).toBe("http://127.0.0.1:41001")
    const wslList = await controller.handleListWslDistros(validSender)
    expect(wslList.distros).toEqual(["Ubuntu"])

    await expect(controller.handlePickFolder("http://127.0.0.1:9999/")).rejects.toThrow(/Unauthorized/i)
    expect(() => controller.handleGetBackendState("https://evil.example/")).toThrow(/Unauthorized/i)
    await expect(controller.handleListWslDistros(undefined)).rejects.toThrow(/Unauthorized/i)
    await expect(controller.handleSwitchBackend("http://127.0.0.1:9999/", { kind: "local" })).rejects.toThrow(
      /Unauthorized/i
    )
    await expect(controller.handleSwitchBackend(validSender, { kind: "invalid" })).rejects.toThrow(/Invalid backend/i)
    await expect(controller.handlePickFile("http://127.0.0.1:9999/")).rejects.toThrow(/Unauthorized/i)

    controller.handleSetZoomFactor(validSender, 1.25)
    controller.handleSetZoomFactor(validSender, 0.1)
    controller.handleSetZoomFactor(validSender, 9.5)
    expect(windowHost.zoomFactors).toEqual([1.25, 0.5, 2])
    expect(() => controller.handleSetZoomFactor("https://evil.example/", 1.1)).toThrow(/Unauthorized/i)
    expect(() => controller.handleSetZoomFactor(validSender, Number.NaN)).toThrow(/Invalid zoom factor/i)

    await controller.close()
  })

  it("updates pinned origin before loading new URL on switchBackend and pushes crashed state to the window host (§6-E2)", async () => {
    const backend = createFakeBackendSupervisor()
    const savedTargets: BackendTarget[] = []
    const stateStore: DesktopStateStore = {
      readTarget: async () => ({ kind: "local" }),
      saveTarget: async target => {
        savedTargets.push(target)
      },
    }

    const originAtLoadTime: Array<{ url: string; allowedOrigin: string | null }> = []
    const sentStates: BackendState[] = []
    const controllerBox: { current: DesktopShellController | null } = { current: null }

    const windowHost: DesktopWindowHost = {
      loadURL: url => {
        originAtLoadTime.push({ url, allowedOrigin: controllerBox.current?.getAllowedOrigin() ?? null })
      },
      sendBackendStateChanged: state => {
        sentStates.push(state)
      },
      sendOpenFile: vi.fn<(target: DesktopOpenFileTarget) => void>(),
      openExternal: vi.fn<(url: string) => void>(),
      showOpenDirectoryDialog: async () => null,
      setZoomFactor: vi.fn<(factor: number) => void>(),
    }

    const controller = new DesktopShellController({
      backendManager: backend.supervisor,
      stateStore,
      windowHost,
      scheduleNavigation: fn => fn(),
    })
    controllerBox.current = controller

    await controller.start()

    // Switch Local (41001) -> WSL Ubuntu (42002): allowedOrigin updates BEFORE loadURL fires.
    const wslState = await controller.handleSwitchBackend("http://127.0.0.1:41001/", {
      kind: "wsl",
      distro: "Ubuntu",
    })
    expect(wslState.url).toBe("http://127.0.0.1:42002")
    expect(savedTargets).toEqual([{ kind: "wsl", distro: "Ubuntu" }])
    expect(originAtLoadTime).toEqual([
      {
        url: "http://127.0.0.1:42002",
        allowedOrigin: "http://127.0.0.1:42002",
      },
    ])
    expect({
      oldOrigin: controller.isAllowedIpcSender("http://127.0.0.1:41001/"),
      newOrigin: controller.isAllowedIpcSender("http://127.0.0.1:42002/"),
    }).toEqual({ oldOrigin: false, newOrigin: true })

    // Unexpected WSL crash pushes crashed state to the renderer while keeping current origin authorized for recovery.
    const crashedState = makeBackendState({
      target: { kind: "wsl", distro: "Ubuntu" },
      url: "",
      port: 0,
      status: "crashed",
      crashError: "WSL backend (Ubuntu) exited unexpectedly (code 1).",
    })
    backend.setState(crashedState)
    backend.emit({
      type: "crashed",
      target: { kind: "wsl", distro: "Ubuntu" },
      reason: "WSL backend (Ubuntu) exited unexpectedly (code 1).",
      state: crashedState,
    })

    expect(sentStates).toEqual([crashedState])
    expect({ recoveryOriginAllowed: controller.isAllowedIpcSender("http://127.0.0.1:42002/") }).toEqual({
      recoveryOriginAllowed: true,
    })

    // Renderer recovery click ("Switch to Local") succeeds from the crashed renderer's origin.
    const recovered = await controller.handleSwitchBackend("http://127.0.0.1:42002/", { kind: "local" })
    expect(recovered.target).toEqual({ kind: "local" })
    expect(recovered.url).toBe("http://127.0.0.1:41002")
    expect(controller.getAllowedOrigin()).toBe("http://127.0.0.1:41002")

    await controller.close()
  })

  it("extracts Markdown CLI/file:// args, resolves ancestor .loreloom workspaces and WSL paths, and queues/dispatches OS open-file IPC", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-open-file-"))
    tempDirs.push(tmpDir)

    // Create a workspace with `.loreloom/workspace.json` and a nested `.md` file, plus a standalone `.markdown` file.
    const wsRoot = path.join(tmpDir, "blog")
    const nestedDir = path.join(wsRoot, "posts", "2026")
    await fsp.mkdir(path.join(wsRoot, ".loreloom"), { recursive: true })
    await fsp.mkdir(nestedDir, { recursive: true })
    await fsp.writeFile(path.join(wsRoot, ".loreloom", "workspace.json"), '{"version":1,"articles":{}}\n', "utf8")
    const nestedMd = path.join(nestedDir, "launch.md")
    await fsp.writeFile(nestedMd, "# Launch\n", "utf8")

    const standaloneDir = path.join(tmpDir, "notes")
    await fsp.mkdir(standaloneDir, { recursive: true })
    const standaloneMd = path.join(standaloneDir, "scratch.markdown")
    await fsp.writeFile(standaloneMd, "# Scratch\n", "utf8")

    // Argument extraction skips flags, non-markdown args, and dev entry scripts while unwrapping file:// URLs.
    expect(extractMarkdownFileArg(["electron", ".", "--inspect", nestedMd], { isPackaged: false })).toBe(nestedMd)
    expect(extractMarkdownFileArg(["Loreloom", "--flag", `file://${standaloneMd}`], { isPackaged: true })).toBe(
      standaloneMd
    )
    expect(extractMarkdownFileArg(["Loreloom", "README.txt"], { isPackaged: true })).toBeNull()

    // Ancestor `.loreloom/workspace.json` wins for nested files; parent directory is used for standalone files.
    const nestedTarget = await resolveOpenFileTarget(nestedMd, { kind: "local" })
    expect(nestedTarget).toEqual({
      absoluteFilePath: nestedMd,
      workspacePath: wsRoot,
      relativeFilePath: "posts/2026/launch.md",
    })

    const standaloneTarget = await resolveOpenFileTarget(standaloneMd, { kind: "local" })
    expect(standaloneTarget).toEqual({
      absoluteFilePath: standaloneMd,
      workspacePath: standaloneDir,
      relativeFilePath: "scratch.markdown",
    })

    // WSL backend translates Windows/WSL UNC paths into POSIX paths.
    const wslTarget = await resolveOpenFileTarget(String.raw`\\wsl.localhost\Ubuntu\home\jt\docs\guide.md`, {
      kind: "wsl",
      distro: "Ubuntu",
    })
    expect(wslTarget).toEqual({
      absoluteFilePath: "/home/jt/docs/guide.md",
      workspacePath: "/home/jt/docs",
      relativeFilePath: "guide.md",
    })

    // Cold-start queue before `start()` is consumed once by an authorized renderer, then subsequent opens push live.
    const backend = createFakeBackendSupervisor()
    const stateStore: DesktopStateStore = {
      readTarget: async () => ({ kind: "local" }),
      saveTarget: async () => undefined,
    }
    const windowHost = createFakeWindowHost()
    const controller = new DesktopShellController({
      backendManager: backend.supervisor,
      stateStore,
      windowHost: windowHost.host,
      scheduleNavigation: fn => fn(),
    })

    await controller.queueOpenFileFromPath(nestedMd)
    await controller.start()

    const validSender = "http://127.0.0.1:41001/"
    expect(() => controller.handleConsumePendingOpenFile("https://evil.example/")).toThrow(/Unauthorized/i)
    expect(controller.handleConsumePendingOpenFile(validSender)).toEqual(nestedTarget)
    expect(controller.handleConsumePendingOpenFile(validSender)).toBeNull()

    // Live open while running dispatches directly to `sendOpenFile`.
    await controller.queueOpenFileFromPath(standaloneMd)
    expect(windowHost.sentOpenFiles).toEqual([standaloneTarget])

    await controller.close()
  })

  it("opens folder CLI targets, auto-switches to matching WSL distros on UNC/--wsl args, and guards CLI PATH IPC", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-cli-folder-"))
    tempDirs.push(tmpDir)

    const docsDir = path.join(tmpDir, "docs")
    await fsp.mkdir(docsDir, { recursive: true })
    const txtFile = path.join(docsDir, "notes.txt")
    await fsp.writeFile(txtFile, "plain text", "utf8")

    // CLI arg extraction handles folders (relative + absolute), `--wsl` flags, and UNC distro detection.
    expect(extractCliLaunchArg(["Loreloom", "./docs"], { isPackaged: true, workingDirectory: tmpDir })).toEqual({
      rawPath: docsDir,
      wslDistro: null,
    })
    expect(extractCliLaunchArg(["Loreloom", "--wsl", "Ubuntu-24.04", "/home/jt/docs"], { isPackaged: true })).toEqual({
      rawPath: "/home/jt/docs",
      wslDistro: "Ubuntu-24.04",
    })
    expect(
      extractCliLaunchArg(["Loreloom", String.raw`\\wsl.localhost\Ubuntu-24.04\home\jt\docs`], { isPackaged: true })
    ).toEqual({
      rawPath: String.raw`\\wsl.localhost\Ubuntu-24.04\home\jt\docs`,
      wslDistro: "Ubuntu-24.04",
    })

    // Local folder opens with `relativeFilePath: null`; non-Markdown files are rejected.
    expect(await resolveOpenFileTarget(docsDir, { kind: "local" })).toEqual({
      absoluteFilePath: docsDir,
      workspacePath: docsDir,
      relativeFilePath: null,
    })
    expect(await resolveOpenFileTarget(txtFile, { kind: "local" })).toBeNull()

    // WSL folder opens with `relativeFilePath: null`; non-Markdown WSL files are rejected.
    expect(
      await resolveOpenFileTarget(String.raw`\\wsl.localhost\Ubuntu-24.04\home\jt\docs`, {
        kind: "wsl",
        distro: "Ubuntu-24.04",
      })
    ).toEqual({
      absoluteFilePath: "/home/jt/docs",
      workspacePath: "/home/jt/docs",
      relativeFilePath: null,
    })
    expect(
      await resolveOpenFileTarget(String.raw`\\wsl.localhost\Ubuntu-24.04\home\jt\notes.txt`, {
        kind: "wsl",
        distro: "Ubuntu-24.04",
      })
    ).toBeNull()

    // Live CLI WSL path while Local mode is active switches backend to that WSL distro and queues pending folder target.
    const backend = createFakeBackendSupervisor()
    const savedTargets: BackendTarget[] = []
    const stateStore: DesktopStateStore = {
      readTarget: async () => ({ kind: "local" }),
      saveTarget: async target => {
        savedTargets.push(target)
      },
    }
    const windowHost = createFakeWindowHost()
    const getStatusSpy = vi.fn<() => Promise<CliPathStatus>>(async () => ({
      supported: true,
      installed: false,
      commandPath: "/usr/local/bin/loreloom",
      needsPathExport: false,
    }))
    const installSpy = vi.fn<() => Promise<CliPathStatus>>(async () => ({
      supported: true,
      installed: true,
      commandPath: "/usr/local/bin/loreloom",
      needsPathExport: false,
    }))
    const controller = new DesktopShellController({
      backendManager: backend.supervisor,
      stateStore,
      windowHost: windowHost.host,
      cliPathInstaller: { getStatus: getStatusSpy, install: installSpy },
      scheduleNavigation: fn => fn(),
    })

    await controller.start()
    const localOrigin = "http://127.0.0.1:41001/"
    expect(controller.handleConsumePendingOpenFile(localOrigin)).toBeNull()

    await expect(controller.handleGetCliPathStatus("https://evil.example/")).rejects.toThrow(/Unauthorized/i)
    await expect(controller.handleInstallCliInPath("https://evil.example/")).rejects.toThrow(/Unauthorized/i)
    expect(await controller.handleGetCliPathStatus(localOrigin)).toMatchObject({ supported: true, installed: false })
    expect(await controller.handleInstallCliInPath(localOrigin)).toMatchObject({ supported: true, installed: true })

    await controller.queueOpenFileFromPath(String.raw`\\wsl.localhost\Ubuntu-24.04\home\jt\docs`)
    expect(savedTargets).toContainEqual({ kind: "wsl", distro: "Ubuntu-24.04" })
    expect(windowHost.loadedUrls).toContain("http://127.0.0.1:42002")
    expect(controller.handleConsumePendingOpenFile("http://127.0.0.1:42002/")).toEqual({
      absoluteFilePath: "/home/jt/docs",
      workspacePath: "/home/jt/docs",
      relativeFilePath: null,
    })

    await controller.close()
  })

  it.skipIf(process.platform === "win32")(
    "translates relative WSL folder paths in the Windows/WSL bin/loreloom POSIX shim",
    async () => {
      // Resolve symlinks (e.g., macOS /var -> /private/var) to match POSIX `pwd` inside the WSL shim.
      const rawTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-wsl-shim-"))
      const tmpDir = await fsp.realpath(rawTmpDir)
      tempDirs.push(tmpDir)

      const binDir = path.join(tmpDir, "bin")
      const workDir = path.join(tmpDir, "work")
      const docsDir = path.join(workDir, "docs")
      const logFile = path.join(tmpDir, "args.log")
      await fsp.mkdir(binDir, { recursive: true })
      await fsp.mkdir(docsDir, { recursive: true })

      const shimSrc = path.resolve(process.cwd(), "src/electron/assets/cli/win/loreloom")
      const shimCopy = path.join(binDir, "loreloom")
      await fsp.copyFile(shimSrc, shimCopy)
      await fsp.chmod(shimCopy, 0o755)

      const fakeExe = path.join(tmpDir, "Loreloom.exe")
      await fsp.writeFile(fakeExe, `#!/bin/sh\nprintf '%s\\n' "$@" > "${logFile}"\n`, { mode: 0o755 })

      const run = spawnSync(shimCopy, ["./docs"], {
        cwd: workDir,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          WSL_DISTRO_NAME: "Ubuntu-24.04",
        },
      })
      expect(run.status).toBe(0)

      await vi.waitFor(async () => {
        const content = await fsp.readFile(logFile, "utf8")
        expect(content.trim().split("\n")).toEqual([
          "--wsl",
          "Ubuntu-24.04",
          `\\\\wsl.localhost\\Ubuntu-24.04${docsDir.replaceAll("/", "\\")}`,
        ])
      })
    }
  )
})
