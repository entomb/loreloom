import type { ChildProcess, spawn as nodeSpawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RunningServer } from "../server/index.js"

const execFileMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => void>((...args) => {
    const maybeCb = args[3]
    if (typeof maybeCb === "function") {
      ;(maybeCb as (err: Error | null) => void)(null)
    }
  })
)

vi.mock(import("node:child_process"), async importOriginal => {
  const original = await importOriginal()
  return {
    ...original,
    execFile: execFileMock as unknown as typeof original.execFile,
  }
})

import { BackendManager } from "./backend-manager.js"

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, "utf16le")])
}

class ControllableFakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid: number
  readonly signalsReceived: Array<NodeJS.Signals | number | undefined> = []
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private readonly exitOnSigterm: boolean

  constructor(options: { pid?: number; exitOnSigterm?: boolean } = {}) {
    super()
    this.pid = options.pid ?? 42_100
    this.exitOnSigterm = options.exitOnSigterm ?? false
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalsReceived.push(signal)
    if (signal === "SIGTERM" && this.exitOnSigterm) {
      queueMicrotask(() => this.emitExit(null, "SIGTERM"))
    }
    return true
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) {
      return
    }
    this.exitCode = code
    this.signalCode = signal
    this.emit("exit", code, signal)
    this.emit("close", code, signal)
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess
  }
}

function createFakeRunningServer(port: number): {
  server: RunningServer
  getCloseCount: () => number
} {
  let closeCount = 0
  const server = {
    host: "127.0.0.1",
    port,
    mode: "production",
    close: async () => {
      closeCount += 1
    },
  } as unknown as RunningServer
  return { server, getCloseCount: () => closeCount }
}

