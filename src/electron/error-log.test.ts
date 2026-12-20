import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DesktopErrorLog } from "./error-log.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loreloom-error-log-"))
  tempDirs.push(dir)
  return dir
}

describe("DesktopErrorLog", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a bounded in-memory ring buffer, formats multiline errors, and persists to disk", () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, "logs", "loreloom-main.log")
    let tick = 0
    const log = new DesktopErrorLog({
      filePath,
      maxEntries: 3,
      maxMessageLength: 200,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    })

    log.info("startup", "booting")
    log.error("startup", "first line\nsecond line")
    log.warn("backend", "slow probe")
    const error = new Error("boom")
    log.error("main", "Uncaught exception", error)

    expect(log.getEntries()).toHaveLength(3)
    expect(log.getEntries()[0]?.source).toBe("startup")
    const text = log.toText()
    expect(text).not.toContain("booting")
    expect(text).toContain("[error] [startup] first line\n    second line")
    expect(text).toContain("Error: boom")
    expect(text).toContain("Uncaught exception")

    const disk = fs.readFileSync(filePath, "utf8")
    expect(disk).toContain("booting")
    expect(disk).toContain("[warn] [backend] slow probe")
    expect(log.getFilePath()).toBe(filePath)
  })

  it("truncates oversized messages without throwing and works without a file path", () => {
    const log = new DesktopErrorLog({ filePath: null, maxMessageLength: 50 })
    log.error("renderer", "x".repeat(500))
    const message = log.getEntries()[0]?.message ?? ""
    expect(message.startsWith("x".repeat(50))).toBe(true)
    expect(message).toContain("truncated")
    expect(log.getFilePath()).toBeNull()
  })

  it("truncates an oversized existing log file on startup", () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, "large.log")
    fs.writeFileSync(filePath, Buffer.alloc(3 * 1024 * 1024, "a"))
    const log = new DesktopErrorLog({ filePath })
    log.info("startup", "fresh")
    expect(fs.readFileSync(filePath, "utf8")).toBe(`${log.getEntries()[0]?.timestamp} [info] [startup] fresh\n`)
  })
})
