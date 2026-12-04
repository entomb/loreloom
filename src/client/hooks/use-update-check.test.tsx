import { StrictMode, createElement } from "react"
import type { ReactNode } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import type { UpdateCheckResponse } from "@shared/api-contracts"
import type { UpdateSettings } from "@shared/domain-types"
import { useUpdateCheck } from "@/hooks/use-update-check"
import { LoreloomClientProvider } from "@/lib/api-context"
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

function makeUpdateResponse(version: string, overrides: Partial<UpdateCheckResponse> = {}): UpdateCheckResponse {
  return {
    status: "update-available",
    currentVersion: "0.3.0",
    latest: {
      version,
      tagName: `v${version}`,
      name: `Loreloom ${version}`,
      releaseUrl: `https://example.invalid/releases/v${version}`,
      publishedAt: "2026-01-01T00:00:00.000Z",
      prerelease: version.includes("-"),
      notes: "Release notes",
      assets: [],
      recommendedAsset: null,
    },
    checkedAt: "2026-01-01T00:00:00.000Z",
    cached: false,
    error: null,
    ...overrides,
  }
}

describe("useUpdateCheck loading teardown and StrictMode startup", () => {
  afterEach(() => {
    cleanup()
  })

  it("does not leave isChecking stuck true when toggling includePrereleases supersedes checkNow (§6-C4)", async () => {
    const manualDeferred = createDeferred<UpdateCheckResponse>()
    const prereleaseDeferred = createDeferred<UpdateCheckResponse>()
    let checkCalls = 0

    const transport = createFakeTransport({
      checkForUpdates: async () => {
        checkCalls += 1
        return checkCalls === 1 ? manualDeferred.promise : prereleaseDeferred.promise
      },
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const baseSettings: UpdateSettings = {
      checkOnStartup: false,
      includePrereleases: false,
      dismissedVersion: null,
    }

    const { result, rerender } = renderHook(
      ({ settings }: { settings: UpdateSettings }) =>
        useUpdateCheck({
          settings,
          isLoadingSettings: false,
          currentVersion: "0.3.0",
          onDismissVersion: async () => {},
        }),
      {
        wrapper,
        initialProps: { settings: baseSettings },
      }
    )

    let manualPromise: Promise<UpdateCheckResponse | null> | undefined = undefined
    act(() => {
      manualPromise = result.current.checkNow()
    })
    expect(result.current).toMatchObject({ isChecking: true })

    // Toggle includePrereleases while checkNow() is still pending.
    rerender({
      settings: {
        ...baseSettings,
        includePrereleases: true,
      },
    })

    // Resolve the prerelease check, then resolve the superseded manual check.
    await act(async () => {
      prereleaseDeferred.resolve(makeUpdateResponse("0.4.0-beta.1"))
    })

    await act(async () => {
      manualDeferred.resolve(makeUpdateResponse("0.3.1"))
      await manualPromise
    })

    await waitFor(() => {
      expect(result.current.isChecking).toBe(false)
      expect(result.current.updateInfo?.latest?.version).toBe("0.4.0-beta.1")
    })
  })

  it("completes one startup check under React.StrictMode instead of silently aborting (NEW-9)", async () => {
    const signals: Array<AbortSignal | undefined> = []
    const deferreds: Array<Deferred<UpdateCheckResponse>> = []
    const transport = createFakeTransport({
      checkForUpdates: async (_options, signal) => {
        signals.push(signal)
        const deferred = createDeferred<UpdateCheckResponse>()
        deferreds.push(deferred)
        signal?.addEventListener(
          "abort",
          () => {
            deferred.reject(new DOMException("Aborted", "AbortError"))
          },
          { once: true }
        )
        return deferred.promise
      },
    })

    function StrictWrapper({ children }: { children: ReactNode }) {
      return createElement(
        StrictMode,
        null,
        createElement(LoreloomClientProvider, { api: transport, autoStartSse: false }, children)
      )
    }

    const { result } = renderHook(
      () =>
        useUpdateCheck({
          settings: {
            checkOnStartup: true,
            includePrereleases: false,
            dismissedVersion: null,
          },
          isLoadingSettings: false,
          currentVersion: "0.3.0",
          onDismissVersion: async () => {},
        }),
      { wrapper: StrictWrapper, reactStrictMode: true }
    )

    // Mount #1 was aborted by StrictMode cleanup; Mount #2 started a fresh active request.
    expect(signals).toHaveLength(2)
    expect(signals[0]).toMatchObject({ aborted: true })
    expect(signals[1]?.aborted).toBe(false)

    await act(async () => {
      deferreds[1]?.resolve(makeUpdateResponse("0.4.0"))
    })

    await waitFor(() => {
      expect(result.current.updateInfo?.latest?.version).toBe("0.4.0")
    })
    expect(result.current.isChecking).toBe(false)
  })
})
