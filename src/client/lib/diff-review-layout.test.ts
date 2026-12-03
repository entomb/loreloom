import { describe, expect, it } from "vitest"
import {
  CENTER_DIFF_REVIEW_PANEL_ID,
  CENTER_EDITOR_PANEL_ID,
  DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT,
  DIFF_REVIEW_SPLIT_STORAGE_KEY,
  clearDiffReviewSplitLayout,
  loadDiffReviewSplitLayout,
  normalizeDiffReviewSplitLayout,
  saveDiffReviewSplitLayout,
} from "@/lib/diff-review-layout"
import type { DiffReviewLayoutStorage } from "@/lib/diff-review-layout"

function createMemoryStorage(initial?: Record<string, string>): DiffReviewLayoutStorage & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    map,
    getItem(key: string): string | null {
      return map.get(key) ?? null
    },
    setItem(key: string, value: string): void {
      map.set(key, value)
    },
    removeItem(key: string): void {
      map.delete(key)
    },
  }
}

describe("diff-review-layout", () => {
  it("falls back to default layout when storage is empty or unavailable", () => {
    expect(loadDiffReviewSplitLayout(null)).toEqual(DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT)
    expect(loadDiffReviewSplitLayout(createMemoryStorage())).toEqual(DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT)
  })

  it("clamps stored sizes to valid editor and diff bounds", () => {
    expect(
      normalizeDiffReviewSplitLayout({
        [CENTER_EDITOR_PANEL_ID]: 5,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 95,
      })
    ).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 15,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 85,
    })

    expect(
      normalizeDiffReviewSplitLayout({
        [CENTER_EDITOR_PANEL_ID]: 92,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 8,
      })
    ).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 82,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 18,
    })
  })

  it("rejects malformed or non-finite layouts", () => {
    expect(normalizeDiffReviewSplitLayout(null)).toBeNull()
    expect(normalizeDiffReviewSplitLayout([])).toBeNull()
    expect(normalizeDiffReviewSplitLayout({ [CENTER_EDITOR_PANEL_ID]: 50 })).toBeNull()
    expect(
      normalizeDiffReviewSplitLayout({
        [CENTER_EDITOR_PANEL_ID]: Number.NaN,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 50,
      })
    ).toBeNull()
    expect(
      normalizeDiffReviewSplitLayout({
        [CENTER_EDITOR_PANEL_ID]: -10,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 110,
      })
    ).toBeNull()

    const corrupted = createMemoryStorage({ [DIFF_REVIEW_SPLIT_STORAGE_KEY]: "{not-json" })
    expect(loadDiffReviewSplitLayout(corrupted)).toEqual(DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT)
  })

  it("persists, reloads, and clears dragged split heights", () => {
    const storage = createMemoryStorage()
    const saved = saveDiffReviewSplitLayout(
      {
        [CENTER_EDITOR_PANEL_ID]: 28.4,
        [CENTER_DIFF_REVIEW_PANEL_ID]: 71.6,
      },
      storage
    )

    expect(saved).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 28.4,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 71.6,
    })
    expect(loadDiffReviewSplitLayout(storage)).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 28.4,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 71.6,
    })

    clearDiffReviewSplitLayout(storage)
    expect(loadDiffReviewSplitLayout(storage)).toEqual(DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT)
  })

  it("handles throwing localStorage gracefully", () => {
    const throwingStorage: DiffReviewLayoutStorage = {
      getItem() {
        throw new Error("SecurityError")
      },
      setItem() {
        throw new Error("QuotaExceededError")
      },
      removeItem() {
        throw new Error("SecurityError")
      },
    }

    expect(loadDiffReviewSplitLayout(throwingStorage)).toEqual(DEFAULT_DIFF_REVIEW_SPLIT_LAYOUT)
    expect(
      saveDiffReviewSplitLayout(
        {
          [CENTER_EDITOR_PANEL_ID]: 35,
          [CENTER_DIFF_REVIEW_PANEL_ID]: 65,
        },
        throwingStorage
      )
    ).toEqual({
      [CENTER_EDITOR_PANEL_ID]: 35,
      [CENTER_DIFF_REVIEW_PANEL_ID]: 65,
    })
    expect(() => clearDiffReviewSplitLayout(throwingStorage)).not.toThrow()
  })
})
