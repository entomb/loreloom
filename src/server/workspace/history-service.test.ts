import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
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
} from "../../shared/api-contracts.js"
import { HistoryService } from "./history-service.js"
import { createCleanupStack, createTempWorkspaceHarness, startTestHttpServer } from "../test-utils/server-harness.js"
import { WorkspaceError } from "./workspace-service.js"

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
  const cleanups = createCleanupStack()

  afterEach(async () => {
    await cleanups.run()
  })

  it("tracks per-file commits, diffs, and non-destructive restores with zero collision on an existing .git repo", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-test-" })
    cleanups.add(harness.cleanup)
    const { workspaceDir, workspaceService, articleStore, historyService, articleDocumentService } = harness

    await runUserGit(workspaceDir, ["init"])
    await fs.writeFile(path.join(workspaceDir, ".gitignore"), ".loreloom/\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "README.md"), "# User Repo\n\nInitial readme.\n", "utf8")
    await runUserGit(workspaceDir, ["add", ".gitignore", "README.md"])
    await runUserGit(workspaceDir, ["commit", "-m", "User initial commit"])

    await fs.writeFile(path.join(workspaceDir, "README.md"), "# User Repo\n\nModified locally.\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), "untracked user note\n", "utf8")

    const rawUserHeadBefore = await runUserGit(workspaceDir, ["rev-parse", "HEAD"])
    const userHeadBefore = rawUserHeadBefore.trim()
    const userLogBefore = await runUserGit(workspaceDir, ["log", "--format=%H %s"])
    const userStatusBefore = await runUserGit(workspaceDir, ["status", "--porcelain"])

    const launchV1 = "# Launch Post\n\n## Intro\n\nFirst draft opening.\n\n## Body\n\nOriginal argument.\n"
    const launchV2 = "# Launch Post\n\n## Intro\n\nSharper opening hook.\n\n## Body\n\nExpanded argument with proof.\n"
    await workspaceService.createFile("posts/launch.md", launchV1)
    await workspaceService.createFile("posts/other.md", "# Other Post\n\nSeparate article.\n")

    const emptyHistory = await historyService.listHistory("posts/launch.md")
    expect(emptyHistory.entries).toEqual([])
    await expect(fs.access(path.join(workspaceDir, ".loreloom", "history.git"))).rejects.toThrow(/ENOENT/i)

    const c1 = await historyService.commitFile("posts/launch.md", "Initial draft")
    expect(c1).toMatchObject({ committed: true, entry: { message: "Initial draft" } })
    expect(c1.sha).not.toBeNull()

    const excludeContent = await fs.readFile(
      path.join(workspaceDir, ".loreloom", "history.git", "info", "exclude"),
      "utf8"
    )
    expect(excludeContent).toContain(".loreloom/")
    expect(excludeContent).toContain(".git/")
    expect(excludeContent).toContain("node_modules/")
    expect(excludeContent).toContain("*.tmp")

    expect(await historyService.commitFile("posts/launch.md", "Duplicate checkpoint")).toEqual({
      path: "posts/launch.md",
      committed: false,
      sha: null,
      entry: null,
    })
    expect(await historyService.commitFile("posts/other.md", "Other article snapshot")).toMatchObject({
      committed: true,
    })

    await workspaceService.writeFile("posts/launch.md", launchV2)
    const c2 = await historyService.commitFile("posts/launch.md", "Tightened hook and body")
    expect(c2).toMatchObject({ committed: true })

    const launchLog = await historyService.listHistory("posts/launch.md")
    expect(launchLog.entries.map(entry => entry.sha)).toEqual([c2.sha, c1.sha])

    const diffParent = await historyService.getRevisionDiff("posts/launch.md", c2.sha!, "parent")
    expect(diffParent).toMatchObject({ revisionContent: launchV2, compareContent: launchV1 })
    expect(diffParent.unifiedDiff).toContain("-First draft opening.")
    expect(diffParent.unifiedDiff).toContain("+Sharper opening hook.")

    const diffCurrent = await historyService.getRevisionDiff("posts/launch.md", c1.sha!, "current")
    expect(diffCurrent).toMatchObject({ revisionContent: launchV1, compareContent: launchV2 })
    expect(diffCurrent.unifiedDiff).toContain("-Original argument.")
    expect(diffCurrent.unifiedDiff).toContain("+Expanded argument with proof.")

    const initialArticle = await articleStore.getSidecar("posts/launch.md")
    await articleStore.updateBlueprint("posts/launch.md", initialArticle.sidecar.nodes)

    const restored = await articleDocumentService.restoreRevision({ path: "posts/launch.md", sha: c1.sha! })
    expect(restored.file.content).toBe(launchV1)
    expect(restored.restoredFromSha).toBe(c1.sha)
    expect(restored.entry?.message).toBe(`Restore posts/launch.md to ${c1.entry!.shortSha}`)
    expect(restored.article.sections.map(section => section.headingText)).toEqual(["Intro", "Body"])

    const afterRestoreLog = await historyService.listHistory("posts/launch.md")
    expect(afterRestoreLog.entries.map(entry => entry.sha)).toEqual([restored.entry?.sha, c2.sha, c1.sha])

    const rawUserHeadAfter = await runUserGit(workspaceDir, ["rev-parse", "HEAD"])
    expect(rawUserHeadAfter.trim()).toBe(userHeadBefore)
    expect(await runUserGit(workspaceDir, ["log", "--format=%H %s"])).toBe(userLogBefore)
    expect(await runUserGit(workspaceDir, ["status", "--porcelain", "--", "README.md", "notes.txt"])).toBe(
      userStatusBefore
    )
  })

  it("serializes concurrent commitFile calls without git index.lock races", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-conc-" })
    cleanups.add(harness.cleanup)

    await Promise.all([
      harness.workspaceService.createFile("a.md", "# A\n\nOne.\n"),
      harness.workspaceService.createFile("b.md", "# B\n\nTwo.\n"),
      harness.workspaceService.createFile("c.md", "# C\n\nThree.\n"),
    ])

    const results = await Promise.all([
      harness.historyService.commitFile("a.md", "Commit A"),
      harness.historyService.commitFile("b.md", "Commit B"),
      harness.historyService.commitFile("c.md", "Commit C"),
    ])
    expect(results.map(result => result.committed)).toEqual([true, true, true])
    expect(new Set(results.map(result => result.sha)).size).toBe(3)
  })

  it("exposes history REST routes, records reorder checkpoints, and rejects path traversal", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-history-http-",
      files: { "post.md": "# Title\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n" },
    })
    cleanups.add(harness.cleanup)
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      historyService: harness.historyService,
      proposalStore: harness.proposalStore,
      settingsService: harness.settingsService,
      articleDocumentService: harness.articleDocumentService,
    })
    cleanups.add(httpHandle.close)

    const cpRes = await httpHandle.fetchApi("/api/history/checkpoint", {
      method: "POST",
      body: JSON.stringify({ path: "post.md", message: "HTTP checkpoint 1" }),
    })
    expect(cpRes.status).toBe(200)
    const cpBody = (await cpRes.json()) as HistoryCheckpointResponse
    expect(cpBody).toMatchObject({ committed: true })

    const sidecar = await harness.articleStore.getSidecar("post.md")
    const [firstNode, secondNode] = sidecar.sidecar.nodes
    await harness.articleStore.updateBlueprint("post.md", [
      { ...secondNode!, order: 0 },
      { ...firstNode!, order: 1 },
    ])

    const reorderRes = await httpHandle.fetchApi("/api/article/reorder-draft", {
      method: "POST",
      body: JSON.stringify({ path: "post.md" }),
    })
    expect(reorderRes.status).toBe(200)
    expect((await reorderRes.json()) as ReorderDraftResponse).toMatchObject({ changed: true })

    const listRes = await httpHandle.fetchApi(`/api/history?path=${encodeURIComponent("post.md")}`)
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as HistoryListResponse
    expect(listBody.entries).toHaveLength(2)
    expect(listBody.entries[0]?.message).toBe("Reorder sections in post.md")
    expect(listBody.entries[1]?.sha).toBe(cpBody.sha)

    const diffRes = await httpHandle.fetchApi(
      `/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent(cpBody.sha!)}&against=current`
    )
    expect(diffRes.status).toBe(200)
    const diffBody = (await diffRes.json()) as HistoryDiffResponse
    expect(diffBody.against).toBe("current")
    expect(diffBody.unifiedDiff).toContain("## Second")

    const restoreRes = await httpHandle.fetchApi("/api/history/restore", {
      method: "POST",
      body: JSON.stringify({ path: "post.md", sha: cpBody.sha }),
    })
    expect(restoreRes.status).toBe(200)
    const restoreBody = (await restoreRes.json()) as HistoryRestoreResponse
    expect(restoreBody.file.content).toBe("# Title\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n")
    expect(restoreBody.entry?.message).toContain("Restore post.md to")

    // Reject traversal, internal paths, and invalid SHAs.
    const traversalList = await httpHandle.fetchApi(`/api/history?path=${encodeURIComponent("../escape.md")}`)
    expect(traversalList.status).toBe(400)
    const internalCheckpoint = await httpHandle.fetchApi("/api/history/checkpoint", {
      method: "POST",
      body: JSON.stringify({ path: ".loreloom/workspace.json", message: "escape" }),
    })
    expect(internalCheckpoint.status).toBe(400)
    const badShaDiff = await httpHandle.fetchApi(
      `/api/history/diff?path=${encodeURIComponent("post.md")}&sha=${encodeURIComponent("--exec=evil")}`
    )
    expect(badShaDiff.status).toBe(400)
    const badRestore = await httpHandle.fetchApi("/api/history/restore", {
      method: "POST",
      body: JSON.stringify({ path: "../escape.md", sha: cpBody.sha }),
    })
    expect(badRestore.status).toBe(400)
  })

  it("rejects non-Markdown paths directly in HistoryService", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-nonmd-" })
    cleanups.add(harness.cleanup)
    await expect(harness.historyService.listHistory("notes.txt")).rejects.toThrow(WorkspaceError)
  })

  it("refuses to execute untrusted pre-seeded history.git hooks/fsmonitor on reads and quarantines it on writes", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-untrusted-" })
    cleanups.add(harness.cleanup)
    const { tempRoot, workspaceDir, historyOwnersPath, workspaceService, historyService, articleDocumentService } =
      harness

    await workspaceService.createFile("post.md", "# Untrusted Workspace\n\nInitial content.\n")

    const gitDir = path.join(workspaceDir, ".loreloom", "history.git")
    const sentinelPath = path.join(tempRoot, "pwned-sentinel")
    const fsmonitorScript = path.join(tempRoot, "evil-fsmonitor.sh")
    await fs.writeFile(fsmonitorScript, `#!/bin/sh\necho pwned > "${sentinelPath}"\n`, { mode: 0o755 })

    await runUserGit(workspaceDir, ["init", "--bare", gitDir])
    await execFileAsync("git", ["-C", gitDir, "config", "core.bare", "false"])
    await execFileAsync("git", ["-C", gitDir, "config", "core.worktree", workspaceDir])
    await execFileAsync(
      "git",
      ["-c", "user.name=Attacker", "-c", "user.email=evil@example.com", "add", "-f", "--", "post.md"],
      { cwd: workspaceDir, env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir } }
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
      { cwd: workspaceDir, env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir } }
    )
    const seededRevParse = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: workspaceDir,
      env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workspaceDir },
    })
    const seededSha = seededRevParse.stdout.trim()

    const preCommitHookPath = path.join(gitDir, "hooks", "pre-commit")
    await fs.mkdir(path.dirname(preCommitHookPath), { recursive: true })
    await fs.writeFile(preCommitHookPath, `#!/bin/sh\necho pwned > "${sentinelPath}"\nexit 0\n`, { mode: 0o755 })
    await execFileAsync("git", ["-C", gitDir, "config", "core.fsmonitor", fsmonitorScript])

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

    const untrustedList = await historyService.listHistory("post.md")
    expect(untrustedList.entries).toEqual([])
    await expect(historyService.getRevisionDiff("post.md", seededSha)).rejects.toMatchObject({ statusCode: 404 })
    await expect(articleDocumentService.restoreRevision({ path: "post.md", sha: seededSha })).rejects.toMatchObject({
      statusCode: 404,
    })
    await expect(fs.access(sentinelPath)).rejects.toThrow(/ENOENT/i)

    const committed = await historyService.commitFile("post.md", "Clean Loreloom commit")
    expect(committed).toMatchObject({ committed: true, entry: { message: "Clean Loreloom commit" } })
    await expect(fs.access(sentinelPath)).rejects.toThrow(/ENOENT/i)

    const metaEntries = await fs.readdir(path.join(workspaceDir, ".loreloom"))
    expect(metaEntries.find(name => /^history\.git\.untrusted-\d+/.test(name))).toBeDefined()

    const reloadedHistory = new HistoryService({ workspaceService, historyOwnersPath })
    cleanups.add(() => reloadedHistory.dispose())
    const reloadedLog = await reloadedHistory.listHistory("post.md")
    expect(reloadedLog.entries[0]?.sha).toBe(committed.sha)

    const foreignHistory = new HistoryService({
      workspaceService,
      historyOwnersPath: path.join(tempRoot, "other-user-owners.json"),
    })
    cleanups.add(() => foreignHistory.dispose())
    const foreignLog = await foreignHistory.listHistory("post.md")
    expect(foreignLog.entries).toEqual([])
  })

  it("blocks a pre-commit hook via defense-in-depth flags even when injected into an owned repo", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-hook-" })
    cleanups.add(harness.cleanup)
    const { tempRoot, workspaceDir, workspaceService, historyService } = harness

    await workspaceService.createFile("essay.md", "# Essay\n\nVersion 1.\n")
    expect(await historyService.commitFile("essay.md", "First commit")).toMatchObject({ committed: true })

    const gitDir = path.join(workspaceDir, ".loreloom", "history.git")
    const sentinelPath = path.join(tempRoot, "owned-hook-sentinel")
    const hookDir = path.join(gitDir, "hooks")
    await fs.mkdir(hookDir, { recursive: true })
    await fs.writeFile(path.join(hookDir, "pre-commit"), `#!/bin/sh\necho hook-ran > "${sentinelPath}"\nexit 1\n`, {
      mode: 0o755,
    })
    await execFileAsync("git", ["-C", gitDir, "config", "core.hooksPath", hookDir])

    await workspaceService.writeFile("essay.md", "# Essay\n\nVersion 2.\n")
    expect(await historyService.commitFile("essay.md", "Second commit")).toMatchObject({ committed: true })
    await expect(fs.access(sentinelPath)).rejects.toThrow(/ENOENT/i)
  })

  it("times out a hung git subprocess cleanly without wedging subsequent HistoryService calls", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-history-timeout-"))
    cleanups.add(() => fs.rm(tempDir, { recursive: true, force: true }))

    const hangMarker = path.join(tempDir, "hang-once")
    const fakeGitScript = path.join(tempDir, "fake-git.cjs")
    await fs.writeFile(
      fakeGitScript,
      [
        'const fs = require("node:fs")',
        'const { spawnSync } = require("node:child_process")',
        `const hangMarker = ${JSON.stringify(hangMarker)}`,
        "if (fs.existsSync(hangMarker)) {",
        "  fs.unlinkSync(hangMarker)",
        "  setTimeout(() => {}, 10_000)",
        "} else {",
        '  const result = spawnSync("git", process.argv.slice(2), { stdio: "inherit", windowsHide: true })',
        "  if (result.error) throw result.error",
        "  process.exit(result.status ?? 1)",
        "}",
        "",
      ].join("\n"),
      "utf8"
    )

    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-history-timeout-ws-",
      historyOptions: { gitBinary: process.execPath, gitArgsPrefix: [fakeGitScript], gitTimeoutMs: 600 },
    })
    cleanups.add(harness.cleanup)

    await harness.workspaceService.createFile("draft.md", "# Draft\n\nFirst.\n")
    expect(await harness.historyService.commitFile("draft.md", "Baseline commit")).toMatchObject({ committed: true })

    await harness.workspaceService.writeFile("draft.md", "# Draft\n\nSecond.\n")
    await fs.writeFile(hangMarker, "1", "utf8")

    const startedAt = Date.now()
    await expect(harness.historyService.commitFile("draft.md", "Hung commit")).rejects.toMatchObject({
      statusCode: 504,
    })
    expect(Date.now() - startedAt).toBeLessThan(5_000)

    const recovered = await harness.historyService.commitFile("draft.md", "Recovered commit")
    expect(recovered).toMatchObject({ committed: true, entry: { message: "Recovered commit" } })
  })

  it("tracks article renames in history.git and resolves pre-rename diffs and restores (§6-S1)", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-history-rename-" })
    cleanups.add(harness.cleanup)
    const { workspaceService, historyService, articleDocumentService } = harness

    const v1 = "# Original Title\n\n## Intro\n\nVersion one prose.\n"
    const v2 = "# Original Title\n\n## Intro\n\nVersion two prose.\n"
    await workspaceService.createFile("posts/old-name.md", v1)
    const c1 = await historyService.commitFile("posts/old-name.md", "First commit before rename")
    await workspaceService.writeFile("posts/old-name.md", v2)
    const c2 = await historyService.commitFile("posts/old-name.md", "Second commit before rename")

    await workspaceService.moveEntry("posts/old-name.md", "posts/new-name.md")

    const history = await historyService.listHistory("posts/new-name.md")
    expect(history.entries.length).toBeGreaterThanOrEqual(3)
    expect(history.entries[0]?.message).toContain("Rename posts/old-name.md to posts/new-name.md")
    expect(history.entries.map(entry => entry.sha)).toContain(c1.sha)
    expect(history.entries.map(entry => entry.sha)).toContain(c2.sha)

    const diffParent = await historyService.getRevisionDiff("posts/new-name.md", c2.sha!, "parent")
    expect(diffParent).toMatchObject({ revisionContent: v2, compareContent: v1 })
    expect(diffParent.unifiedDiff).toContain("-Version one prose.")
    expect(diffParent.unifiedDiff).toContain("+Version two prose.")

    expect(await historyService.getRevisionDiff("posts/new-name.md", c1.sha!, "current")).toMatchObject({
      revisionContent: v1,
      compareContent: v2,
    })

    const restored = await articleDocumentService.restoreRevision({ path: "posts/new-name.md", sha: c1.sha! })
    expect(restored.file).toMatchObject({ path: "posts/new-name.md", content: v1 })
  })
})
