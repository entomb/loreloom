import { diffLines, diffWordsWithSpace } from "diff"
import type { Change } from "diff"

export interface UnifiedDiffRow {
  key: string
  kind: "context" | "add" | "remove"
  oldLine: number | null
  newLine: number | null
  text: string
  wordParts?: Change[]
}

export interface SplitDiffRow {
  key: string
  left: { line: number | null; text: string; kind: "context" | "remove" | "empty"; wordParts?: Change[] }
  right: { line: number | null; text: string; kind: "context" | "add" | "empty"; wordParts?: Change[] }
}

export interface DiffRowsResult {
  unified: UnifiedDiffRow[]
  split: SplitDiffRow[]
  additions: number
  deletions: number
}

/** Splits a `diffLines` chunk into individual LF-normalized lines without an artificial trailing empty entry. */
export function splitChangeIntoLines(value: string): string[] {
  if (value.length === 0) {
    return []
  }
  const normalized = value.replaceAll("\r\n", "\n")
  const lines = normalized.split("\n")
  // Strip the artificial trailing empty slot created when diffLines ends a full-line chunk with a newline.
  if (normalized.endsWith("\n") && lines[lines.length - 1] === "") {
    lines.pop()
  }
  return lines
}

/** Builds aligned unified and split diff rows with inline word-diff parts for adjacent remove+add blocks. */
export function buildDiffRows(originalText: string, proposedText: string): DiffRowsResult {
  const changes = diffLines(originalText, proposedText)
  const unified: UnifiedDiffRow[] = []
  const split: SplitDiffRow[] = []
  let oldLine = 1
  let newLine = 1
  let additions = 0
  let deletions = 0
  let rowIndex = 0

  for (let idx = 0; idx < changes.length; idx += 1) {
    const current = changes[idx]
    if (!current) {
      continue
    }

    // Pair adjacent remove+add blocks so split view aligns them side-by-side and inline prose gets word-level highlights.
    const next = changes[idx + 1]
    if (current.removed && next?.added) {
      const removedLines = splitChangeIntoLines(current.value)
      const addedLines = splitChangeIntoLines(next.value)
      deletions += removedLines.length
      additions += addedLines.length

      const pairCount = Math.max(removedLines.length, addedLines.length)
      const pairWordDiffs: Array<Change[] | undefined> = []

      for (let i = 0; i < pairCount; i += 1) {
        const leftText = removedLines[i]
        const rightText = addedLines[i]
        if (leftText !== undefined && rightText !== undefined) {
          pairWordDiffs.push(diffWordsWithSpace(leftText, rightText))
        } else {
          pairWordDiffs.push(undefined)
        }
      }

      for (let i = 0; i < removedLines.length; i += 1) {
        const text = removedLines[i] ?? ""
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "remove",
          oldLine: oldLine + i,
          newLine: null,
          text,
          wordParts: pairWordDiffs[i],
        })
      }

      for (let i = 0; i < addedLines.length; i += 1) {
        const text = addedLines[i] ?? ""
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "add",
          oldLine: null,
          newLine: newLine + i,
          text,
          wordParts: pairWordDiffs[i],
        })
      }

      for (let i = 0; i < pairCount; i += 1) {
        const leftText = removedLines[i]
        const rightText = addedLines[i]
        const wordParts = pairWordDiffs[i]
        split.push({
          key: `s-${rowIndex++}`,
          left:
            leftText !== undefined
              ? { line: oldLine + i, text: leftText, kind: "remove", wordParts }
              : { line: null, text: "", kind: "empty" },
          right:
            rightText !== undefined
              ? { line: newLine + i, text: rightText, kind: "add", wordParts }
              : { line: null, text: "", kind: "empty" },
        })
      }

      oldLine += removedLines.length
      newLine += addedLines.length
      idx += 1
      continue
    }

    const lines = splitChangeIntoLines(current.value)
    if (current.removed) {
      deletions += lines.length
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "remove",
          oldLine,
          newLine: null,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: oldLine, text, kind: "remove" },
          right: { line: null, text: "", kind: "empty" },
        })
        oldLine += 1
      }
    } else if (current.added) {
      additions += lines.length
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "add",
          oldLine: null,
          newLine,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: null, text: "", kind: "empty" },
          right: { line: newLine, text, kind: "add" },
        })
        newLine += 1
      }
    } else {
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "context",
          oldLine,
          newLine,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: oldLine, text, kind: "context" },
          right: { line: newLine, text, kind: "context" },
        })
        oldLine += 1
        newLine += 1
      }
    }
  }

  return { unified, split, additions, deletions }
}
