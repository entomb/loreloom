import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type {
  DirectoryBrowseResponse,
  SseWorkspaceChangedPayload,
  WorkspaceFileResponse,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../shared/api-contracts.js"
import type { WorkspaceConfigFile } from "../shared/domain-types.js"
import { createApp } from "./index.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceError, WorkspaceService } from "./workspace-service.js"

describe("WorkspaceService filesystem and API operations", () => {
  const tempDirs: string[] = []
  const openServices: WorkspaceService[] = []
  const openServers: Array<() => Promise<void>> = []

  async function makeTempDir(prefix = "loreloom-ws-"): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function createTrackedService(options: ConstructorParameters<typeof WorkspaceService>[0] = {}): WorkspaceService {
    const service = new WorkspaceService(options)
    openServices.push(service)
    return service
  }

  afterEach(async () => {
    while (openServers.length > 0) {
      const closeServer = openServers.pop()
      if (closeServer) {
        await closeServer()
      }
    }
    while (openServices.length > 0) {
      const service = openServices.pop()
      if (service) {
        await service.close()
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("initializes .loreloom/workspace.json without modifying existing .md files and persists recents", async () => {
    const workspaceDir = await makeTempDir("loreloom-init-")
    const configDir = await makeTempDir("loreloom-config-")
    const recentsPath = path.join(configDir, "recents.json")

    const existingMd = path.join(workspaceDir, "launch.md")
    const originalBody = "# Launch Draft\n\nKeep me completely untouched.\n"
    await fs.writeFile(existingMd, originalBody, "utf8")
    const beforeStat = await fs.stat(existingMd)

    const service = createTrackedService({ recentsPath })
    const state = await service.openWorkspace(workspaceDir)

    expect(state.workspace?.path).toBe(path.resolve(workspaceDir))
    expect(state.workspace?.name).toBe(path.basename(workspaceDir))
    expect(state.recents).toHaveLength(1)
    expect(state.recents[0]?.path).toBe(path.resolve(workspaceDir))
    expect(state.tree).toEqual([
      {
        path: "launch.md",
        name: "launch.md",
        kind: "file",
        parentPath: null,
      },
    ])

    const configRaw = await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    const config = JSON.parse(configRaw) as WorkspaceConfigFile
    expect(config.version).toBe(1)
    expect(config.articles).toEqual({})

    // Existing Markdown file remains untouched (no injected frontmatter or rewrites).
    const afterBody = await fs.readFile(existingMd, "utf8")
    const afterStat = await fs.stat(existingMd)
    expect(afterBody).toBe(originalBody)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
  })

  it("rejects absolute paths, lexical traversal, and hidden/internal paths", async () => {
    const workspaceDir = await makeTempDir("loreloom-traversal-")
    const configDir = await makeTempDir("loreloom-config-")
    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    await expect(service.resolveSafePath("/etc/passwd")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath("../outside.md")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath("posts/../../outside.md")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath(".loreloom/workspace.json")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath(".git/config")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath("node_modules/pkg/readme.md")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath("")).rejects.toThrow(WorkspaceError)
    await expect(service.resolveSafePath(".")).rejects.toThrow(WorkspaceError)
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

    // `.loreloom/.gitignore` must be created containing `*`, while root `.gitignore` stays untouched.
    const metaGitignore = await fs.readFile(path.join(workspaceDir, ".loreloom", ".gitignore"), "utf8")
    expect(metaGitignore.trim()).toBe("*")
    expect(await fs.readFile(rootGitignorePath, "utf8")).toBe(originalRootGitignore)

    // Internal operations must never escape `.loreloom/` to `.git/`, `.env`, or workspace root files.
    await expect(service.resolveSafePath(".git/config", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(service.resolveSafePath(".env", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(service.resolveSafePath(".loreloom/../package.json", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(service.resolveSafePath("package.json", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })

    // Symlink inside `.loreloom/` pointing to another workspace file outside `.loreloom/` must also be rejected.
    await fs.symlink(path.join(workspaceDir, "package.json"), path.join(workspaceDir, ".loreloom", "escaped.json"))
    await expect(service.resolveSafePath(".loreloom/escaped.json", { allowInternal: true })).rejects.toMatchObject({
      statusCode: 403,
    })

    // Legitimate `.loreloom/` paths resolve cleanly.
    const safeConfig = await service.resolveSafePath(".loreloom/workspace.json", { allowInternal: true })
    expect(safeConfig).toBe(path.join(path.resolve(workspaceDir), ".loreloom", "workspace.json"))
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

    await expect(service.readFile("linked-secret.md")).rejects.toThrow(WorkspaceError)
    await expect(service.writeFile("linked-secret.md", "# Overwrite")).rejects.toThrow(WorkspaceError)
    await expect(service.createFile("linked-dir/nested/new-post.md", "# Escape")).rejects.toThrow(WorkspaceError)
    await expect(service.readFile("dangling.md")).rejects.toThrow(WorkspaceError)

    // External symlinks must also never appear in the Explorer tree listing.
    const tree = await service.listTree()
    expect(tree).toEqual([])
  })

  it("performs atomic writes leaving no temporary files behind", async () => {
    const workspaceDir = await makeTempDir("loreloom-atomic-")
    const configDir = await makeTempDir("loreloom-config-")
    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    await service.atomicWrite("posts/essay.md", "# First Version\n")
    await service.atomicWrite("posts/essay.md", "# Second Version\n")

    const file = await service.readFile("posts/essay.md")
    expect(file.content).toBe("# Second Version\n")
    expect(file.hash).toMatch(/^[a-f0-9]{64}$/)

    const entries = await fs.readdir(path.join(workspaceDir, "posts"))
    expect(entries).toEqual(["essay.md"])
  })

  it("lists folders and .md files recursively while ignoring .loreloom, .git, node_modules, dotfiles, and non-md files", async () => {
    const workspaceDir = await makeTempDir("loreloom-tree-")
    const configDir = await makeTempDir("loreloom-config-")

    await fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, "context"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, "node_modules/pkg"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".hidden"), { recursive: true })

    await fs.writeFile(path.join(workspaceDir, "README.md"), "# Home\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), "ignore me", "utf8")
    await fs.writeFile(path.join(workspaceDir, ".secret.md"), "hidden", "utf8")
    await fs.writeFile(path.join(workspaceDir, "posts/b-second.md"), "# B\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "posts/a-first.md"), "# A\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "context/voice.md"), "# Voice\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, ".git/HEAD.md"), "git", "utf8")
    await fs.writeFile(path.join(workspaceDir, "node_modules/pkg/README.md"), "pkg", "utf8")
    await fs.writeFile(path.join(workspaceDir, ".hidden/draft.md"), "hidden", "utf8")

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    const tree = await service.listTree()
    expect(tree).toEqual([
      {
        path: "context",
        name: "context",
        kind: "folder",
        parentPath: null,
        children: [
          {
            path: "context/voice.md",
            name: "voice.md",
            kind: "file",
            parentPath: "context",
          },
        ],
      },
      {
        path: "posts",
        name: "posts",
        kind: "folder",
        parentPath: null,
        children: [
          {
            path: "posts/a-first.md",
            name: "a-first.md",
            kind: "file",
            parentPath: "posts",
          },
          {
            path: "posts/b-second.md",
            name: "b-second.md",
            kind: "file",
            parentPath: "posts",
          },
        ],
      },
      {
        path: "README.md",
        name: "README.md",
        kind: "file",
        parentPath: null,
      },
    ])
  })

  it("supports file and folder CRUD with safe trash deletion and root protection", async () => {
    const workspaceDir = await makeTempDir("loreloom-crud-")
    const configDir = await makeTempDir("loreloom-config-")
    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    const folder = await service.createFolder("drafts/q1")
    expect(folder).toEqual({ path: "drafts/q1" })
    await expect(service.createFolder("drafts/q1")).rejects.toMatchObject({ statusCode: 409 })

    const created = await service.createFile("drafts/q1/post.md", "# Initial\n")
    expect(created.path).toBe("drafts/q1/post.md")
    expect(created.content).toBe("# Initial\n")
    await expect(service.createFile("drafts/q1/post.md", "dup")).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.createFile("drafts/q1/not-md.txt", "no")).rejects.toMatchObject({ statusCode: 400 })

    const updated = await service.writeFile("drafts/q1/post.md", "# Updated\n")
    expect(updated.content).toBe("# Updated\n")
    expect(updated.hash).not.toBe(created.hash)

    await service.createFolder("published")
    const moved = await service.moveEntry("drafts/q1/post.md", "published/launch.md")
    expect(moved).toEqual({ from: "drafts/q1/post.md", to: "published/launch.md" })

    const readMoved = await service.readFile("published/launch.md")
    expect(readMoved.content).toBe("# Updated\n")

    // Moving a folder into its own descendant must be rejected.
    await expect(service.moveEntry("drafts", "drafts/q1/nested")).rejects.toMatchObject({ statusCode: 400 })

    // Deleting the workspace root must be rejected.
    await expect(service.deleteEntry("")).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.deleteEntry(".")).rejects.toMatchObject({ statusCode: 400 })

    const deleted = await service.deleteEntry("published/launch.md")
    expect(deleted.path).toBe("published/launch.md")
    expect(deleted.trashedPath).toMatch(/^\.loreloom\/\.trash\//)
    await expect(service.readFile("published/launch.md")).rejects.toMatchObject({ statusCode: 404 })

    const trashedContent = await fs.readFile(path.join(workspaceDir, deleted.trashedPath), "utf8")
    expect(trashedContent).toBe("# Updated\n")
  })

  it("browses local directories and flags folders containing .loreloom metadata", async () => {
    const parentDir = await makeTempDir("loreloom-browse-")
    await fs.mkdir(path.join(parentDir, "alpha-workspace", ".loreloom"), { recursive: true })
    await fs.mkdir(path.join(parentDir, "beta-notes"), { recursive: true })
    await fs.mkdir(path.join(parentDir, ".hidden-dir"), { recursive: true })
    await fs.writeFile(path.join(parentDir, "file.md"), "not a dir", "utf8")

    const service = createTrackedService()
    const result = await service.browseDirectory(parentDir)

    expect(result.currentPath).toBe(path.resolve(parentDir))
    expect(result.parentPath).toBe(path.dirname(path.resolve(parentDir)))
    expect(result.directories).toEqual([
      {
        name: "alpha-workspace",
        path: path.join(path.resolve(parentDir), "alpha-workspace"),
        isWorkspace: true,
      },
      {
        name: "beta-notes",
        path: path.join(path.resolve(parentDir), "beta-notes"),
        isWorkspace: false,
      },
    ])
  })

  it("detects external .md file changes via debounced chokidar watcher and ignores .loreloom writes", async () => {
    const workspaceDir = await makeTempDir("loreloom-watch-")
    const configDir = await makeTempDir("loreloom-config-")

    const receivedPayloads: SseWorkspaceChangedPayload[] = []
    let resolveDetected: ((payload: SseWorkspaceChangedPayload) => void) | null = null
    const detectedPromise = new Promise<SseWorkspaceChangedPayload>(resolve => {
      resolveDetected = resolve
    })

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const service = createTrackedService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
      watchDebounceMs: 60,
      watchAwaitWriteFinishMs: 40,
    })
    service.subscribe(event => {
      if (event.type !== "files:changed") {
        return
      }
      receivedPayloads.push(event.payload)
      if (event.payload.events.some(item => item.path === "external.md")) {
        resolveDetected?.(event.payload)
      }
    })

    await service.openWorkspace(workspaceDir)

    // Writes inside .loreloom/ should never trigger workspace:changed events.
    await fs.writeFile(path.join(workspaceDir, ".loreloom", "scratch.md"), "ignored", "utf8")
    // External Markdown write should trigger a debounced notification.
    await fs.writeFile(path.join(workspaceDir, "external.md"), "# Created externally\n", "utf8")

    const payload = await Promise.race([
      detectedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for external file change event")), 4000)
      ),
    ])

    expect(payload.workspacePath).toBe(path.resolve(workspaceDir))
    expect(payload.events.map(event => event.path)).toContain("external.md")
    expect(receivedPayloads.flatMap(batch => batch.events).filter(event => event.path.startsWith(".loreloom"))).toEqual(
      []
    )

    sseHub.closeAll()
  })

  it("exposes workspace CRUD and browse routes over Express with proper error status codes", async () => {
    const workspaceDir = await makeTempDir("loreloom-http-ws-")
    const configDir = await makeTempDir("loreloom-http-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = createTrackedService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
    })

    const { app } = createApp({ mode: "production", sseHub, workspaceService })
    const server = http.createServer(app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    openServers.push(async () => {
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    })

    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    const clientHeaders = { "X-Loreloom-Client": "1" }
    const jsonHeaders = { "Content-Type": "application/json", ...clientHeaders }

    const browseRes = await fetch(`${baseUrl}/api/fs/browse?path=${encodeURIComponent(path.dirname(workspaceDir))}`, {
      headers: clientHeaders,
    })
    expect(browseRes.status).toBe(200)
    const browseBody = (await browseRes.json()) as DirectoryBrowseResponse
    expect(browseBody.directories.map(entry => entry.path)).toContain(path.resolve(workspaceDir))

    const openRes = await fetch(`${baseUrl}/api/workspace/open`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: workspaceDir }),
    })
    expect(openRes.status).toBe(200)
    const opened = (await openRes.json()) as WorkspaceStateResponse
    expect(opened.workspace?.path).toBe(path.resolve(workspaceDir))

    const createFolderRes = await fetch(`${baseUrl}/api/workspace/folders`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "articles" }),
    })
    expect(createFolderRes.status).toBe(201)

    const createFileRes = await fetch(`${baseUrl}/api/workspace/files`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "articles/intro.md", content: "# Intro\n" }),
    })
    expect(createFileRes.status).toBe(201)

    const readRes = await fetch(`${baseUrl}/api/workspace/file?path=${encodeURIComponent("articles/intro.md")}`, {
      headers: clientHeaders,
    })
    expect(readRes.status).toBe(200)
    const fileBody = (await readRes.json()) as WorkspaceFileResponse
    expect(fileBody.content).toBe("# Intro\n")

    const traversalRes = await fetch(`${baseUrl}/api/workspace/file?path=${encodeURIComponent("../secret.md")}`, {
      headers: clientHeaders,
    })
    expect(traversalRes.status).toBe(400)
    expect(await traversalRes.json()).toEqual({ error: "Path escapes the active workspace." })

    const deleteRes = await fetch(`${baseUrl}/api/workspace/entry?path=${encodeURIComponent("articles/intro.md")}`, {
      method: "DELETE",
      headers: clientHeaders,
    })
    expect(deleteRes.status).toBe(200)

    // Verify PUT /api/workspace/file and POST /api/workspace/move over HTTP as well.
    await fetch(`${baseUrl}/api/workspace/files`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "articles/second.md", content: "# Second\n" }),
    })

    const updateRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "articles/second.md", content: "# Second Edited\n" }),
    })
    expect(updateRes.status).toBe(200)
    const updatedBody = (await updateRes.json()) as WorkspaceFileResponse
    expect(updatedBody.content).toBe("# Second Edited\n")

    const moveRes = await fetch(`${baseUrl}/api/workspace/move`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ from: "articles/second.md", to: "renamed.md" }),
    })
    expect(moveRes.status).toBe(200)
    expect(await moveRes.json()).toEqual({ from: "articles/second.md", to: "renamed.md" })
  })

  it("searches Markdown files literally (regex-safe), respects case sensitivity, ignores hidden dirs, and caps results", async () => {
    const workspaceDir = await makeTempDir("loreloom-search-")
    const outsideDir = await makeTempDir("loreloom-search-outside-")
    const configDir = await makeTempDir("loreloom-search-cfg-")

    await fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, ".hidden"), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, "node_modules/pkg"), { recursive: true })

    await fs.writeFile(
      path.join(workspaceDir, "posts/regex.md"),
      "# Patterns\nUse literal .*+?( here and .*+?( again.\nLoreLoom studio and loreloom editor.\n",
      "utf8"
    )
    await fs.writeFile(path.join(workspaceDir, "notes.md"), "loreloom notes\nLOREloom uppercase\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "ignore.txt"), "loreloom .*+?( in non-md file\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, ".git/ignored.md"), "loreloom .*+?(\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, ".hidden/secret.md"), "loreloom .*+?(\n", "utf8")
    await fs.writeFile(path.join(workspaceDir, "node_modules/pkg/doc.md"), "loreloom .*+?(\n", "utf8")

    const outsideSecret = path.join(outsideDir, "outside.md")
    await fs.writeFile(outsideSecret, "loreloom .*+?(\n", "utf8")
    await fs.symlink(outsideSecret, path.join(workspaceDir, "escaped.md"))

    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    // Write a .md file inside .loreloom after open to verify internal metadata is never searched.
    await fs.writeFile(path.join(workspaceDir, ".loreloom", "internal.md"), "loreloom .*+?(\n", "utf8")

    // Empty / whitespace query returns empty without error.
    const emptyRes = await service.searchWorkspace("   ")
    expect(emptyRes).toEqual({
      query: "   ",
      caseSensitive: false,
      files: [],
      totalMatches: 0,
      truncated: false,
    })

    // Regex metacharacters must match strictly literally with exact 1-based line and column offsets.
    const literalRes = await service.searchWorkspace(".*+?(")
    expect(literalRes.truncated).toBe(false)
    expect(literalRes.totalMatches).toBe(2)
    expect(literalRes.files).toEqual([
      {
        path: "posts/regex.md",
        name: "regex.md",
        matches: [
          {
            line: 2,
            column: 13,
            lineText: "Use literal .*+?( here and .*+?( again.",
            matchLength: 5,
          },
          {
            line: 2,
            column: 28,
            lineText: "Use literal .*+?( here and .*+?( again.",
            matchLength: 5,
          },
        ],
      },
    ])

    // Case-insensitive search finds all 4 occurrences across visible .md files only.
    const insensitiveRes = await service.searchWorkspace("LoreLoom")
    expect(insensitiveRes.caseSensitive).toBe(false)
    expect(insensitiveRes.totalMatches).toBe(4)
    expect(insensitiveRes.truncated).toBe(false)
    expect(insensitiveRes.files.map(file => file.path)).toEqual(["posts/regex.md", "notes.md"])

    // Case-sensitive search narrows strictly to exact casing.
    const sensitiveRes = await service.searchWorkspace("LoreLoom", { caseSensitive: true })
    expect(sensitiveRes).toMatchObject({ caseSensitive: true, totalMatches: 1 })
    expect(sensitiveRes.files).toEqual([
      {
        path: "posts/regex.md",
        name: "regex.md",
        matches: [
          {
            line: 3,
            column: 1,
            lineText: "LoreLoom studio and loreloom editor.",
            matchLength: 8,
          },
        ],
      },
    ])

    // Enforcing maxResults caps total matches and sets truncated=true when additional matches exist.
    const cappedRes = await service.searchWorkspace("loreloom", { maxResults: 3 })
    expect(cappedRes).toMatchObject({ totalMatches: 3, truncated: true })
    expect(cappedRes.files.reduce((sum, file) => sum + file.matches.length, 0)).toBe(3)

    // Exact match count equal to maxResults does not report false truncation.
    const exactCapRes = await service.searchWorkspace("loreloom", { maxResults: 4 })
    expect(exactCapRes.totalMatches).toBe(4)
    expect(exactCapRes.truncated).toBe(false)
  })

  it("exposes GET /api/workspace/search over Express with query and caseSensitive support", async () => {
    const workspaceDir = await makeTempDir("loreloom-http-search-")
    const configDir = await makeTempDir("loreloom-http-search-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = createTrackedService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
    })

    await fs.writeFile(path.join(workspaceDir, "draft.md"), "# Heading\nAlpha beta (a+b)\nALPHA gamma\n", "utf8")

    const { app } = createApp({ mode: "production", sseHub, workspaceService })
    const server = http.createServer(app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    openServers.push(async () => {
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    })

    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    const clientHeaders = { "X-Loreloom-Client": "1" }

    // Searching before opening a workspace returns 400.
    const noWsRes = await fetch(`${baseUrl}/api/workspace/search?q=alpha`, { headers: clientHeaders })
    expect(noWsRes.status).toBe(400)

    await fetch(`${baseUrl}/api/workspace/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...clientHeaders },
      body: JSON.stringify({ path: workspaceDir }),
    })

    const insensitiveRes = await fetch(`${baseUrl}/api/workspace/search?q=${encodeURIComponent("alpha")}`, {
      headers: clientHeaders,
    })
    expect(insensitiveRes.status).toBe(200)
    const insensitiveBody = (await insensitiveRes.json()) as WorkspaceSearchResponse
    expect(insensitiveBody.totalMatches).toBe(2)
    expect(insensitiveBody.caseSensitive).toBe(false)
    expect(insensitiveBody.files[0]?.path).toBe("draft.md")

    const sensitiveRes = await fetch(
      `${baseUrl}/api/workspace/search?q=${encodeURIComponent("ALPHA")}&caseSensitive=true`,
      { headers: clientHeaders }
    )
    expect(sensitiveRes.status).toBe(200)
    const sensitiveBody = (await sensitiveRes.json()) as WorkspaceSearchResponse
    expect(sensitiveBody).toMatchObject({ totalMatches: 1, caseSensitive: true })
    expect(sensitiveBody.files[0]?.matches).toEqual([
      {
        line: 3,
        column: 1,
        lineText: "ALPHA gamma",
        matchLength: 5,
      },
    ])

    const literalRes = await fetch(`${baseUrl}/api/workspace/search?q=${encodeURIComponent("(a+b)")}`, {
      headers: clientHeaders,
    })
    expect(literalRes.status).toBe(200)
    const literalBody = (await literalRes.json()) as WorkspaceSearchResponse
    expect(literalBody.totalMatches).toBe(1)
    expect(literalBody.files[0]?.matches[0]).toMatchObject({ line: 2, column: 12, matchLength: 5 })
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
    const workspaceDir = await makeTempDir("loreloom-case-rename-")
    const configDir = await makeTempDir("loreloom-case-cfg-")
    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    await service.createFile("notes.md", "# Notes\n\nCase rename content.\n")
    const moved = await service.moveEntry("notes.md", "Notes.md")
    expect(moved).toEqual({ from: "notes.md", to: "Notes.md" })

    const entries = await fs.readdir(workspaceDir)
    expect(entries).toContain("Notes.md")
    expect(entries).not.toContain("notes.md")
    const loaded = await service.readFile("Notes.md")
    expect(loaded.content).toBe("# Notes\n\nCase rename content.\n")
  })

  it("serializes concurrent writeFile calls per path so only one succeeds on identical expectedHash (NEW-6)", async () => {
    const workspaceDir = await makeTempDir("loreloom-toctou-")
    const configDir = await makeTempDir("loreloom-toctou-cfg-")
    const service = createTrackedService({ recentsPath: path.join(configDir, "recents.json") })
    await service.openWorkspace(workspaceDir)

    const initial = await service.createFile("draft.md", "# Initial\n")
    const outcomes = await Promise.allSettled([
      service.writeFile("draft.md", "# Writer A\n", { expectedHash: initial.hash }),
      service.writeFile("draft.md", "# Writer B\n", { expectedHash: initial.hash }),
    ])

    const fulfilled = outcomes.filter(item => item.status === "fulfilled")
    const rejected = outcomes.filter(item => item.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ statusCode: 409, code: "FILE_CONFLICT" })
  })

  it("enforces file size bounds (413) and tree walk depth/node limits (§6-L3)", async () => {
    const workspaceDir = await makeTempDir("loreloom-bounds-")
    const configDir = await makeTempDir("loreloom-bounds-cfg-")
    const service = createTrackedService({
      recentsPath: path.join(configDir, "recents.json"),
      maxFileBytes: 128,
      maxTreeDepth: 2,
      maxTreeNodes: 4,
    })
    await service.openWorkspace(workspaceDir)

    await fs.writeFile(path.join(workspaceDir, "huge.md"), `# Huge\n${"x".repeat(512)}\n`, "utf8")
    await fs.writeFile(path.join(workspaceDir, "small.md"), "# Small\nhello\n", "utf8")
    await fs.mkdir(path.join(workspaceDir, "d1/d2/d3"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "d1/d2/d3/too-deep.md"), "# Deep\n", "utf8")

    await expect(service.readFile("huge.md")).rejects.toMatchObject({
      statusCode: 413,
      code: "PAYLOAD_TOO_LARGE",
    })

    const search = await service.searchWorkspace("hello")
    expect(search.files.map(file => file.path)).toEqual(["small.md"])

    const tree = await service.listTree()
    const serializedTree = JSON.stringify(tree)
    expect(serializedTree).not.toContain("too-deep.md")
  })
})
