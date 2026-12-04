import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import type { ArticleSidecarResponse } from "@shared/api-contracts"
import type { BlueprintNode } from "@shared/domain-types"
import { useArticle } from "@/hooks/use-article"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

const noop = () => {}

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

function makeNode(id: string, title: string): BlueprintNode {
  return {
    id,
    parentId: null,
    order: 0,
    title,
    prompt: "",
    status: "draft",
    anchor: null,
  }
}

function makeArticle(
  filePath: string,
  overrides: { thesis?: string; revision?: string; nodes?: BlueprintNode[]; contextPaths?: string[] } = {}
): ArticleSidecarResponse {
  return {
    sidecar: {
      version: 1,
      articleId: `art_${filePath.replace(/[^a-z0-9]/gi, "_")}`,
      filePath,
      thesis: overrides.thesis ?? "Initial thesis",
      contextPaths: overrides.contextPaths ?? [],
      opencodeSessionId: null,
      nodes: overrides.nodes ?? [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    revision: overrides.revision ?? "rev_1",
    persisted: true,
    resolvedContextFiles: overrides.contextPaths ?? [],
    contextResolutions: [],
    articleTitle: "Title",
    sections: [],
    sectionGutter: [],
    orderMatchesDraft: true,
  }
}

describe("useArticle mutation sequencing, active-save counter, and error scoping (NEW-7)", () => {
  afterEach(() => {
    cleanup()
  })

  it("prevents a stale getArticle read from overwriting a freshly saved updateBlueprint response", async () => {
    const staleRefreshDeferred = createDeferred<ArticleSidecarResponse>()
    let getCount = 0

    const initial = makeArticle("posts/draft.md", {
      thesis: "V1",
      revision: "rev_1",
      nodes: [makeNode("n1", "Old Intro")],
    })
    const saved = makeArticle("posts/draft.md", {
      thesis: "V2",
      revision: "rev_2",
      nodes: [makeNode("n1", "New Intro")],
    })

    const transport = createFakeTransport({
      getArticle: async () => {
        getCount += 1
        if (getCount === 1) {
          return initial
        }
        return staleRefreshDeferred.promise
      },
      updateArticleBlueprint: async () => saved,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useArticle("posts/draft.md", "/ws-a"), { wrapper })

    await waitFor(() => {
      expect(result.current.article?.sidecar.thesis).toBe("V1")
    })

    // Trigger an SSE-driven getArticle that stalls in flight.
    act(() => {
      result.current.handleArticleUpdated({
        articleId: initial.sidecar.articleId,
        filePath: "posts/draft.md",
        workspacePath: "/ws-a",
        updatedAt: "2026-01-01T00:00:01.000Z",
      })
    })

    // While stale getArticle is in flight, save new Blueprint edits.
    await act(async () => {
      await result.current.updateBlueprint([makeNode("n1", "New Intro")], "V2")
    })
    expect(result.current.article?.sidecar.thesis).toBe("V2")
    expect(result.current.article?.sidecar.nodes[0]?.title).toBe("New Intro")

    // Stale getArticle finally resolves with V1 — must NOT overwrite V2.
    await act(async () => {
      staleRefreshDeferred.resolve(initial)
    })

    expect(result.current.article?.sidecar.thesis).toBe("V2")
    expect(result.current.article?.sidecar.nodes[0]?.title).toBe("New Intro")
  })

  it("keeps isSaving true until all overlapping article saves complete", async () => {
    const blueprintDeferred = createDeferred<ArticleSidecarResponse>()
    const contextDeferred = createDeferred<ArticleSidecarResponse>()

    const initial = makeArticle("posts/overlap.md")
    const afterBlueprint = makeArticle("posts/overlap.md", {
      revision: "rev_2",
      nodes: [makeNode("n1", "Section One")],
    })
    const afterContext = makeArticle("posts/overlap.md", {
      revision: "rev_3",
      nodes: [makeNode("n1", "Section One")],
      contextPaths: ["notes/research.md"],
    })

    const transport = createFakeTransport({
      getArticle: async () => initial,
      updateArticleBlueprint: async () => blueprintDeferred.promise,
      updateArticleContext: async () => contextDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useArticle("posts/overlap.md", "/ws-a"), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
    })

    let pBlueprint: Promise<ArticleSidecarResponse | null> | undefined = undefined
    let pContext: Promise<void> | undefined = undefined
    act(() => {
      pBlueprint = result.current.updateBlueprint([makeNode("n1", "Section One")])
      pContext = result.current.updateContextPaths(["notes/research.md"])
    })

    expect(result.current).toMatchObject({ isSaving: true })

    // First save settles while second save is still in flight -> isSaving MUST remain true.
    await act(async () => {
      blueprintDeferred.resolve(afterBlueprint)
      await pBlueprint
    })
    expect(result.current).toMatchObject({ isSaving: true })

    // Second save settles -> isSaving flips to false.
    await act(async () => {
      contextDeferred.resolve(afterContext)
      await pContext
    })
    expect(result.current.isSaving).toBe(false)
  })

  it("does not leak failed mutation errors after switching to another article", async () => {
    const saveDeferred = createDeferred<ArticleSidecarResponse>()
    const transport = createFakeTransport({
      getArticle: async filePath => makeArticle(filePath),
      updateArticleBlueprint: async () => saveDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(({ filePath }: { filePath: string }) => useArticle(filePath, "/ws-a"), {
      wrapper,
      initialProps: { filePath: "posts/a.md" },
    })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
    })

    let failedSave: Promise<ArticleSidecarResponse | null> | undefined = undefined
    act(() => {
      failedSave = result.current.updateBlueprint([makeNode("n1", "Updated")]).catch(() => null)
    })

    rerender({ filePath: "posts/b.md" })
    await waitFor(() => {
      expect(result.current.article?.sidecar.filePath).toBe("posts/b.md")
    })

    await act(async () => {
      saveDeferred.reject(new Error("Save failed on file A"))
      await failedSave
    })

    expect(result.current.error).toBeNull()
  })
})
