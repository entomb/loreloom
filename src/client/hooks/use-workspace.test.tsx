import { createElement } from "react"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DirectoryBrowseResponse, WorkspaceFileResponse, WorkspaceStateResponse } from "@shared/api-contracts"
import { WorkspacePickerModal } from "@/components/workspace/workspace-picker-modal"
import { useWorkspace } from "@/hooks/use-workspace"
import { SseEventBus } from "@/lib/sse-event-bus"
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

function makeWorkspaceState(workspacePath: string, filePaths: string[]): WorkspaceStateResponse {
  const name = workspacePath.split("/").filter(Boolean).pop() ?? "workspace"
  return {
    workspace: {
      path: workspacePath,
      name,
      openedAt: "2026-01-01T00:00:00.000Z",
      initialized: true,
    },
    tree: filePaths.map(filePath => ({
      path: filePath,
      name: filePath.split("/").pop() ?? filePath,
      kind: "file",
      parentPath: null,
    })),
    recents: [],
  }
}

function makeFile(path: string, content: string, hash: string): WorkspaceFileResponse {
  return {
    path,
    content,
    mtimeMs: 1_700_000_000_000,
    hash,
  }
}

describe("useWorkspace sequencing and race hardening", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      value: createMemoryLocalStorage(),
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("keeps Workspace B active when rapid openWorkspace(A) -> openWorkspace(B) resolves out of order and ignores stale refreshWorkspace (§6-C4)", async () => {
    const openADeferred = createDeferred<WorkspaceStateResponse>()
    const openBDeferred = createDeferred<WorkspaceStateResponse>()
    const staleRefreshDeferred = createDeferred<WorkspaceStateResponse>()
    let getWorkspaceCount = 0

    const transport = createFakeTransport({
      getWorkspace: async () => {
        getWorkspaceCount += 1
        if (getWorkspaceCount === 1) {
          return makeWorkspaceState("/ws-initial", ["init.md"])
        }
        return staleRefreshDeferred.promise
      },
      openWorkspace: async dirPath => {
        if (dirPath === "/ws-a") {
          return openADeferred.promise
        }
        return openBDeferred.promise
      },
      readFile: async filePath => makeFile(filePath, `# ${filePath}\n`, `h_${filePath}`),
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useWorkspace(), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingWorkspace).toBe(false)
      expect(result.current.workspace?.path).toBe("/ws-initial")
    })

    // Start a slow refreshWorkspace(), then rapidly switch to A and then to B.
    let refreshPromise: Promise<void> | undefined = undefined
    let openAPromise: Promise<void> | undefined = undefined
    let openBPromise: Promise<void> | undefined = undefined
    act(() => {
      refreshPromise = result.current.refreshWorkspace()
      openAPromise = result.current.openWorkspace("/ws-a")
      openBPromise = result.current.openWorkspace("/ws-b")
    })

    // Workspace B settles first.
    await act(async () => {
      openBDeferred.resolve(makeWorkspaceState("/ws-b", ["b.md"]))
      await openBPromise
    })
    expect(result.current.workspace?.path).toBe("/ws-b")

    // Stale openWorkspace(A) and stale refreshWorkspace(initial) resolve AFTER B.
    await act(async () => {
      openADeferred.resolve(makeWorkspaceState("/ws-a", ["a.md"]))
      staleRefreshDeferred.resolve(makeWorkspaceState("/ws-initial", ["init.md"]))
      await Promise.all([openAPromise, refreshPromise])
    })

    expect(result.current.workspace?.path).toBe("/ws-b")
    expect(result.current.isLoadingWorkspace).toBe(false)
  })

  it("invalidates an older in-flight loadFile when createFile runs and keeps renameEntry callback identity stable", async () => {
    const slowReadDeferred = createDeferred<WorkspaceFileResponse>()
    const readSignals: Array<AbortSignal | undefined> = []
    let currentFiles = ["old.md"]

    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState("/ws-a", currentFiles),
      readFile: async (_filePath, signal) => {
        readSignals.push(signal)
        return slowReadDeferred.promise
      },
      createFile: async (filePath, content = "") => {
        currentFiles = [...currentFiles, filePath]
        return makeFile(filePath, content, "h_new")
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useWorkspace(), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoadingWorkspace).toBe(false)
    })

    const initialRenameEntry = result.current.renameEntry

    // Begin loading old.md (slow), then immediately create new.md.
    let selectPromise: Promise<void> | undefined = undefined
    act(() => {
      selectPromise = result.current.selectFile("old.md")
    })

    await waitFor(() => {
      expect(result.current).toMatchObject({ isLoadingFile: true })
    })
    expect(readSignals[0]).toBeInstanceOf(AbortSignal)

    await act(async () => {
      await result.current.createFile("new.md", "# Brand new\n")
    })

    expect(result.current.activeFilePath).toBe("new.md")
    expect(result.current.isLoadingFile).toBe(false)
    expect(readSignals[0]).toMatchObject({ aborted: true })
    // Tree changed when new.md was created, yet renameEntry must keep stable identity via treeRef.
    expect(result.current.renameEntry).toBe(initialRenameEntry)

    // Even if the stale readFile resolves anyway (ignoring AbortSignal), it must NOT overwrite new.md.
    await act(async () => {
      slowReadDeferred.resolve(makeFile("old.md", "# Stale old\n", "h_old"))
      await selectPromise
    })

    expect(result.current.activeFilePath).toBe("new.md")
    expect(result.current.activeFile?.hash).toBe("h_new")
  })

  it("triggers silent refreshWorkspace on SSE reconnect", async () => {
    let getCount = 0
    const transport = createFakeTransport({
      getWorkspace: async () => {
        getCount += 1
        return makeWorkspaceState("/ws-a", getCount === 1 ? ["a.md"] : ["a.md", "b.md"])
      },
      readFile: async filePath => makeFile(filePath, `# ${filePath}\n`, "h_1"),
    })
    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus, autoStartSse: true })

    const { result } = renderHook(() => useWorkspace(), { wrapper })

    await waitFor(() => {
      expect(result.current.tree.map(node => node.path)).toEqual(["a.md"])
    })

    const source = transport.getLatestEventSource()!
    act(() => {
      source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
      source.emitError()
      source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:05.000Z" })
    })

    await waitFor(() => {
      expect(result.current.tree.map(node => node.path)).toEqual(["a.md", "b.md"])
    })
  })
})

