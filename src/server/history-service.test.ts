import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import type {
  HistoryCheckpointResponse,
  HistoryDiffResponse,
  HistoryListResponse,
  HistoryRestoreResponse,
  ReorderDraftResponse,
} from "../shared/api-contracts.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "./history-service.js"
import { createApp } from "./index.js"
import { WorkspaceError, WorkspaceService } from "./workspace-service.js"

const execFileAsync = promisify(execFile)

async function runUserGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test Author",
      "-c",
      "user.email=author@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
      encoding: "utf8",
    }
  )
  return stdout
}

describe("HistoryService & History HTTP routes", () => {
  const tempDirs: string[] = []
  const openServices: WorkspaceService[] = []
  const openStores: ArticleStore[] = []
  const closeCallbacks: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      const close = closeCallbacks.pop()
      if (close) {
        await close()
      }
    }
    while (openStores.length > 0) {
      openStores.pop()?.dispose()
    }
    while (openServices.length > 0) {
      await openServices.pop()?.close()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  })

  async function createTempWorkspace(): Promise<{
    workspaceDir: string
    workspaceService: WorkspaceService
    articleStore: ArticleStore
    historyService: HistoryService
  }> {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-history-test-"))
    tempDirs.push(tempRoot)

    const workspaceDir = path.join(tempRoot, "workspace")
    const recentsPath = path.join(tempRoot, "recents.json")
    await fs.mkdir(workspaceDir, { recursive: true })

    const workspaceService = new WorkspaceService({
      recentsPath,
      watchDebounceMs: 25,
      watchAwaitWriteFinishMs: 0,
    })
    openServices.push(workspaceService)

    const articleStore = new ArticleStore({ workspaceService })
    openStores.push(articleStore)

    const historyService = new HistoryService({ workspaceService, articleStore })
    await workspaceService.openWorkspace(workspaceDir)

    return { workspaceDir, workspaceService, articleStore, historyService }
  }

  it("tracks per-file commits, diffs, and non-destructive restores with zero collision on an existing .git repo", async () => {
    const { workspaceDir, workspaceService, articleStore, historyService } = await createTempWorkspace()

    // Initialize an independent user Git repo inside the same workspace directory.
    await runUserGit(workspaceDir, ["init"])
    await fs.writeFile(path.join(workspaceDir, ".gitignore"), ".loreloom/\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "README.md"), "# User Repo\n\nInitial readme.\n", "utf8")
    await runUserGit(workspaceDir, ["add", ".gitignore", "README.md"])
    await runUserGit(workspaceDir, ["commit", "-m", "User initial commit"])

    // Create a modified tracked file and an untracked file in the user's repo.
    await fs.writeFile(path.join(workspaceDir, "README.md"), "# User Repo\n\nModified locally.\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), "untracked user note\n", "utf8")

    const rawUserHeadBefore = await runUserGit(workspaceDir, ["rev-parse", "HEAD"])
    const userHeadBefore = rawUserHeadBefore.trim()
    const userLogBefore = await runUserGit(workspaceDir, ["log", "--format=%H %s"])
    const userStatusBefore = await runUserGit(workspaceDir, ["status", "--porcelain"])

    // Create two Markdown articles in the workspace.
    const launchV1 = "# Launch Post\n\n## Intro\n\nFirst draft opening.\n\n## Body\n\nOriginal argument.\n"
    const launchV2 = "# Launch Post\n\n## Intro\n\nSharper opening hook.\n\n## Body\n\nExpanded argument with proof.\n"
    await workspaceService.createFile("posts/launch.md", launchV1)
    await workspaceService.createFile("posts/other.md", "# Other Post\n\nSeparate article.\n")

    // Listing history before any commit is lazy and does not create `.loreloom/history.git`.
    const emptyHistory = await historyService.listHistory("posts/launch.md")
    expect(emptyHistory.entries).toEqual([])
    const historyDirExistsBefore = await fs
      .access(path.join(workspaceDir, ".loreloom", "history.git"))
      .then(() => true)
      .catch(() => false)
    expect(historyDirExistsBefore).toBe(false)

    // Commit v1 of posts/launch.md.
    const c1 = await historyService.commitFile("posts/launch.md", "Initial draft")
    expect(c1).toMatchObject({ committed: true })
    expect(c1.sha).not.toBeNull()
    expect(c1.entry?.message).toBe("Initial draft")

    // Verify exclude rules inside `.loreloom/history.git/info/exclude`.
    const excludeContent = await fs.readFile(
      path.join(workspaceDir, ".loreloom", "history.git", "info", "exclude"),
      "utf8"
    )
    expect(excludeContent).toContain(".loreloom/")
    expect(excludeContent).toContain(".git/")
    expect(excludeContent).toContain("node_modules/")
    expect(excludeContent).toContain("*.tmp")

    // Committing again with no file changes is a clean no-op.
    const noop = await historyService.commitFile("posts/launch.md", "Duplicate checkpoint")
    expect(noop.committed).toBe(false)
    expect(noop.sha).toBeNull()
    expect(noop.entry).toBeNull()

    // Commit another article to ensure per-file log filtering stays isolated.
    const otherCommit = await historyService.commitFile("posts/other.md", "Other article snapshot")
    expect(otherCommit).toMatchObject({ committed: true })

    // Update launch.md to v2 and commit.
    await workspaceService.writeFile("posts/launch.md", launchV2)
    const c2 = await historyService.commitFile("posts/launch.md", "Tightened hook and body")
    expect(c2).toMatchObject({ committed: true })

    // Per-file log should only list launch.md commits in newest-first order.
    const launchLog = await historyService.listHistory("posts/launch.md")
    expect(launchLog.entries.map(entry => entry.sha)).toEqual([c2.sha, c1.sha])
    expect(launchLog.entries.map(entry => entry.message)).toEqual(["Tightened hook and body", "Initial draft"])

    // Diff v2 against parent (v1).
    const diffParent = await historyService.getRevisionDiff("posts/launch.md", c2.sha!, "parent")
    expect(diffParent.revisionContent).toBe(launchV2)
    expect(diffParent.compareContent).toBe(launchV1)
    expect(diffParent.unifiedDiff).toContain("-First draft opening.")
    expect(diffParent.unifiedDiff).toContain("+Sharper opening hook.")

    // Diff v1 against current working file (v2).
    const diffCurrent = await historyService.getRevisionDiff("posts/launch.md", c1.sha!, "current")
    expect(diffCurrent.revisionContent).toBe(launchV1)
    expect(diffCurrent.compareContent).toBe(launchV2)
    expect(diffCurrent.unifiedDiff).toContain("-Original argument.")
    expect(diffCurrent.unifiedDiff).toContain("+Expanded argument with proof.")

    // Persist a blueprint sidecar so we can verify restore triggers reconciliation cleanly.
    const initialArticle = await articleStore.getSidecar("posts/launch.md")
    await articleStore.updateBlueprint("posts/launch.md", initialArticle.sidecar.nodes)

    // Restore posts/launch.md back to v1 (non-destructive forward commit).
    const restored = await historyService.restoreRevision("posts/launch.md", c1.sha!)
    expect(restored.file.content).toBe(launchV1)
    expect(restored.restoredFromSha).toBe(c1.sha)
    expect(restored.entry?.message).toBe(`Restore posts/launch.md to ${c1.entry!.shortSha}`)
    expect(restored.article.sections.map(section => section.headingText)).toEqual(["Intro", "Body"])

    const diskContent = await fs.readFile(path.join(workspaceDir, "posts/launch.md"), "utf8")
    expect(diskContent).toBe(launchV1)

    // Timeline now has 3 commits (restore -> v2 -> v1), proving history was never rewritten.
    const afterRestoreLog = await historyService.listHistory("posts/launch.md")
    expect(afterRestoreLog.entries).toHaveLength(3)
    expect(afterRestoreLog.entries[0]?.sha).toBe(restored.entry?.sha)
    expect(afterRestoreLog.entries[1]?.sha).toBe(c2.sha)
    expect(afterRestoreLog.entries[2]?.sha).toBe(c1.sha)

    // Prove ZERO collision with the workspace's own `.git` repository.
    const rawUserHeadAfter = await runUserGit(workspaceDir, ["rev-parse", "HEAD"])
    const userHeadAfter = rawUserHeadAfter.trim()
    const userLogAfter = await runUserGit(workspaceDir, ["log", "--format=%H %s"])
    const userStatusAfter = await runUserGit(workspaceDir, ["status", "--porcelain", "--", "README.md", "notes.txt"])

    expect(userHeadAfter).toBe(userHeadBefore)
    expect(userLogAfter).toBe(userLogBefore)
    expect(userStatusAfter).toBe(userStatusBefore)
  })

  it("serializes concurrent commitFile calls without git index.lock races", async () => {
    const { workspaceService, historyService } = await createTempWorkspace()

    await Promise.all([
      workspaceService.createFile("a.md", "# A\n\nOne.\n"),
      workspaceService.createFile("b.md", "# B\n\nTwo.\n"),
      workspaceService.createFile("c.md", "# C\n\nThree.\n"),
    ])

    const results = await Promise.all([
      historyService.commitFile("a.md", "Commit A"),
      historyService.commitFile("b.md", "Commit B"),
      historyService.commitFile("c.md", "Commit C"),
    ])

    expect(results.map(result => result.committed)).toEqual([true, true, true])
    const uniqueShas = new Set(results.map(result => result.sha))
    expect(uniqueShas.size).toBe(3)
  })

  it("exposes history REST routes, records reorder checkpoints, and rejects path traversal", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-history-http-"))
    tempDirs.push(tempRoot)

    const workspaceDir = path.join(tempRoot, "workspace")
    const recentsPath = path.join(tempRoot, "recents.json")
    await fs.mkdir(workspaceDir, { recursive: true })

    const workspaceService = new WorkspaceService({
      recentsPath,
      watchDebounceMs: 25,
      watchAwaitWriteFinishMs: 0,
    })
    openServices.push(workspaceService)

    const { app, sseHub, articleStore } = createApp({
      mode: "production",
      heartbeatIntervalMs: 60_000,
      workspaceService,
    })
    openStores.push(articleStore)

    const server = http.createServer(app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    closeCallbacks.push(async () => {
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      })
    })

    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    await workspaceService.openWorkspace(workspaceDir)
    await workspaceService.createFile("post.md", "# Title\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n")

    // 1. POST /api/history/checkpoint
    const cpRes = await fetch(`${baseUrl}/api/history/checkpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "post.md", message: "HTTP checkpoint 1" }),
    })
    expect(cpRes.status).toBe(200)
    const cpBody = (await cpRes.json()) as HistoryCheckpointResponse
    expect(cpBody).toMatchObject({ committed: true })
    expect(cpBody.sha).not.toBeNull()

    // 2. Reorder sections via POST /api/article/reorder-draft and verify automatic checkpoint
    const sidecar = await articleStore.getSidecar("post.md")
    const [firstNode, secondNode] = sidecar.sidecar.nodes
    expect(firstNode).toBeDefined()
    expect(secondNode).toBeDefined()
    await articleStore.updateBlueprint("post.md", [
      { ...secondNode!, order: 0 },
      { ...firstNode!, order: 1 },
    ])

    const reorderRes = await fetch(`${baseUrl}/api/article/reorder-draft`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "post.md" }),
    })
    expect(reorderRes.status).toBe(200)
    const reorderBody = (await reorderRes.json()) as ReorderDraftResponse
    expect(reorderBody).toMatchObject({ changed: true })

    // 3. GET /api/history
    const listRes = await fetch(`${baseUrl}/api/history?path=${encodeURIComponent("post.md")}`)
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as HistoryListResponse
    expect(listBody.entries).toHaveLength(2)
    expect(listBody.entries[0]?.message).toBe("Reorder sections in post.md")
    expect(listBody.entries[1]?.sha).toBe(cpBody.sha)

    // 4. GET /api/history/diff
    const diffRes = await fetch(
      `${baseUrl}/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent(cpBody.sha!)}&against=current`
    )
    expect(diffRes.status).toBe(200)
    const diffBody = (await diffRes.json()) as HistoryDiffResponse
    expect(diffBody.against).toBe("current")
    expect(diffBody.unifiedDiff).toContain("## Second")

    // 5. POST /api/history/restore
    const restoreRes = await fetch(`${baseUrl}/api/history/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "post.md", sha: cpBody.sha }),
    })
    expect(restoreRes.status).toBe(200)
    const restoreBody = (await restoreRes.json()) as HistoryRestoreResponse
    expect(restoreBody.file.content).toBe("# Title\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n")
    expect(restoreBody.entry?.message).toContain("Restore post.md to")

    // 6. Reject path traversal, reserved paths, and invalid SHAs.
    const traversalList = await fetch(`${baseUrl}/api/history?path=${encodeURIComponent("../escape.md")}`)
    expect(traversalList.status).toBe(400)

    const internalCheckpoint = await fetch(`${baseUrl}/api/history/checkpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: ".loreloom/workspace.json", message: "escape" }),
    })
    expect(internalCheckpoint.status).toBe(400)

    const badShaDiff = await fetch(
      `${baseUrl}/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent("--exec=evil")}`
    )
    expect(badShaDiff.status).toBe(400)

    const badRestore = await fetch(`${baseUrl}/api/history/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "../escape.md", sha: cpBody.sha }),
    })
    expect(badRestore.status).toBe(400)
  })

  it("rejects non-Markdown paths directly in HistoryService", async () => {
    const { historyService } = await createTempWorkspace()
    await expect(historyService.listHistory("notes.txt")).rejects.toThrow(WorkspaceError)
  })
})