describe("Electron BackendManager lifecycle, timeouts, escalation, and concurrency", () => {
  afterEach(() => {
    vi.useRealTimers()
    execFileMock.mockClear()
  })

  it("boots Local mode, preserves Local when WSL fails (127/126/error), switches cleanly, and handles non-Windows platforms", async () => {
    const localFirst = createFakeRunningServer(41001)
    const localSecond = createFakeRunningServer(41002)
    const startLocalServer = vi
      .fn<() => Promise<RunningServer>>()
      .mockResolvedValueOnce(localFirst.server)
      .mockResolvedValueOnce(localSecond.server)

    const wslGood = new ControllableFakeChild({ pid: 5001, exitOnSigterm: true })
    const wslMissingNode = new ControllableFakeChild({ pid: 5002 })
    const wslOldNode = new ControllableFakeChild({ pid: 5003 })
    const wslSpawnError = new ControllableFakeChild({ pid: 5004 })

    const spawnProcess = vi.fn<(_cmd: string, args: readonly string[]) => ChildProcess>((_cmd, args) => {
      const distro = args[1]
      if (distro === "Ubuntu") {
        queueMicrotask(() => {
          wslGood.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:42001","port":42001,"mode":"production"}\n')
        })
        return wslGood.asChildProcess()
      }
      if (distro === "OldNode") {
        queueMicrotask(() => {
          wslOldNode.stderr.write(
            "LORELOOM_WSL_NODE_VERSION: Found Node.js v20.11.0, but Loreloom requires Node.js 22+ inside WSL.\n"
          )
          wslOldNode.emitExit(126, null)
        })
        return wslOldNode.asChildProcess()
      }
      if (distro === "BrokenSpawn") {
        queueMicrotask(() => {
          wslSpawnError.emit("error", new Error("spawn wsl.exe ENOENT"))
        })
        return wslSpawnError.asChildProcess()
      }
      queueMicrotask(() => {
        wslMissingNode.stderr.write("LORELOOM_WSL_NODE_MISSING: Node.js 22+ is not installed in this WSL distro.\n")
        wslMissingNode.emitExit(127, null)
      })
      return wslMissingNode.asChildProcess()
    })

    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Program Files\Loreloom\resources\app.asar\dist\server\index.js`,
      startLocalServer,
      execWslList: async () => encodeUtf16LeWithBom("Ubuntu\r\nDebian\r\ndocker-desktop\r\n"),
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
    })

    expect(await manager.listWslDistros()).toEqual({ supported: true, distros: ["Ubuntu", "Debian"], error: null })
    const localState = await manager.start({ kind: "local" })
    expect(localState.url).toBe("http://127.0.0.1:41001")

    // Failed WSL boots (127 missing Node, 126 old Node version, spawn error) preserve active Local backend.
    await expect(manager.switchBackend({ kind: "wsl", distro: "Debian" })).rejects.toThrow(
      /Node\.js 22\+ is not installed/
    )
    await expect(manager.switchBackend({ kind: "wsl", distro: "OldNode" })).rejects.toThrow(/Found Node\.js v20\.11\.0/)
    await expect(manager.switchBackend({ kind: "wsl", distro: "BrokenSpawn" })).rejects.toThrow(/ENOENT/)
    expect(localFirst.getCloseCount()).toBe(0)
    expect(manager.getState().url).toBe("http://127.0.0.1:41001")

    // Invalid WSL distro names are rejected before spawning.
    for (const badDistro of ["", "   ", "Ubuntu\nmalicious", "Ubuntu\0nul"]) {
      await expect(manager.switchBackend({ kind: "wsl", distro: badDistro })).rejects.toThrow(
        /Invalid WSL distribution/
      )
    }

    // Successful WSL switch starts WSL child with unpacked POSIX path and closes old Local server.
    const wslState = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(wslState).toMatchObject({ target: { kind: "wsl", distro: "Ubuntu" }, url: "http://127.0.0.1:42001" })
    expect(localFirst.getCloseCount()).toBe(1)

    // Switching back to Local sends SIGTERM to the WSL child and boots a new Local server.
    const backLocal = await manager.switchBackend({ kind: "local" })
    expect(backLocal.url).toBe("http://127.0.0.1:41002")
    expect(wslGood.signalsReceived).toEqual(["SIGTERM"])

    await manager.close()
    expect(localSecond.getCloseCount()).toBe(1)

    // Non-Windows platforms report WSL unsupported.
    const linuxManager = new BackendManager({ platform: "linux" })
    expect(await linuxManager.listWslDistros()).toEqual({ supported: false, distros: [], error: null })
    await expect(linuxManager.switchBackend({ kind: "wsl", distro: "Ubuntu" })).rejects.toThrow(
      /only available on Windows/
    )
  })

  it("parses LORELOOM_READY split across stdout chunks and trailing non-newline ready lines, and clears activeBackend on post-start crash", async () => {
    const children: ControllableFakeChild[] = []
    let launchCount = 0

    const spawnProcess = vi.fn<() => ChildProcess>(() => {
      launchCount += 1
      const child = new ControllableFakeChild({ pid: 6000 + launchCount, exitOnSigterm: true })
      children.push(child)
      if (launchCount === 1) {
        // Emit LORELOOM_READY split across two separate stdout chunks with non-ready noise before it.
        queueMicrotask(() => {
          child.stdout.write("Loreloom (production) starting...\n")
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43')
          child.stdout.write('001","port":43001,"mode":"production"}\n')
        })
      } else {
        // Emit LORELOOM_READY without a trailing newline right before exit (handled in onExit).
        queueMicrotask(() => {
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43002","port":43002,"mode":"production"}')
          child.emitExit(0, null)
        })
      }
      return child.asChildProcess()
    })

    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
    })

    const firstState = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(firstState.url).toBe("http://127.0.0.1:43001")
    expect(firstState.port).toBe(43001)

    // Unexpected post-start crash clears activeBackend so getState() reports empty URL and next switch re-boots!
    children[0]!.emitExit(1, null)
    expect(manager.getState().url).toBe("")
    expect(manager.getState().port).toBe(0)

    const rebooted = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(rebooted.url).toBe("http://127.0.0.1:43002")
    expect(launchCount).toBe(2)

    await manager.close()
  })

  it("kills stalled WSL child on startup timeout and escalates non-responsive children past SIGTERM to taskkill (win32) under fake timers", async () => {
    vi.useFakeTimers()

    const hungChild = new ControllableFakeChild({ pid: 7777, exitOnSigterm: false })
    const spawnProcess = vi.fn<() => ChildProcess>(() => hungChild.asChildProcess())

    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 2_000,
    })

    const bootResult = manager
      .switchBackend({ kind: "wsl", distro: "Ubuntu" })
      .then(() => null)
      .catch((error: unknown) => error)

    // Advance past startupTimeoutMs -> rejects and sends SIGTERM to hung child.
    await vi.advanceTimersByTimeAsync(2_000)
    const caughtError = await bootResult
    expect(caughtError).toBeInstanceOf(Error)
    expect((caughtError as Error).message).toMatch(/timed out after 2s/i)
    expect(hungChild.signalsReceived).toEqual(["SIGTERM"])

    // Advance past 3s CHILD_SHUTDOWN_GRACE_MS -> escalates to Windows taskkill /T /F /PID 7777.
    await vi.advanceTimersByTimeAsync(3_000)
    expect(execFileMock).toHaveBeenCalledWith(
      "taskkill",
      ["/T", "/F", "/PID", "7777"],
      { windowsHide: true },
      expect.any(Function)
    )
  })

  it("escalates non-responsive WSL child past SIGTERM to SIGKILL on close when platform is POSIX", async () => {
    vi.useFakeTimers()

    const nonResponsiveChild = new ControllableFakeChild({ pid: 8888, exitOnSigterm: false })
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: (() => {
        queueMicrotask(() => {
          nonResponsiveChild.stdout.write(
            'LORELOOM_READY {"url":"http://127.0.0.1:44001","port":44001,"mode":"production"}\n'
          )
        })
        return nonResponsiveChild.asChildProcess()
      }) as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
    })

    await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    // Simulate non-win32 platform property for testing POSIX SIGKILL fallback branch cleanly.
    Object.defineProperty(manager, "platform", { value: "linux" })

    let closeResolved = false
    const closePromise = manager.close().then(() => {
      closeResolved = true
    })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(nonResponsiveChild.signalsReceived).toEqual(["SIGTERM"])
    expect(closeResolved).toBe(false)

    await vi.advanceTimersByTimeAsync(2_100)
    await closePromise
    expect({ closeResolved }).toEqual({ closeResolved: true })
    expect(nonResponsiveChild.signalsReceived).toEqual(["SIGTERM", "SIGKILL"])
  })

  it("serializes concurrent switchBackend calls through operationQueue and makes identical target switches idempotent", async () => {
    const order: string[] = []
    let localPort = 45000
    let localStartCount = 0
    let wslSpawnCount = 0
    let resolveFirstLocal: (() => void) | null = null

    const startLocalServer = async (): Promise<RunningServer> => {
      localStartCount += 1
      const port = ++localPort
      order.push(`local-start-${port}`)
      if (port === 45001) {
        await new Promise<void>(resolve => {
          resolveFirstLocal = resolve
        })
      }
      order.push(`local-ready-${port}`)
      return {
        host: "127.0.0.1",
        port,
        mode: "production",
        close: async () => {
          order.push(`local-close-${port}`)
        },
      } as unknown as RunningServer
    }

    const wslChild = new ControllableFakeChild({ pid: 9001, exitOnSigterm: true })
    const spawnProcess = (): ChildProcess => {
      wslSpawnCount += 1
      order.push("wsl-spawn")
      queueMicrotask(() => {
        wslChild.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:46001","port":46001,"mode":"production"}\n')
      })
      return wslChild.asChildProcess()
    }

    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      startLocalServer,
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
    })

    // Enqueue 3 overlapping switches: local -> local (idempotent) -> wsl.
    const p1 = manager.switchBackend({ kind: "local" })
    const p2 = manager.switchBackend({ kind: "local" })
    const p3 = manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })

    await vi.waitFor(() => {
      expect(resolveFirstLocal).not.toBeNull()
    })
    // Before first boot resolves, neither the second call nor WSL has started.
    expect(order).toEqual(["local-start-45001"])

    resolveFirstLocal!()
    const [s1, s2, s3] = await Promise.all([p1, p2, p3])

    expect(s1.url).toBe("http://127.0.0.1:45001")
    expect(s2.url).toBe("http://127.0.0.1:45001")
    expect(s3.url).toBe("http://127.0.0.1:46001")
    expect(localStartCount).toBe(1)
    expect(wslSpawnCount).toBe(1)
    expect(order).toEqual(["local-start-45001", "local-ready-45001", "wsl-spawn", "local-close-45001"])

    // Idempotent switch to already-active WSL target performs zero new spawns.
    const sameWsl = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(sameWsl.url).toBe("http://127.0.0.1:46001")
    expect(wslSpawnCount).toBe(1)

    await manager.close()
  })
})
