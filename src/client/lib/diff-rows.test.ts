import { describe, expect, it } from "vitest"
import { buildDiffRows, splitChangeIntoLines } from "@/lib/diff-rows"

describe("diff-rows", () => {
  it("normalizes CRLF and strips artificial trailing empty line in splitChangeIntoLines", () => {
    expect(splitChangeIntoLines("")).toEqual([])
    expect(splitChangeIntoLines("alpha\nbeta\n")).toEqual(["alpha", "beta"])
    expect(splitChangeIntoLines("alpha\r\nbeta\r\n")).toEqual(["alpha", "beta"])
    expect(splitChangeIntoLines("single-without-newline")).toEqual(["single-without-newline"])
    expect(splitChangeIntoLines("line-1\r\n\r\nline-3\r\n")).toEqual(["line-1", "", "line-3"])
  })

  it("aligns unified and split rows with inline word-diff highlights on paired remove+add lines", () => {
    const original = "## Intro\nThe old draft is slow.\nDone.\n"
    const proposed = "## Intro\nThe new draft is fast.\nDone.\n"

    const result = buildDiffRows(original, proposed)

    expect(result.additions).toBe(1)
    expect(result.deletions).toBe(1)

    expect(
      result.unified.map(row => ({ kind: row.kind, oldLine: row.oldLine, newLine: row.newLine, text: row.text }))
    ).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "## Intro" },
      { kind: "remove", oldLine: 2, newLine: null, text: "The old draft is slow." },
      { kind: "add", oldLine: null, newLine: 2, text: "The new draft is fast." },
      { kind: "context", oldLine: 3, newLine: 3, text: "Done." },
    ])

    expect(result.unified[1]?.wordParts).toBeDefined()
    expect(result.unified[2]?.wordParts).toEqual(result.unified[1]?.wordParts)
    const removedWords = result.unified[1]?.wordParts?.filter(part => part.removed).map(part => part.value)
    const addedWords = result.unified[2]?.wordParts?.filter(part => part.added).map(part => part.value)
    expect(removedWords).toEqual(["old", "slow"])
    expect(addedWords).toEqual(["new", "fast"])

    expect(result.split).toHaveLength(3)
    expect(result.split[0]).toMatchObject({
      left: { line: 1, kind: "context", text: "## Intro" },
      right: { line: 1, kind: "context", text: "## Intro" },
    })
    expect(result.split[1]).toMatchObject({
      left: { line: 2, kind: "remove", text: "The old draft is slow." },
      right: { line: 2, kind: "add", text: "The new draft is fast." },
    })
    expect(result.split[1]?.left.wordParts).toBeDefined()
    expect(result.split[1]?.right.wordParts).toBeDefined()
    expect(result.split[2]).toMatchObject({
      left: { line: 3, kind: "context", text: "Done." },
      right: { line: 3, kind: "context", text: "Done." },
    })
  })

  it("pads asymmetric multi-line replacements with empty split cells on the shorter side", () => {
    const moreRemoved = buildDiffRows("keep\nold-1\nold-2\nold-3\nend\n", "keep\nnew-1\nend\n")
    expect(moreRemoved.deletions).toBe(3)
    expect(moreRemoved.additions).toBe(1)
    expect(moreRemoved.split).toHaveLength(5)
    expect(moreRemoved.split[1]).toMatchObject({
      left: { line: 2, kind: "remove", text: "old-1" },
      right: { line: 2, kind: "add", text: "new-1" },
    })
    expect(moreRemoved.split[1]?.left.wordParts).toBeDefined()
    expect(moreRemoved.split[2]).toMatchObject({
      left: { line: 3, kind: "remove", text: "old-2" },
      right: { line: null, kind: "empty", text: "" },
    })
    expect(moreRemoved.split[2]?.left.wordParts).toBeUndefined()
    expect(moreRemoved.split[3]).toMatchObject({
      left: { line: 4, kind: "remove", text: "old-3" },
      right: { line: null, kind: "empty", text: "" },
    })
    expect(moreRemoved.split[4]).toMatchObject({
      left: { line: 5, kind: "context", text: "end" },
      right: { line: 3, kind: "context", text: "end" },
    })

    const moreAdded = buildDiffRows("keep\nold-1\nend\n", "keep\nnew-1\nnew-2\nnew-3\nend\n")
    expect(moreAdded.deletions).toBe(1)
    expect(moreAdded.additions).toBe(3)
    expect(moreAdded.split).toHaveLength(5)
    expect(moreAdded.split[1]).toMatchObject({
      left: { line: 2, kind: "remove", text: "old-1" },
      right: { line: 2, kind: "add", text: "new-1" },
    })
    expect(moreAdded.split[2]).toMatchObject({
      left: { line: null, kind: "empty", text: "" },
      right: { line: 3, kind: "add", text: "new-2" },
    })
    expect(moreAdded.split[3]).toMatchObject({
      left: { line: null, kind: "empty", text: "" },
      right: { line: 4, kind: "add", text: "new-3" },
    })
  })

  it("handles CRLF inputs and empty original or proposed texts cleanly", () => {
    const crlf = buildDiffRows("line a\r\nline b\r\n", "line a\r\nline c\r\n")
    expect(crlf.additions).toBe(1)
    expect(crlf.deletions).toBe(1)
    for (const row of crlf.unified) {
      expect(row.text).not.toContain("\r")
    }

    const addedOnly = buildDiffRows("", "## New Section\nFresh prose.\n")
    expect(addedOnly.additions).toBe(2)
    expect(addedOnly.deletions).toBe(0)
    expect(addedOnly.split.map(row => [row.left.kind, row.right.kind])).toEqual([
      ["empty", "add"],
      ["empty", "add"],
    ])

    const removedOnly = buildDiffRows("## Removed\nOld prose.\n", "")
    expect(removedOnly.additions).toBe(0)
    expect(removedOnly.deletions).toBe(2)
    expect(removedOnly.split.map(row => [row.left.kind, row.right.kind])).toEqual([
      ["remove", "empty"],
      ["remove", "empty"],
    ])

    const bothEmpty = buildDiffRows("", "")
    expect(bothEmpty).toEqual({ unified: [], split: [], additions: 0, deletions: 0 })
  })
})
