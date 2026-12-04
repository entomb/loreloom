import type { LoreloomTransport } from "@/lib/api"
import { fetchUiStateSafe, patchUiStateSafe } from "@/lib/ui-state-persistence"

export const DIFF_REVIEW_SPLIT_STORAGE_KEY = "loreloom:diff-review-split-v1"
export const CENTER_EDITOR_PANEL_ID = "center-editor"
export const CENTER_DIFF_REVIEW_PANEL_ID = "center-diff-review"

export const MIN_DIFF_EDITOR_PERCENT = 15
export const MIN_DIFF_REVIEW_PERCENT = 18
export const MAX_DIFF_REVIEW_PERCENT = 85

export const DEFAULT_DIFF_EDITOR_PERCENT = 42
export const DEFAULT_DIFF_REVIEW_PERCENT = 58

export type DiffReviewSplitLayout = {
  [CENTER_EDITOR_PANEL_ID]: number
  [CENTER_DIFF_REVIEW_PANEL_ID]: number
}

export const DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT: DiffReviewSplitLayout = {
  [CENTER_EDITOR_PANEL_ID]: DEFAULT_DIFF_EDITOR_PERCENT,
  [CENTER_DIFF_REVIEW_PANEL_ID]: DEFAULT_DIFF_REVIEW_PERCENT,
}

export type DiffReviewLayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function getBrowserLocalStorage(): DiffReviewLayoutStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Validates and clamps a persisted or reported `loreloom-center-diff-split` layout so both panels
 * remain within `[15%, 82%]` (editor) and `[18%, 85%]` (diff review) and sum to `100%`.
 */
export function normalizeDiffReviewSplitLayout(raw: unknown): DiffReviewSplitLayout | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null
  }

  const record = raw as Record<string, unknown>
  const editorSize = record[CENTER_EDITOR_PANEL_ID]
  const diffSize = record[CENTER_DIFF_REVIEW_PANEL_ID]

  if (
    typeof editorSize !== "number" ||
    !Number.isFinite(editorSize) ||
    typeof diffSize !== "number" ||
    !Number.isFinite(diffSize)
  ) {
    return null
  }

  if (editorSize < 0 || diffSize < 0 || editorSize + diffSize <= 0) {
    return null
  }

  const total = editorSize + diffSize
  const rawDiffPercent = (diffSize / total) * 100
  const clampedDiffPercent = Math.min(MAX_DIFF_REVIEW_PERCENT, Math.max(MIN_DIFF_REVIEW_PERCENT, rawDiffPercent))
  const diffPercent = roundPercent(clampedDiffPercent)
  const editorPercent = roundPercent(100 - diffPercent)

  return {
    [CENTER_EDITOR_PANEL_ID]: editorPercent,
    [CENTER_DIFF_REVIEW_PANEL_ID]: diffPercent,
  }
}

/** Loads the saved pending diff split layout from `localStorage`, falling back cleanly on error or invalid data. */
export function loadDiffReviewSplitLayout(
  storage: DiffReviewLayoutStorage | null = getBrowserLocalStorage()
): DiffReviewSplitLayout {
  if (!storage) {
    return { ...DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT }
  }

  try {
    const raw = storage.getItem(DIFF_REVIEW_SPLIT_STORAGE_KEY)
    if (!raw) {
      return { ...DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT }
    }
    const parsed: unknown = JSON.parse(raw)
    return normalizeDiffReviewSplitLayout(parsed) ?? { ...DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT }
  } catch {
    return { ...DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT }
  }
}

/** Validates, clamps, and persists the pending diff split layout to `localStorage`. */
export function saveDiffReviewSplitLayout(
  layout: unknown,
  storage: DiffReviewLayoutStorage | null = getBrowserLocalStorage()
): DiffReviewSplitLayout | null {
  const normalized = normalizeDiffReviewSplitLayout(layout)
  if (!normalized) {
    return null
  }

  if (storage) {
    try {
      storage.setItem(DIFF_REVIEW_SPLIT_STORAGE_KEY, JSON.stringify(normalized))
    } catch {
      // Ignore storage quota or security restrictions so resizing stays responsive in-memory.
    }
  }

  return normalized
}

/** Clears any saved pending diff split height from `localStorage`. */
export function clearDiffReviewSplitLayout(storage: DiffReviewLayoutStorage | null = getBrowserLocalStorage()): void {
  if (!storage) {
    return
  }

  try {
    storage.removeItem(DIFF_REVIEW_SPLIT_STORAGE_KEY)
  } catch {
    // Ignore storage restrictions.
  }
}

/**
 * Hydrates the pending diff split layout from server-persisted `/api/ui-state`,
 * falling back cleanly to legacy `localStorage` or factory defaults when unavailable.
 */
export async function loadPersistedDiffReviewSplitLayout(
  api: LoreloomTransport,
  signal?: AbortSignal,
  storage: DiffReviewLayoutStorage | null = getBrowserLocalStorage()
): Promise<DiffReviewSplitLayout> {
  const uiState = await fetchUiStateSafe(api, signal)
  const fromServer = normalizeDiffReviewSplitLayout(uiState?.diffReviewSplitLayout)
  if (fromServer) {
    return fromServer
  }
  return loadDiffReviewSplitLayout(storage)
}

/** Validates, clamps, and persists the pending diff split layout via `PUT /api/ui-state`. */
export async function persistDiffReviewSplitLayout(
  api: LoreloomTransport,
  layout: unknown
): Promise<DiffReviewSplitLayout | null> {
  const normalized = normalizeDiffReviewSplitLayout(layout)
  if (!normalized) {
    return null
  }
  await patchUiStateSafe(api, { diffReviewSplitLayout: normalized })
  return normalized
}

/** Clears persisted diff split height in `/api/ui-state` and any legacy `localStorage` entry. */
export async function clearPersistedDiffReviewSplitLayout(
  api: LoreloomTransport,
  storage: DiffReviewLayoutStorage | null = getBrowserLocalStorage()
): Promise<void> {
  clearDiffReviewSplitLayout(storage)
  await patchUiStateSafe(api, { diffReviewSplitLayout: null })
}
