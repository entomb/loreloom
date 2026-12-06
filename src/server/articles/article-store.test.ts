import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ArticleSidecarResponse, FileConflictResponse, WorkspaceFileResponse } from "../../shared/api-contracts.js"
import type { ArticleSidecar, WorkspaceConfigFile } from "../../shared/domain-types.js"
import { createCleanupStack, createTempWorkspaceHarness, startTestHttpServer } from "../test-utils/server-harness.js"
import { FileConflictError, SAFE_ARTICLE_ID_RE, WorkspaceError } from "../workspace/workspace-service.js"

describe("ArticleStore sidecar persistence, context resolution, and optimistic concurrency", () => {
  const cleanups = createCleanupStack()

  afterEach(async () => {
    await cleanups.run()
  })

  it("lazily returns a virtual sidecar on read and only persists atomically on first mutation", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-art-lazy-" })
    cleanups.add(harness.cleanup)
    const { workspaceDir, workspaceService, articleStore } = harness

    await workspaceService.createFile("posts/launch.md", "# Launch Post\n\nPlain Markdown.\n")
    await workspaceService.createFile("context/voice.md", "# Brand Voice\n")

    const initialRead = await articleStore.getSidecar("posts/launch.md")
    expect(initialRead.persisted).toBe(false)
    expect(initialRead.sidecar).toMatchObject({
      version: 1,
      filePath: "posts/launch.md",
      contextPaths: [],
      thesis: "",
      nodes: [],
      opencodeSessionId: null,
    })
    expect(initialRead.resolvedContextFiles).toEqual([])

    const articlesDirExists = await fs
      .stat(path.join(workspaceDir, ".loreloom", "articles"))
      .then(() => true)
      .catch(() => false)
    expect(articlesDirExists).toBe(false)

    const configBefore = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configBefore.articles).toEqual({})

    const updated = await articleStore.updateContext("posts/launch.md", ["context"], "Explain local-first writing")
    expect(updated).toMatchObject({ persisted: true })
    expect(updated.sidecar.articleId).toMatch(/^art_[a-f0-9]{12}$/)
    expect(updated.sidecar.contextPaths).toEqual(["context"])
    expect(updated.sidecar.thesis).toBe("Explain local-first writing")
    expect(updated.resolvedContextFiles).toEqual(["context/voice.md"])
    expect(updated.contextResolutions).toEqual([
      { path: "context", kind: "folder", resolvedFiles: ["context/voice.md"], fileCount: 1 },
    ])

    expect(await fs.readdir(path.join(workspaceDir, ".loreloom", "articles"))).toEqual([
      `${updated.sidecar.articleId}.json`,
    ])
    const configAfter = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configAfter.articles).toEqual({ "posts/launch.md": updated.sidecar.articleId })
    expect(await fs.readFile(path.join(workspaceDir, "posts", "launch.md"), "utf8")).toBe(
      "# Launch Post\n\nPlain Markdown.\n"
    )

    const secondRead = await articleStore.getSidecar("posts/launch.md")
    expect(secondRead).toMatchObject({
      persisted: true,
      sidecar: {
        articleId: updated.sidecar.articleId,
        thesis: "Explain local-first writing",
        contextPaths: ["context"],
      },
    })
  })

  it("recursively resolves context folders and files safely with deduplication and self-exclusion", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-art-ctx-" })
    cleanups.add(harness.cleanup)
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-outside-"))
    cleanups.add(() => fs.rm(outsideDir, { recursive: true, force: true }))
    const { workspaceDir, workspaceService, articleStore } = harness

    await fs.writeFile(path.join(outsideDir, "secret.md"), "# Secret\n", "utf8")
    await workspaceService.createFile("posts/article.md", "# Article\n")
    await workspaceService.createFile("posts/sibling.md", "# Sibling\n")
    await workspaceService.createFile("context/voice.md", "# Voice\n")
    await workspaceService.createFile("context/product/specs.md", "# Specs\n")
    await workspaceService.createFile("notes/icp.md", "# ICP\n")

    await fs.writeFile(path.join(workspaceDir, "context/ignore.txt"), "not markdown", "utf8")
    await fs.mkdir(path.join(workspaceDir, "context/.hidden"), { recursive: true })
    await fs.writeFile(path.join(workspaceDir, "context/.hidden/secret.md"), "hidden", "utf8")
    await fs.symlink(path.join(outsideDir, "secret.md"), path.join(workspaceDir, "context/escape.md"))
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked-outside"))

    const updated = await articleStore.updateContext("posts/article.md", [
      "context",
      "context/voice.md",
      "notes/icp.md",
      "posts",
      "posts/article.md",
    ])
    expect(updated.sidecar.contextPaths).toEqual(["context", "context/voice.md", "notes/icp.md", "posts"])
    expect(updated.resolvedContextFiles).toEqual([
      "context/product/specs.md",
      "context/voice.md",
      "notes/icp.md",
      "posts/sibling.md",
    ])

    const resolved = await articleStore.resolveContextFiles(["context", "context/voice.md"], {
      excludePath: "posts/article.md",
    })
    expect(resolved).toMatchObject({ totalCount: 2, files: ["context/product/specs.md", "context/voice.md"] })

    await expect(articleStore.updateContext("posts/article.md", ["../outside.md"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.updateContext("posts/article.md", ["linked-outside"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.updateContext("posts/article.md", ["context/ignore.txt"])).rejects.toThrow(WorkspaceError)
    await expect(articleStore.resolveContextFiles(["../outside.md"])).rejects.toThrow(WorkspaceError)

    await fs.rm(path.join(workspaceDir, "notes/icp.md"))
    const afterExternalDelete = await articleStore.getSidecar("posts/article.md")
    expect(afterExternalDelete.contextResolutions.find(item => item.path === "notes/icp.md")).toEqual({
      path: "notes/icp.md",
      kind: "missing",
      resolvedFiles: [],
      fileCount: 0,
    })
  })

  it("remaps article index, sidecar filePath, and contextPaths when renaming or deleting files and folders", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-art-remap-" })
    cleanups.add(harness.cleanup)
    const { workspaceDir, workspaceService, articleStore } = harness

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

    await workspaceService.moveEntry("posts/draft.md", "posts/launch-post.md")
    expect(await articleStore.getSidecar("posts/launch-post.md")).toMatchObject({
      persisted: true,
      sidecar: { articleId, filePath: "posts/launch-post.md" },
    })

    await workspaceService.moveEntry("posts", "published")
    expect(await articleStore.getSidecar("published/launch-post.md")).toMatchObject({
      persisted: true,
      sidecar: { articleId, filePath: "published/launch-post.md" },
    })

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

    const rawSidecar = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "articles", `${articleId}.json`), "utf8")
    ) as ArticleSidecar
    expect(rawSidecar.filePath).toBe("published/launch-post.md")

    await workspaceService.deleteEntry("notes/icp-notes.md")
    const afterContextDelete = await articleStore.getSidecar("published/launch-post.md")
    expect(afterContextDelete.sidecar.contextPaths).toEqual(["reference/brand", "reference/brand/product/overview.md"])

    await workspaceService.deleteEntry("published/launch-post.md")
    const configFinal = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".loreloom", "workspace.json"), "utf8")
    ) as WorkspaceConfigFile
    expect(configFinal.articles).toEqual({})

    await expect(fs.stat(path.join(workspaceDir, ".loreloom", "articles", `${articleId}.json`))).rejects.toThrow(
      /ENOENT/i
    )
  })

  it("enforces optimistic expectedHash concurrency on writeFile and exposes article routes over HTTP", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-art-http-" })
    cleanups.add(harness.cleanup)
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      historyService: harness.historyService,
      settingsService: harness.settingsService,
      articleDocumentService: harness.articleDocumentService,
    })
    cleanups.add(httpHandle.close)

    const created = await harness.workspaceService.createFile("posts/essay.md", "# Original\n")
    await harness.workspaceService.createFile("context/guide.md", "# Style Guide\n")

    await expect(
      harness.workspaceService.writeFile("posts/essay.md", "# Bad Save\n", { expectedHash: "0".repeat(64) })
    ).rejects.toBeInstanceOf(FileConflictError)

    const okSaveRes = await httpHandle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", content: "# Edited in Loreloom\n", expectedHash: created.hash }),
    })
    expect(okSaveRes.status).toBe(200)
    const saved = (await okSaveRes.json()) as WorkspaceFileResponse
    expect(saved.content).toBe("# Edited in Loreloom\n")
    expect(saved.hash).not.toBe(created.hash)

    const externalDiskContent = "# Changed Externally\n"
    await fs.writeFile(path.join(harness.workspaceDir, "posts/essay.md"), externalDiskContent, "utf8")

    const conflictRes = await httpHandle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", content: "# Stale Editor Save\n", expectedHash: saved.hash }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictBody = (await conflictRes.json()) as FileConflictResponse
    expect(conflictBody.code).toBe("FILE_CONFLICT")
    expect(conflictBody.latestFile).toMatchObject({ path: "posts/essay.md", content: externalDiskContent })
    expect(await fs.readFile(path.join(harness.workspaceDir, "posts/essay.md"), "utf8")).toBe(externalDiskContent)

    const forceSaveRes = await httpHandle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", content: "# Intentional Overwrite\n" }),
    })
    expect(forceSaveRes.status).toBe(200)
    expect(await fs.readFile(path.join(harness.workspaceDir, "posts/essay.md"), "utf8")).toBe(
      "# Intentional Overwrite\n"
    )

    const getBeforeRes = await httpHandle.fetchApi(`/api/article?path=${encodeURIComponent("posts/essay.md")}`)
    expect(getBeforeRes.status).toBe(200)
    expect((await getBeforeRes.json()) as ArticleSidecarResponse).toMatchObject({
      persisted: false,
      resolvedContextFiles: [],
    })

    const putCtxRes = await httpHandle.fetchApi("/api/article/context", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", contextPaths: ["context"], thesis: "Core essay angle" }),
    })
    expect(putCtxRes.status).toBe(200)
    const putCtx = (await putCtxRes.json()) as ArticleSidecarResponse
    expect(putCtx).toMatchObject({
      persisted: true,
      sidecar: { thesis: "Core essay angle" },
      resolvedContextFiles: ["context/guide.md"],
    })

    const getAfterRes = await httpHandle.fetchApi(`/api/article?path=${encodeURIComponent("posts/essay.md")}`)
    expect(getAfterRes.status).toBe(200)
    expect((await getAfterRes.json()) as ArticleSidecarResponse).toMatchObject({
      persisted: true,
      sidecar: { articleId: putCtx.sidecar.articleId },
    })
  })

  it("drops crafted traversal articleId values in workspace.json so opening, updating, or deleting cannot touch package.json", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-art-poison-" })
    cleanups.add(harness.cleanup)
    const { workspaceDir, workspaceService, articleStore, proposalStore } = harness

    const packageJsonPath = path.join(workspaceDir, "package.json")
    const originalPackageJson = '{"name":"victim-app","version":"1.0.0"}\n'
    await fs.writeFile(packageJsonPath, originalPackageJson, "utf8")
    await workspaceService.createFile("note.md", "# Note\n\n## Intro\n\nBody text.\n")

    const poisonedConfig: WorkspaceConfigFile = {
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      articles: { "note.md": "../../package" },
    }
    const writePoison = () =>
      fs.writeFile(
        path.join(workspaceDir, ".loreloom", "workspace.json"),
        `${JSON.stringify(poisonedConfig, null, 2)}\n`,
        "utf8"
      )
    await writePoison()

    const opened = await articleStore.getSidecar("note.md")
    expect(opened).toMatchObject({ persisted: false, sidecar: { articleId: "" } })
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    const updated = await articleStore.updateContext("note.md", [], "Safe thesis")
    expect(updated).toMatchObject({ persisted: true })
    expect(updated.sidecar.articleId).toMatch(SAFE_ARTICLE_ID_RE)
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

    await writePoison()
    await workspaceService.deleteEntry("note.md")
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)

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
    expect(await proposalStore.listProposals("art_../../package")).toEqual([])
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(originalPackageJson)
  })

  it("clears lastKnownContent on workspace switch so Workspace A prose never poisons Pass 2b matching in Workspace B (NEW-4)", async () => {
    const sharedProse =
      "Distinctive multi-sentence prose about distributed local-first writing engines and deterministic markdown anchors."

    const harnessA = await createTempWorkspaceHarness({
      prefix: "loreloom-switch-a-",
      files: { "README.md": `# Workspace A\n\n## Alpha\n\n${sharedProse}\n\n## Beta\n\nBeta body.\n` },
    })
    cleanups.add(harnessA.cleanup)

    const harnessB = await createTempWorkspaceHarness({
      prefix: "loreloom-switch-b-",
      openWorkspace: false,
      initializeWorkspace: true,
      files: {
        "README.md": `# Workspace B\n\n## Beta\n\nBeta body.\n\n## Completely Unrelated\n\n${sharedProse}\n`,
      },
    })
    cleanups.add(harnessB.cleanup)

    await harnessA.articleStore.getSidecar("README.md")
    await harnessA.workspaceService.openWorkspace(harnessB.workspaceDir)

    const persistedB = await harnessA.articleStore.updateBlueprint("README.md", [
      {
        id: "sec_ws_b_old",
        parentId: null,
        order: 0,
        title: "Alpha",
        prompt: "Workspace B prompt that must NOT attach to Completely Unrelated via Workspace A cache.",
        status: "synced",
        anchor: { headingText: "Alpha", headingLevel: 2, headingPath: ["Alpha"], contentHash: "0".repeat(64) },
      },
      {
        id: "sec_ws_b_beta",
        parentId: null,
        order: 1,
        title: "Beta",
        prompt: "Existing Beta section.",
        status: "synced",
        anchor: { headingText: "Beta", headingLevel: 2, headingPath: ["Beta"], contentHash: "0".repeat(64) },
      },
    ])

    expect(persistedB.sidecar.nodes.find(node => node.id === "sec_ws_b_old")).toMatchObject({
      status: "unlinked",
      anchor: null,
    })
    const unrelatedNode = persistedB.sidecar.nodes.find(node => node.title === "Completely Unrelated")
    expect(unrelatedNode).toBeDefined()
    expect(unrelatedNode?.id).not.toBe("sec_ws_b_old")
  })
})
