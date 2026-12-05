import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AppError, FileConflictError } from "./app-error.js"
import { atomicWriteJsonFile, atomicWriteTextFile, resolveUserConfigPath, resolveXdgConfigBase } from "./atomic-fs.js"
import { createLogger, createNoopLogger } from "./logger.js"
import { KeyedLock, SerialQueue } from "./serial-queue.js"
import { WorkspaceError } from "../workspace/workspace-service.js"

describe("SerialQueue FIFO serialization", () => {
  it("executes overlapping async tasks strictly in FIFO order", async () => {
    const queue = new SerialQueue()
    const events: string[] = []
    const gate1 = Promise.withResolvers<void>()
    const gate2 = Promise.withResolvers<void>()

    const task1 = queue.enqueue(async () => {
      events.push("start:1")
      await gate1.promise
      events.push("end:1")
      return 1
    })

    const task2 = queue.enqueue(async () => {
      events.push("start:2")
      await gate2.promise
      events.push("end:2")
      return 2
    })

    const task3 = queue.enqueue(async () => {
      events.push("start:3")
      events.push("end:3")
      return 3
    })

    // Allow microtasks to kick off task 1 only.
    await Promise.resolve()
    expect(events).toEqual(["start:1"])

    gate1.resolve()
    expect(await task1).toBe(1)
    await Promise.resolve()
    expect(events).toEqual(["start:1", "end:1", "start:2"])

    gate2.resolve()
    expect(await Promise.all([task2, task3])).toEqual([2, 3])
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"])
  })

  it("never wedges subsequent tasks when an earlier task rejects or throws synchronously", async () => {
    const queue = new SerialQueue()
    const order: string[] = []

    const rejected = queue.enqueue(async () => {
      order.push("fail-async")
      throw new Error("boom-async")
    })

    const syncThrow = queue.enqueue(() => {
      order.push("fail-sync")
      throw new Error("boom-sync")
    })

    const recovered = queue.enqueue(async () => {
      order.push("recovered")
      return "ok"
    })

    await expect(rejected).rejects.toThrow("boom-async")
    await expect(syncThrow).rejects.toThrow("boom-sync")
    expect(await recovered).toBe("ok")
    expect(order).toEqual(["fail-async", "fail-sync", "recovered"])
  })
})

describe("KeyedLock per-key concurrency", () => {
  it("serializes tasks on the same key while permitting distinct keys to run concurrently", async () => {
    const lock = new KeyedLock()
    const events: string[] = []
    const gateA1 = Promise.withResolvers<void>()
    const gateB1 = Promise.withResolvers<void>()

    const a1 = lock.enqueue("alpha", async () => {
      events.push("start:a1")
      await gateA1.promise
      events.push("end:a1")
      return "a1"
    })

    const a2 = lock.enqueue("alpha", async () => {
      events.push("start:a2")
      events.push("end:a2")
      return "a2"
    })

    const b1 = lock.enqueue("beta", async () => {
      events.push("start:b1")
      await gateB1.promise
      events.push("end:b1")
      return "b1"
    })

    // Both alpha:a1 and beta:b1 should start concurrently; alpha:a2 must wait for alpha:a1.
    await Promise.resolve()
    expect(events).toContain("start:a1")
    expect(events).toContain("start:b1")
    expect(events).not.toContain("start:a2")
    expect(lock.activeKeyCount).toBe(2)

    gateB1.resolve()
    expect(await b1).toBe("b1")
    expect([lock.hasKey("alpha"), lock.hasKey("beta")]).toEqual([true, false])

    gateA1.resolve()
    expect(await Promise.all([a1, a2])).toEqual(["a1", "a2"])
    expect(events.indexOf("end:a1")).toBeLessThan(events.indexOf("start:a2"))
    expect(lock.activeKeyCount).toBe(0)
  })

  it("prunes idle keys even after task rejection and permits re-acquiring the key", async () => {
    const lock = new KeyedLock()

    await expect(
      lock.enqueue("doc-1", async () => {
        throw new Error("write failed")
      })
    ).rejects.toThrow("write failed")

    expect(lock.hasKey("doc-1")).toBe(false)
    expect(lock.activeKeyCount).toBe(0)

    const result = await lock.enqueue("doc-1", async () => "retry-ok")
    expect(result).toBe("retry-ok")
    expect(lock.activeKeyCount).toBe(0)
  })
})

