import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SettingsResponse } from "@shared/api-contracts"
import type { StudioSettings } from "@shared/domain-types"
import { DEFAULT_STUDIO_SETTINGS, EDITOR_MONO_FONT_CSS, mergeStudioSettings } from "@shared/settings-schema"
import { useSettings } from "@/hooks/use-settings"
import { SseEventBus } from "@/lib/sse-event-bus"
import { applyStudioSettingsToDocument } from "@/lib/themes"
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

function makeSettingsResponse(settings: StudioSettings, overrides: Partial<SettingsResponse> = {}): SettingsResponse {
  return {
    settings,
    globalSettingsPath: "/home/user/.config/loreloom/settings.json",
    workspaceSettingsPath: "/ws-a/.loreloom/settings.json",
    hasWorkspaceOverrides: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

describe("useSettings concurrency and SSE guard hardening", () => {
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

  it("does not let an interleaved SSE settings:updated frame clobber an in-flight updateSettings (§6-C5)", async () => {
    const initialSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { editor: { fontSize: 16 } })
    const savedSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { editor: { fontSize: 20 } })
    const staleSseSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { editor: { fontSize: 15 } })
    const updateDeferred = createDeferred<SettingsResponse>()

    const transport = createFakeTransport({
      getSettings: async () => makeSettingsResponse(initialSettings),
      updateSettings: async () => updateDeferred.promise,
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useSettings({ workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
      expect(result.current.settings.editor.fontSize).toBe(16)
    })

    let updatePromise: Promise<SettingsResponse | null> | undefined = undefined
    act(() => {
      updatePromise = result.current.updateSettings({ editor: { fontSize: 20 } })
    })

    // Optimistic update applied immediately.
    expect(result.current.settings.editor.fontSize).toBe(20)
    expect(result.current).toMatchObject({ isSaving: true })

    // Stale SSE frame from an earlier write arrives while updateSettings is still in flight.
    act(() => {
      result.current.handleSettingsUpdated({
        settings: staleSseSettings,
        scope: "global",
        timestamp: "2026-01-01T00:00:01.000Z",
      })
    })

    // In-flight optimistic edit must NOT be clobbered by the stale SSE frame.
    expect(result.current.settings.editor.fontSize).toBe(20)

    await act(async () => {
      updateDeferred.resolve(makeSettingsResponse(savedSettings))
      await updatePromise
    })

    expect(result.current.isSaving).toBe(false)
    expect(result.current.settings.editor.fontSize).toBe(20)
  })

  it("rolls back to the last server-confirmed snapshot rather than an unpersisted optimistic edit when overlapping mutations fail (NEW-7)", async () => {
    const confirmedSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { editor: { fontSize: 16 } })
    const firstDeferred = createDeferred<SettingsResponse>()
    const secondDeferred = createDeferred<SettingsResponse>()
    let updateCallCount = 0

    const transport = createFakeTransport({
      getSettings: async () => makeSettingsResponse(confirmedSettings),
      updateSettings: async () => {
        updateCallCount += 1
        return updateCallCount === 1 ? firstDeferred.promise : secondDeferred.promise
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result } = renderHook(() => useSettings({ workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
      expect(result.current.settings.editor.fontSize).toBe(16)
    })

    let p1: Promise<SettingsResponse | null> | undefined = undefined
    let p2: Promise<SettingsResponse | null> | undefined = undefined
    act(() => {
      p1 = result.current.updateSettings({ editor: { fontSize: 18 } })
      p2 = result.current.updateSettings({ editor: { fontSize: 20 } })
    })

    expect(result.current.settings.editor.fontSize).toBe(20)

    // First write fails (never persisted), then second write also fails.
    await act(async () => {
      firstDeferred.reject(new Error("Disk full on first write"))
      await p1
    })

    await act(async () => {
      secondDeferred.reject(new Error("Disk full on second write"))
      await p2
    })

    // Must roll back to confirmed server state (16), NEVER unpersisted optimistic first edit (18).
    expect(result.current.settings.editor.fontSize).toBe(16)
    expect(result.current.isSaving).toBe(false)
    expect(result.current.error).toContain("Disk full on second write")
  })

  it("resyncs settings on SSE reconnect and refreshes workspace override metadata on workspace-scope SSE frames", async () => {
    const initialSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { theme: "obsidian" })
    const workspaceOverrideSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { theme: "warm-paper" })
    let getCount = 0

    const transport = createFakeTransport({
      getSettings: async () => {
        getCount += 1
        if (getCount === 1) {
          return makeSettingsResponse(initialSettings, { hasWorkspaceOverrides: false })
        }
        return makeSettingsResponse(workspaceOverrideSettings, {
          hasWorkspaceOverrides: true,
          workspaceSettingsPath: "/ws-a/.loreloom/settings.json",
        })
      },
    })
    const sseBus = new SseEventBus(transport)
    const wrapper = createClientTestWrapper({ transport, sseBus, autoStartSse: true })

    const { result } = renderHook(() => useSettings({ workspacePath: "/ws-a" }), { wrapper })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
      expect(result.current.settings.theme).toBe("obsidian")
      expect(result.current.hasWorkspaceOverrides).toBe(false)
    })

    // Workspace-scoped SSE update refreshes metadata so hasWorkspaceOverrides stays accurate.
    act(() => {
      result.current.handleSettingsUpdated({
        settings: workspaceOverrideSettings,
        scope: "workspace",
        timestamp: "2026-01-01T00:00:01.000Z",
      })
    })

    await waitFor(() => {
      expect(result.current.settings.theme).toBe("warm-paper")
      expect(result.current).toMatchObject({ hasWorkspaceOverrides: true })
    })

    const countBeforeReconnect = getCount
    const source = transport.getLatestEventSource()!
    act(() => {
      source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:02.000Z" })
      source.emitError()
      source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:05.000Z" })
    })

    await waitFor(() => {
      expect(getCount).toBeGreaterThan(countBeforeReconnect)
    })
  })

  it("applies --ui-scale in browser mode, delegates native zoomFactor in Electron, and sets shared content font variables", () => {
    const zoomedSettings = mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, {
      editor: { uiScale: 125, monoFontFamily: "typewriter", fontSize: 18 },
    })

    // Browser mode: applies --ui-scale directly on documentElement alongside rem-based content sizes.
    delete window.loreloomDesktop
    applyStudioSettingsToDocument(zoomedSettings)

    const rootStyle = document.documentElement.style
    expect(rootStyle.getPropertyValue("--ui-scale")).toBe("1.25")
    expect(rootStyle.getPropertyValue("--editor-mono-font-family")).toBe(EDITOR_MONO_FONT_CSS.typewriter)
    expect(rootStyle.getPropertyValue("--editor-font-size")).toBe("1.125rem")
    expect(rootStyle.getPropertyValue("--editor-mono-font-size")).toBe("1rem")

    // Electron mode: pins CSS --ui-scale to 1 and forwards native zoom factor over IPC bridge.
    const setZoomFactor = vi.fn<(factor: number) => Promise<void>>(async () => undefined)
    window.loreloomDesktop = {
      isElectron: true,
      platform: "linux",
      pickFolder: async () => null,
      getBackendState: async () => ({
        target: { kind: "local" },
        url: "http://127.0.0.1:41001",
        port: 41001,
        platform: "linux",
        wslSupported: false,
        switching: false,
        status: "running",
        crashError: null,
      }),
      listWslDistros: async () => ({ supported: false, distros: [], error: null }),
      switchBackend: async () => {
        throw new Error("not implemented")
      },
      setZoomFactor,
      onBackendStateChanged: () => noop,
    }

    try {
      applyStudioSettingsToDocument(zoomedSettings)
      expect(rootStyle.getPropertyValue("--ui-scale")).toBe("1")
      expect(setZoomFactor).toHaveBeenCalledExactlyOnceWith(1.25)
    } finally {
      delete window.loreloomDesktop
    }
  })
})
