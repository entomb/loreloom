import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ArticleSidecarResponse, FileConflictResponse, WorkspaceFileResponse } from "../shared/api-contracts.js"
import type { ArticleSidecar, WorkspaceConfigFile } from "../shared/domain-types.js"
import { ArticleStore } from "./article-store.js"
import { createApp } from "./index.js"
import { ProposalStore } from "./proposal-store.js"
import { SseHub } from "./sse-hub.js"
import { FileConflictError, SAFE_ARTICLE_ID_RE, WorkspaceError, WorkspaceService } from "./workspace-service.js"

describe("ArticleStore sidecar persistence, context resolution, and optimistic concurrency", () => {
  const tempDirs: string[] = []
  const openServices: WorkspaceService[] = []
  const openStores: ArticleStore[] = []
  const openServers: Array<() => Promise<void>> = []

  async function makeTempDir(prefix = "loreloom-article-"): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  async function setupWorkspace(): Promise<{
    workspaceDir: string
    workspaceService: WorkspaceService
    articleStore: ArticleStore
    sseHub: SseHub
  }> {
    const workspaceDir = await makeTempDir("loreloom-art-ws-")
    const configDir = await makeTempDir("loreloom-art-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
    })
    openServices.push(workspaceService)

    const articleStore = new ArticleStore({ workspaceService, sseHub })
    openStores.push(articleStore)

    await workspaceService.openWorkspace(workspaceDir)
    return { workspaceDir, workspaceService, articleStore, sseHub }
  }

  afterEach(async () => {
    while (openServers.length > 0) {
      const closeServer = openServers.pop()
      if (closeServer) {
        await closeServer()
      }
    }
    while (openStores.length > 0) {
      const store = openStores.pop()
      store?.dispose()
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

  it("lazily returns a virtual sidecar on read and only persists atomically on first mutation", async () => {
    const { workspaceDir, workspaceService, articleStore, sseHub } = await setupWorkspace()
    await workspaceService.createFile("posts/launch.md", "# Launch Post\n\nPlain Markdown.\n")
    await workspaceService.createFile("context/voice.md", "# Brand Voice\n")

    const initialRead = await articleStore.getSidecar("posts/launch.md")
    expect(initialRead.persisted).toBe(false)
    expect(initialRead.sidecar.version).toBe(1)
    expect(initialRead.sidecar.filePath).toBe("posts/launch.md")
    expect(initialRead.sidecar.contextPaths).toEqual([])
    expect(initialRead.sidecar.thesis).toBe("")
    expect(initialRead.sidecar.nodes).toEqual([])
    expect(initialRead.sidecar.opencodeSessionId).toBeNull()
    expect(initialRead.resolvedContextFiles).toEqual([])

    // Reading must NOT create .loreloom/articles/ or index the article in workspace.json.
    const articlesDirExists = await fs
      .stat(path.join(workspaceDir, ".loreloom", "articles"))
      .then(() => true)
      .catch(() => false)
    expect(articlesDirExists).toBe(false)

    const configBefore = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configBefore.articles).toEqual({})

    // First mutation lazily writes the sidecar atomically and indexes it.
    const updated = await articleStore.updateContext("posts/launch.md", ["context"], "Explain local-first writing")
    expect(updated).toMatchObject({ persisted: true })
    expect(updated.sidecar.articleId).toMatch(/^art_[a-f0-9]{12}$/)
    expect(updated.sidecar.filePath).toBe("posts/launch.md")
    expect(updated.sidecar.contextPaths).toEqual(["context"])
    expect(updated.sidecar.thesis).toBe("Explain local-first writing")
    expect(updated.resolvedContextFiles).toEqual(["context/voice.md"])
    expect(updated.contextResolutions).toEqual([
      {
        path: "context",
        kind: "folder",
        resolvedFiles: ["context/voice.md"],
        fileCount: 1,
      },
    ])

    // No temp files left behind in .loreloom/articles/.
    const sidecarEntries = await fs.readdir(path.join(workspaceDir, ".loreloom", "articles"))
    expect(sidecarEntries).toEqual([`${updated.sidecar.articleId}.json`])

    const configAfter = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configAfter.articles).toEqual({
      "posts/launch.md": updated.sidecar.articleId,
    })

    // User's Markdown file remains completely clean and untouched.
    const rawMd = await fs.readFile(path.join(workspaceDir, "posts", "launch.md"), "utf8")
    expect(rawMd).toBe("# Launch Post\n\nPlain Markdown.\n")

    // Subsequent read returns the persisted sidecar with stable articleId.
    const secondRead = await articleStore.getSidecar("posts/launch.md")
    expect(secondRead).toMatchObject({ persisted: true })
    expect(secondRead.sidecar.articleId).toBe(updated.sidecar.articleId)
    expect(secondRead.sidecar.thesis).toBe("Explain local-first writing")
    expect(secondRead.sidecar.contextPaths).toEqual(["context"])

    sseHub.closeAll()
  })

  it("recursively resolves context folders and files safely with deduplication and self-exclusion", async () => {
    const { workspaceDir, workspaceService, articleStore, sseHub } = await setupWorkspace()
    const outsideDir = await makeTempDir("loreloom-outside-")
    await fs.writeFile(path.join(outsideDir, "secret.md"), "# Secret\n", "utf8")

    await workspaceService.createFile("posts/article.md", "# Article\n")
    await workspaceService.createFile("posts/sibling.md", "# Sibling\n")
    await workspaceService.createFile("context/voice.md", "# Voice\n")
    await workspaceService.createFile("context/product/specs.md", "# Specs\n")
    await workspaceService.createFile("notes/icp.md", "# ICP\n")

    // Add non-Markdown, hidden, and external symlink files to verify filtering and security.
    await fs.writeFile(path.join(workspaceDir, "context/ignore.txt"), "not markdown", "utf8")
    await fs.mkdir(path.join(workspaceDir, "context/.hidden"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "context/.hidden/secret.md"), "hidden", "utf8")
    await fs.symlink(path.join(outsideDir, "secret.md"), path.join(workspaceDir, "context/escape.md"))
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked-outside"))

    // Attach overlapping folder + file + folder containing active article + self path.
    const updated = await articleStore.updateContext("posts/article.md", [
      "context",
      "context/voice.md",
      "notes/icp.md",
      "posts",
      "posts/article.md",
    ])

    // Self-reference "posts/article.md" is excluded both from contextPaths and from "posts" resolution.
    expect(updated.sidecar.contextPaths).toEqual(["context", "context/voice.md", "notes/icp.md", "posts"])
    expect(updated.resolvedContextFiles).toEqual([
      "context/product/specs.md",
      "context/voice.md",
      "notes/icp.md",
      "posts/sibling.md",
    ])

    // Direct helper verifies totalCount matches deduplicated files.
    const resolved = await articleStore.resolveContextFiles(["context", "context/voice.md"], {
      excludePath: "posts/article.md",
    })
    expect(resolved.totalCount).toBe(2)
    expect(resolved.files).toEqual(["context/product/specs.md", "context/voice.md"])

    // Unsafe paths must be rejected strictly.
    await expect(articleStore.updateContext("posts/article.md", ["../outside.md"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.updateContext("posts/article.md", ["linked-outside"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.updateContext("posts/article.md", ["context/ignore.txt"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.resolveContextFiles(["../outside.md"])).rejects.toThrow(WorkspaceError)

    // External deletion of an attached file is reported cleanly as missing without breaking GET.
    await fs.rm(path.join(workspaceDir, "notes/icp.md"))
    const afterExternalDelete = await articleStore.getSidecar("posts/article.md")
    const missingResolution = afterExternalDelete.contextResolutions.find(item => item.path === "notes/icp.md")
    expect(missingResolution).toEqual({
      path: "notes/icp.md",
      kind: "missing",
      resolvedFiles: [],
      fileCount: 0,
    })

    sseHub.closeAll()
  })

  it("remaps article index, sidecar filePath, and contextPaths when renaming or deleting files and folders", async () => {
    const { workspaceDir, workspaceService, articleStore, sseHub } = await setupWorkspace()

    await workspaceService.createFile("posts/draft.md", "# Draft\n")
    await workspaceService.createFile("context/voice.md", "# Voice\n")
    await workspaceService.createFile("context/product/overview.md", "# Overview\n")
    await workspaceService.createFile("notes/research.md", "# Research\n")

    const initial = await articleStore.updateContext("posts/draft.md", [
      "context",
      "context/product/overview.md",
      "notes/research.md",
    ])
    const articleId = initial.sidecar.articleId

    // 1. Rename the article file itself.
    await workspaceService.moveEntry("posts/draft.md", "posts/launch-post.md")
    const afterArticleRename = await articleStore.getSidecar("posts/launch-post.md")
    expect(afterArticleRename).toMatchObject({ persisted: true })
    expect(afterArticleRename.sidecar.articleId).toBe(articleId)
    expect(afterArticleRename.sidecar.filePath).toBe("posts/launch-post.md")

    // 2. Rename the article's parent folder.
    await workspaceService.moveEntry("posts", "published")
    const afterFolderRename = await articleStore.getSidecar("published/launch-post.md")
    expect(afterFolderRename).toMatchObject({ persisted: true })
    expect(afterFolderRename.sidecar.articleId).toBe(articleId)
    expect(afterFolderRename.sidecar.filePath).toBe("published/launch-post.md")

    // 3. Rename an attached context folder AND an attached individual context file.
    await workspaceService.moveEntry("context", "reference/brand")
    await workspaceService.moveEntry("notes/research.md", "notes/icp-notes.md")

    const afterContextMoves = await articleStore.getSidecar("published/launch-post.md")
    expect(afterContextMoves.sidecar.contextPaths).toEqual([
      "reference/brand",
      "reference/brand/product/overview.md",
      "notes/icp-notes.md",
    ])
    expect(afterContextMoves.resolvedContextFiles).toEqual([
      "notes/icp-notes.md",
      "reference/brand/product/overview.md",
      "reference/brand/voice.md",
    ])

    // Verify persisted sidecar JSON on disk reflects updated filePath & contextPaths.
    const rawSidecar = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "articles", `${articleId}.json`), "utf8")
    ) as ArticleSidecar
    expect(rawSidecar.filePath).toBe("published/launch-post.md")
    expect(rawSidecar.contextPaths).toEqual([
      "reference/brand",
      "reference/brand/product/overview.md",
      "notes/icp-notes.md",
    ])

    // 4. Deleting a context file prunes it from referencing sidecars.
    await workspaceService.deleteEntry("notes/icp-notes.md")
    const afterContextDelete = await articleStore.getSidecar("published/launch-post.md")
    expect(afterContextDelete.sidecar.contextPaths).toEqual(["reference/brand", "reference/brand/product/overview.md"])

    // 5. Deleting the article removes its workspace.json index entry and orphaned sidecar JSON.
    await workspaceService.deleteEntry("published/launch-post.md")
    const configFinal = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configFinal.articles).toEqual({})

    const sidecarStillExists = await fs
      .stat(path.join(workspaceDir, ".loreloom", "articles", `${articleId}.json`))
      .then(() => true)
      .catch(() => false)
    expect(sidecarStillExists).toBe(false)

    sseHub.closeAll()
  })

  it("enforces optimistic expectedHash concurrency on writeFile and exposes article routes over HTTP", async () => {
    const workspaceDir = await makeTempDir("loreloom-http-art-")
    const configDir = await makeTempDir("loreloom-http-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
    })
    openServices.push(workspaceService)
    const articleStore = new ArticleStore({ workspaceService, sseHub })
    openStores.push(articleStore)

    const { app } = createApp({ mode: "production", sseHub, workspaceService, articleStore })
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

    await workspaceService.openWorkspace(workspaceDir)
    const created = await workspaceService.createFile("posts/essay.md", "# Original\n")
    await workspaceService.createFile("context/guide.md", "# Style Guide\n")

    // Direct service check for optimistic concurrency.
    await expect(
      workspaceService.writeFile("posts/essay.md", "# Bad Save\n", { expectedHash: "0".repeat(64) })
    ).rejects.toBeInstanceOf(FileConflictError)

    const clientHeaders = { "X-Loreloom-Client": "1" }
    const jsonHeaders = { "Content-Type": "application/json", ...clientHeaders }

    // Matching expectedHash over HTTP succeeds.
    const okSaveRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        content: "# Edited in Loreloom\n",
        expectedHash: created.hash,
      }),
    })
    expect(okSaveRes.status).toBe(200)
    const saved = (await okSaveRes.json()) as WorkspaceFileResponse
    expect(saved.content).toBe("# Edited in Loreloom\n")
    expect(saved.hash).not.toBe(created.hash)

    // External edit on disk invalidates the previous hash -> 409 Conflict with latestFile.
    const externalDiskContent = "# Changed Externally\n"
    await fs.writeFile(path.join(workspaceDir, "posts/essay.md"), externalDiskContent, "utf8")

    const conflictRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        content: "# Stale Editor Save\n",
        expectedHash: saved.hash,
      }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictBody = (await conflictRes.json()) as FileConflictResponse
    expect(conflictBody.code).toBe("FILE_CONFLICT")
    expect(conflictBody.latestFile.path).toBe("posts/essay.md")
    expect(conflictBody.latestFile.content).toBe(externalDiskContent)
    expect(conflictBody.latestFile.hash).not.toBe(saved.hash)

    // Disk file was NOT clobbered by the stale save.
    expect(await fs.readFile(path.join(workspaceDir, "posts/essay.md"), "utf8")).toBe(externalDiskContent)

    // Explicit overwrite (omitting expectedHash) succeeds.
    const forceSaveRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        content: "# Intentional Overwrite\n",
      }),
    })
    expect(forceSaveRes.status).toBe(200)
    expect(await fs.readFile(path.join(workspaceDir, "posts/essay.md"), "utf8")).toBe("# Intentional Overwrite\n")

    // GET /api/article (lazy virtual read) & PUT /api/article/context (lazy persist).
    const getBeforeRes = await fetch(`${baseUrl}/api/article?path=${encodeURIComponent("posts/essay.md")}`, {
      headers: clientHeaders,
    })
    expect(getBeforeRes.status).toBe(200)
    const getBefore = (await getBeforeRes.json()) as ArticleSidecarResponse
    expect(getBefore.persisted).toBe(false)
    expect(getBefore.resolvedContextFiles).toEqual([])

    const putCtxRes = await fetch(`${baseUrl}/api/article/context`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        contextPaths: ["context"],
        thesis: "Core essay angle",
      }),
    })
    expect(putCtxRes.status).toBe(200)
    const putCtx = (await putCtxRes.json()) as ArticleSidecarResponse
    expect(putCtx).toMatchObject({ persisted: true })
    expect(putCtx.sidecar.thesis).toBe("Core essay angle")
    expect(putCtx.resolvedContextFiles).toEqual(["context/guide.md"])

    const getAfterRes = await fetch(`${baseUrl}/api/article?path=${encodeURIComponent("posts/essay.md")}`, {
      headers: clientHeaders,
    })
    expect(getAfterRes.status).toBe(200)
    const getAfter = (await getAfterRes.json()) as ArticleSidecarResponse
    expect(getAfter).toMatchObject({ persisted: true })
    expect(getAfter.sidecar.articleId).toBe(putCtx.sidecar.articleId)
  })

  it("drops crafted traversal articleId values in workspace.json so opening, updating, or deleting cannot touch package.json", async () => {
    const { workspaceDir, workspaceService, articleStore, sseHub } = await setupWorkspace()
    const packageJsonPath = path.join(workspaceDir, "package.json")
    const originalPackageJson = '{"name":"victim-app","version":"1.0.0"}\n'
    await fs.writeFile(packageJsonPath, originalPackageJson, "utf8")
    await workspaceService.createFile("note.md", "# Note\n\n## Intro\n\nBody text.\n")

    // Pre-seed `.loreloom/workspace.json` with a traversal articleId targeting `package.json`.
    const poisonedConfig: WorkspaceConfigFile = {
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      articles: {
        "note.md": "../../package",
      },
    }
    await fs.writeFile(
      path.join(workspaceDir, ".loreloom", "workspace.json"),
      `${JSON.stringify(poisonedConfig, null, 2)}\n`,
      "utf8"
    )

    // 1. Opening `note.md` must ignore the crafted ID and never read or parse `package.json`.
    const opened = await articleStore.getSidecar("note.md")
    expect(opened.persisted).toBe(false)
    expect(opened.sidecar.articleId).toBe("")
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    // 2. Updating `note.md` must allocate a fresh valid `art_<12hex>` ID inside `.loreloom/articles/` and leave `package.json` untouched.
    const updated = await articleStore.updateContext("note.md", [], "Safe thesis")
    expect(updated).toMatchObject({ persisted: true })
    expect(updated.sidecar.articleId).toMatch(SAFE_ARTICLE_ID_RE)
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    // 3. Re-poison workspace.json before deleting `note.md`: deletion must NOT delete `package.json`.
    await fs.writeFile(
      path.join(workspaceDir, ".loreloom", "workspace.json"),
      `${JSON.stringify(poisonedConfig, null, 2)}\n`,
      "utf8"
    )
    await workspaceService.deleteEntry("note.md")
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    // 4. ProposalStore must also reject crafted traversal articleIds directly.
    const proposalStore = new ProposalStore({ workspaceService, sseHub })
    await expect(
      proposalStore.createProposal({
        articleId: "../../package",
        filePath: "note.md",
        kind: "selection",
        nodeId: null,
        originalText: "Body",
        proposedText: "Edited",
        rationale: "Attempt escape",
      })
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    const listedBad = await proposalStore.listProposals("art_../../package")
    expect(listedBad).toEqual([])
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    sseHub.closeAll()
  })

  it("clears lastKnownContent on workspace switch so Workspace A prose never poisons Pass 2b matching in Workspace B (NEW-4)", async () => {
    const workspaceA = await makeTempDir("loreloom-switch-a-")
    const workspaceB = await makeTempDir("loreloom-switch-b-")
    const configDir = await makeTempDir("loreloom-switch-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
    })
    openServices.push(workspaceService)
    const articleStore = new ArticleStore({ workspaceService, sseHub })
    openStores.push(articleStore)

    const sharedProse =
      "Distinctive multi-sentence prose about distributed local-first writing engines and deterministic markdown anchors."

    // 1. Open Workspace A and read README.md so `lastKnownContent` caches `README.md` -> `## Alpha`.
    await fs.writeFile(
      path.join(workspaceA, "README.md"),
      `# Workspace A\n\n## Alpha\n\n${sharedProse}\n\n## Beta\n\nBeta body.\n`,
      "utf8"
    )
    await workspaceService.openWorkspace(workspaceA)
    await articleStore.getSidecar("README.md")

    // 2. Open Workspace B with an identical `README.md` path where `## Completely Unrelated` is at order 1
    //    (so Pass 3 positional fallback cannot match `sec_ws_b_old` at order 0; only a leaked Pass 2b cache could).
    await fs.writeFile(
      path.join(workspaceB, "README.md"),
      `# Workspace B\n\n## Beta\n\nBeta body.\n\n## Completely Unrelated\n\n${sharedProse}\n`,
      "utf8"
    )
    await workspaceService.openWorkspace(workspaceB)

    const persistedB = await articleStore.updateBlueprint("README.md", [
      {
        id: "sec_ws_b_old",
        parentId: null,
        order: 0,
        title: "Alpha",
        prompt: "Workspace B prompt that must NOT attach to Completely Unrelated via Workspace A cache.",
        status: "synced",
        anchor: {
          headingText: "Alpha",
          headingLevel: 2,
          headingPath: ["Alpha"],
          contentHash: "0".repeat(64),
        },
      },
      {
        id: "sec_ws_b_beta",
        parentId: null,
        order: 1,
        title: "Beta",
        prompt: "Existing Beta section.",
        status: "synced",
        anchor: {
          headingText: "Beta",
          headingLevel: 2,
          headingPath: ["Beta"],
          contentHash: "0".repeat(64),
        },
      },
    ])

    // If Workspace A's `lastKnownContent` had leaked, Pass 2b would have linked `sec_ws_b_old` to `## Completely Unrelated`!
    const oldNode = persistedB.sidecar.nodes.find(node => node.id === "sec_ws_b_old")
    expect(oldNode?.status).toBe("unlinked")
    expect(oldNode?.anchor).toBeNull()
    const unrelatedNode = persistedB.sidecar.nodes.find(node => node.title === "Completely Unrelated")
    expect(unrelatedNode).toBeDefined()
    expect(unrelatedNode?.id).not.toBe("sec_ws_b_old")

    sseHub.closeAll()
  })
})
