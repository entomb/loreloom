import { createElement } from "react"
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type {
  ArticleSidecarResponse,
  ReorderDraftResponse,
  UpdateArticleBlueprintRequest,
  WorkspaceFileResponse,
  WorkspaceStateResponse,
} from "@shared/api-contracts"
import type { BlueprintNode, EditProposal } from "@shared/domain-types"
import { BlueprintTree } from "@/components/blueprint-tree"
import type { BlueprintTreeProps } from "@/components/blueprint-tree"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace-pane"
import { useArticle } from "@/hooks/use-article"
import { useWorkspace } from "@/hooks/use-workspace"
import { ApiRequestError, FileConflictApiError, LoreloomApiClient, isApiErrorCode } from "@/lib/api"
import type { WriteFileApiOptions } from "@/lib/api"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { SseEventBus } from "@/lib/sse-event-bus"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

const noop = () => {}
const noopAsync = async () => {}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = noop
  let reject: (reason?: unknown) => void = noop
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFile(path: string, content: string, hash: string): WorkspaceFileResponse {
  return {
    path,
    content,
    mtimeMs: 1_700_000_000_000,
    hash,
  }
}

function makeWorkspaceState(workspacePath: string, filePaths: string[]): WorkspaceStateResponse {
  const name = workspacePath.split("/").filter(Boolean).pop() ?? "workspace"
  return {
    workspace: {
      path: workspacePath,
      name,
      openedAt: "2026-01-01T00:00:00.000Z",
    },
    tree: filePaths.map(filePath => ({
      path: filePath,
      name: filePath.split("/").pop() ?? filePath,
      kind: "file" as const,
      parentPath: filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : null,
    })),
    recents: [],
  }
}

