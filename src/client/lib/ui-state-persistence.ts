import type { UiStateResponse, UpdateUiStateRequest } from "@shared/api-contracts"
import type { LoreloomTransport } from "@/lib/api"

const inFlightUiStateReads = new WeakMap<LoreloomTransport, Promise<UiStateResponse | null>>()

/**
 * Fetches `/api/ui-state` with offline-safe fallback (`null` on network/transport error)
 * and coalesces strictly concurrent in-flight reads sharing the same transport instance.
 */
export function fetchUiStateSafe(api: LoreloomTransport, signal?: AbortSignal): Promise<UiStateResponse | null> {
  if (signal?.aborted) {
    return Promise.resolve(null)
  }

  const existing = inFlightUiStateReads.get(api)
  if (existing && !signal) {
    return existing
  }

  const request = api
    .getUiState(signal)
    .catch(() => null)
    .finally(() => {
      if (inFlightUiStateReads.get(api) === request) {
        inFlightUiStateReads.delete(api)
      }
    })

  if (!signal) {
    inFlightUiStateReads.set(api, request)
  }
  return request
}

/**
 * Persists a partial patch to `/api/ui-state`, swallowing transient offline errors
 * so UI interactions remain responsive even while the backend is unreachable.
 */
export function patchUiStateSafe(api: LoreloomTransport, patch: UpdateUiStateRequest): Promise<UiStateResponse | null> {
  return api.updateUiState(patch).catch(() => null)
}

export interface DebouncedUiStatePatcher {
  schedule: (patch: UpdateUiStateRequest) => void
  flush: () => void
  cancel: () => void
}

/**
 * Coalesces rapid UI state mutations (such as panel resize drags) into a single
 * `PUT /api/ui-state` request once interaction settles.
 */
export function createDebouncedUiStatePatcher(api: LoreloomTransport, delayMs = 250): DebouncedUiStatePatcher {
  let timer: ReturnType<typeof setTimeout> | null = null
  let pendingPatch: UpdateUiStateRequest | null = null

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = (): void => {
    clearTimer()
    if (!pendingPatch) {
      return
    }
    const patch = pendingPatch
    pendingPatch = null
    void patchUiStateSafe(api, patch)
  }

  const schedule = (patch: UpdateUiStateRequest): void => {
    pendingPatch = {
      ...pendingPatch,
      ...patch,
      ...(patch.workspaces || pendingPatch?.workspaces
        ? {
            workspaces: {
              ...pendingPatch?.workspaces,
              ...patch.workspaces,
            },
          }
        : {}),
    }
    clearTimer()
    timer = setTimeout(flush, delayMs)
  }

  const cancel = (): void => {
    clearTimer()
    pendingPatch = null
  }

  return { schedule, flush, cancel }
}