describe("WorkspacePickerModal directory navigation sequencing (NEW-7)", () => {
  afterEach(() => {
    cleanup()
  })

  it("discards stale browseDirectory responses on rapid folder navigation clicks", async () => {
    const folderADeferred = createDeferred<DirectoryBrowseResponse>()
    const folderBDeferred = createDeferred<DirectoryBrowseResponse>()
    const signals: Array<AbortSignal | undefined> = []

    const rootResponse: DirectoryBrowseResponse = {
      currentPath: "/root",
      parentPath: "/",
      homePath: "/home/user",
      directories: [
        { name: "alpha", path: "/root/alpha", isWorkspace: false },
        { name: "beta", path: "/root/beta", isWorkspace: true },
      ],
    }

    const transport = createFakeTransport({
      browseDirectory: async (dirPath, signal) => {
        signals.push(signal)
        if (!dirPath || dirPath === "/root") {
          return rootResponse
        }
        if (dirPath === "/root/alpha") {
          return folderADeferred.promise
        }
        return folderBDeferred.promise
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    render(
      createElement(WorkspacePickerModal, {
        open: true,
        onOpenChange: noop,
        currentWorkspace: { path: "/root", name: "root", openedAt: "2026-01-01T00:00:00.000Z", initialized: true },
        recents: [],
        onOpenWorkspace: async () => {},
      }),
      { wrapper }
    )

    await waitFor(() => {
      expect(screen.getByText("alpha")).not.toBeNull()
      expect(screen.getByText("beta")).not.toBeNull()
    })

    // Rapidly click alpha then beta (parent/home buttons may disable while browsing, so verify rapid clicks on folder items / direct calls).
    // Click alpha -> triggers browse("/root/alpha"); before it settles, rerender or click beta before unmount.
    const alphaBtn = screen.getByRole("button", { name: /alpha/i })
    const betaBtn = screen.getByRole("button", { name: /beta/i })

    act(() => {
      fireEvent.click(alphaBtn)
      fireEvent.click(betaBtn)
    })

    // Alpha's AbortSignal should have been aborted when beta started.
    expect(signals[1]).toMatchObject({ aborted: true })

    await act(async () => {
      folderBDeferred.resolve({
        currentPath: "/root/beta",
        parentPath: "/root",
        homePath: "/home/user",
        directories: [{ name: "inside-beta", path: "/root/beta/inside-beta", isWorkspace: false }],
      })
    })

    await waitFor(() => {
      expect(screen.getByText("inside-beta")).not.toBeNull()
    })

    // Late alpha response resolves AFTER beta and must be discarded.
    await act(async () => {
      folderADeferred.resolve({
        currentPath: "/root/alpha",
        parentPath: "/root",
        homePath: "/home/user",
        directories: [{ name: "stale-alpha-child", path: "/root/alpha/stale-alpha-child", isWorkspace: false }],
      })
    })

    expect(screen.getByText("inside-beta")).not.toBeNull()
    expect(screen.queryByText("stale-alpha-child")).toBeNull()
  })

  it("navigates to a typed or pasted path on Enter without opening the workspace", async () => {
    const onOpenWorkspace = vi.fn<(path: string) => Promise<void>>(async () => {})
    const browsedPaths: Array<string | undefined> = []
    const transport = createFakeTransport({
      browseDirectory: async dirPath => {
        browsedPaths.push(dirPath)
        if (dirPath === "/tmp/projects") {
          return {
            currentPath: "/tmp/projects",
            parentPath: "/tmp",
            homePath: "/home/user",
            directories: [{ name: "blog", path: "/tmp/projects/blog", isWorkspace: true }],
            files: [{ name: "README.md", path: "/tmp/projects/README.md" }],
          }
        }
        return {
          currentPath: "/root",
          parentPath: "/",
          homePath: "/home/user",
          directories: [],
          files: [],
        }
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    render(
      createElement(WorkspacePickerModal, {
        open: true,
        onOpenChange: noop,
        currentWorkspace: { path: "/root", name: "root", openedAt: "2026-01-01T00:00:00.000Z", initialized: true },
        recents: [],
        onOpenWorkspace,
      }),
      { wrapper }
    )

    const input = await screen.findByLabelText("Folder or Markdown file path")
    fireEvent.change(input, { target: { value: "/tmp/projects" } })
    fireEvent.submit(input.closest("form")!)

    await waitFor(() => {
      expect(screen.getByText("blog")).not.toBeNull()
      expect(screen.getByText("README.md")).not.toBeNull()
    })
    expect(browsedPaths).toContain("/tmp/projects")
    expect(onOpenWorkspace).not.toHaveBeenCalled()
  })

  it("opens raster images without calling readFile and preserves extensions on rename", async () => {
    const readFileCalls: string[] = []
    const moveCalls: Array<{ from: string; to: string }> = []
    const transport = createFakeTransport({
      getWorkspace: async () => makeWorkspaceState("/ws", ["note.md", "hero.png"]),
      readFile: async filePath => {
        readFileCalls.push(filePath)
        return makeFile(filePath, "# Note\n", "h_note")
      },
      moveEntry: async (from, to) => {
        moveCalls.push({ from, to })
        return { from, to }
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useWorkspace(), { wrapper })
    await waitFor(() => {
      expect(result.current.isLoadingWorkspace).toBe(false)
    })

    await act(async () => {
      await result.current.selectFile("hero.png")
    })

    expect(result.current.activeFilePath).toBe("hero.png")
    expect(result.current.activeFile).toBeNull()
    expect(result.current.openTabs).toContain("hero.png")
    expect(readFileCalls).toEqual([])

    await act(async () => {
      await result.current.renameEntry("hero.png", "banner")
    })

    expect(moveCalls).toEqual([{ from: "hero.png", to: "banner.png" }])
    expect(result.current.activeFilePath).toBe("banner.png")
    expect(result.current.activeFile).toBeNull()
  })
})