function makeArticle(
  filePath: string,
  overrides: {
    articleId?: string
    thesis?: string
    revision?: string
    nodes?: BlueprintNode[]
    orderMatchesDraft?: boolean
  } = {}
): ArticleSidecarResponse {
  const nodes: BlueprintNode[] = overrides.nodes ?? [
    {
      id: "sec_intro",
      parentId: null,
      order: 0,
      title: "Introduction",
      prompt: "Set up the core argument",
      status: "synced",
      anchor: {
        headingText: "Introduction",
        headingLevel: 2,
        headingPath: ["Introduction"],
        contentHash: "hash-intro",
      },
    },
  ]

  return {
    sidecar: {
      version: 1,
      articleId: overrides.articleId ?? `art_${filePath.replace(/[^a-z0-9]/gi, "_")}`,
      filePath,
      thesis: overrides.thesis ?? "Default thesis",
      contextPaths: [],
      opencodeSessionId: null,
      nodes,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    revision: overrides.revision ?? "rev_1",
    persisted: true,
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: "Article",
    sections: [],
    sectionGutter: nodes.map((node, index) => ({
      nodeId: node.id,
      parentId: node.parentId,
      order: node.order,
      depth: 0,
      title: node.title,
      status: node.status,
      headingLevel: 2,
      headingPath: [node.title],
      startLine: index + 2,
      endLine: index + 4,
      sectionIndex: index,
    })),
    orderMatchesDraft: overrides.orderMatchesDraft ?? true,
  }
}

function makePendingProposal(filePath: string): EditProposal {
  return {
    id: "prop_1",
    articleId: "art_1",
    filePath,
    kind: "section",
    nodeId: "sec_intro",
    originalText: "## Introduction\n\nOld text.\n",
    proposedText: "## Introduction\n\nSharper text.\n",
    rationale: "Tighten opening",
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
  }
}

function createMemoryLocalStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

function installMemoryLocalStorage(): void {
  Object.defineProperty(window, "localStorage", {
    value: createMemoryLocalStorage(),
    configurable: true,
    writable: true,
  })
}

describe("ArticleDocumentSession headless invariants", () => {
  it("protects against external conflict bypass on Save Checkpoint, Save & Close, and Accept Proposal (H2)", async () => {
    const writeCalls: Array<{ path: string; content: string; options?: WriteFileApiOptions }> = []
    const session = new ArticleDocumentSession({
      writeFile: async (path, content, options) => {
        writeCalls.push({ path, content, options })
        return makeFile(path, content, `hash_written_${writeCalls.length}`)
      },
    })

    session.open({ workspacePath: "/ws-a", filePath: "posts/draft.md" }, makeFile("posts/draft.md", "# Draft\n", "h1"))
    session.applyLocalEdit("# Draft\n\nMy local edits.\n")

    // External SSE reload diverges from local dirty edits.
    const externalFile = makeFile("posts/draft.md", "# Draft\n\nExternal disk edit.\n", "h_external")
    const changed = session.applyExternalReload(externalFile, "/ws-a")
    expect(changed).not.toBe(false)

    const snap = session.getSnapshot()
    expect(snap.conflictFile).toEqual(externalFile)
    // H2 invariant: baseHash MUST remain the original loaded hash, never the unaccepted external hash.
    expect(snap).toMatchObject({ baseHash: "h1", isDirty: true })

    // Save Checkpoint, Save & Close, and Accept Proposal all call flush() without force: zero writeFile calls!
    const checkpointFlush = await session.flush({ saveSource: "manual" })
    const saveAndCloseFlush = await session.flush({ saveSource: "manual" })
    const acceptProposalFlush = await session.flush({ saveSource: "manual" })

    expect(checkpointFlush).toEqual({ status: "conflict", conflictFile: externalFile })
    expect(saveAndCloseFlush).toEqual({ status: "conflict", conflictFile: externalFile })
    expect(acceptProposalFlush).toEqual({ status: "conflict", conflictFile: externalFile })
    expect(writeCalls).toHaveLength(0)

    // Only explicit Overwrite Disk forces a write, omitting expectedHash while keeping workspacePath fence.
    const forced = await session.resolveConflict("overwrite-disk")
    expect(forced.status).toBe("saved")
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0]).toEqual({
      path: "posts/draft.md",
      content: "# Draft\n\nMy local edits.\n",
      options: {
        saveSource: "manual",
        workspacePath: "/ws-a",
      },
    })
    expect(session.getSnapshot().conflictFile).toBeNull()
    expect(session.getSnapshot().isDirty).toBe(false)
  })

  it("serializes in-flight saves and flushes trailing keystrokes with the updated hash (§6-C3)", async () => {
    const firstWrite = createDeferred<WorkspaceFileResponse>()
    const secondWrite = createDeferred<WorkspaceFileResponse>()
    const calls: Array<{ content: string; options?: WriteFileApiOptions }> = []

    const session = new ArticleDocumentSession({
      writeFile: async (_path, content, options) => {
        calls.push({ content, options })
        if (calls.length === 1) {
          return firstWrite.promise
        }
        return secondWrite.promise
      },
    })

    session.open({ workspacePath: "/ws-a", filePath: "notes.md" }, makeFile("notes.md", "", "h0"))
    session.applyLocalEdit("A")

    // Kick off save #1 ("A").
    const flush1 = session.flush({ saveSource: "autosave" })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      content: "A",
      options: { expectedHash: "h0", saveSource: "autosave", workspacePath: "/ws-a" },
    })

    // User types "B" while "A" is in flight, then switches file / presses save.
    session.applyLocalEdit("AB")
    const flush2 = session.flush({ saveSource: "manual" })
    // Second write must NOT start concurrently before first write finishes.
    expect(calls).toHaveLength(1)

    firstWrite.resolve(makeFile("notes.md", "A", "h1"))
    await waitFor(() => {
      expect(calls).toHaveLength(2)
    })

    // Follow-up write sends the coalesced latest draft "AB" with updated baseHash "h1".
    expect(calls[1]).toEqual({
      content: "AB",
      options: { expectedHash: "h1", saveSource: "manual", workspacePath: "/ws-a" },
    })

    secondWrite.resolve(makeFile("notes.md", "AB", "h2"))
    const [result1, result2] = await Promise.all([flush1, flush2])
    expect(result1).toEqual({ status: "saved", file: makeFile("notes.md", "AB", "h2") })
    expect(result2).toEqual({ status: "saved", file: makeFile("notes.md", "AB", "h2") })
    expect(session.getSnapshot().baseHash).toBe("h2")
    expect(session.getSnapshot().isDirty).toBe(false)
  })

  it("preserves Task 14 lossless Rich/Source mode guard and scopes authoritative replace to { workspacePath, filePath }", async () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => makeFile(path, content, "h_saved"),
    })

    const lossyMarkdown = "# Title\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n"
    session.open({ workspacePath: "/ws-a", filePath: "table.md" }, makeFile("table.md", lossyMarkdown, "h1"))

    expect(session.getSnapshot().editorMode).toBe("source")
    expect(session.getSnapshot().lossyReasons).toContain("tables")

    // Unforced switch to Rich is blocked with explicit reasons.
    const blocked = session.setEditorMode("rich")
    expect(blocked.switched).toBe(false)
    expect(blocked.reasons).toContain("tables")
    expect(session.getSnapshot().editorMode).toBe("source")

    // Own save after removing the table keeps Source mode while clearing lossyReasons.
    session.applyLocalEdit("# Title\n\nClean prose.\n")
    await session.flush({ saveSource: "manual" })
    expect(session.getSnapshot().editorMode).toBe("source")
    expect(session.getSnapshot().lossyReasons).toEqual([])

    // Authoritative replace for a different workspace or path is ignored (replaces global forceSyncNonce).
    expect(
      session.applyAuthoritativeReplace(
        { workspacePath: "/ws-b", filePath: "table.md" },
        makeFile("table.md", "# Wrong workspace", "h_wrong")
      )
    ).toBe(false)
    expect(session.getSnapshot().draftContent).toBe("# Title\n\nClean prose.\n")

    // Matching composite key replaces cleanly.
    expect(
      session.applyAuthoritativeReplace(
        { workspacePath: "/ws-a", filePath: "table.md" },
        makeFile("table.md", "# Restored\n", "h_restored")
      )
    ).not.toBe(false)
    expect(session.getSnapshot().draftContent).toBe("# Restored\n")
    expect(session.getSnapshot().baseHash).toBe("h_restored")
  })

  it("handles server 409 FileConflictApiError without mutating baseHash and supports reload-disk resolution", async () => {
    const latestOnDisk = makeFile("post.md", "# Server latest\n", "h_server")
    const acceptedFiles: WorkspaceFileResponse[] = []
    const session = new ArticleDocumentSession({
      writeFile: async () => {
        throw new FileConflictApiError("File changed on disk", latestOnDisk)
      },
      onDiskAccepted: (_key, file) => {
        acceptedFiles.push(file)
      },
    })

    session.open({ workspacePath: "/ws-a", filePath: "post.md" }, makeFile("post.md", "# Base\n", "h_base"))
    session.applyLocalEdit("# Local edit\n")

    const result = await session.flush({ saveSource: "manual" })
    expect(result).toEqual({ status: "conflict", conflictFile: latestOnDisk })
    expect(session.getSnapshot().baseHash).toBe("h_base")
    expect(session.getSnapshot().conflictFile).toEqual(latestOnDisk)

    const reloaded = await session.resolveConflict("reload-disk")
    expect(reloaded).toEqual(latestOnDisk)
    expect(acceptedFiles).toEqual([latestOnDisk])
    expect(session.getSnapshot().baseHash).toBe("h_server")
    expect(session.getSnapshot().draftContent).toBe("# Server latest\n")
    expect(session.getSnapshot().isDirty).toBe(false)
    expect(session.getSnapshot().conflictFile).toBeNull()
  })

  it("forwards workspacePath on LoreloomApiClient.writeFile and parses structured ApiRequestError codes", async () => {
    const bodies: string[] = []
    const client = new LoreloomApiClient({
      fetchImpl: async (_input, init) => {
        if (typeof init?.body === "string") {
          bodies.push(init.body)
        }
        if (bodies.length === 1) {
          return Response.json(makeFile("a.md", "hi", "h2"), { status: 200 })
        }
        return Response.json({ error: "Blueprint changed", code: "BLUEPRINT_CONFLICT" }, { status: 409 })
      },
    })

    await client.writeFile("a.md", "hi", { expectedHash: "h1", saveSource: "manual", workspacePath: "/ws-a" })
    expect(JSON.parse(bodies[0]!)).toEqual({
      path: "a.md",
      content: "hi",
      expectedHash: "h1",
      saveSource: "manual",
      workspacePath: "/ws-a",
    })

    const caughtError = await client
      .updateArticleBlueprint({ path: "a.md", nodes: [], expectedRevision: "rev_old" })
      .catch((error: unknown) => error)

    expect(caughtError).toBeInstanceOf(ApiRequestError)
    expect(isApiErrorCode(caughtError, "BLUEPRINT_CONFLICT")).not.toBe(false)
  })
})