describe("atomic-fs", () => {
  const tempDirs: string[] = []
  const originalXdg = process.env.XDG_CONFIG_HOME

  afterEach(async () => {
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("runs Vitest with XDG_CONFIG_HOME isolated inside os.tmpdir() so tests never touch real user config", () => {
    expect(originalXdg).toBeDefined()
    expect(path.dirname(originalXdg ?? "")).toBe(os.tmpdir())
    expect(resolveUserConfigPath("history-owners.json")).toBe(
      path.join(originalXdg ?? "", "loreloom", "history-owners.json")
    )
  })

  it("resolves user config paths using XDG_CONFIG_HOME when set and falls back to ~/.config", () => {
    process.env.XDG_CONFIG_HOME = "  /tmp/custom-xdg  "
    expect(resolveXdgConfigBase()).toBe("/tmp/custom-xdg")
    expect(resolveUserConfigPath("settings.json")).toBe(path.join("/tmp/custom-xdg", "loreloom", "settings.json"))
    expect(resolveUserConfigPath("skills", "my-skill")).toBe(
      path.join("/tmp/custom-xdg", "loreloom", "skills", "my-skill")
    )

    process.env.XDG_CONFIG_HOME = "   "
    expect(resolveXdgConfigBase()).toBe(path.join(os.homedir(), ".config"))
    expect(resolveUserConfigPath("recents.json")).toBe(path.join(os.homedir(), ".config", "loreloom", "recents.json"))
  })

  it("writes text and JSON files atomically, creating parent directories and leaving no temp files behind", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-atomic-fs-"))
    tempDirs.push(tempDir)

    const nestedTextPath = path.join(tempDir, "nested", "notes.txt")
    await atomicWriteTextFile(nestedTextPath, "hello atomic\n")
    expect(await fs.readFile(nestedTextPath, "utf8")).toBe("hello atomic\n")

    const prettyJsonPath = path.join(tempDir, "nested", "settings.json")
    await atomicWriteJsonFile(prettyJsonPath, { theme: "nord", fontSize: 16 })
    const prettyRaw = await fs.readFile(prettyJsonPath, "utf8")
    expect(prettyRaw).toBe('{\n  "theme": "nord",\n  "fontSize": 16\n}\n')

    const compactJsonPath = path.join(tempDir, "nested", "cache.json")
    await atomicWriteJsonFile(compactJsonPath, { version: 1, entries: [] }, { indent: 0 })
    const compactRaw = await fs.readFile(compactJsonPath, "utf8")
    expect(compactRaw).toBe('{"version":1,"entries":[]}\n')

    const files = await fs.readdir(path.join(tempDir, "nested"))
    expect(files.filter(name => name.endsWith(".tmp"))).toEqual([])
  })

  it("cleans up temp files when rename fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-atomic-fs-fail-"))
    tempDirs.push(tempDir)

    // Create a directory at the target path so renaming a regular file over it fails with EISDIR/EPERM.
    const dirTarget = path.join(tempDir, "existing-dir")
    await fs.mkdir(dirTarget)

    await expect(atomicWriteTextFile(dirTarget, "should fail")).rejects.toThrow(/EISDIR|EPERM|EEXIST|ENOTDIR/i)

    const entries = await fs.readdir(tempDir)
    expect(entries).toEqual(["existing-dir"])
  })
})

describe("AppError, FileConflictError & Logger", () => {
  it("constructs AppError with default and explicit statusCode and ApiErrorCode", () => {
    const basic = new AppError("Bad input")
    expect(basic).toBeInstanceOf(Error)
    expect(basic).toBeInstanceOf(AppError)
    expect(basic.name).toBe("AppError")
    expect(basic.message).toBe("Bad input")
    expect(basic.statusCode).toBe(400)
    expect(basic.code).toBeUndefined()

    const typed = new AppError("Workspace untrusted", 403, "UNTRUSTED_WORKSPACE")
    expect(typed.statusCode).toBe(403)
    expect(typed.code).toBe("UNTRUSTED_WORKSPACE")
    // WorkspaceError remains a backward-compatible alias for AppError.
    expect(WorkspaceError).toBe(AppError)
    expect(typed).toBeInstanceOf(WorkspaceError)
  })

  it("constructs FileConflictError as an AppError subclass with 409 status and FILE_CONFLICT code", () => {
    const latestFile = { path: "posts/a.md", content: "# Updated", mtimeMs: 1234, hash: "abc123" }
    const conflict = new FileConflictError("Modified externally", latestFile)

    expect(conflict).toBeInstanceOf(Error)
    expect(conflict).toBeInstanceOf(AppError)
    expect(conflict).toBeInstanceOf(FileConflictError)
    expect(conflict.name).toBe("FileConflictError")
    expect(conflict.statusCode).toBe(409)
    expect(conflict.code).toBe("FILE_CONFLICT")
    expect(conflict.latestFile).toEqual(latestFile)
  })

  it("respects log levels and child scoping on Logger", () => {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const sink = {
      info: (...args: unknown[]) => calls.push({ method: "info", args }),
      warn: (...args: unknown[]) => calls.push({ method: "warn", args }),
      error: (...args: unknown[]) => calls.push({ method: "error", args }),
    }

    const logger = createLogger({ level: "warn", scope: "server", sink })
    const child = logger.child("settings")

    child.debug("hidden debug")
    child.info("hidden info")
    child.warn("shown warn", { scope: "workspace" })
    child.error("shown error")

    expect(calls).toHaveLength(2)
    expect(calls[0]?.method).toBe("warn")
    expect(String(calls[0]?.args[0])).toContain("[server:settings]")
    expect(calls[1]?.method).toBe("error")

    const noop = createNoopLogger().child("ignored")
    expect(() => {
      noop.debug("x")
      noop.info("x")
      noop.warn("x")
      noop.error("x")
    }).not.toThrow()
  })
})
