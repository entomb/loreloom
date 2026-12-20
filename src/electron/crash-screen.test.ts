import { describe, expect, it } from "vitest"
import { buildCrashScreenUrl } from "./crash-screen.js"

describe("buildCrashScreenUrl", () => {
  it("returns a self-contained data URL with copy, retry, and log controls", () => {
    const url = buildCrashScreenUrl()
    expect(url.startsWith("data:text/html;charset=utf-8,")).toBe(true)
    const html = decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length))
    expect(html).toContain("Content-Security-Policy")
    expect(html).toContain('id="copy"')
    expect(html).toContain('id="retry"')
    expect(html).toContain('id="open-logs"')
    expect(html).toContain('id="quit"')
    expect(html).toContain('id="logs"')
    expect(html).toContain(".getErrorReport()")
    expect(html).toContain(".retryFromErrorScreen()")
    expect(html).toContain(".copyToClipboard(text)")
    expect(html).not.toMatch(/https?:\/\//)
  })
})
