import type { ChildProcess, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentRuntimeUnavailableError } from "../../agent-runtime.js"
import { AgentService } from "../../agent-service.js"
import { ArticleStore } from "../../../articles/article-store.js"
import type { SpawnProcessFn } from "./opencode-supervisor.js"
import {
  OpencodeSupervisor,
  buildOpencodeSetupGuidance,
  resolveOpencodeBinary,
  resolveOpencodeBinaryCandidates,
} from "./opencode-supervisor.js"
import { ProposalStore } from "../../../articles/proposal-store.js"
import { SseHub } from "../../../http/sse-hub.js"
import { WorkspaceService } from "../../../workspace/workspace-service.js"

const throwEftypeSpawn: SpawnProcessFn = () => {
  throw Object.assign(new Error("spawn EFTYPE"), { code: "EFTYPE" })
}

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid: number
  readonly kills: Array<NodeJS.Signals | number | undefined> = []
  exitCode: number | null = null
  killed = false

  private readonly exitOnSigterm: boolean

  constructor(options: { pid?: number; exitOnSigterm?: boolean } = {}) {
    super()
    this.pid = options.pid ?? 42_001
    this.exitOnSigterm = options.exitOnSigterm ?? false
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal)
    this.killed = true
    if (signal === "SIGTERM" && this.exitOnSigterm && this.exitCode === null) {
      queueMicrotask(() => this.emitExit(0, "SIGTERM"))
    }
    return true
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null) {
      return
    }
    this.exitCode = code ?? 1
    this.emit("exit", code, signal)
    this.emit("close", code, signal)
  }
}

interface SpawnCall {
  command: string
  args: readonly string[]
  options: SpawnOptions
  proc: FakeChildProcess
}

function createFakeSpawner(handler: (call: SpawnCall) => void): { calls: SpawnCall[]; spawnProcess: SpawnProcessFn } {
  const calls: SpawnCall[] = []
  const spawnProcess: SpawnProcessFn = (command, args, options) => {
    const proc = new FakeChildProcess({ pid: 50_000 + calls.length })
    const call: SpawnCall = { command, args, options, proc }
    calls.push(call)
    handler(call)
    return proc as unknown as ChildProcess
  }
  return { calls, spawnProcess }
}

const createCrashTestFetchMock = (): typeof fetch => async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  const pathname = new URL(url).pathname
  if (pathname === "/api/provider") {
    return Response.json({ data: [{ id: "opencode", name: "OpenCode" }] })
  }
  if (pathname === "/api/model") {
    return Response.json({
      data: [
        {
          id: "glm-5.3-flash",
          providerID: "opencode",
          name: "GLM 5.3 Flash",
          cost: [{ input: 0, output: 0 }],
        },
      ],
    })
  }
  if (pathname === "/api/model/default") {
    return Response.json({ data: { id: "glm-5.3-flash", providerID: "opencode" } })
  }
  if (pathname === "/api/session" && init?.method === "POST") {
    return Response.json({ data: { id: "ses_crash_1" } })
  }
  if (pathname.endsWith("/instructions/entries/loreloom") || pathname.endsWith("/model")) {
    return new Response(null, { status: 204 })
  }
  if (pathname.endsWith("/prompt")) {
    return Response.json({ data: { id: "msg_u1" } })
  }
  if (pathname === "/api/event") {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () => {
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        })
      },
    })
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  }
  return new Response(null, { status: 204 })
}

