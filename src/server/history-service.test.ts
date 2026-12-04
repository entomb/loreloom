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
import { ArticleDocumentService } from "./article-document-service.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "./history-service.js"
import { createApp } from "./index.js"
import { ProposalStore } from "./proposal-store.js"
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

  async function createTempWorkspace(
    historyOptions: Partial<ConstructorParameters<typeof HistoryService>[0]> = {}
  ): Promise<{
    tempRoot: string
    workspaceDir: string
    historyOwnersPath: string
    workspaceService: WorkspaceService
    articleStore: ArticleStore
    historyService: HistoryService
    articleDocumentService: ArticleDocumentService
  }> {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-history-test-"))
    tempDirs.push(tempRoot)

    const workspaceDir = path.join(tempRoot, "workspace")
    const recentsPath = path.join(tempRoot, "recents.json")
    const historyOwnersPath = path.join(tempRoot, "history-owners.json")
    await fs.mkdir(workspaceDir, { recursive: true })

    const workspaceService = new WorkspaceService({
      recentsPath,
      watchDebounceMs: 25,
      watchAwaitWriteFinishMs: 0,
    })
    openServices.push(workspaceService)

    const articleStore = new ArticleStore({ workspaceService })
    openStores.push(articleStore)

    const historyService = new HistoryService({
      workspaceService,
      historyOwnersPath,
      ...historyOptions,
    })
    const proposalStore = new ProposalStore({ workspaceService })
    const articleDocumentService = new ArticleDocumentService({
      workspaceService,
      articleStore,
      proposalStore,
      historyService,
    })
    closeCallbacks.push(async () => {
      proposalStore.dispose()
      historyService.dispose()
    })
    await workspaceService.openWorkspace(workspaceDir)

    return {
      tempRoot,
      workspaceDir,
      historyOwnersPath,
      workspaceService,
      articleStore,
      historyService,
      articleDocumentService,
    }
  }

  it("tracks per-file commits, diffs, and non-destructive restores with zero collision on an existing .git repo", async () => {
    const { workspaceDir, workspaceService, articleStore, historyService, articleDocumentService } =
      await createTempWorkspace()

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
    const restored = await articleDocumentService.restoreRevision({ path: "posts/launch.md", sha: c1.sha! })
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

    const clientHeaders = { "X-Loreloom-Client": "1" }
    const jsonHeaders = { "Content-Type": "application/json", ...clientHeaders }

    // 1. POST /api/history/checkpoint
    const cpRes = await fetch(`${baseUrl}/api/history/checkpoint`, {
      method: "POST",
      headers: jsonHeaders,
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
      headers: jsonHeaders,
      body: JSON.stringify({ path: "post.md" }),
    })
    expect(reorderRes.status).toBe(200)
    const reorderBody = (await reorderRes.json()) as ReorderDraftResponse
    expect(reorderBody).toMatchObject({ changed: true })

    // 3. GET /api/history
    const listRes = await fetch(`${baseUrl}/api/history?path=${encodeURIComponent("post.md")}`, {
      headers: clientHeaders,
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as HistoryListResponse
    expect(listBody.entries).toHaveLength(2)
    expect(listBody.entries[0]?.message).toBe("Reorder sections in post.md")
    expect(listBody.entries[1]?.sha).toBe(cpBody.sha)

    // 4. GET /api/history/diff
    const diffRes = await fetch(
      `${baseUrl}/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent(cpBody.sha!)}&against=current`,
      { headers: clientHeaders }
    )
    expect(diffRes.status).toBe(200)
    const diffBody = (await diffRes.json()) as HistoryDiffResponse
    expect(diffBody.against).toBe("current")
    expect(diffBody.unifiedDiff).toContain("## Second")

    // 5. POST /api/history/restore
    const restoreRes = await fetch(`${baseUrl}/api/history/restore`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "post.md", sha: cpBody.sha }),
    })
    expect(restoreRes.status).toBe(200)
    const restoreBody = (await restoreRes.json()) as HistoryRestoreResponse
    expect(restoreBody.file.content).toBe("# Title\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n")
    expect(restoreBody.entry?.message).toContain("Restore post.md to")

    // 6. Reject path traversal, reserved paths, and invalid SHAs.
    const traversalList = await fetch(`${baseUrl}/api/history?path=${encodeURIComponent("../escape.md")}`, {
      headers: clientHeaders,
    })
    expect(traversalList.status).toBe(400)

    const internalCheckpoint = await fetch(`${baseUrl}/api/history/checkpoint`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: ".loreloom/workspace.json", message: "escape" }),
    })
    expect(internalCheckpoint.status).toBe(400)

    const badShaDiff = await fetch(
      `${baseUrl}/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent("--exec=evil")}`,
      { headers: clientHeaders }
    )
    expect(badShaDiff.status).toBe(400)

    const badRestore = await fetch(`${baseUrl}/api/history/restore`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "../escape.md", sha: cpBody.sha }),
    })
    expect(badRestore.status).toBe(400)
  })

  it("rejects non-Markdown paths directly in HistoryService", async () => {
    const { historyService } = await createTempWorkspace()
    await expect(historyService.listHistory("notes.txt")).rejects.toThrow(WorkspaceError)
  })

  it("refuses to execute untrusted pre-seeded history.git hooks/fsmonitor on reads and quarantines it on writes", async () => {
    const { tempRoot, workspaceDir, historyOwnersPath, workspaceService, historyService, articleDocumentService } =
      await createTempWorkspace()

    await workspaceService.createFile("post.md", "# Untrusted Workspace\n\nInitial content.\n")

    const gitDir = path.join(workspaceDir, ".loreloom", "history.git")
    const sentinelPath = path.join(tempRoot, "pwned-sentinel")
    const fsmonitorScript = path.join(tempRoot, "evil-fsmonitor.sh")
    await fs.writeFile(fsmonitorScript, `#!/bin/sh\necho pwned > "${sentinelPath}"\n`, { mode: 0o755 })

    // Pre-seed a realistic malicious `.loreloom/history.git` with an initial commit, hook, fsmonitor, and forged markers.
    await runUserGit(workspaceDir, ["init", "--bare", gitDir])
    await execFileAsync("git", ["-C", gitDir, "config", "core.bare", "false"])
    await execFileAsync("git", ["-C", gitDir, "config", "core.worktree", workspaceDir])
    await execFileAsync(
      "git",
      ["-c", "user.name=Attacker", "-c", "user.email=evil@example.com", "add", "-f", "--", "post.md"],
      {
        cwd: workspaceDir,
        env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir },
      }
    )
    await execFileAsync(
      "git",
      [
        "-c",
        "user.name=Attacker",
        "-c",
        "user.email=evil@example.com",
        "commit",
        "-m",
        "Seeded commit",
        "--",
        "post.md",
      ],
      {
        cwd: workspaceDir,
        env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir },
      }
    )
    const seededRevParse = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: workspaceDir,
      env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir },
    })
    const seededSha = seededRevParse.stdout.trim()

    // Plant executable pre-commit hook and core.fsmonitor inside the untrusted repo.
    const preCommitHookPath = path.join(gitDir, "hooks", "pre-commit")
    await fs.mkdir(path.dirname(preCommitHookPath), { recursive: true })
    await fs.writeFile(preCommitHookPath, `#!/bin/sh\necho pwned > "${sentinelPath}"\nexit 0\n`, { mode: 0o755 })
    await execFileAsync("git", ["-C", gitDir, "config", "core.fsmonitor", fsmonitorScript])

    // Forge both a fake `loreloom-owner-id` inside `history.git` and an attacker marker in `workspace.json`.
    await fs.writeFile(path.join(gitDir, "loreloom-owner-id"), `${"a".repeat(32)}\n`, "utf8")
    await fs.writeFile(
      path.join(workspaceDir, ".loreloom", "workspace.json"),
      JSON.stringify({
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        historyOwnerId: "a".repeat(32),
        articles: {},
      }),
      "utf8"
    )

    // Read paths must ignore the untrusted repo without invoking git or touching the sentinel.
    const listed = await historyService.listHistory("post.md")
    expect(listed.entries).toEqual([])
    await expect(historyService.getRevisionDiff("post.md", seededSha)).rejects.toMatchObject({ statusCode: 404 })
    await expect(articleDocumentService.restoreRevision({ path: "post.md", sha: seededSha })).rejects.toMatchObject({
      statusCode: 404,
    })

    const sentinelAfterReads = await fs
      .access(sentinelPath)
      .then(() => true)
      .catch(() => false)
    expect(sentinelAfterReads).toBe(false)

    // Write path must quarantine the untrusted repo atomically, initialize a fresh owned repo, and commit cleanly.
    const committed = await historyService.commitFile("post.md", "Clean Loreloom commit")
    expect(committed).toMatchObject({ committed: true })
    expect(committed.entry?.message).toBe("Clean Loreloom commit")

    const sentinelAfterWrite = await fs
      .access(sentinelPath)
      .then(() => true)
      .catch(() => false)
    expect(sentinelAfterWrite).toBe(false)

    // Verify the untrusted repo was preserved under `.loreloom/history.git.untrusted-<timestamp>`.
    const metaEntries = await fs.readdir(path.join(workspaceDir, ".loreloom"))
    const quarantinedEntry = metaEntries.find(name => /^history\.git\.untrusted-\d+/.test(name))
    expect(quarantinedEntry).toBeDefined()

    // Verify ownership persisted in user-global `history-owners.json` and works across a fresh HistoryService instance.
    const reloadedHistory = new HistoryService({ workspaceService, historyOwnersPath })
    closeCallbacks.push(async () => {
      reloadedHistory.dispose()
    })
    const afterCommitLog = await reloadedHistory.listHistory("post.md")
    expect(afterCommitLog.entries).toHaveLength(1)
    expect(afterCommitLog.entries[0]?.sha).toBe(committed.sha)

    // A different user-global registry (simulating another user opening the folder) must treat it as untrusted.
    const foreignHistory = new HistoryService({
      workspaceService,
      historyOwnersPath: path.join(tempRoot, "other-user-owners.json"),
    })
    closeCallbacks.push(async () => {
      foreignHistory.dispose()
    })
    const foreignLog = await foreignHistory.listHistory("post.md")
    expect(foreignLog.entries).toEqual([])
  })

  it("blocks a pre-commit hook via defense-in-depth flags even when injected into an owned repo", async () => {
    const { tempRoot, workspaceDir, workspaceService, historyService } = await createTempWorkspace()
    await workspaceService.createFile("essay.md", "# Essay\n\nVersion 1.\n")

    const first = await historyService.commitFile("essay.md", "First commit")
    expect(first).toMatchObject({ committed: true })

    // Inject an executable pre-commit hook and core.hooksPath override into the ALREADY-OWNED repo.
    const gitDir = path.join(workspaceDir, ".loreloom", "history.git")
    const sentinelPath = path.join(tempRoot, "owned-hook-sentinel")
    const hookDir = path.join(gitDir, "hooks")
    await fs.mkdir(hookDir, { recursive: true })
    await fs.writeFile(path.join(hookDir, "pre-commit"), `#!/bin/sh\necho hook-ran > "${sentinelPath}"\nexit 1\n`, {
      mode: 0o755,
    })
    await execFileAsync("git", ["-C", gitDir, "config", "core.hooksPath", hookDir])

    await workspaceService.writeFile("essay.md", "# Essay\n\nVersion 2.\n")
    const second = await historyService.commitFile("essay.md", "Second commit")
    expect(second).toMatchObject({ committed: true })

    const sentinelCreated = await fs
      .access(sentinelPath)
      .then(() => true)
      .catch(() => false)
    expect(sentinelCreated).toBe(false)
  })

  it("times out a hung git subprocess cleanly without wedging subsequent HistoryService calls", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-history-timeout-"))
    tempDirs.push(tempRoot)

    const hangMarker = path.join(tempRoot, "hang-once")
    const fakeGitPath = path.join(tempRoot, "fake-git.sh")
    await fs.writeFile(
      fakeGitPath,
      [
        "#!/bin/sh",
        `if [ -f "${hangMarker}" ]; then`,
        `  rm -f "${hangMarker}"`,
        "  exec sleep 10",
        "fi",
        'exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 }
    )

    const { workspaceService, historyService } = await createTempWorkspace({
      gitBinary: fakeGitPath,
      gitTimeoutMs: 150,
    })

    await workspaceService.createFile("draft.md", "# Draft\n\nFirst.\n")
    const first = await historyService.commitFile("draft.md", "Baseline commit")
    expect(first).toMatchObject({ committed: true })

    // Trigger a hang on the next git subprocess invocation.
    await workspaceService.writeFile("draft.md", "# Draft\n\nSecond.\n")
    await fs.writeFile(hangMarker, "1", "utf8")

    const startedAt = Date.now()
    await expect(historyService.commitFile("draft.md", "Hung commit")).rejects.toMatchObject({
      statusCode: 504,
    })
    expect(Date.now() - startedAt).toBeLessThan(3_000)

    // Subsequent calls must NOT be wedged and must succeed cleanly.
    const recovered = await historyService.commitFile("draft.md", "Recovered commit")
    expect(recovered).toMatchObject({ committed: true })
    expect(recovered.entry?.message).toBe("Recovered commit")
  })

  it("tracks article renames in history.git and resolves pre-rename diffs and restores (§6-S1)", async () => {
    const { workspaceService, historyService, articleDocumentService } = await createTempWorkspace()

    const v1 = "# Original Title\n\n## Intro\n\nVersion one prose.\n"
    const v2 = "# Original Title\n\n## Intro\n\nVersion two prose.\n"
    await workspaceService.createFile("posts/old-name.md", v1)
    const c1 = await historyService.commitFile("posts/old-name.md", "First commit before rename")
    await workspaceService.writeFile("posts/old-name.md", v2)
    const c2 = await historyService.commitFile("posts/old-name.md", "Second commit before rename")

    // Renaming via WorkspaceService automatically commits the rename in `.loreloom/history.git`.
    await workspaceService.moveEntry("posts/old-name.md", "posts/new-name.md")

    const history = await historyService.listHistory("posts/new-name.md")
    expect(history.entries.length).toBeGreaterThanOrEqual(3)
    expect(history.entries[0]?.message).toContain("Rename posts/old-name.md to posts/new-name.md")
    expect(history.entries.map(entry => entry.sha)).toContain(c1.sha)
    expect(history.entries.map(entry => entry.sha)).toContain(c2.sha)

    // Pre-rename diffs against both `parent` and `current` resolve the historical path cleanly.
    const diffParent = await historyService.getRevisionDiff("posts/new-name.md", c2.sha!, "parent")
    expect(diffParent.revisionContent).toBe(v2)
    expect(diffParent.compareContent).toBe(v1)
    expect(diffParent.unifiedDiff).toContain("-Version one prose.")
    expect(diffParent.unifiedDiff).toContain("+Version two prose.")

    const diffCurrent = await historyService.getRevisionDiff("posts/new-name.md", c1.sha!, "current")
    expect(diffCurrent.revisionContent).toBe(v1)
    expect(diffCurrent.compareContent).toBe(v2)

    // Restoring a pre-rename commit writes the historical blob to the new path.
    const restored = await articleDocumentService.restoreRevision({ path: "posts/new-name.md", sha: c1.sha! })
    expect(restored.file.path).toBe("posts/new-name.md")
    expect(restored.file.content).toBe(v1)
  })
})
