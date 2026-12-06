import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AgentChatResponse,
  AgentStatusResponse,
  UiStateResponse,
  UpdateUiStateRequest,
  WorkspaceFileResponse,
  WorkspaceStateResponse,
} from "@shared/api-contracts"
import type { BackendState, BackendTarget, DesktopBridge } from "@shared/desktop-types"
import { useAgentChat } from "@/hooks/use-agent-chat"
import { useDesktopBackend } from "@/hooks/use-desktop-backend"
import { useWorkspace } from "@/hooks/use-workspace"
import { resolveBestWorkspaceForOpenFile } from "@/lib/desktop-bridge"
import {
  CENTER_DIFF_REVIEW_PANEL_ID,
  CENTER_EDITOR_PANEL_ID,
  loadPersistedDiffReviewSplitLayout,
  persistDiffReviewSplitLayout,
} from "@/lib/diff-review-layout"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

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

function makeWorkspaceState(workspacePath: string | null, filePaths: string[]): WorkspaceStateResponse {
  return {
    workspace: workspacePath
      ? {
          path: workspacePath,
          name: workspacePath.split("/").filter(Boolean).pop() ?? "workspace",
          openedAt: "2026-01-01T00:00:00.000Z",
          initialized: true,
        }
      : null,
    tree: filePaths.map(filePath => ({
      path: filePath,
      name: filePath.split("/").pop() ?? filePath,
      kind: "file",
      parentPath: null,
    })),
    recents: [],
  }
}

function makeFile(path: string, content: string): WorkspaceFileResponse {
  return {
    path,
    content,
    mtimeMs: 1_700_000_000_000,
    hash: `h_${path}`,
  }
}

function makeAgentStatus(): AgentStatusResponse {
  return {
    state: "ready",
    reason: null,
    setupInstructions: null,
    binaryPath: "/usr/local/bin/opencode",
    serverUrl: "http://127.0.0.1:4096",
    runtimeVersion: "1.0.0",
    mcpStatus: "connected",
    providers: [{ id: "anthropic", name: "Anthropic", modelCount: 1, freeModelCount: 0 }],
    models: [
      {
        providerID: "google",
        providerName: "Google",
        modelID: "gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        recommended: true,
        free: true,
      },
      {
        providerID: "anthropic",
        providerName: "Anthropic",
        modelID: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        recommended: false,
        free: false,
      },
    ],
    defaultModel: { providerID: "google", modelID: "gemini-2.5-flash" },
    activeTurnPaths: [],
  }
}

function makeChatResponse(path: string): AgentChatResponse {
  return {
    path,
    articleId: "art_1",
    sessionId: null,
    isBusy: false,
    activeMessageId: null,
    messages: [],
    proposals: [],
  }
}

