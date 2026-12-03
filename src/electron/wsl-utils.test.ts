import type { ChildProcess, spawn as nodeSpawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { describe, expect, it, vi } from "vitest"
import type { RunningServer } from "../server/index.js"
import { BackendManager } from "./backend-manager.js"
import {
  parseServerReadyLine,
  parseWslDistroList,
  quotePosixShellArg,
  resolveAsarUnpackedPath,
  windowsPathToWslPath,
} from "./wsl-utils.js"

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, "utf16le")])
}

function createFakeChildProcess(): {
  child: ChildProcess
  stdout: PassThrough
  stderr: PassThrough
  killSpy: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>
} {
  const emitter = new EventEmitter() as ChildProcess & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  }
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  emitter.stdout = stdout
  emitter.stderr = stderr
  emitter.exitCode = null
  emitter.signalCode = null

  const killSpy = vi.fn<(signal?: NodeJS.Signals | number) => boolean>(signal => {
    emitter.signalCode = typeof signal === "string" ? signal : "SIGTERM"
    emitter.emit("exit", null, emitter.signalCode)
    emitter.emit("close", null, emitter.signalCode)
    return true
  })
  emitter.kill = killSpy as ChildProcess["kill"]

  return { child: emitter, stdout, stderr, killSpy }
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

describe("wsl-utils", () => {
  it("parses UTF-16LE (with and without BOM) and UTF-8 wsl.exe -l -q output while filtering Docker distros", () => {
    const bomBuffer = encodeUtf16LeWithBom("Ubuntu-24.04\r\ndocker-desktop\r\ndocker-desktop-data\r\nDebian\r\n\r\n")
    expect(parseWslDistroList(bomBuffer)).toEqual(["Ubuntu-24.04", "Debian"])

    const bomlessUtf16Buffer = Buffer.from("Ubuntu\r\n  Arch  \r\nDocker-Desktop\r\nUbuntu\r\n", "utf16le")
    expect(parseWslDistroList(bomlessUtf16Buffer)).toEqual(["Ubuntu", "Arch"])

    const utf8Buffer = Buffer.from("Fedora\n\ndocker-desktop-data\nUbuntu-22.04\n", "utf8")
    expect(parseWslDistroList(utf8Buffer)).toEqual(["Fedora", "Ubuntu-22.04"])

    // Guard against UTF-16LE text naively decoded as UTF-8 containing NUL bytes and BOM.
    const dirtyString = "\uFEFFU\0b\0u\0n\0t\0u\0\r\0\n\0"
    expect(parseWslDistroList(dirtyString)).toEqual(["Ubuntu"])
  })

  it("converts Windows drive paths and WSL UNC paths to POSIX WSL paths", () => {
    expect(windowsPathToWslPath(String.raw`C:\Users\Ada\Loreloom\dist\server\index.js`)).toBe(
      "/mnt/c/Users/Ada/Loreloom/dist/server/index.js"
    )
    expect(windowsPathToWslPath("D:/Projects/Writing Studio")).toBe("/mnt/d/Projects/Writing Studio")
    expect(windowsPathToWslPath(String.raw`\\?\E:\loreloom\app`)).toBe("/mnt/e/loreloom/app")
    expect(windowsPathToWslPath("C:\\")).toBe("/mnt/c")

    expect(windowsPathToWslPath(String.raw`\\wsl.localhost\Ubuntu-24.04\home\ada\notes`)).toBe("/home/ada/notes")
    expect(windowsPathToWslPath(String.raw`\\wsl$\Debian\srv\loreloom\index.js`)).toBe("/srv/loreloom/index.js")
    expect(windowsPathToWslPath(String.raw`\\wsl.localhost\Ubuntu`)).toBe("/")

    expect(windowsPathToWslPath("/home/ada/notes")).toBe("/home/ada/notes")
    expect(() => windowsPathToWslPath("")).toThrow(/cannot be empty/i)
    expect(() => windowsPathToWslPath(String.raw`relative\path`)).toThrow(/Unable to convert/)
  })

  it("parses LORELOOM_READY stdout lines and rejects malformed or unrelated lines", () => {
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:41234","port":41234,"mode":"production"}')
    ).toEqual({
      url: "http://127.0.0.1:41234",
      port: 41234,
      mode: "production",
    })

    expect(
      parseServerReadyLine('  LORELOOM_READY {"url":"http://127.0.0.1:3141","port":3141,"mode":"development"}  \r')
    ).toEqual({
      url: "http://127.0.0.1:3141",
      port: 3141,
      mode: "development",
    })

    expect(parseServerReadyLine("Loreloom (production) listening at http://127.0.0.1:41234")).toBeNull()
    expect(parseServerReadyLine("LORELOOM_READY {bad-json")).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"ftp://127.0.0.1:3141","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:0","port":0,"mode":"production"}')).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:3141","port":3141,"mode":"staging"}')
    ).toBeNull()
  })

  it("maps app.asar paths to app.asar.unpacked and quotes POSIX shell arguments safely", () => {
    expect(resolveAsarUnpackedPath(String.raw`C:\Program Files\Loreloom\resources\app.asar\dist\server\index.js`)).toBe(
      String.raw`C:\Program Files\Loreloom\resources\app.asar.unpacked\dist\server\index.js`
    )
    expect(resolveAsarUnpackedPath("/opt/Loreloom/resources/app.asar/dist/server/index.js")).toBe(
      "/opt/Loreloom/resources/app.asar.unpacked/dist/server/index.js"
    )
    expect(quotePosixShellArg("/mnt/c/Users/O'Brien/Loreloom/index.js")).toBe(
      String.raw`'/mnt/c/Users/O'\''Brien/Loreloom/index.js'`
    )
  })
})