describe("useWorkspace and useArticle lifecycle invariants (H3, H4, H9, §6-C3, NEW-5)", () => {
  beforeEach(() => {
    installMemoryLocalStorage()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it("flushes Workspace A with workspacePath BEFORE calling openWorkspace(B) and reloads same-path README.md (H3 + H4)", async () => {
    const events: string[] = []
    const writeCalls: Array<{ path: string; content: string; options?: WriteFileApiOptions }> = []
    let activeWorkspace = "/ws-a"

    window.localStorage.setItem("loreloom:last-file:/ws-a", "README.md")
    window.localStorage.setItem("loreloom:last-file:/ws-b", "README.md")

    const filesByWorkspace: Record<string, Record<string, WorkspaceFileResponse>> = {
      "/ws-a": { "README.md": makeFile("README.md", "# Workspace A\n", "ha1") },
      "/ws-b": { "README.md": makeFile("README.md", "# Workspace B\n", "hb1") },
    }
    const articlesByWorkspace: Record<string, ArticleSidecarResponse> = {
      "/ws-a": makeArticle("README.md", { articleId: "art_a", thesis: "Thesis A", revision: "rev_a1" }),
      "/ws-b": makeArticle("README.md", { articleId: "art_b", thesis: "Thesis B", revision: "rev_b1" }),
    }

    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState(activeWorkspace, ["README.md"]),
      openWorkspace: async dirPath => {
        events.push(`openWorkspace:${dirPath}`)
        activeWorkspace = dirPath
        return makeWorkspaceState(dirPath, ["README.md"])
      },
      readFile: async filePath => {
        events.push(`readFile:${activeWorkspace}:${filePath}`)
        return filesByWorkspace[activeWorkspace]![filePath]!
      },
      writeFile: async (filePath, content, options) => {
        events.push(`writeFile:${options?.workspacePath}:${filePath}`)
        writeCalls.push({ path: filePath, content, options })
        const saved = makeFile(filePath, content, "ha2")
        filesByWorkspace[options?.workspacePath ?? activeWorkspace]![filePath] = saved
        return saved
      },
      getArticle: async filePath => {
        events.push(`getArticle:${activeWorkspace}:${filePath}`)
        return articlesByWorkspace[activeWorkspace]!
      },
    })

    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })
    const { result } = renderHook(
      () => {
        const ws = useWorkspace()
        const art = useArticle(ws.activeFilePath, ws.workspace?.path ?? null)
        return { ws, art }
      },
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.ws.activeFile?.hash).toBe("ha1")
      expect(result.current.art.article?.sidecar.thesis).toBe("Thesis A")
    })

    // Dirty Workspace A's README.md, then switch to Workspace B.
    act(() => {
      result.current.ws.documentSession.applyLocalEdit("# Workspace A edited\n")
    })

    await act(async () => {
      await result.current.ws.openWorkspace("/ws-b")
    })

    await waitFor(() => {
      expect(result.current.ws.workspace?.path).toBe("/ws-b")
      expect(result.current.ws.activeFile?.content).toBe("# Workspace B\n")
      expect(result.current.art.article?.sidecar.thesis).toBe("Thesis B")
    })

    // H3: Workspace A flush MUST happen BEFORE openWorkspace("/ws-b") and include workspacePath "/ws-a".
    const flushIndex = events.indexOf("writeFile:/ws-a:README.md")
    const openBIndex = events.indexOf("openWorkspace:/ws-b")
    expect(flushIndex).toBeGreaterThan(-1)
    expect(openBIndex).toBeGreaterThan(flushIndex)
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0]?.options?.workspacePath).toBe("/ws-a")
    expect(writeCalls[0]?.options?.expectedHash).toBe("ha1")
    // Workspace B's file was never overwritten with Workspace A's content.
    expect(filesByWorkspace["/ws-b"]!["README.md"]!.content).toBe("# Workspace B\n")

    // H4: Session key and useArticle state are now bound to Workspace B's README.md.
    expect(result.current.ws.documentSession.getSnapshot().key).toEqual({
      workspacePath: "/ws-b",
      filePath: "README.md",
    })
    expect(result.current.art.article?.sidecar.articleId).toBe("art_b")
  })

  it("aborts workspace switch when an unresolved external conflict exists and flushes in-flight + trailing edits on selectFile", async () => {
    const firstWrite = createDeferred<WorkspaceFileResponse>()
    const secondWrite = createDeferred<WorkspaceFileResponse>()
    const openWorkspaceCalls: string[] = []
    const createFileCalls: string[] = []
    const writeCalls: Array<{ path: string; content: string; expectedHash?: string }> = []
    const readCalls: string[] = []

    window.localStorage.setItem("loreloom:last-file:/ws-a", "a.md")

    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState("/ws-a", ["a.md", "b.md"]),
      openWorkspace: async dirPath => {
        openWorkspaceCalls.push(dirPath)
        return makeWorkspaceState(dirPath, ["b.md"])
      },
      createFile: async filePath => {
        createFileCalls.push(filePath)
        return makeFile(filePath, "", "h_new")
      },
      readFile: async filePath => {
        readCalls.push(filePath)
        return makeFile(filePath, `# ${filePath}\n`, `h_${filePath}_0`)
      },
      writeFile: async (filePath, content, options) => {
        writeCalls.push({ path: filePath, content, expectedHash: options?.expectedHash })
        if (writeCalls.length === 1) {
          return firstWrite.promise
        }
        return secondWrite.promise
      },
    })

    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })
    const { result } = renderHook(() => useWorkspace(), { wrapper })

    await waitFor(() => {
      expect(result.current.activeFilePath).toBe("a.md")
    })

    // Unresolved conflict must abort openWorkspace, selectFile, and createFile without switching or losing state.
    act(() => {
      result.current.documentSession.applyLocalEdit("dirty")
      result.current.documentSession.applyExternalReload(makeFile("a.md", "external", "h_ext"), "/ws-a")
    })
    await expect(
      act(async () => {
        await result.current.openWorkspace("/ws-b")
      })
    ).rejects.toThrow(/conflict/i)
    await expect(
      act(async () => {
        await result.current.selectFile("b.md")
      })
    ).rejects.toThrow(/conflict/i)
    await expect(
      act(async () => {
        await result.current.createFile("new-post.md")
      })
    ).rejects.toThrow(/conflict/i)

    expect(openWorkspaceCalls).toHaveLength(0)
    expect(createFileCalls).toHaveLength(0)
    expect(writeCalls).toHaveLength(0)
    expect(readCalls).toEqual(["a.md"])
    expect(result.current.activeFilePath).toBe("a.md")
    expect(result.current.documentSession.getSnapshot().draftContent).toBe("dirty")
    expect(result.current.documentSession.getSnapshot().conflictFile?.hash).toBe("h_ext")

    // Resolve by reloading disk, then simulate typing "B" while "A" is in flight and switching to b.md (§6-C3).
    await act(async () => {
      await result.current.documentSession.resolveConflict("reload-disk")
    })

    act(() => {
      result.current.documentSession.applyLocalEdit("A")
    })
    let flushPromise: Promise<unknown> = Promise.resolve()
    act(() => {
      flushPromise = result.current.documentSession.flush({ saveSource: "autosave" })
    })
    act(() => {
      result.current.documentSession.applyLocalEdit("AB")
    })

    let selectPromise: Promise<void> = Promise.resolve()
    act(() => {
      selectPromise = result.current.selectFile("b.md")
    })

    // Target file b.md must not be read until both "A" and trailing "AB" finish saving!
    expect(readCalls).toEqual(["a.md"])

    firstWrite.resolve(makeFile("a.md", "A", "h_a_1"))
    await waitFor(() => {
      expect(writeCalls).toHaveLength(2)
    })
    expect(writeCalls[1]).toEqual({ path: "a.md", content: "AB", expectedHash: "h_a_1" })

    secondWrite.resolve(makeFile("a.md", "AB", "h_a_2"))
    await act(async () => {
      await Promise.all([flushPromise, selectPromise])
    })

    expect(result.current.activeFilePath).toBe("b.md")
    expect(readCalls).toEqual(["a.md", "b.md"])
  })

  it("flushes dirty edits before renameEntry and remaps session path without losing edits (§6-C3)", async () => {
    const events: string[] = []
    let currentFiles = ["posts/old.md"]
    const fileMap: Record<string, WorkspaceFileResponse> = {
      "posts/old.md": makeFile("posts/old.md", "# Original\n", "h1"),
    }

    window.localStorage.setItem("loreloom:last-file:/ws-a", "posts/old.md")

    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState("/ws-a", currentFiles),
      readFile: async filePath => fileMap[filePath]!,
      writeFile: async (filePath, content, options) => {
        events.push(`writeFile:${filePath}:${options?.expectedHash}`)
        const saved = makeFile(filePath, content, "h2")
        fileMap[filePath] = saved
        return saved
      },
      moveEntry: async (from, to) => {
        events.push(`moveEntry:${from}->${to}`)
        fileMap[to] = { ...fileMap[from]!, path: to }
        delete fileMap[from]
        currentFiles = [to]
        return { from, to }
      },
    })

    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })
    const { result } = renderHook(() => useWorkspace(), { wrapper })

    await waitFor(() => {
      expect(result.current.activeFilePath).toBe("posts/old.md")
    })

    act(() => {
      result.current.documentSession.applyLocalEdit("# Edited before rename\n")
    })

    await act(async () => {
      await result.current.renameEntry("posts/old.md", "renamed")
    })

    expect(events).toEqual(["writeFile:posts/old.md:h1", "moveEntry:posts/old.md->posts/renamed.md"])
    expect(result.current.activeFilePath).toBe("posts/renamed.md")
    expect(result.current.documentSession.getSnapshot().key).toEqual({
      workspacePath: "/ws-a",
      filePath: "posts/renamed.md",
    })
    expect(result.current.documentSession.getSnapshot().draftContent).toBe("# Edited before rename\n")
    expect(result.current.documentSession.getSnapshot().isDirty).toBe(false)
  })

  it("flushes dirty buffer before reorderDraft and passes post-flush hash (H9)", async () => {
    const callOrder: string[] = []
    const reorderRequests: Array<{ path: string; expectedHash?: string; workspacePath?: string }> = []
    window.localStorage.setItem("loreloom:last-file:/ws-a", "post.md")

    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState("/ws-a", ["post.md"]),
      readFile: async () => makeFile("post.md", "## B\n\nb\n\n## A\n\na\n", "h1"),
      writeFile: async (path, content) => {
        callOrder.push("writeFile")
        return makeFile(path, content, "h2_flushed")
      },
      getArticle: async () => makeArticle("post.md", { orderMatchesDraft: false }),
      reorderDraft: async req => {
        callOrder.push("reorderDraft")
        reorderRequests.push(req)
        const reorderedFile = makeFile(req.path, "## A\n\na edited\n\n## B\n\nb\n", "h3_reordered")
        const response: ReorderDraftResponse = {
          file: reorderedFile,
          article: makeArticle(req.path, { orderMatchesDraft: true, revision: "rev_2" }),
          changed: true,
        }
        return response
      },
    })

    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })
    const { result } = renderHook(
      () => {
        const ws = useWorkspace()
        const art = useArticle(ws.activeFilePath, ws.workspace?.path ?? null)
        return { ws, art }
      },
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.ws.activeFile?.hash).toBe("h1")
      expect(result.current.art.article?.orderMatchesDraft).toBe(false)
    })

    act(() => {
      result.current.ws.documentSession.applyLocalEdit("## B\n\nb\n\n## A\n\na edited\n")
    })

    // Replicate IdeShell's flush-then-reorder pipeline.
    await act(async () => {
      const flushResult = await result.current.ws.documentSession.flush({ saveSource: "autosave" })
      expect(flushResult.status).toBe("saved")
      const postFlushHash = flushResult.status === "saved" ? flushResult.file.hash : undefined
      const reordered = await result.current.art.reorderDraft(postFlushHash)
      expect(reordered).toMatchObject({ changed: true })
      if (reordered?.changed) {
        result.current.ws.documentSession.applyAuthoritativeReplace(
          { workspacePath: "/ws-a", filePath: reordered.file.path },
          reordered.file
        )
      }
    })

    expect(callOrder).toEqual(["writeFile", "reorderDraft"])
    expect(reorderRequests).toEqual([
      {
        path: "post.md",
        expectedHash: "h2_flushed",
        workspacePath: "/ws-a",
      },
    ])
    expect(result.current.ws.documentSession.getSnapshot().conflictFile).toBeNull()
    expect(result.current.ws.documentSession.getSnapshot().baseHash).toBe("h3_reordered")
  })

  it("suppresses redundant HTTP refetch cascade on echoed workspace:changed SSE after self-write (NEW-5)", async () => {
    let getWorkspaceCount = 0
    let readFileCount = 0
    let writeFileCount = 0
    let getArticleCount = 0
    let diskFile = makeFile("posts/launch.md", "# Initial\n", "h1")

    window.localStorage.setItem("loreloom:last-file:/ws-a", "posts/launch.md")

    const transport = createFakeTransport({
      getWorkspace: async () => {
        getWorkspaceCount += 1
        return makeWorkspaceState("/ws-a", ["posts/launch.md", "notes/other.md"])
      },
      readFile: async () => {
        readFileCount += 1
        return diskFile
      },
      writeFile: async (path, content) => {
        writeFileCount += 1
        diskFile = makeFile(path, content, `h_save_${writeFileCount}`)
        return diskFile
      },
      getArticle: async () => {
        getArticleCount += 1
        return makeArticle("posts/launch.md")
      },
    })

    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus, autoStartSse: true })

    const { result } = renderHook(
      () => {
        const refreshRef = { current: async () => {} }
        const ws = useWorkspace({
          onFileSaved: () => {
            void refreshRef.current()
          },
          onExternalFileChanged: changedPaths => {
            if (changedPaths.includes("posts/launch.md")) {
              void refreshRef.current()
            }
          },
        })
        const art = useArticle(ws.activeFilePath, ws.workspace?.path ?? null)
        refreshRef.current = art.refreshArticle
        return { ws, art }
      },
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.ws.activeFile?.hash).toBe("h1")
      expect(result.current.art.article).not.toBeNull()
    })

    // Reset counters after initial load.
    getWorkspaceCount = 0
    readFileCount = 0
    writeFileCount = 0
    getArticleCount = 0

    // Save local edits, then deliver echoed workspace:changed for the active file + unrelated file change.
    act(() => {
      result.current.ws.documentSession.applyLocalEdit("# Updated locally\n")
    })
    await act(async () => {
      await result.current.ws.documentSession.flush({ saveSource: "autosave" })
    })
    act(() => {
      result.current.ws.handleWorkspaceChanged({
        workspacePath: "/ws-a",
        events: [{ type: "change", path: "posts/launch.md" }],
        timestamp: "2026-01-01T00:00:01.000Z",
      })
      result.current.ws.handleWorkspaceChanged({
        workspacePath: "/ws-a",
        events: [{ type: "change", path: "notes/other.md" }],
        timestamp: "2026-01-01T00:00:02.000Z",
      })
    })

    await waitFor(() => {
      expect(getArticleCount).toBe(1)
    })

    // NEW-5: At most 1 writeFile + 1 sidecar refresh, zero getWorkspace and zero readFile echoes.
    expect(writeFileCount).toBe(1)
    expect(getArticleCount).toBe(1)
    expect(getWorkspaceCount).toBe(0)
    expect(readFileCount).toBe(0)

    // A subsequent genuine external edit DOES trigger readFile and conflict detection when dirty.
    diskFile = makeFile("posts/launch.md", "# External edit\n", "h_external")
    act(() => {
      result.current.ws.documentSession.applyLocalEdit("# Another local edit\n")
      result.current.ws.handleWorkspaceChanged({
        workspacePath: "/ws-a",
        events: [{ type: "change", path: "posts/launch.md" }],
        timestamp: "2026-01-01T00:00:03.000Z",
      })
    })

    await waitFor(() => {
      expect(readFileCount).toBe(1)
      expect(result.current.ws.documentSession.getSnapshot().conflictFile?.hash).toBe("h_external")
    })
    // H2: activeFile.hash remains the base hash while conflict is unresolved.
    expect(result.current.ws.activeFile?.hash).toBe("h_save_1")
  })
})