describe("Server-persisted UI state hydration across Electron port restarts (H7) & WSL crash recovery (§6-E2)", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      value: createMemoryLocalStorage(),
      configurable: true,
      writable: true,
    })
    delete window.loreloomDesktop
  })

  afterEach(() => {
    cleanup()
    delete window.loreloomDesktop
  })

  it("restores workspace, open tabs, recent files, active file, selected model, and diff split height from /api/ui-state with an empty localStorage", async () => {
    // Empty localStorage simulates a brand-new Electron random loopback port origin.
    expect(window.localStorage).toHaveLength(0)

    const serverUiState: UiStateResponse = {
      version: 1,
      lastWorkspacePath: "/writing/book",
      workspaces: {
        "/writing/book": {
          openTabs: ["outline.md", "chapter-2.md"],
          recentFilePaths: ["chapter-2.md", "outline.md"],
          lastActiveFilePath: "chapter-2.md",
        },
      },
      selectedAgentModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
      diffReviewSplitLayout: {
        [CENTER_EDITOR_PANEL_ID]: 30,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 70,
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    }

    const receivedPatches: UpdateUiStateRequest[] = []
    const transport = createFakeTransport({
      getUiState: async () => serverUiState,
      updateUiState: async patch => {
        receivedPatches.push(patch)
        return {
          ...serverUiState,
          ...(patch.lastWorkspacePath !== undefined ? { lastWorkspacePath: patch.lastWorkspacePath } : {}),
          ...(patch.selectedAgentModel !== undefined ? { selectedAgentModel: patch.selectedAgentModel } : {}),
          ...(patch.diffReviewSplitLayout !== undefined ? { diffReviewSplitLayout: patch.diffReviewSplitLayout } : {}),
        }
      },
      // Server starts with no workspace open yet -> client auto-reopens lastWorkspacePath from /api/ui-state.
      getWorkspace: async () => makeWorkspaceState(null, []),
      openWorkspace: async dirPath => makeWorkspaceState(dirPath, ["outline.md", "chapter-2.md", "notes.md"]),
      readFile: async filePath => makeFile(filePath, `# ${filePath}\n`),
      getAgentStatus: async () => makeAgentStatus(),
      getAgentChat: async filePath => makeChatResponse(filePath),
    })

    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    // 1. useWorkspace restores lastWorkspacePath, openTabs, recentFilePaths, and activeFilePath from /api/ui-state.
    const workspaceHook = renderHook(() => useWorkspace(), { wrapper })
    await waitFor(() => {
      expect(workspaceHook.result.current.isLoadingWorkspace).toBe(false)
      expect(workspaceHook.result.current.workspace?.path).toBe("/writing/book")
      expect(workspaceHook.result.current.activeFilePath).toBe("chapter-2.md")
    })
    expect(workspaceHook.result.current.openTabs).toEqual(["outline.md", "chapter-2.md"])
    expect(workspaceHook.result.current.recentFilePaths).toEqual(["chapter-2.md", "outline.md"])

    // Selecting another file persists via PUT /api/ui-state without writing workspace keys to localStorage.
    await act(async () => {
      await workspaceHook.result.current.selectFile("notes.md")
    })
    const persistedActiveFiles = receivedPatches.map(patch => patch.workspaces?.["/writing/book"]?.lastActiveFilePath)
    expect(persistedActiveFiles).toContain("notes.md")
    expect(window.localStorage).toHaveLength(0)

    // 2. useAgentChat restores selectedAgentModel from /api/ui-state and persists model changes via PUT /api/ui-state.
    const chatHook = renderHook(() => useAgentChat("chapter-2.md", { workspacePath: "/writing/book" }), { wrapper })
    await waitFor(() => {
      expect(chatHook.result.current.selectedModel).toEqual({
        providerID: "anthropic",
        modelID: "claude-sonnet-4",
      })
    })
    act(() => {
      chatHook.result.current.setSelectedModel({ providerID: "google", modelID: "gemini-2.5-flash" })
    })
    expect(receivedPatches).toContainEqual({
      selectedAgentModel: { providerID: "google", modelID: "gemini-2.5-flash" },
    })
    expect(window.localStorage).toHaveLength(0)

    // 3. Diff review split layout hydrates from and persists to /api/ui-state with empty localStorage.
    const hydratedLayout = await loadPersistedDiffReviewSplitLayout(transport)
    expect(hydratedLayout).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 30,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 70,
    })

    const savedLayout = await persistDiffReviewSplitLayout(transport, {
      [CENTER_EDITOR_PANEL_ID]: 45,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 55,
    })
    expect(savedLayout).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 45,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 55,
    })
    expect(receivedPatches).toContainEqual({
      diffReviewSplitLayout: {
        [CENTER_EDITOR_PANEL_ID]: 45,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 55,
      },
    })
  })

  it("subscribes useDesktopBackend to backend crash events and enables restarting the crashed WSL distro", async () => {
    const listeners = new Set<(state: BackendState) => void>()
    const initialState: BackendState = {
      target: { kind: "wsl", distro: "Ubuntu" },
      url: "http://127.0.0.1:42001",
      port: 42001,
      platform: "win32",
      wslSupported: true,
      switching: false,
      status: "running",
      crashError: null,
    }

    const switchBackendMock = vi.fn<(target: BackendTarget) => Promise<BackendState>>(async target => ({
      target,
      url: "http://127.0.0.1:42009",
      port: 42009,
      platform: "win32",
      wslSupported: true,
      switching: false,
      status: "running",
      crashError: null,
    }))

    const fakeBridge: DesktopBridge = {
      isElectron: true,
      platform: "win32",
      pickFolder: async () => null,
      getBackendState: async () => initialState,
      listWslDistros: async () => ({ supported: true, distros: ["Ubuntu"], error: null }),
      switchBackend: switchBackendMock,
      setZoomFactor: async () => undefined,
      consumePendingOpenFile: async () => null,
      onOpenFile: () => () => {},
      onBackendStateChanged: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    window.loreloomDesktop = fakeBridge

    const { result } = renderHook(() => useDesktopBackend())

    await waitFor(() => {
      expect(result.current.backendState?.url).toBe("http://127.0.0.1:42001")
    })
    expect(result.current.isCrashed).toBe(false)

    // Main process pushes unexpected WSL crash state.
    act(() => {
      for (const listener of listeners) {
        listener({
          ...initialState,
          url: "",
          port: 0,
          status: "crashed",
          crashError: "WSL backend (Ubuntu) exited unexpectedly (code 1).",
        })
      }
    })

    expect({ isCrashed: result.current.isCrashed }).toEqual({ isCrashed: true })
    expect(result.current.crashError).toMatch(/exited unexpectedly/)

    // Clicking "Restart WSL backend" invokes switchBackend even though target is still WSL (Ubuntu).
    await act(async () => {
      await result.current.restartBackend()
    })

    expect(switchBackendMock).toHaveBeenCalledWith({ kind: "wsl", distro: "Ubuntu" })
    expect(result.current.isCrashed).toBe(false)
    expect(result.current.backendState?.url).toBe("http://127.0.0.1:42009")
  })

  it("resolves OS Open With file targets against active workspace, deepest recent workspace, or fallback folder", () => {
    const recents = [
      { path: "/home/jt/writing", name: "writing", lastOpenedAt: "2026-01-01T00:00:00.000Z" },
      { path: "/home/jt/writing/blog", name: "blog", lastOpenedAt: "2026-01-02T00:00:00.000Z" },
    ]
    const target = {
      absoluteFilePath: "/home/jt/writing/blog/posts/intro.md",
      workspacePath: "/home/jt/writing/blog/posts",
      relativeFilePath: "intro.md",
    }

    expect(resolveBestWorkspaceForOpenFile(target, "/home/jt/writing/blog", recents)).toEqual({
      workspacePath: "/home/jt/writing/blog",
      filePath: "posts/intro.md",
      needsWorkspaceSwitch: false,
    })
    expect(resolveBestWorkspaceForOpenFile(target, "/home/jt/other", recents)).toEqual({
      workspacePath: "/home/jt/writing/blog",
      filePath: "posts/intro.md",
      needsWorkspaceSwitch: true,
    })
    expect(
      resolveBestWorkspaceForOpenFile(
        {
          absoluteFilePath: "/tmp/scratch/note.md",
          workspacePath: "/tmp/scratch",
          relativeFilePath: "note.md",
        },
        "/home/jt/other",
        recents
      )
    ).toEqual({
      workspacePath: "/tmp/scratch",
      filePath: "note.md",
      needsWorkspaceSwitch: true,
    })

    // Folder CLI targets (`relativeFilePath: null`) switch directly to the folder workspace.
    expect(
      resolveBestWorkspaceForOpenFile(
        {
          absoluteFilePath: "/home/jt/writing/blog",
          workspacePath: "/home/jt/writing/blog",
          relativeFilePath: null,
        },
        "/home/jt/other",
        recents
      )
    ).toEqual({
      workspacePath: "/home/jt/writing/blog",
      filePath: null,
      needsWorkspaceSwitch: true,
    })
    expect(
      resolveBestWorkspaceForOpenFile(
        {
          absoluteFilePath: "/home/jt/writing/blog",
          workspacePath: "/home/jt/writing/blog",
          relativeFilePath: null,
        },
        "/home/jt/writing/blog",
        recents
      )
    ).toEqual({
      workspacePath: "/home/jt/writing/blog",
      filePath: null,
      needsWorkspaceSwitch: false,
    })
  })
})
