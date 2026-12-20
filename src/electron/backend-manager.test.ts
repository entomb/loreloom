import type { ChildProcess, spawn as nodeSpawn } from "node:child_process"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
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

import type { BackendLifecycleEvent } from "./backend-manager.js"
import {
  BackendManager,
  CHILD_SHUTDOWN_GRACE_MS,
  buildWslBootstrapScript,
  probeBackendHealth,
} from "./backend-manager.js"

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, "utf16le")])
}

async function writeStubNode(binPath: string, version: string): Promise<void> {
  await fs.mkdir(path.dirname(binPath), { recursive: true })
  await fs.writeFile(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "-v" ]; then',
      `  echo "${version}"`,
      "  exit 0",
      "fi",
      `echo "LAUNCHED=${binPath}"`,
      'echo "PATH_VALUE=$PATH"',
      'echo "ARGS=$*"',
    ].join("\n"),
    { mode: 0o755 }
  )
}

class ControllableFakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid: number
  readonly signalsReceived: Array<NodeJS.Signals | number | undefined> = []
  stdinEnded = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private readonly exitOnSigterm: boolean

  constructor(options: { pid?: number; exitOnStdinEnd?: boolean; exitOnSigterm?: boolean } = {}) {
    super()
    this.pid = options.pid ?? 42_100
    this.exitOnSigterm = options.exitOnSigterm ?? false

    this.stdin.on("finish", () => {
      this.stdinEnded = true
      if (options.exitOnStdinEnd) {
        queueMicrotask(() => this.emitExit(0, null))
      }
    })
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

describe("Electron BackendManager lifecycle, hardening, timeouts, escalation, and concurrency", () => {
  afterEach(() => {
    vi.useRealTimers()
    execFileMock.mockClear()
  })

  it("boots Local mode, preserves Local when WSL fails (127/126/error), switches cleanly via stdin EOF, and handles non-Windows platforms", async () => {
    const localFirst = createFakeRunningServer(41001)
    const localSecond = createFakeRunningServer(41002)
    const startLocalServer = vi
      .fn<() => Promise<RunningServer>>()
      .mockResolvedValueOnce(localFirst.server)
      .mockResolvedValueOnce(localSecond.server)

    const wslGood = new ControllableFakeChild({ pid: 5001, exitOnStdinEnd: true })
    const wslMissingNode = new ControllableFakeChild({ pid: 5002 })
    const wslOldNode = new ControllableFakeChild({ pid: 5003 })
    const wslSpawnError = new ControllableFakeChild({ pid: 5004 })

    const spawnCalls: Array<{ cmd: string; args: readonly string[]; stdio: unknown }> = []
    const spawnProcess = vi.fn<(_cmd: string, args: readonly string[], options?: { stdio?: unknown }) => ChildProcess>(
      (cmd, args, options) => {
        spawnCalls.push({ cmd, args, stdio: options?.stdio })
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
      }
    )

    const events: BackendLifecycleEvent[] = []
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Program Files\Loreloom\resources\app.asar\dist\server\index.js`,
      startLocalServer,
      execWslList: async () => encodeUtf16LeWithBom("Ubuntu\r\nDebian\r\ndocker-desktop\r\n"),
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      checkBackendReachable: async () => true,
      onBackendEvent: event => events.push(event),
    })

    expect(await manager.listWslDistros()).toEqual({ supported: true, distros: ["Ubuntu", "Debian"], error: null })
    const localState = await manager.start({ kind: "local" })
    expect(localState.url).toBe("http://127.0.0.1:41001")
    expect(localState.status).toBe("running")

    // Failed WSL boots (127 missing Node, 126 old Node version, spawn error) preserve active Local backend.
    await expect(manager.switchBackend({ kind: "wsl", distro: "Debian" })).rejects.toThrow(
      /Node\.js 22\+ is not installed/
    )
    await expect(manager.switchBackend({ kind: "wsl", distro: "OldNode" })).rejects.toThrow(/Found Node\.js v20\.11\.0/)
    await expect(manager.switchBackend({ kind: "wsl", distro: "BrokenSpawn" })).rejects.toThrow(/ENOENT/)
    expect(localFirst.getCloseCount()).toBe(0)
    expect(manager.getState().url).toBe("http://127.0.0.1:41001")
    expect(manager.getState().status).toBe("running")

    // Invalid WSL distro names are rejected before spawning.
    for (const badDistro of ["", "   ", "Ubuntu\nmalicious", "Ubuntu\0nul"]) {
      await expect(manager.switchBackend({ kind: "wsl", distro: badDistro })).rejects.toThrow(
        /Invalid WSL distribution/
      )
    }

    // Successful WSL switch spawns with piped stdin + --exit-on-stdin-eof and closes old Local server.
    const wslState = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(wslState).toMatchObject({
      target: { kind: "wsl", distro: "Ubuntu" },
      url: "http://127.0.0.1:42001",
      status: "running",
      crashError: null,
    })
    expect(localFirst.getCloseCount()).toBe(1)
    const ubuntuCall = spawnCalls.find(call => call.args[1] === "Ubuntu")
    expect(ubuntuCall?.stdio).toEqual(["pipe", "pipe", "pipe"])
    expect(ubuntuCall?.args[2]).toBe("--exec")
    expect(ubuntuCall?.args[3]).toBe("bash")
    expect(ubuntuCall?.args[4]).toBe("-lc")
    const wrapper = ubuntuCall?.args[5] ?? ""
    const encodedMatch = /^source <\(printf %s ([A-Za-z0-9+/=]+) \| base64 -d\)$/.exec(wrapper)
    expect(encodedMatch).not.toBeNull()
    const decodedBootstrap = Buffer.from(encodedMatch![1]!, "base64").toString("utf8")
    expect(decodedBootstrap).toContain("--exit-on-stdin-eof")
    expect(decodedBootstrap).toContain("/mnt/c/Program Files/Loreloom/resources/app.asar.unpacked/dist/server/index.js")

    // Switching back to Local closes WSL child stdin first for clean exit without sending SIGTERM or taskkill (§6-E1).
    const backLocal = await manager.switchBackend({ kind: "local" })
    expect(backLocal.url).toBe("http://127.0.0.1:41002")
    expect({ stdinEnded: wslGood.stdinEnded, signalsReceived: wslGood.signalsReceived }).toEqual({
      stdinEnded: true,
      signalsReceived: [],
    })
    expect(execFileMock).not.toHaveBeenCalled()
    // Intentional shutdown never emits a crashed event.
    expect(events.some(event => event.type === "crashed")).toBe(false)

    await manager.close()
    expect(localSecond.getCloseCount()).toBe(1)

    // Non-Windows platforms report WSL unsupported.
    const linuxManager = new BackendManager({ platform: "linux" })
    expect(await linuxManager.listWslDistros()).toEqual({ supported: false, distros: [], error: null })
    await expect(linuxManager.switchBackend({ kind: "wsl", distro: "Ubuntu" })).rejects.toThrow(
      /only available on Windows/
    )
  })

  it("rejects dead-handle startup when child emits LORELOOM_READY without newline and exits (NEW-8)", async () => {
    const deadChild = new ControllableFakeChild({ pid: 6101 })
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: (() => {
        queueMicrotask(() => {
          deadChild.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43002","port":43002,"mode":"production"}')
          deadChild.emitExit(1, null)
        })
        return deadChild.asChildProcess()
      }) as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      checkBackendReachable: async () => true,
    })

    await expect(manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })).rejects.toThrow(/exited with code 1/)
    expect(manager.getState().url).toBe("")
    expect(manager.getState().port).toBe(0)
  })

  it("drains stdout and stderr after LORELOOM_READY without accumulating unread chunks (L6)", async () => {
    const noisyChild = new ControllableFakeChild({ pid: 6201, exitOnStdinEnd: true })
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: (() => {
        queueMicrotask(() => {
          noisyChild.stdout.write("Loreloom (production) starting...\n")
          noisyChild.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43010","port":43010,"mode":"production"}\n')
        })
        return noisyChild.asChildProcess()
      }) as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      checkBackendReachable: async () => true,
    })

    const state = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(state.url).toBe("http://127.0.0.1:43010")

    // Write > 128 KB of post-startup logs to stdout & stderr; resumed streams must drain continuously.
    const chunk = Buffer.alloc(16_384, "x")
    for (let i = 0; i < 10; i += 1) {
      noisyChild.stdout.write(chunk)
      noisyChild.stderr.write(chunk)
    }
    await new Promise<void>(resolve => setImmediate(resolve))

    expect({
      stdoutFlowing: noisyChild.stdout.readableFlowing,
      stderrFlowing: noisyChild.stderr.readableFlowing,
      stdoutBuffered: noisyChild.stdout.readableLength,
      stderrBuffered: noisyChild.stderr.readableLength,
    }).toEqual({
      stdoutFlowing: true,
      stderrFlowing: true,
      stdoutBuffered: 0,
      stderrBuffered: 0,
    })

    await manager.close()
  })

  it("parses split LORELOOM_READY chunks, emits crashed event on unexpected post-start exit, and allows restarting same distro (§6-E2)", async () => {
    const children: ControllableFakeChild[] = []
    let launchCount = 0

    const spawnProcess = vi.fn<() => ChildProcess>(() => {
      launchCount += 1
      const child = new ControllableFakeChild({ pid: 6300 + launchCount, exitOnStdinEnd: true })
      children.push(child)
      if (launchCount === 1) {
        queueMicrotask(() => {
          child.stdout.write("Loreloom (production) starting...\n")
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43')
          child.stdout.write('001","port":43001,"mode":"production"}\n')
        })
      } else {
        queueMicrotask(() => {
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:43002","port":43002,"mode":"production"}\n')
        })
      }
      return child.asChildProcess()
    })

    const crashedEvents: BackendLifecycleEvent[] = []
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      checkBackendReachable: async () => true,
    })
    manager.subscribe(event => {
      if (event.type === "crashed") {
        crashedEvents.push(event)
      }
    })

    const firstState = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(firstState.url).toBe("http://127.0.0.1:43001")
    expect(firstState.port).toBe(43001)

    // Unexpected post-start crash clears activeBackend, marks status crashed, and notifies subscribers.
    children[0]!.emitExit(137, null)
    expect(manager.getState()).toMatchObject({
      target: { kind: "wsl", distro: "Ubuntu" },
      url: "",
      port: 0,
      status: "crashed",
    })
    expect(manager.getState().crashError).toMatch(/exited unexpectedly.*137/)
    expect(crashedEvents).toHaveLength(1)
    expect(crashedEvents[0]).toMatchObject({
      type: "crashed",
      target: { kind: "wsl", distro: "Ubuntu" },
    })

    // Restarting the same crashed WSL distro boots a fresh child and clears crash state.
    const rebooted = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(rebooted).toMatchObject({
      target: { kind: "wsl", distro: "Ubuntu" },
      url: "http://127.0.0.1:43002",
      status: "running",
      crashError: null,
    })
    expect(launchCount).toBe(2)

    await manager.close()
  })

  it("closes stdin first, escalates stalled WSL child to SIGTERM, then to taskkill (win32) across 5s grace window", async () => {
    vi.useFakeTimers()

    const hungChild = new ControllableFakeChild({ pid: 7777, exitOnStdinEnd: false, exitOnSigterm: false })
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

    // Advance past startupTimeoutMs -> rejects and closes stdin first before SIGTERM.
    await vi.advanceTimersByTimeAsync(2_000)
    const caughtError = await bootResult
    expect(caughtError).toBeInstanceOf(Error)
    expect((caughtError as Error).message).toMatch(/timed out after 2s/i)
    expect({ stdinEnded: hungChild.stdinEnded, signalsReceived: hungChild.signalsReceived }).toEqual({
      stdinEnded: true,
      signalsReceived: [],
    })

    // Advance past stdin grace (half of 5,000ms = 2,500ms) -> escalates to SIGTERM.
    await vi.advanceTimersByTimeAsync(CHILD_SHUTDOWN_GRACE_MS / 2)
    expect(hungChild.signalsReceived).toEqual(["SIGTERM"])
    expect(execFileMock).not.toHaveBeenCalled()

    // Advance past remaining SIGTERM grace -> escalates to Windows taskkill /T /F /PID 7777.
    await vi.advanceTimersByTimeAsync(CHILD_SHUTDOWN_GRACE_MS / 2)
    expect(execFileMock).toHaveBeenCalledWith(
      "taskkill",
      ["/T", "/F", "/PID", "7777"],
      { windowsHide: true },
      expect.any(Function)
    )
  })

  it("escalates non-responsive WSL child from stdin EOF -> SIGTERM -> SIGKILL on close when platform is POSIX", async () => {
    vi.useFakeTimers()

    const nonResponsiveChild = new ControllableFakeChild({ pid: 8888, exitOnStdinEnd: false, exitOnSigterm: false })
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
      checkBackendReachable: async () => true,
    })

    await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    // Simulate non-win32 platform property for testing POSIX SIGKILL fallback branch cleanly.
    Object.defineProperty(manager, "platform", { value: "linux" })

    let closeResolved = false
    const closePromise = manager.close().then(() => {
      closeResolved = true
    })

    await vi.advanceTimersByTimeAsync(1_000)
    expect({
      stdinEnded: nonResponsiveChild.stdinEnded,
      signalsReceived: nonResponsiveChild.signalsReceived,
      closeResolved,
    }).toEqual({
      stdinEnded: true,
      signalsReceived: [],
      closeResolved: false,
    })

    await vi.advanceTimersByTimeAsync(1_600)
    expect(nonResponsiveChild.signalsReceived).toEqual(["SIGTERM"])
    expect(closeResolved).toBe(false)

    await vi.advanceTimersByTimeAsync(2_600)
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

    const wslChild = new ControllableFakeChild({ pid: 9001, exitOnStdinEnd: true })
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
      checkBackendReachable: async () => true,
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

  it.skipIf(process.platform === "win32")(
    "probes nvm, XDG nvm, fnm, and mise binaries directly in bash without relying on nvm.sh default aliases or PATH",
    async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-wsl-bootstrap-"))
      const entryPath = "/mnt/c/Program Files/Loreloom/app.asar.unpacked/dist/server/index.js"
      const script = buildWslBootstrapScript(entryPath)
      // Single-line script avoids Windows CreateProcess newline quoting hazards when passed to wsl.exe.
      expect(script).not.toContain("\n")

      try {
        // 1. Classic ~/.nvm install without nvm.sh or default alias, plus older v18 on PATH.
        const homeNvm = path.join(tempRoot, "home-nvm")
        const oldPathBinDir = path.join(tempRoot, "old-path-bin")
        const oldNode = path.join(oldPathBinDir, "node")
        const nvmNode = path.join(homeNvm, ".nvm", "versions", "node", "v99.2.0", "bin", "node")
        await writeStubNode(oldNode, "v18.19.1")
        await writeStubNode(nvmNode, "v99.2.0")

        const nvmRun = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: {
            HOME: homeNvm,
            PATH: `${oldPathBinDir}:/usr/bin:/bin`,
          },
        })
        expect(nvmRun.status).toBe(0)
        expect(nvmRun.stdout).toContain(`LAUNCHED=${nvmNode}`)
        expect(nvmRun.stdout).toContain(`PATH_VALUE=${path.dirname(nvmNode)}:`)
        expect(nvmRun.stdout).toContain(`ARGS=${entryPath} --port 0 --mode production --exit-on-stdin-eof`)

        // 2. XDG ~/.config/nvm install when NVM_DIR is unset and PATH has no node at all.
        const homeXdg = path.join(tempRoot, "home-xdg")
        const xdgNvmNode = path.join(homeXdg, ".config", "nvm", "versions", "node", "v99.3.1", "bin", "node")
        await writeStubNode(xdgNvmNode, "v99.3.1")

        const xdgRun = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: {
            HOME: homeXdg,
            PATH: "/bin",
          },
        })
        expect(xdgRun.status).toBe(0)
        expect(xdgRun.stdout).toContain(`LAUNCHED=${xdgNvmNode}`)
        expect(xdgRun.stdout).toContain(`PATH_VALUE=${path.dirname(xdgNvmNode)}:`)

        // 3. fnm + mise: selects the highest version across managers.
        const homeMulti = path.join(tempRoot, "home-multi")
        const fnmNode = path.join(
          homeMulti,
          ".local",
          "share",
          "fnm",
          "node-versions",
          "v99.4.0",
          "installation",
          "bin",
          "node"
        )
        const miseNode = path.join(homeMulti, ".local", "share", "mise", "installs", "node", "99.5.2", "bin", "node")
        await writeStubNode(fnmNode, "v99.4.0")
        await writeStubNode(miseNode, "v99.5.2")

        const multiRun = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: {
            HOME: homeMulti,
            PATH: "/bin",
          },
        })
        expect(multiRun.status).toBe(0)
        expect(multiRun.stdout).toContain(`LAUNCHED=${miseNode}`)
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true })
      }
    }
  )
})

describe("WSL host reachability gate", () => {
  it("polls until the WSL backend is reachable from Windows before resolving startup", async () => {
    const child = new ControllableFakeChild({ pid: 9101, exitOnStdinEnd: true })
    let probeCount = 0
    const checkBackendReachable = vi.fn<(url: string, timeoutMs: number) => Promise<boolean>>(async () => {
      probeCount += 1
      return probeCount >= 3
    })
    const logs: string[] = []
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: (() => {
        queueMicrotask(() => {
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:47001","port":47001,"mode":"production"}\n')
        })
        return child.asChildProcess()
      }) as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      probeTimeoutMs: 5,
      probeIntervalMs: 1,
      reachabilityTimeoutMs: 1_000,
      checkBackendReachable,
      onLog: (level, message) => logs.push(`${level}:${message}`),
    })

    const state = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(state).toMatchObject({ url: "http://127.0.0.1:47001", port: 47001, status: "running" })
    expect(checkBackendReachable).toHaveBeenCalledTimes(3)
    expect(checkBackendReachable).toHaveBeenCalledWith("http://127.0.0.1:47001", 5)
    expect(logs.some(line => line.includes("reachable after 3 probe attempts"))).toBeTruthy()
    await manager.close()
    expect(child.stdinEnded).toBeTruthy()
  })

  it("terminates the WSL child and reports a clear error when localhost forwarding never becomes reachable", async () => {
    const child = new ControllableFakeChild({ pid: 9102, exitOnStdinEnd: true })
    const checkBackendReachable = vi.fn<(url: string, timeoutMs: number) => Promise<boolean>>(async () => false)
    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Loreloom\dist\server\index.js`,
      spawnProcess: (() => {
        queueMicrotask(() => {
          child.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:47002","port":47002,"mode":"production"}\n')
        })
        return child.asChildProcess()
      }) as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
      probeTimeoutMs: 5,
      probeIntervalMs: 2,
      reachabilityTimeoutMs: 25,
      checkBackendReachable,
    })

    await expect(manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })).rejects.toThrow(
      /did not become reachable from Windows/
    )
    expect(checkBackendReachable.mock.calls.length).toBeGreaterThan(1)
    expect(child.stdinEnded).toBeTruthy()
    expect(manager.getState()).toMatchObject({ url: "", port: 0 })
  })

  it("probeBackendHealth returns true only when GET /api/health answers 200", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end('{"status":"ok"}')
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => {
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      expect(await probeBackendHealth(`http://127.0.0.1:${port}`, 1_000)).toBeTruthy()
    } finally {
      await new Promise<void>(resolve => {
        server.close(() => resolve())
      })
    }
    expect(await probeBackendHealth(`http://127.0.0.1:${port}`, 300)).toBe(false)
    expect(await probeBackendHealth("not-a-url", 300)).toBe(false)
  })
})