describe("Electron BackendManager", () => {
  it("boots Local mode, switches to WSL and back to Local, and preserves Local if WSL boot fails", async () => {
    const localFirst = createFakeRunningServer(41001)
    const localSecond = createFakeRunningServer(41002)
    const startLocalServer = vi
      .fn<() => Promise<RunningServer>>()
      .mockResolvedValueOnce(localFirst.server)
      .mockResolvedValueOnce(localSecond.server)

    const wslGood = createFakeChildProcess()
    const wslMissingNode = createFakeChildProcess()

    const spawnProcess = vi.fn<(_cmd: string, args: readonly string[]) => ChildProcess>((_cmd, args) => {
      const distro = args[1]
      if (distro === "Ubuntu") {
        queueMicrotask(() => {
          wslGood.stdout.write('LORELOOM_READY {"url":"http://127.0.0.1:42001","port":42001,"mode":"production"}\n')
        })
        return wslGood.child
      }
      queueMicrotask(() => {
        wslMissingNode.stderr.write("LORELOOM_WSL_NODE_MISSING: Node.js 22+ is not installed in this WSL distro.\n")
        wslMissingNode.child.emit("exit", 127, null)
      })
      return wslMissingNode.child
    })

    const manager = new BackendManager({
      platform: "win32",
      serverEntryPath: String.raw`C:\Program Files\Loreloom\resources\app.asar\dist\server\index.js`,
      startLocalServer,
      execWslList: async () => encodeUtf16LeWithBom("Ubuntu\r\nDebian\r\ndocker-desktop\r\n"),
      spawnProcess: spawnProcess as unknown as typeof nodeSpawn,
      startupTimeoutMs: 5_000,
    })

    const distros = await manager.listWslDistros()
    expect(distros).toEqual({ supported: true, distros: ["Ubuntu", "Debian"], error: null })

    const initialState = await manager.start({ kind: "local" })
    expect(initialState.target).toEqual({ kind: "local" })
    expect(initialState.url).toBe("http://127.0.0.1:41001")

    // Failed WSL switch must keep the active Local backend running and report an actionable error.
    await expect(manager.switchBackend({ kind: "wsl", distro: "Debian" })).rejects.toThrow(/Node\.js 22\+/)
    expect(localFirst.getCloseCount()).toBe(0)
    expect(manager.getState().url).toBe("http://127.0.0.1:41001")

    // Successful WSL switch starts WSL child with unpacked POSIX path and tears down old Local backend.
    const wslState = await manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })
    expect(wslState.target).toEqual({ kind: "wsl", distro: "Ubuntu" })
    expect(wslState.url).toBe("http://127.0.0.1:42001")
    expect(localFirst.getCloseCount()).toBe(1)
    expect(spawnProcess).toHaveBeenCalledWith(
      "wsl.exe",
      expect.arrayContaining([
        "-d",
        "Ubuntu",
        "--",
        "bash",
        "-lc",
        expect.stringContaining("/mnt/c/Program Files/Loreloom/resources/app.asar.unpacked/dist/server/index.js"),
      ]),
      expect.objectContaining({ windowsHide: true })
    )

    // Switching back to Local terminates the WSL child process cleanly.
    const backLocal = await manager.switchBackend({ kind: "local" })
    expect(backLocal.target).toEqual({ kind: "local" })
    expect(backLocal.url).toBe("http://127.0.0.1:41002")
    expect(wslGood.killSpy).toHaveBeenCalledWith("SIGTERM")

    await manager.close()
    expect(localSecond.getCloseCount()).toBe(1)
  })

  it("reports WSL unsupported on non-Windows platforms", async () => {
    const manager = new BackendManager({ platform: "linux" })
    expect(await manager.listWslDistros()).toEqual({ supported: false, distros: [], error: null })
    await expect(manager.switchBackend({ kind: "wsl", distro: "Ubuntu" })).rejects.toThrow(/only available on Windows/)
  })
})