describe("WorkspacePane mount stability (NEW-2)", () => {
  beforeEach(() => {
    installMemoryLocalStorage()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it("keeps DraftEditor and BlueprintTree stably mounted across Diff Review open/close and Draft <-> Split switches", () => {
    const file = makeFile("posts/stable.md", "# Title\n\n| A | B |\n| - | - |\n| 1 | 2 |\n", "h1")
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => makeFile(path, content, "h2"),
    })
    session.open({ workspacePath: "/ws-a", filePath: file.path }, file)

    const article = makeArticle(file.path)
    const proposal = makePendingProposal(file.path)

    const renderPane = (activeTab: WorkspaceTab, diffReviewOpen: boolean) =>
      createElement(
        TooltipProvider,
        null,
        createElement(WorkspacePane, {
          workspacePath: "/ws-a",
          activeTab,
          onTabChange: noop,
          openTabs: [file.path],
          dirtyFilePath: null,
          pendingProposalsByPath: { [file.path]: 1 },
          wordCount: 5,
          activeFile: file,
          documentSession: session,
          isLoadingFile: false,
          lastSyncedAt: null,
          article,
          isLoadingArticle: false,
          isSavingArticle: false,
          isReorderingDraft: false,
          isReconcilingArticle: false,
          articleError: null,
          proposals: [proposal],
          selectedProposalId: proposal.id,
          diffReviewOpen,
          processingProposalId: null,
          proposalError: null,
          isAgentReady: true,
          isAgentBusy: false,
          activeChatTarget: { kind: "article" },
          onSelectTab: noop,
          onCloseTab: noop,
          onCloseOtherTabs: noop,
          onCloseAllTabs: noop,
          onCopyRelativePath: noop,
          onExportMarkdown: noop,
          onExportHtml: noop,
          onDownloadMarkdown: noop,
          onClearArticleError: noop,
          onUpdateBlueprint: async () => article,
          onReorderDraft: async () => null,
          onReconcileArticle: async () => article,
          onDiffReviewOpenChange: noop,
          onSelectProposal: noop,
          onAcceptProposal: noopAsync,
          onRejectProposal: noopAsync,
          onReviseProposal: noop,
          onClearProposalError: noop,
          onTargetNodeInChat: noop,
          onGenerateSection: noopAsync,
          onGenerateBranch: noopAsync,
          onGenerateAll: noopAsync,
          onSmoothTransitions: noopAsync,
          onReviewProposal: noop,
          onTargetSelection: noop,
          isHistoryOpen: false,
          autosaveEnabled: false,
          onToggleHistory: noop,
        })
      )

    const { rerender, getByLabelText } = render(renderPane("draft", false))

    // Locate the mounted DraftEditor textarea DOM node and mark local component state.
    const initialTextarea = getByLabelText(`Markdown source for ${file.path}`)
    const outlineButton = getByLabelText("Toggle section outline")
    expect(outlineButton.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(outlineButton)
    expect(outlineButton.getAttribute("aria-pressed")).toBe("false")

    // Toggle Diff Review: false -> true -> false (never unmounts DraftEditor).
    rerender(renderPane("draft", true))
    expect(getByLabelText(`Markdown source for ${file.path}`)).toBe(initialTextarea)
    expect(getByLabelText("Toggle section outline").getAttribute("aria-pressed")).toBe("false")

    rerender(renderPane("draft", false))
    expect(getByLabelText(`Markdown source for ${file.path}`)).toBe(initialTextarea)
    expect(getByLabelText("Toggle section outline").getAttribute("aria-pressed")).toBe("false")

    // Toggle Draft -> Split -> Draft (never unmounts DraftEditor).
    rerender(renderPane("split", false))
    expect(getByLabelText(`Markdown source for ${file.path}`)).toBe(initialTextarea)

    // Verify BlueprintTree also stays stably mounted across Split -> Diff Review open/close -> Blueprint.
    const blueprintThesisInput = getByLabelText("Thesis")
    rerender(renderPane("split", true))
    expect(getByLabelText(`Markdown source for ${file.path}`)).toBe(initialTextarea)
    expect(getByLabelText("Thesis")).toBe(blueprintThesisInput)

    rerender(renderPane("blueprint", false))
    expect(getByLabelText("Thesis")).toBe(blueprintThesisInput)
  })
})

describe("BlueprintTree flush, failed-save retention, and revision conflict handling (NEW-1)", () => {
  beforeEach(() => {
    installMemoryLocalStorage()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it("flushes debounced thesis/title edits on unmount and article switch with outgoing target metadata", async () => {
    const calls: Array<{ nodes: BlueprintNode[]; thesis?: string; options?: UpdateArticleBlueprintRequest | unknown }> =
      []
    const articleA = makeArticle("posts/a.md", {
      articleId: "art_a",
      thesis: "Initial thesis A",
      revision: "rev_a1",
    })
    const articleB = makeArticle("posts/b.md", {
      articleId: "art_b",
      thesis: "Initial thesis B",
      revision: "rev_b1",
    })

    const onUpdateBlueprint: BlueprintTreeProps["onUpdateBlueprint"] = async (nodes, thesis, options) => {
      calls.push({ nodes, thesis, options })
      return articleA
    }

    const renderTree = (article: ArticleSidecarResponse) =>
      createElement(
        TooltipProvider,
        null,
        createElement(BlueprintTree, {
          article,
          workspacePath: "/ws-a",
          activeFileHash: "h1",
          isSaving: false,
          isReordering: false,
          isReconciling: false,
          error: null,
          onClearError: () => {},
          onUpdateBlueprint,
          onReorderDraft: async () => null,
          onReconcileArticle: async () => article,
          onJumpToDraftSection: () => {},
        })
      )

    const { rerender, unmount, getByLabelText } = render(renderTree(articleA))

    // Edit thesis and immediately switch to article B before 550ms debounce elapses.
    const thesisField = getByLabelText("Thesis")
    fireEvent.change(thesisField, { target: { value: "Edited thesis A before switch" } })

    rerender(renderTree(articleB))

    expect(calls).toHaveLength(1)
    expect(calls[0]?.thesis).toBe("Edited thesis A before switch")
    expect(calls[0]?.options).toEqual({
      filePath: "posts/a.md",
      workspacePath: "/ws-a",
      expectedRevision: "rev_a1",
    })

    // Edit article B thesis and immediately unmount (simulating tab switch).
    fireEvent.change(getByLabelText("Thesis"), { target: { value: "Edited thesis B before unmount" } })
    unmount()

    expect(calls).toHaveLength(2)
    expect(calls[1]?.thesis).toBe("Edited thesis B before unmount")
    expect(calls[1]?.options).toEqual({
      filePath: "posts/b.md",
      workspacePath: "/ws-a",
      expectedRevision: "rev_b1",
    })
  })

  it("retains dirty state on failed save and prevents silent clobber on concurrent AI SSE blueprint revision updates", async () => {
    const articleV1 = makeArticle("posts/a.md", {
      articleId: "art_a",
      thesis: "Thesis v1",
      revision: "rev_1",
    })
    const articleV2FromAi = makeArticle("posts/a.md", {
      articleId: "art_a",
      thesis: "AI updated thesis",
      revision: "rev_2",
      nodes: [
        ...articleV1.sidecar.nodes,
        {
          id: "sec_ai",
          parentId: null,
          order: 1,
          title: "AI Added Section",
          prompt: "Added by MCP update_blueprint",
          status: "empty",
          anchor: null,
        },
      ],
    })

    let shouldFail = true
    const updateCalls: Array<{ thesis?: string; expectedRevision?: string }> = []
    const onUpdateBlueprint: BlueprintTreeProps["onUpdateBlueprint"] = async (_nodes, thesis, options) => {
      updateCalls.push({ thesis, expectedRevision: options?.expectedRevision })
      if (shouldFail) {
        throw new Error("Network write error")
      }
      return makeArticle("posts/a.md", { articleId: "art_a", thesis: thesis ?? "", revision: "rev_3" })
    }

    const makeTree = (article: ArticleSidecarResponse, error: string | null) =>
      createElement(
        TooltipProvider,
        null,
        createElement(BlueprintTree, {
          article,
          workspacePath: "/ws-a",
          activeFileHash: "h1",
          isSaving: false,
          isReordering: false,
          isReconciling: false,
          error,
          onClearError: noop,
          onUpdateBlueprint,
          onReorderDraft: async () => null,
          onReconcileArticle: async () => article,
          onJumpToDraftSection: noop,
        })
      )

    const { rerender, getByLabelText, getByText, queryByText } = render(makeTree(articleV1, null))

    // Edit thesis and blur to trigger immediate persistNow, which rejects.
    const thesisInput = getByLabelText("Thesis")
    fireEvent.change(thesisInput, { target: { value: "Writer local edit" } })
    fireEvent.blur(thesisInput)

    await waitFor(() => {
      expect(updateCalls).toHaveLength(1)
    })

    // Dirty indicator MUST stay active after failure (not cleared prematurely).
    expect(getByText("Unsaved")).not.toBeNull()
    rerender(makeTree(articleV1, "Network write error"))
    expect(getByText("Retry")).not.toBeNull()

    // Concurrent AI SSE update arrives (revision rev_1 -> rev_2) while local edits are dirty.
    shouldFail = false
    rerender(makeTree(articleV2FromAi, null))

    // Conflict banner appears; no automatic overwrite clobbers AI's update.
    expect(getByText("Conflict")).not.toBeNull()
    expect(getByText("Reload latest")).not.toBeNull()
    expect(getByText("Keep my edits")).not.toBeNull()
    expect(updateCalls).toHaveLength(1)

    // Clicking "Reload latest" adopts AI's updated outline and clears conflict + dirty state.
    fireEvent.click(getByText("Reload latest"))
    expect(queryByText("Conflict")).toBeNull()
    expect((getByLabelText("Thesis") as HTMLTextAreaElement).value).toBe("AI updated thesis")
  })

  it("handles server 409 BLUEPRINT_CONFLICT and lets the writer explicitly keep local edits against latest revision", async () => {
    const articleV1 = makeArticle("posts/a.md", {
      articleId: "art_a",
      thesis: "Thesis v1",
      revision: "rev_1",
    })
    const articleV2 = makeArticle("posts/a.md", {
      articleId: "art_a",
      thesis: "AI thesis v2",
      revision: "rev_2",
    })

    const receivedRevisions: Array<string | undefined> = []
    let rejectWithConflict = true
    const onUpdateBlueprint: BlueprintTreeProps["onUpdateBlueprint"] = async (_nodes, thesis, options) => {
      receivedRevisions.push(options?.expectedRevision)
      if (rejectWithConflict) {
        throw new ApiRequestError("Blueprint changed externally", 409, "BLUEPRINT_CONFLICT")
      }
      return makeArticle("posts/a.md", { articleId: "art_a", thesis: thesis ?? "", revision: "rev_3" })
    }

    const makeTree = (article: ArticleSidecarResponse) =>
      createElement(
        TooltipProvider,
        null,
        createElement(BlueprintTree, {
          article,
          workspacePath: "/ws-a",
          activeFileHash: "h1",
          isSaving: false,
          isReordering: false,
          isReconciling: false,
          error: null,
          onClearError: noop,
          onUpdateBlueprint,
          onReorderDraft: async () => null,
          onReconcileArticle: async () => article,
          onJumpToDraftSection: noop,
        })
      )

    const { rerender, getByLabelText, getByText, queryByText } = render(makeTree(articleV1))

    const thesisInput = getByLabelText("Thesis")
    fireEvent.change(thesisInput, { target: { value: "My authoritative edit" } })
    fireEvent.blur(thesisInput)

    await waitFor(() => {
      expect(getByText("Conflict")).not.toBeNull()
    })
    expect(receivedRevisions).toEqual(["rev_1"])

    // Server's latest article arrives with rev_2; user explicitly clicks "Keep my edits".
    rejectWithConflict = false
    rerender(makeTree(articleV2))
    fireEvent.click(getByText("Keep my edits"))

    await waitFor(() => {
      expect(queryByText("Conflict")).toBeNull()
    })
    expect(receivedRevisions).toEqual(["rev_1", "rev_2"])
  })
})