describe("OpencodeSupervisor process supervision and binary discovery", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("resolves launch targets cleanly across loopback URLs, binary discovery, and error states", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-sup-target-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))

    const fakeBin = path.join(tempDir, "opencode")
    await fs.writeFile(fakeBin, "#!/bin/sh\necho '2.4.2'\n", { mode: 0o755 })

    const supervisor = new OpencodeSupervisor({
      platform: "linux",
      binaryResolver: async () => fakeBin,
    })

    expect(await supervisor.resolveLaunchTarget({})).toEqual({
      ok: true,
      binaryPath: fakeBin,
      opencodeUrl: null,
    })

    expect(await supervisor.resolveLaunchTarget({ urlOverride: "http://127.0.0.1:4100" })).toEqual({
      ok: true,
      binaryPath: null,
      opencodeUrl: "http://127.0.0.1:4100",
    })

    expect(await supervisor.resolveLaunchTarget({ urlOverride: "https://remote.example.com" })).toMatchObject({
      ok: false,
      state: "error",
      reason: expect.stringMatching(/non-loopback/i),
    })

    expect(
      await supervisor.resolveLaunchTarget({ binaryOverride: path.join(tempDir, "missing-opencode") })
    ).toMatchObject({
      ok: false,
      state: "error",
      reason: expect.stringMatching(/not found or is not executable/i),
    })

    const missingSupervisor = new OpencodeSupervisor({ binaryResolver: async () => null })
    expect(await missingSupervisor.resolveLaunchTarget({})).toMatchObject({
      ok: false,
      state: "unavailable",
      reason: expect.stringMatching(/was not found/i),
    })

    // Also verify resolveOpencodeBinary picks up OPENCODE_BIN cleanly.
    expect(await resolveOpencodeBinary({ OPENCODE_BIN: fakeBin }, { platform: "linux", homeDir: tempDir })).toBe(
      fakeBin
    )
  })

  it("escalates POSIX startup timeout from SIGTERM to SIGKILL when child ignores SIGTERM", async () => {
    let serveProc: FakeChildProcess | null = null
    const { spawnProcess } = createFakeSpawner(call => {
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          call.proc.stdout.write("opencode v2.5.0\n")
          call.proc.emitExit(0)
        })
        return
      }
      serveProc = call.proc
      // Intentionally emit neither URL nor password and ignore SIGTERM.
    })

    const supervisor = new OpencodeSupervisor({
      platform: "linux",
      spawnProcess,
      allocatePort: async () => 43_210,
      startupTimeoutMs: 40,
      shutdownGraceMs: 25,
    })

    await expect(
      supervisor.startRuntime({
        binaryPath: "/mock/bin/opencode",
        opencodeUrl: null,
        mcpEndpoint: null,
        workspacePath: null,
      })
    ).rejects.toThrow(/Timeout waiting for OpenCode server to start after 40ms/i)

    expect(serveProc).not.toBeNull()
    expect(serveProc!.kills).toEqual(["SIGTERM", "SIGKILL"])
  })

  it("terminates Windows .cmd trees with taskkill /PID <pid> /T /F on startup timeout and close()", async () => {
    const taskkillCalls: Array<{ command: string; args: readonly string[] }> = []
    let serveOptions: SpawnOptions | null = null
    let servePid = 0
    let mode: "timeout" | "ready" = "timeout"

    const { spawnProcess } = createFakeSpawner(call => {
      if (call.command === "taskkill") {
        taskkillCalls.push({ command: call.command, args: call.args })
        queueMicrotask(() => call.proc.emitExit(0))
        return
      }
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          call.proc.stdout.write("opencode 2.5.0\n")
          call.proc.emitExit(0)
        })
        return
      }
      serveOptions = call.options
      servePid = call.proc.pid
      if (mode === "ready") {
        queueMicrotask(() => {
          call.proc.stdout.write("opencode server listening on http://127.0.0.1:43211\n")
          call.proc.stdout.write("server password win-ephemeral-secret\n")
        })
      }
    })

    const supervisor = new OpencodeSupervisor({
      platform: "win32",
      spawnProcess,
      allocatePort: async () => 43_211,
      startupTimeoutMs: 35,
      shutdownGraceMs: 25,
    })

    // 1. Startup timeout on win32 invokes taskkill /T /F and enables shell for .cmd shim.
    const winCmdPath = String.raw`C:\Users\writer\AppData\Roaming\npm\opencode.cmd`
    await expect(
      supervisor.startRuntime({
        binaryPath: winCmdPath,
        opencodeUrl: null,
        mcpEndpoint: null,
        workspacePath: null,
      })
    ).rejects.toThrow(/Timeout waiting for OpenCode server to start/i)

    const capturedServeOptions = serveOptions as SpawnOptions | null
    expect(capturedServeOptions).toMatchObject({ shell: true })
    expect(taskkillCalls).toContainEqual({
      command: "taskkill",
      args: ["/PID", String(servePid), "/T", "/F"],
    })

    // 2. Intentional close() on win32 also uses taskkill /T /F without firing onRuntimeExited.
    mode = "ready"
    taskkillCalls.length = 0
    const onRuntimeExited = vi.fn<() => void>()
    const runtime = await supervisor.startRuntime({
      binaryPath: winCmdPath,
      opencodeUrl: null,
      mcpEndpoint: null,
      workspacePath: null,
      onRuntimeExited,
    })

    await runtime.close()
    expect(taskkillCalls).toContainEqual({
      command: "taskkill",
      args: ["/PID", String(servePid), "/T", "/F"],
    })
    expect(onRuntimeExited).not.toHaveBeenCalled()
  })

  it("caps noisy stdout/stderr during version probe and startup and redacts passwords in failure errors", async () => {
    const { spawnProcess } = createFakeSpawner(call => {
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          // Emit > 100 KB of noise before the trailing version line.
          call.proc.stdout.write("noise ".repeat(20_000))
          call.proc.stdout.write("\nopencode v2.6.0\n")
          call.proc.emitExit(0)
        })
        return
      }
      queueMicrotask(() => {
        call.proc.stdout.write("server password ultra-secret-startup-pass\n")
        call.proc.stderr.write("spam ".repeat(40_000))
        call.proc.stderr.write("fatal: bind failed with server password ultra-secret-startup-pass\n")
        call.proc.emitExit(2)
      })
    })

    const supervisor = new OpencodeSupervisor({
      platform: "linux",
      spawnProcess,
      allocatePort: async () => 43_212,
      maxCapturedOutputChars: 1_024,
    })

    const version = await supervisor.readBinaryVersion("/mock/bin/opencode")
    expect(version).not.toBeNull()
    expect(version!.length).toBeLessThanOrEqual(1_024)
    expect(version).toContain("opencode v2.6.0")

    let caughtError: Error | null = null
    try {
      await supervisor.startRuntime({
        binaryPath: "/mock/bin/opencode",
        opencodeUrl: null,
        mcpEndpoint: null,
        workspacePath: null,
      })
    } catch (error) {
      caughtError = error as Error
    }

    expect(caughtError).not.toBeNull()
    expect(caughtError!.message).toContain("exited with code 2")
    expect(caughtError!.message).toContain("[REDACTED]")
    expect(caughtError!.message).not.toContain("ultra-secret-startup-pass")
    expect(caughtError!.message.length).toBeLessThan(600)
  })

  it("rejects OpenCode v1 binaries with AgentRuntimeUnavailableError before spawning serve", async () => {
    const { calls, spawnProcess } = createFakeSpawner(call => {
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          call.proc.stdout.write("1.19.4\n")
          call.proc.emitExit(0)
        })
      }
    })

    const supervisor = new OpencodeSupervisor({ platform: "linux", spawnProcess })

    await expect(
      supervisor.startRuntime({
        binaryPath: "/mock/bin/opencode",
        opencodeUrl: null,
        mcpEndpoint: null,
        workspacePath: null,
      })
    ).rejects.toBeInstanceOf(AgentRuntimeUnavailableError)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toEqual(["--version"])
  })

  it("notifies AgentService on unexpected post-startup child exit, failing active turns and transitioning status to error", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-sup-crash-"))
    cleanups.push(() => fs.rm(tempRoot, { recursive: true, force: true }))
    const workspaceDir = path.join(tempRoot, "workspace")
    await fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "posts", "draft.md"), "# Draft\n\nBody.\n", "utf8")

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({ sseHub, recentsPath: path.join(tempRoot, "recents.json") })
    await workspaceService.openWorkspace(workspaceDir)
    const articleStore = new ArticleStore({ workspaceService, sseHub })
    const proposalStore = new ProposalStore({ workspaceService, sseHub })

    const spawnedServeProcs: FakeChildProcess[] = []
    const { spawnProcess } = createFakeSpawner(call => {
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          call.proc.stdout.write("opencode v2.5.1\n")
          call.proc.emitExit(0)
        })
        return
      }
      spawnedServeProcs.push(call.proc)
      queueMicrotask(() => {
        call.proc.stdout.write("opencode server listening on http://127.0.0.1:43219\n")
        call.proc.stdout.write("server password runtime-pass\n")
      })
    })

    const fetchMock = createCrashTestFetchMock()

    const supervisor = new OpencodeSupervisor({
      platform: "linux",
      spawnProcess,
      binaryResolver: async () => "/mock/bin/opencode",
      allocatePort: async () => 43_219,
      shutdownGraceMs: 20,
      fetchImpl: fetchMock,
    })

    const agentService = new AgentService({
      workspaceService,
      articleStore,
      proposalStore,
      supervisor,
      sseHub,
      getMcpEndpoint: () => null,
      opencodeUrl: null,
    })
    cleanups.push(async () => {
      await agentService.close()
      articleStore.dispose()
      await workspaceService.close()
      sseHub.closeAll()
    })

    const initialStatus = await agentService.getStatus()
    expect(initialStatus.state).toBe("ready")
    expect(spawnedServeProcs).toHaveLength(1)

    await agentService.sendMessage({ path: "posts/draft.md", message: "Draft intro." })
    const busyChat = await agentService.getChatState("posts/draft.md")
    expect(busyChat).toMatchObject({ isBusy: true })

    // Simulate an unexpected crash of the supervised opencode serve child process.
    spawnedServeProcs[0]!.emitExit(137, "SIGKILL")

    const crashedStatus = await agentService.getStatus()
    expect(crashedStatus.state).toBe("error")
    expect(crashedStatus.reason).toMatch(/exited unexpectedly.*SIGKILL/i)

    const chatAfterCrash = await agentService.getChatState("posts/draft.md")
    expect(chatAfterCrash.isBusy).toBe(false)
    expect(chatAfterCrash.messages[chatAfterCrash.messages.length - 1]?.status).toBe("error")
    expect(chatAfterCrash.messages[chatAfterCrash.messages.length - 1]?.error).toMatch(/exited unexpectedly/i)

    // Explicit reconnect() spawns a fresh supervised runtime and restores ready state.
    const recoveredStatus = await agentService.reconnect()
    expect(recoveredStatus.state).toBe("ready")
    expect(spawnedServeProcs).toHaveLength(2)
  })

  it("returns null from readBinaryVersion and fails closed when spawn throws synchronously", async () => {
    const fakeWindowsScript = String.raw`C:\fake\opencode.sh`
    const supervisor = new OpencodeSupervisor({
      platform: "win32",
      spawnProcess: throwEftypeSpawn,
    })

    expect(await supervisor.readBinaryVersion(fakeWindowsScript)).toBeNull()
    await expect(
      supervisor.startRuntime({
        binaryPath: fakeWindowsScript,
        opencodeUrl: null,
        mcpEndpoint: null,
        workspacePath: null,
      })
    ).rejects.toBeInstanceOf(AgentRuntimeUnavailableError)
  })

  it("returns platform-aware OpenCode setup guidance for Windows PowerShell, Scoop/Choco v1 upgrades, and POSIX", () => {
    const winDefault = buildOpencodeSetupGuidance("win32")
    expect(winDefault.commands).toEqual(["npm install -g @opencode/cli", "opencode auth login"])
    expect(winDefault.instructions).toContain("npm install -g @opencode/cli")
    expect(winDefault.instructions).not.toContain("curl -fsSL")

    const winScoopV1 = buildOpencodeSetupGuidance("win32", {
      binaryPath: String.raw`C:\Users\writer\scoop\shims\opencode.exe`,
      reason: String.raw`OpenCode v2 is required (found 1.19.5 at C:\Users\writer\scoop\shims\opencode.exe).`,
    })
    expect(winScoopV1.commands).toEqual([
      "scoop uninstall opencode",
      "npm install -g @opencode/cli",
      "opencode auth login",
    ])
    expect(winScoopV1.instructions).toContain("scoop uninstall opencode")

    const winChocoV1 = buildOpencodeSetupGuidance("win32", {
      binaryPath: String.raw`C:\ProgramData\chocolatey\bin\opencode.exe`,
      reason: "OpenCode v2 is required (found 1.19.5).",
    })
    expect(winChocoV1.commands[0]).toBe("choco uninstall opencode")

    const linuxDefault = buildOpencodeSetupGuidance("linux")
    expect(linuxDefault.commands).toEqual(["curl -fsSL https://opencode.ai/install | bash", "opencode auth login"])
    expect(linuxDefault.instructions).toContain("opencode.ai/install")
  })

  it("discovers OpenCode across XDG nvm/fnm/mise/Scoop and prefers a v2 binary when a v1 shim appears earlier in PATH", async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-opencode-candidates-"))
    cleanups.push(() => fs.rm(tempHome, { recursive: true, force: true }))

    // 1. POSIX discovery finds XDG ~/.config/nvm and prefers native Linux binaries over /mnt/c interop shims.
    const xdgNvmBin = path.join(tempHome, ".config", "nvm", "versions", "node", "v22.15.0", "bin", "opencode")
    await fs.mkdir(path.dirname(xdgNvmBin), { recursive: true })
    await fs.writeFile(xdgNvmBin, "#!/bin/sh\necho '2.4.0'\n", { mode: 0o755 })

    const linuxCandidates = await resolveOpencodeBinaryCandidates(
      { PATH: "/mnt/c/Users/writer/AppData/Roaming/npm" },
      { platform: "linux", homeDir: tempHome }
    )
    expect(linuxCandidates[0]).toBe(xdgNvmBin)

    // 2. Windows discovery finds both Scoop shim and %APPDATA%\npm, and supervisor skips v1 Scoop shim when npm v2 exists.
    const scoopDir = path.join(tempHome, "scoop", "shims")
    const npmDir = path.join(tempHome, "AppData", "Roaming", "npm")
    const scoopExe = path.join(scoopDir, "opencode.exe")
    const npmCmd = path.join(npmDir, "opencode.cmd")
    await fs.mkdir(scoopDir, { recursive: true })
    await fs.mkdir(npmDir, { recursive: true })
    await fs.writeFile(scoopExe, "scoop-v1", "utf8")
    await fs.writeFile(npmCmd, "npm-v2", "utf8")

    const winEnv: NodeJS.ProcessEnv = {
      PATH: scoopDir,
      USERPROFILE: tempHome,
      APPDATA: path.join(tempHome, "AppData", "Roaming"),
    }
    const winCandidates = await resolveOpencodeBinaryCandidates(winEnv, { platform: "win32", homeDir: tempHome })
    expect(winCandidates).toEqual([scoopExe, npmCmd])

    const { spawnProcess } = createFakeSpawner(call => {
      if (call.args[0] === "--version") {
        queueMicrotask(() => {
          call.proc.stdout.write(call.command === npmCmd ? "2.5.0\n" : "1.19.5\n")
          call.proc.emitExit(0)
        })
      }
    })
    const supervisor = new OpencodeSupervisor({
      platform: "win32",
      env: winEnv,
      spawnProcess,
    })
    expect(await supervisor.resolveBinary()).toBe(npmCmd)
  })
})
