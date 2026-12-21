import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  DeleteEntryResponse,
  DirectoryBrowseResponse,
  SseWorkspaceChangedPayload,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../../shared/api-contracts.js"
import type { WorkspaceConfigFile } from "../../shared/domain-types.js"
import {
  createCleanupStack,
  createRecordingSseHub,
  createTempWorkspaceHarness,
  startTestHttpServer,
} from "../test-utils/server-harness.js"
import { WorkspaceError, WorkspaceService } from "./workspace-service.js"

describe("WorkspaceService filesystem and API operations", () => {
  const cleanups = createCleanupStack()

  async function makeTempDir(prefix = "loreloom-ws-"): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.add(() => fs.rm(dir, { recursive: true, force: true }))
    return dir
  }

  function createTrackedService(options: ConstructorParameters<typeof WorkspaceService>[0] = {}): WorkspaceService {
    const service = new WorkspaceService(options)
    cleanups.add(() => service.close())
    return service
  }

  afterEach(async () => {
    await cleanups.run()
  })

  it("opens a plain folder without creating .loreloom/, then initializes metadata and persists recents on demand", async () => {
    const workspaceDir = await makeTempDir("loreloom-init-")
    const configDir = await makeTempDir("loreloom-config-")
    const recentsPath = path.join(configDir, "recents.json")

    const existingMd = path.join(workspaceDir, "launch.md")
    const originalBody = "# Launch Draft\n\nKeep me completely untouched.\n"
    await fs.writeFile(existingMd, originalBody, "utf8")
    const beforeStat = await fs.stat(existingMd)

    const service = createTrackedService({ recentsPath })
    const plainState = await service.openWorkspace(workspaceDir)

    expect(plainState.workspace?.path).toBe(path.resolve(workspaceDir))
    expect(plainState.workspace?.name).toBe(path.basename(workspaceDir))
    expect(plainState.workspace?.initialized).toBe(false)
    expect(plainState.recents).toEqual([])
    expect(plainState.tree).toEqual([{ path: "launch.md", name: "launch.md", kind: "file", parentPath: null }])
    await expect(fs.access(path.join(workspaceDir, ".loreloom"))).rejects.toMatchObject({ code: "ENOENT" })

    const initializedState = await service.initializeWorkspace()
    expect(initializedState.workspace).toMatchObject({ initialized: true })
    expect(initializedState.recents).toHaveLength(1)
    expect(initializedState.recents[0]?.path).toBe(path.resolve(workspaceDir))

    const config = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(config.version).toBe(1)
    expect(config.articles).toEqual({})

    expect(await fs.readFile(existingMd, "utf8")).toBe(originalBody)
    const afterStat = await fs.stat(existingMd)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
  })

  it("rejects absolute paths, lexical traversal, and hidden/internal paths", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-traversal-" })
    cleanups.add(harness.cleanup)

    for (const badPath of [
      "/etc/passwd",
      "../outside.md",
      "posts/../../outside.md",
      ".loreloom/workspace.json",
      ".git/config",
      "node_modules/pkg/readme.md",
      "",
      ".",
    ]) {
      await expect(harness.workspaceService.resolveSafePath(badPath)).rejects.toThrow(WorkspaceError)
    }
  })

  it("enforces strict .loreloom/ containment when allowInternal is true and writes .loreloom/.gitignore without touching root .gitignore", async () => {
    const workspaceDir = await makeTempDir("loreloom-internal-containment-")
    const configDir = await makeTempDir("loreloom-config-")

    const rootGitignorePath = path.join(workspaceDir, ".gitignore")
    const originalRootGitignore = "dist/\n*.log\n"
    await fs.writeFile(rootGitignorePath, originalRootGitignore, "utf8")
    await fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "package.json"), '{"name":"user-project"}\n', "utf8")

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)
    await service.initializeWorkspace()

    const metaGitignore = await fs.readFile(path.join(workspaceDir, ".loreloom", ".gitignore"), "utf8")
    expect(metaGitignore.trim()).toBe("*")
    expect(await fs.readFile(rootGitignorePath, "utf8")).toBe(originalRootGitignore)

    for (const escaped of [".git/config", ".env", ".loreloom/../package.json", "package.json"]) {
      await expect(service.resolveSafePath(escaped, { allowInternal: true })).rejects.toMatchObject({ statusCode: 403 })
    }

    await fs.symlink(path.join(workspaceDir, "package.json"), path.join(workspaceDir, ".loreloom", "escaped.json"))
    await expect(service.resolveSafePath(".loreloom/escaped.json", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })

    expect(await service.resolveSafePath(".loreloom/workspace.json", { allowInternal: true })).toBe(
      path.join(path.resolve(workspaceDir), ".loreloom", "workspace.json")
    )
  })

  it("rejects real symlink escapes for both existing files and non-existent nested targets", async () => {
    const workspaceDir = await makeTempDir("loreloom-symlink-ws-")
    const outsideDir = await makeTempDir("loreloom-symlink-outside-")
    const configDir = await makeTempDir("loreloom-config-")

    const secretFile = path.join(outsideDir, "secret.md")
    await fs.writeFile(secretFile, "# Secret\n", "utf8")

    await fs.symlink(secretFile, path.join(workspaceDir, "linked-secret.md"))
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked-dir"))
    await fs.symlink(path.join(outsideDir, "does-not-exist.md"), path.join(workspaceDir, "dangling.md"))

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)
    await service.initializeWorkspace()

    await expect(service.readFile("linked-secret.md")).rejects.toThrow(WorkspaceError)
    await expect(service.writeFile("linked-secret.md", "# Overwrite")).rejects.toThrow(WorkspaceError)
    await expect(service.createFile("linked-dir/nested/new-post.md", "# Escape")).rejects.toThrow(WorkspaceError)
    await expect(service.readFile("dangling.md")).rejects.toThrow(WorkspaceError)
    expect(await service.listTree()).toEqual([])
  })

  it("performs atomic writes leaving no temporary files behind", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-atomic-" })
    cleanups.add(harness.cleanup)

    await harness.workspaceService.atomicWrite("posts/essay.md", "# First Version\n")
    await harness.workspaceService.atomicWrite("posts/essay.md", "# Second Version\n")

    const file = await harness.workspaceService.readFile("posts/essay.md")
    expect(file.content).toBe("# Second Version\n")
    expect(file.hash).toMatch(/^[a-f0-9]{64}$/)
    expect(await fs.readdir(path.join(harness.workspaceDir, "posts"))).toEqual(["essay.md"])
  })

  it("lists folders and .md files recursively while ignoring .loreloom, .git, node_modules, dotfiles, and non-md files", async () => {
    const workspaceDir = await makeTempDir("loreloom-tree-")
    const configDir = await makeTempDir("loreloom-config-")

    await Promise.all([
      fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, "context"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, "node_modules/pkg"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, ".hidden"), { recursive: true }),
    ])

    await Promise.all([
      fs.writeFile(path.join(workspaceDir, "README.md"), "# Home\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, "notes.txt"), "ignore me", "utf8"),
      fs.writeFile(path.join(workspaceDir, ".secret.md"), "hidden", "utf8"),
      fs.writeFile(path.join(workspaceDir, "posts/b-second.md"), "# B\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, "posts/a-first.md"), "# A\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, "context/voice.md"), "# Voice\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, ".git/HEAD.md"), "git", "utf8"),
      fs.writeFile(path.join(workspaceDir, "node_modules/pkg/README.md"), "pkg", "utf8"),
      fs.writeFile(path.join(workspaceDir, ".hidden/draft.md"), "hidden", "utf8"),
    ])

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)
    await service.initializeWorkspace()

    expect(await service.listTree()).toEqual([
      {
        path: "context",
        name: "context",
        kind: "folder",
        parentPath: null,
        children: [{ path: "context/voice.md", name: "voice.md", kind: "file", parentPath: "context" }],
      },
      {
        path: "posts",
        name: "posts",
        kind: "folder",
        parentPath: null,
        children: [
          { path: "posts/a-first.md", name: "a-first.md", kind: "file", parentPath: "posts" },
          { path: "posts/b-second.md", name: "b-second.md", kind: "file", parentPath: "posts" },
        ],
      },
      { path: "README.md", name: "README.md", kind: "file", parentPath: null },
    ])
  })

  it("supports file and folder CRUD with permanent deletion and root protection", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-crud-" })
    cleanups.add(harness.cleanup)
    const { workspaceService: service, workspaceDir } = harness

    expect(await service.createFolder("drafts/q1")).toEqual({ path: "drafts/q1" })
    await expect(service.createFolder("drafts/q1")).rejects.toMatchObject({ statusCode: 409 })

    const created = await service.createFile("drafts/q1/post.md", "# Initial\n")
    expect(created).toMatchObject({ path: "drafts/q1/post.md", content: "# Initial\n" })
    await expect(service.createFile("drafts/q1/post.md", "dup")).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.createFile("drafts/q1/not-md.txt", "no")).rejects.toMatchObject({ statusCode: 400 })

    const updated = await service.writeFile("drafts/q1/post.md", "# Updated\n")
    expect(updated.content).toBe("# Updated\n")
    expect(updated.hash).not.toBe(created.hash)

    await service.createFolder("published")
    expect(await service.moveEntry("drafts/q1/post.md", "published/launch.md")).toEqual({
      from: "drafts/q1/post.md",
      to: "published/launch.md",
    })
    const readMoved = await service.readFile("published/launch.md")
    expect(readMoved.content).toBe("# Updated\n")

    await expect(service.moveEntry("drafts", "drafts/q1/nested")).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.deleteEntry("")).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.deleteEntry(".")).rejects.toMatchObject({ statusCode: 400 })

    const deleted = await service.deleteEntry("published/launch.md")
    expect(deleted).toEqual({ path: "published/launch.md" })
    await expect(service.readFile("published/launch.md")).rejects.toMatchObject({ statusCode: 404 })
    await expect(fs.access(path.join(workspaceDir, "published", "launch.md"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(fs.access(path.join(workspaceDir, ".loreloom", ".trash"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("browses local directories and flags folders containing .loreloom/workspace.json", async () => {
    const parentDir = await makeTempDir("loreloom-browse-")
    await fs.mkdir(path.join(parentDir, "alpha-workspace", ".loreloom"), { recursive: true })
    await fs.writeFile(path.join(parentDir, "alpha-workspace", ".loreloom", "workspace.json"), "{}\n", "utf8")
    await fs.mkdir(path.join(parentDir, "beta-notes", ".loreloom"), { recursive: true })
    await fs.mkdir(path.join(parentDir, ".hidden-dir"), { recursive: true })
    await fs.writeFile(path.join(parentDir, "file.md"), "not a dir", "utf8")

    const service = createTrackedService()
    const result = await service.browseDirectory(parentDir)
    expect(result.currentPath).toBe(path.resolve(parentDir))
    expect(result.parentPath).toBe(path.dirname(path.resolve(parentDir)))
    expect(result.directories).toEqual([
      { name: "alpha-workspace", path: path.join(path.resolve(parentDir), "alpha-workspace"), isWorkspace: true },
      { name: "beta-notes", path: path.join(path.resolve(parentDir), "beta-notes"), isWorkspace: false },
    ])
  })

  it("detects external .md file changes via debounced chokidar watcher and ignores .loreloom writes", async () => {
    const workspaceDir = await makeTempDir("loreloom-watch-")
    const configDir = await makeTempDir("loreloom-config-")

    const { sseHub } = createRecordingSseHub()
    cleanups.add(() => sseHub.closeAll())

    const receivedPayloads: SseWorkspaceChangedPayload[] = []
    const service = createTrackedService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
      watchDebounceMs: 40,
      watchAwaitWriteFinishMs: 20,
    })
    service.subscribe(event => {
      if (event.type === "files:changed") {
        receivedPayloads.push(event.payload)
      }
    })

    await service.openWorkspace(workspaceDir)
    await service.initializeWorkspace()

    await fs.writeFile(path.join(workspaceDir, ".loreloom", "scratch.md"), "ignored", "utf8")
    await fs.writeFile(path.join(workspaceDir, "external.md"), "# Created externally\n", "utf8")

    await vi.waitFor(
      () => {
        expect(receivedPayloads.find(batch => batch.events.some(item => item.path === "external.md"))).toBeDefined()
      },
      { timeout: 4000 }
    )

    const matchingBatch = receivedPayloads.find(batch => batch.events.some(item => item.path === "external.md"))
    expect(matchingBatch?.workspacePath).toBe(path.resolve(workspaceDir))
    expect(receivedPayloads.flatMap(batch => batch.events).filter(event => event.path.startsWith(".loreloom"))).toEqual(
      []
    )
  })

  it("exposes workspace CRUD and browse routes over Express with proper error status codes", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-http-ws-", openWorkspace: false })
    cleanups.add(harness.cleanup)
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
    })
    cleanups.add(httpHandle.close)

    const browseRes = await httpHandle.fetchApi(
      `/api/fs/browse?path=${encodeURIComponent(path.dirname(harness.workspaceDir))}`
    )
    expect(browseRes.status).toBe(200)
    expect(((await browseRes.json()) as DirectoryBrowseResponse).directories.map(entry => entry.path)).toContain(
      path.resolve(harness.workspaceDir)
    )

    const openRes = await httpHandle.fetchApi("/api/workspace/open", {
      method: "POST",
      body: JSON.stringify({ path: harness.workspaceDir }),
    })
    expect(openRes.status).toBe(200)
    const openedState = (await openRes.json()) as WorkspaceStateResponse
    expect(openedState.workspace?.path).toBe(path.resolve(harness.workspaceDir))
    expect(openedState.workspace?.initialized).toBe(false)

    const initRes = await httpHandle.fetchApi("/api/workspace/initialize", {
      method: "POST",
    })
    expect(initRes.status).toBe(200)
    const initState = (await initRes.json()) as WorkspaceStateResponse
    expect(initState.workspace).toMatchObject({ initialized: true })

    const createFolderRes = await httpHandle.fetchApi("/api/workspace/folders", {
      method: "POST",
      body: JSON.stringify({ path: "articles" }),
    })
    expect(createFolderRes.status).toBe(201)

    const createFileRes = await httpHandle.fetchApi("/api/workspace/files", {
      method: "POST",
      body: JSON.stringify({ path: "articles/intro.md", content: "# Intro\n" }),
    })
    expect(createFileRes.status).toBe(201)

    const readRes = await httpHandle.fetchApi(`/api/workspace/file?path=${encodeURIComponent("articles/intro.md")}`)
    expect(readRes.status).toBe(200)
    expect(((await readRes.json()) as WorkspaceFileResponse).content).toBe("# Intro\n")

    const traversalRes = await httpHandle.fetchApi(`/api/workspace/file?path=${encodeURIComponent("../secret.md")}`)
    expect(traversalRes.status).toBe(400)
    expect(await traversalRes.json()).toEqual({ error: "Path escapes the active workspace." })

    const deleteRes = await httpHandle.fetchApi(
      `/api/workspace/entry?path=${encodeURIComponent("articles/intro.md")}`,
      {
        method: "DELETE",
      }
    )
    expect(deleteRes.status).toBe(200)
    const deleteBody = (await deleteRes.json()) as DeleteEntryResponse
    expect(deleteBody).toEqual({ path: "articles/intro.md" })

    const createSecondRes = await httpHandle.fetchApi("/api/workspace/files", {
      method: "POST",
      body: JSON.stringify({ path: "articles/second.md", content: "# Second\n" }),
    })
    expect(createSecondRes.status).toBe(201)

    const updateRes = await httpHandle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "articles/second.md", content: "# Second Edited\n" }),
    })
    expect(updateRes.status).toBe(200)
    expect(((await updateRes.json()) as WorkspaceFileResponse).content).toBe("# Second Edited\n")

    const moveRes = await httpHandle.fetchApi("/api/workspace/move", {
      method: "POST",
      body: JSON.stringify({ from: "articles/second.md", to: "renamed.md" }),
    })
    expect(moveRes.status).toBe(200)
    expect(await moveRes.json()).toEqual({ from: "articles/second.md", to: "renamed.md" })
  })

  it("searches Markdown files literally (regex-safe), respects case sensitivity, ignores hidden dirs, and caps results", async () => {
    const workspaceDir = await makeTempDir("loreloom-search-")
    const outsideDir = await makeTempDir("loreloom-search-outside-")
    const configDir = await makeTempDir("loreloom-search-cfg-")

    await Promise.all([
      fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, ".hidden"), { recursive: true }),
      fs.mkdir(path.join(workspaceDir, "node_modules/pkg"), { recursive: true }),
    ])

    await Promise.all([
      fs.writeFile(
        path.join(workspaceDir, "posts/regex.md"),
        "# Patterns\nUse literal .*+?( here and .*+?( again.\nLoreLoom studio and loreloom editor.\n",
        "utf8"
      ),
      fs.writeFile(path.join(workspaceDir, "notes.md"), "loreloom notes\nLOREloom uppercase\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, "ignore.txt"), "loreloom .*+?( in non-md file\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, ".git/ignored.md"), "loreloom .*+?(\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, ".hidden/secret.md"), "loreloom .*+?(\n", "utf8"),
      fs.writeFile(path.join(workspaceDir, "node_modules/pkg/doc.md"), "loreloom .*+?(\n", "utf8"),
    ])

    const outsideSecret = path.join(outsideDir, "outside.md")
    await fs.writeFile(outsideSecret, "loreloom .*+?(\n", "utf8")
    await fs.symlink(outsideSecret, path.join(workspaceDir, "escaped.md"))

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)
    await service.initializeWorkspace()
    await fs.writeFile(path.join(workspaceDir, ".loreloom", "internal.md"), "loreloom .*+?(\n", "utf8")

    expect(await service.searchWorkspace("   ")).toEqual({
      query: "   ",
      caseSensitive: false,
      files: [],
      totalMatches: 0,
      truncated: false,
    })

    const literalRes = await service.searchWorkspace(".*+?(")
    expect(literalRes).toMatchObject({ truncated: false, totalMatches: 2 })
    expect(literalRes.files).toEqual([
      {
        path: "posts/regex.md",
        name: "regex.md",
        matches: [
          { line: 2, column: 13, lineText: "Use literal .*+?( here and .*+?( again.", matchLength: 5 },
          { line: 2, column: 28, lineText: "Use literal .*+?( here and .*+?( again.", matchLength: 5 },
        ],
      },
    ])

    const insensitiveRes = await service.searchWorkspace("LoreLoom")
    expect(insensitiveRes).toMatchObject({ caseSensitive: false, totalMatches: 4, truncated: false })
    expect(insensitiveRes.files.map(file => file.path)).toEqual(["posts/regex.md", "notes.md"])

    const sensitiveRes = await service.searchWorkspace("LoreLoom", { caseSensitive: true })
    expect(sensitiveRes).toMatchObject({ caseSensitive: true, totalMatches: 1 })
    expect(sensitiveRes.files[0]?.matches).toEqual([
      { line: 3, column: 1, lineText: "LoreLoom studio and loreloom editor.", matchLength: 8 },
    ])

    const cappedRes = await service.searchWorkspace("loreloom", { maxResults: 3 })
    expect(cappedRes).toMatchObject({ totalMatches: 3, truncated: true })
    expect(cappedRes.files.reduce((sum, file) => sum + file.matches.length, 0)).toBe(3)

    const exactCapRes = await service.searchWorkspace("loreloom", { maxResults: 4 })
    expect(exactCapRes).toMatchObject({ totalMatches: 4, truncated: false })
  })

  it("exposes GET /api/workspace/search over Express with query and caseSensitive support", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-http-search-",
      openWorkspace: false,
      files: { "draft.md": "# Heading\nAlpha beta (a+b)\nALPHA gamma\n" },
    })
    cleanups.add(harness.cleanup)
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
    })
    cleanups.add(httpHandle.close)

    const noWsRes = await httpHandle.fetchApi("/api/workspace/search?q=alpha")
    expect(noWsRes.status).toBe(400)
    const openSearchWsRes = await httpHandle.fetchApi("/api/workspace/open", {
      method: "POST",
      body: JSON.stringify({ path: harness.workspaceDir }),
    })
    expect(openSearchWsRes.status).toBe(200)

    const insensitiveRes = await httpHandle.fetchApi("/api/workspace/search?q=alpha")
    expect(insensitiveRes.status).toBe(200)
    expect((await insensitiveRes.json()) as WorkspaceSearchResponse).toMatchObject({
      totalMatches: 2,
      caseSensitive: false,
    })

    const sensitiveRes = await httpHandle.fetchApi("/api/workspace/search?q=ALPHA&caseSensitive=true")
    expect(sensitiveRes.status).toBe(200)
    const sensitiveBody = (await sensitiveRes.json()) as WorkspaceSearchResponse
    expect(sensitiveBody).toMatchObject({ totalMatches: 1, caseSensitive: true })
    expect(sensitiveBody.files[0]?.matches).toEqual([{ line: 3, column: 1, lineText: "ALPHA gamma", matchLength: 5 }])

    const literalRes = await httpHandle.fetchApi(`/api/workspace/search?q=${encodeURIComponent("(a+b)")}`)
    expect(literalRes.status).toBe(200)
    expect(((await literalRes.json()) as WorkspaceSearchResponse).files[0]?.matches[0]).toMatchObject({
      line: 2,
      column: 12,
      matchLength: 5,
    })
  })

  it("serializes five concurrent openWorkspace calls cleanly without hanging (§6-S7)", async () => {
    const dirA = await makeTempDir("loreloom-concurrent-a-")
    const dirB = await makeTempDir("loreloom-concurrent-b-")
    const dirC = await makeTempDir("loreloom-concurrent-c-")
    const configDir = await makeTempDir("loreloom-concurrent-cfg-")
    const service = createTrackedService({
      recentsPath: path.join(configDir, "recents.json"),
      watchDebounceMs: 20,
      watchAwaitWriteFinishMs: 0,
    })

    const results = await Promise.all([
      service.openWorkspace(dirA),
      service.openWorkspace(dirB),
      service.openWorkspace(dirC),
      service.openWorkspace(dirA),
      service.openWorkspace(dirB),
    ])

    expect(results).toHaveLength(5)
    expect(service.getCurrentWorkspace()?.path).toBe(path.resolve(dirB))
  })

  it("supports case-only renames without 409 conflicts (§6-S8)", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-case-rename-" })
    cleanups.add(harness.cleanup)

    await harness.workspaceService.createFile("notes.md", "# Notes\n\nCase rename content.\n")
    expect(await harness.workspaceService.moveEntry("notes.md", "Notes.md")).toEqual({
      from: "notes.md",
      to: "Notes.md",
    })

    const entries = await fs.readdir(harness.workspaceDir)
    expect(entries).toContain("Notes.md")
    expect(entries).not.toContain("notes.md")
    const loaded = await harness.workspaceService.readFile("Notes.md")
    expect(loaded.content).toBe("# Notes\n\nCase rename content.\n")
  })

  it("serializes concurrent writeFile calls per path so only one succeeds on identical expectedHash (NEW-6)", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-toctou-" })
    cleanups.add(harness.cleanup)

    const initial = await harness.workspaceService.createFile("draft.md", "# Initial\n")
    const outcomes = await Promise.allSettled([
      harness.workspaceService.writeFile("draft.md", "# Writer A\n", { expectedHash: initial.hash }),
      harness.workspaceService.writeFile("draft.md", "# Writer B\n", { expectedHash: initial.hash }),
    ])

    const fulfilled = outcomes.filter(item => item.status === "fulfilled")
    const rejected = outcomes.filter(item => item.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ statusCode: 409, code: "FILE_CONFLICT" })
  })

  it("enforces file size bounds (413) and tree walk depth/node limits (§6-L3)", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-bounds-",
      maxFileBytes: 128,
      maxTreeDepth: 2,
      maxTreeNodes: 4,
    })
    cleanups.add(harness.cleanup)

    await fs.writeFile(path.join(harness.workspaceDir, "huge.md"), `# Huge\n${"x".repeat(512)}\n`, "utf8")
    await fs.writeFile(path.join(harness.workspaceDir, "small.md"), "# Small\nhello\n", "utf8")
    await fs.mkdir(path.join(harness.workspaceDir, "d1/d2/d3"), { recursive: true })
    await fs.writeFile(path.join(harness.workspaceDir, "d1/d2/d3/too-deep.md"), "# Deep\n", "utf8")

    await expect(harness.workspaceService.readFile("huge.md")).rejects.toMatchObject({
      statusCode: 413,
      code: "PAYLOAD_TOO_LARGE",
    })
    const searchResult = await harness.workspaceService.searchWorkspace("hello")
    expect(searchResult.files.map(file => file.path)).toEqual(["small.md"])
    expect(JSON.stringify(await harness.workspaceService.listTree())).not.toContain("too-deep.md")
  })

  it("resolves local relative images against the active file and enforces containment and MIME allowlists", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-assets-" })
    cleanups.add(harness.cleanup)
    const server = await startTestHttpServer({ workspaceService: harness.workspaceService })
    cleanups.add(server.close)

    await fs.mkdir(path.join(harness.workspaceDir, "posts/img"), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await fs.writeFile(path.join(harness.workspaceDir, "posts/img/arch.png"), pngBytes)
    await fs.writeFile(path.join(harness.workspaceDir, "banner.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>")
    await fs.writeFile(path.join(harness.workspaceDir, "posts/notes.txt"), "plain text")

    const relAsset = await harness.workspaceService.resolveImageAsset("./img/arch.png", "posts/draft.md")
    expect(relAsset.contentType).toBe("image/png")
    expect(relAsset.isSvg).toBe(false)

    const rootAsset = await harness.workspaceService.resolveImageAsset("/banner.svg", "posts/draft.md")
    expect(rootAsset.contentType).toBe("image/svg+xml")
    expect(rootAsset.isSvg).toBeTruthy()

    await expect(
      harness.workspaceService.resolveImageAsset("../../etc/passwd", "posts/draft.md")
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(harness.workspaceService.resolveImageAsset("./notes.txt", "posts/draft.md")).rejects.toMatchObject({
      statusCode: 415,
    })
    await expect(
      harness.workspaceService.resolveImageAsset("https://example.com/a.png", "posts/draft.md")
    ).rejects.toMatchObject({ statusCode: 400 })

    // GET /api/workspace/asset must work directly from browser `<img>` tags without X-Loreloom-Client.
    const pngRes = await fetch(
      `${server.baseUrl}/api/workspace/asset?src=${encodeURIComponent("./img/arch.png")}&from=${encodeURIComponent("posts/draft.md")}`
    )
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers.get("content-type")).toContain("image/png")

    const svgRes = await fetch(`${server.baseUrl}/api/workspace/asset?src=${encodeURIComponent("/banner.svg")}`)
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml")
    expect(svgRes.headers.get("content-security-policy")).toContain("sandbox")
  })

  it("lists Markdown files in browseDirectory and resolves folder or file targets", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-resolve-target-"))
    const wsDir = path.join(tmpRoot, "my-workspace")
    const plainDir = path.join(tmpRoot, "plain-notes")
    await fs.mkdir(path.join(wsDir, ".loreloom"), { recursive: true })
    await fs.mkdir(path.join(wsDir, "posts"), { recursive: true })
    await fs.mkdir(plainDir, { recursive: true })
    await fs.writeFile(
      path.join(wsDir, ".loreloom/workspace.json"),
      JSON.stringify({
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        articles: {},
      })
    )
    await fs.writeFile(path.join(wsDir, "posts/article.md"), "# Article\n")
    await fs.writeFile(path.join(plainDir, "readme.markdown"), "# Plain\n")
    await fs.writeFile(path.join(plainDir, "ignore.txt"), "not markdown\n")

    const service = new WorkspaceService({ recentsPath: path.join(tmpRoot, "recents.json") })
    cleanups.add(async () => {
      await service.close()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    })

    const browsed = await service.browseDirectory(plainDir)
    expect(browsed.files?.map(f => f.name)).toEqual(["readme.markdown"])

    expect(await service.resolveTargetPath(path.join(wsDir, "posts/article.md"))).toEqual({
      workspacePath: wsDir,
      relativeFilePath: "posts/article.md",
    })
    expect(await service.resolveTargetPath(path.join(plainDir, "readme.markdown"))).toEqual({
      workspacePath: plainDir,
      relativeFilePath: "readme.markdown",
    })
    expect(await service.resolveTargetPath(plainDir)).toEqual({
      workspacePath: plainDir,
      relativeFilePath: null,
    })
  })

  it("pauses recursive folder watching when opening a large folder", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-large-folder-"))
    for (let i = 0; i < 8; i += 1) {
      await fs.writeFile(path.join(tmpDir, `item-${i}.txt`), "x\n")
    }
    await fs.writeFile(path.join(tmpDir, "notes.md"), "# Notes\n")

    const service = new WorkspaceService({
      recentsPath: path.join(tmpDir, "recents.json"),
      largeFolderMaxEntries: 5,
    })
    cleanups.add(async () => {
      await service.close()
      await fs.rm(tmpDir, { recursive: true, force: true })
    })

    const state = await service.openWorkspace(tmpDir)
    expect(state.workspace?.watcherPaused).toBeTruthy()
    const file = await service.readFile("notes.md")
    expect(file.content).toBe("# Notes\n")
  })

  it("lists raster images while excluding SVG, skips images in search/context, and allows image moves", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-images-" })
    cleanups.add(harness.cleanup)
    const { workspaceService: service, workspaceDir } = harness

    await fs.mkdir(path.join(workspaceDir, "assets"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "post.md"), "# Post\n\nhello\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "assets/hero.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await fs.writeFile(path.join(workspaceDir, "assets/photo.tiff"), Buffer.from([0x49, 0x49, 0x2a, 0x00]))
    await fs.writeFile(path.join(workspaceDir, "assets/icon.svg"), "<svg></svg>", "utf8")
    await fs.writeFile(path.join(workspaceDir, "assets/readme.txt"), "hello", "utf8")

    expect(await service.listTree()).toEqual([
      {
        path: "assets",
        name: "assets",
        kind: "folder",
        parentPath: null,
        children: [
          { path: "assets/hero.png", name: "hero.png", kind: "file", parentPath: "assets" },
          { path: "assets/photo.tiff", name: "photo.tiff", kind: "file", parentPath: "assets" },
        ],
      },
      { path: "post.md", name: "post.md", kind: "file", parentPath: null },
    ])

    const search = await service.searchWorkspace("hello")
    expect(search.files.map(file => file.path)).toEqual(["post.md"])
    expect(await service.listMarkdownFilesUnder("assets")).toEqual([])

    const tiffAsset = await service.resolveImageAsset("assets/photo.tiff")
    expect(tiffAsset.contentType).toBe("image/tiff")
    expect(tiffAsset.isSvg).toBe(false)

    await expect(service.moveEntry("assets/hero.png", "assets/hero.md")).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.moveEntry("assets/hero.png", "assets/hero.svg")).rejects.toMatchObject({ statusCode: 400 })
    expect(await service.moveEntry("assets/hero.png", "assets/banner.jpg")).toEqual({
      from: "assets/hero.png",
      to: "assets/banner.jpg",
    })
  })
})
