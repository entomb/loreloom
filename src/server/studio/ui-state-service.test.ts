import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it } from "vitest"
import type { UiStateResponse } from "../../shared/api-contracts.js"
import { attachStdinEofShutdown, parseServerCliArgs, startServer } from "../index.js"
import { UiStateService } from "./ui-state-service.js"

describe("UiStateService, /api/ui-state routes, and stdin-EOF server shutdown", () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fsp.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("persists workspace tabs, recents, active file, selected model, and clamped diff split across restarts", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-ui-state-"))
    tempDirs.push(tmpDir)
    const statePath = path.join(tmpDir, "ui-state.json")

    const service = new UiStateService({ uiStatePath: statePath })

    // Missing file returns clean empty defaults.
    const initial = await service.getState()
    expect(initial).toMatchObject({
      version: 1,
      lastWorkspacePath: null,
      workspaces: {},
      selectedAgentModel: null,
      diffReviewSplitLayout: null,
    })

    // Partial updates merge atomically without clobbering unrelated fields.
    await service.updateState({
      lastWorkspacePath: "/docs/studio",
      workspaces: {
        "/docs/studio": {
          openTabs: ["intro.md", "chapter-1.md", "intro.md"],
          recentFilePaths: ["chapter-1.md", "intro.md"],
          lastActiveFilePath: "chapter-1.md",
        },
      },
      selectedAgentModel: { providerID: "google", modelID: "gemini-2.5-pro" },
      diffReviewSplitLayout: { "center-editor": 5, "center-diff-review": 95 },
    })

    // Partial workspace patch updates only openTabs while preserving recentFilePaths and lastActiveFilePath.
    await service.updateState({
      workspaces: {
        "/docs/studio": {
          openTabs: ["intro.md", "chapter-1.md", "chapter-2.md"],
        },
      },
    })

    // Re-instantiating the service (simulating an Electron restart on a new port) restores full state.
    const restarted = new UiStateService({ uiStatePath: statePath })
    const loaded = await restarted.getState()
    expect(loaded.lastWorkspacePath).toBe("/docs/studio")
    expect(loaded.workspaces["/docs/studio"]).toEqual({
      openTabs: ["intro.md", "chapter-1.md", "chapter-2.md"],
      recentFilePaths: ["chapter-1.md", "intro.md"],
      lastActiveFilePath: "chapter-1.md",
    })
    expect(loaded.selectedAgentModel).toEqual({ providerID: "google", modelID: "gemini-2.5-pro" })
    // Diff split layout was clamped to [15%, 85%].
    expect(loaded.diffReviewSplitLayout).toEqual({
      "center-editor": 15,
      "center-diff-review": 85,
    })

    // Corrupt JSON on disk degrades safely to defaults instead of throwing.
    await fsp.writeFile(statePath, "{not-valid-json", "utf8")
    expect(await restarted.getState()).toMatchObject({
      lastWorkspacePath: null,
      workspaces: {},
      selectedAgentModel: null,
      diffReviewSplitLayout: null,
    })
  })

  it("caps tracked workspaces and serializes concurrent writes cleanly", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-ui-state-cap-"))
    tempDirs.push(tmpDir)
    const statePath = path.join(tmpDir, "ui-state.json")
    const service = new UiStateService({ uiStatePath: statePath })

    // Fire 35 concurrent workspace writes; SerialQueue keeps every write atomic and caps to 30 most recent.
    await Promise.all(
      Array.from({ length: 35 }, (_, idx) =>
        service.updateState({
          workspaces: {
            [`/ws/${idx}`]: {
              openTabs: [`file-${idx}.md`],
              lastActiveFilePath: `file-${idx}.md`,
            },
          },
        })
      )
    )

    const state = await service.getState()
    const keys = Object.keys(state.workspaces)
    expect(keys).toHaveLength(30)
    expect(keys[0]).toBe("/ws/5")
    expect(keys[keys.length - 1]).toBe("/ws/34")
  })

  it("serves GET/PUT /api/ui-state with Zod validation and closes cleanly on stdin EOF (--exit-on-stdin-eof)", async () => {
    expect(parseServerCliArgs(["--port", "0", "--mode", "production", "--exit-on-stdin-eof"])).toEqual({
      port: 0,
      mode: "production",
      exitOnStdinEof: true,
    })

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-ui-state-http-"))
    tempDirs.push(tmpDir)
    const uiStateService = new UiStateService({ uiStatePath: path.join(tmpDir, "ui-state.json") })

    const running = await startServer({
      port: 0,
      mode: "production",
      uiStateService,
    })

    const baseUrl = `http://${running.host}:${running.port}`

    const getInitial = await fetch(`${baseUrl}/api/ui-state`, {
      headers: { "X-Loreloom-Client": "1" },
    })
    expect(getInitial.status).toBe(200)
    expect(await getInitial.json()).toMatchObject({
      version: 1,
      lastWorkspacePath: null,
      workspaces: {},
    })

    const putRes = await fetch(`${baseUrl}/api/ui-state`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Loreloom-Client": "1",
      },
      body: JSON.stringify({
        lastWorkspacePath: "/ws/alpha",
        workspaces: {
          "/ws/alpha": {
            openTabs: ["draft.md"],
            recentFilePaths: ["draft.md"],
            lastActiveFilePath: "draft.md",
          },
        },
        selectedAgentModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        diffReviewSplitLayout: { "center-editor": 32, "center-diff-review": 68 },
      }),
    })
    expect(putRes.status).toBe(200)
    const updated = (await putRes.json()) as UiStateResponse
    expect(updated.lastWorkspacePath).toBe("/ws/alpha")
    expect(updated.selectedAgentModel).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4" })
    expect(updated.diffReviewSplitLayout).toEqual({ "center-editor": 32, "center-diff-review": 68 })

    // Invalid payload rejected by Zod with HTTP 400.
    const invalidRes = await fetch(`${baseUrl}/api/ui-state`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Loreloom-Client": "1",
      },
      body: JSON.stringify({
        diffReviewSplitLayout: { "center-editor": 0, "center-diff-review": 0 },
      }),
    })
    expect(invalidRes.status).toBe(400)

    // Exercise attachStdinEofShutdown closing the live HTTP server when stdin ends.
    const fakeStdin = new PassThrough()
    let closedCount = 0
    const closedPromise = new Promise<void>((resolve, reject) => {
      attachStdinEofShutdown(fakeStdin, () => {
        closedCount += 1
        void running.close().then(resolve, reject)
      })
    })

    fakeStdin.end()
    await closedPromise
    expect(closedCount).toBe(1)
    expect(running.server.listening).toBe(false)
  })
})
