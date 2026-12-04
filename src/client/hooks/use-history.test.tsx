import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import type { HistoryCheckpointResponse, HistoryDiffResponse, HistoryListResponse } from "@shared/api-contracts"
import { useHistory } from "@/hooks/use-history"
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

function makeHistoryList(path: string, sha: string, message: string): HistoryListResponse {
  return {
    path,
    entries: [
      {
        sha,
        shortSha: sha.slice(0, 7),
        message,
        timestamp: "2026-01-01T00:00:00.000Z",
        author: "Writer",
      },
    ],
  }
}

function makeHistoryDiff(relPath: string, sha: string): HistoryDiffResponse {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    relPath,
    against: "parent",
    revisionContent: "# Revision\n",
    compareContent: "# Parent\n",
    unifiedDiff: "@@ -1 +1 @@\n-# Parent\n+# Revision\n",
  }
}

describe("useHistory loading teardown and workspace/file scoping", () => {
  afterEach(() => {
    cleanup()
  })

  it("does not leave isLoadingList stuck true when refreshHistory is superseded by switching activeFilePath or closing isOpen (§6-C4)", async () => {
    const refreshADeferred = createDeferred<HistoryListResponse>()
    let aFetchCount = 0

    const transport = createFakeTransport({
      listHistory: async filePath => {
        if (filePath === "posts/a.md") {
          aFetchCount += 1
          if (aFetchCount === 1) {
            return makeHistoryList("posts/a.md", "aaaa1111", "Initial A")
          }
          return refreshADeferred.promise
        }
        return makeHistoryList("posts/b.md", "bbbb2222", "Initial B")
      },
      getHistoryDiff: async req => makeHistoryDiff(req.path, req.sha),
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(
      ({ activeFilePath, isOpen }: { activeFilePath: string; isOpen: boolean }) =>
        useHistory({ activeFilePath, workspacePath: "/ws-a", isOpen }),
      {
        wrapper,
        initialProps: { activeFilePath: "posts/a.md", isOpen: true },
      }
    )

    await waitFor(() => {
      expect(result.current.isLoadingList).toBe(false)
      expect(result.current.entries[0]?.sha).toBe("aaaa1111")
    })

    // Start manual refreshHistory() on file A (sets isRefreshingList = true), then immediately switch to file B.
    let refreshPromise: Promise<void> | undefined = undefined
    act(() => {
      refreshPromise = result.current.refreshHistory()
    })
    expect(result.current).toMatchObject({ isLoadingList: true })

    rerender({ activeFilePath: "posts/b.md", isOpen: true })

    await waitFor(() => {
      expect(result.current.entries[0]?.sha).toBe("bbbb2222")
    })

    // Now resolve the superseded refresh on A.
    await act(async () => {
      refreshADeferred.resolve(makeHistoryList("posts/a.md", "aaaa9999", "Stale A"))
      await refreshPromise
    })

    // Ensure isLoadingList is false (never stuck true) and entries remain file B's.
    expect(result.current.isLoadingList).toBe(false)
    expect(result.current.entries[0]?.sha).toBe("bbbb2222")

    // Also verify closing the drawer while refreshHistory is pending does not wedge isLoadingList on reopen.
    const refreshBDeferred = createDeferred<HistoryListResponse>()
    transport.listHistory = async filePath => {
      if (filePath === "posts/b.md") {
        return refreshBDeferred.promise
      }
      return makeHistoryList(filePath, "cccc3333", "Other")
    }

    let refreshBPromise: Promise<void> | undefined = undefined
    act(() => {
      refreshBPromise = result.current.refreshHistory()
    })
    expect(result.current).toMatchObject({ isLoadingList: true })

    rerender({ activeFilePath: "posts/b.md", isOpen: false })
    expect(result.current.isLoadingList).toBe(false)

    await act(async () => {
      refreshBDeferred.resolve(makeHistoryList("posts/b.md", "bbbb3333", "Done B"))
      await refreshBPromise
    })
  })

  it("reloads history on workspace switch with identical relative path (H4) and does not leak checkpoint errors across files (NEW-7)", async () => {
    let activeWorkspace = "/ws-a"
    const checkpointDeferred = createDeferred<HistoryCheckpointResponse>()

    const transport = createFakeTransport({
      listHistory: async filePath =>
        makeHistoryList(
          filePath,
          activeWorkspace === "/ws-a" ? "1111aaaa" : "2222bbbb",
          activeWorkspace === "/ws-a" ? "WS A commit" : "WS B commit"
        ),
      getHistoryDiff: async req => makeHistoryDiff(req.path, req.sha),
      createHistoryCheckpoint: async () => checkpointDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(
      ({ activeFilePath, workspacePath }: { activeFilePath: string; workspacePath: string }) =>
        useHistory({ activeFilePath, workspacePath, isOpen: true }),
      {
        wrapper,
        initialProps: { activeFilePath: "README.md", workspacePath: "/ws-a" },
      }
    )

    await waitFor(() => {
      expect(result.current.entries[0]?.message).toBe("WS A commit")
    })

    // Start a checkpoint on Workspace A's README.md, switch to Workspace B's README.md, then fail the checkpoint.
    let cpPromise: Promise<HistoryCheckpointResponse | null> | undefined = undefined
    act(() => {
      cpPromise = result.current.createCheckpoint("Save A").catch(() => null)
    })

    activeWorkspace = "/ws-b"
    rerender({ activeFilePath: "README.md", workspacePath: "/ws-b" })

    await waitFor(() => {
      expect(result.current.entries[0]?.message).toBe("WS B commit")
    })

    await act(async () => {
      checkpointDeferred.reject(new Error("Git lock error in Workspace A"))
      await cpPromise
    })

    expect(result.current.error).toBeNull()
  })
})
