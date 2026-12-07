import crypto from "node:crypto"
import type { ParsedMarkdownSection } from "../../shared/domain-types.js"
import { formatSectionMarker, parseSectionMarkerLine } from "../../shared/domain-types.js"

/** Parsed structural view of a plain Markdown article. */
export interface ParsedMarkdownDocument {
  /** Top-level `# H1` article title text (without `# `), or null if absent. */
  title: string | null
  /** Exact raw `# H1` line from the file when a single top H1 title was detected. */
  rawTitleLine: string | null
  /** 1-based line number of the top `# H1` title line, or null if absent. */
  titleLine: number | null
  /** Trimmed prose appearing before the first section heading (excluding the top `# H1` line). */
  preamble: string
  /** Exact raw block before the first section heading (preserves H1 + preamble verbatim on reorder). */
  rawHeaderBlock: string
  /** Ordered heading sections (`H2`–`H6`, or `H1`–`H6` when multiple H1 headings exist). */
  sections: ParsedMarkdownSection[]
  /** Predominant newline sequence in the source file. */
  lineEnding: "\n" | "\r\n"
  /** Whether the original input ended with a trailing newline. */
  trailingNewline: boolean
  /** Whether the original input started with a UTF-8 BOM (`\uFEFF`). */
  hasBom: boolean
}

interface RawHeading {
  lineIndex: number
  level: number
  text: string
}

interface ActiveFence {
  char: "`" | "~"
  length: number
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
/** Matches any ATX heading line (`#`–`######`) with optional text. */
export const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const TRAILING_HASHES_RE = /[ \t]+#+[ \t]*$/
const FRONT_MATTER_OPEN_RE = /^---[ \t]*$/
const FRONT_MATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/

/** Canonical single-line ATX heading regex shared across section extraction and proposal helpers. */
export const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/

/** Extracts the leading ATX heading or `<!-- section: Title -->` marker text from a Markdown section block, or null if absent. */
export function extractLeadingHeadingText(markdown: string): string | null {
  const withoutBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  const firstLine = withoutBom.replaceAll("\r\n", "\n").trimStart().split("\n")[0] ?? ""
  const markerTitle = parseSectionMarkerLine(firstLine)
  if (markerTitle !== null) {
    return markerTitle
  }
  const match = ATX_HEADING_LINE_RE.exec(firstLine)
  if (!match?.[1]) {
    return null
  }
  const heading = match[1].trim()
  return heading.length > 0 ? heading : null
}

/**
 * Ensures proposed section Markdown always retains the expected leading marker:
 * `<!-- section: Title -->` for untitled `P` sections (`headingLevel === 0`), or an ATX `#` heading (`1`–`6`).
 */
export function ensureSectionHeading(markdown: string, headingLevel: number, headingText: string): string {
  const withoutBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  const normalized = withoutBom.replaceAll("\r\n", "\n")
  const trimmedStart = normalized.trimStart()
  const firstNewline = trimmedStart.indexOf("\n")
  const firstNonEmptyLine = firstNewline === -1 ? trimmedStart : trimmedStart.slice(0, firstNewline)
  const restAfterFirstLine = firstNewline === -1 ? "" : trimmedStart.slice(firstNewline + 1).trim()
  const safeTitle = headingText.trim() || "Untitled section"

  if (headingLevel === 0) {
    if (parseSectionMarkerLine(firstNonEmptyLine) !== null) {
      return markdown
    }
    const markerLine = formatSectionMarker(safeTitle)
    // Strip an accidental ATX heading if the AI added one to an untitled `P` section.
    if (ATX_HEADING_LINE_RE.test(firstNonEmptyLine)) {
      return restAfterFirstLine.length > 0 ? `${markerLine}\n\n${restAfterFirstLine}` : markerLine
    }
    const trimmedBody = normalized.trim()
    return trimmedBody.length > 0 ? `${markerLine}\n\n${trimmedBody}` : markerLine
  }

  const clampedLevel = Math.max(1, Math.min(6, headingLevel))
  if (ATX_HEADING_LINE_RE.test(firstNonEmptyLine)) {
    return markdown
  }
  const markerTitle = parseSectionMarkerLine(firstNonEmptyLine)
  if (markerTitle !== null) {
    const headingLine = `${"#".repeat(clampedLevel)} ${markerTitle || safeTitle}`
    return restAfterFirstLine.length > 0 ? `${headingLine}\n\n${restAfterFirstLine}` : headingLine
  }

  const headingLine = `${"#".repeat(clampedLevel)} ${safeTitle}`
  const trimmedBody = normalized.trim()
  return trimmedBody.length > 0 ? `${headingLine}\n\n${trimmedBody}` : headingLine
}

/** Computes the base root section heading level (1 when multiple H1s act as sections, otherwise 2). */
export function computeBaseHeadingLevel(parsed: ParsedMarkdownDocument): number {
  if (parsed.title === null && parsed.sections.some(section => section.headingLevel === 1)) {
    return 1
  }
  return 2
}

/**
 * Rewrites the leading heading or `<!-- section: ... -->` marker of a raw section block to `targetLevel`
 * (`0` for an untitled `P` marker, or `1`–`6` for an ATX heading).
 */
export function rewriteHeadingLevel(
  rawSection: string,
  targetLevel: number,
  fallbackTitle = "Untitled section"
): string {
  const newlineIndex = rawSection.indexOf("\n")
  const firstLine = newlineIndex === -1 ? rawSection : rawSection.slice(0, newlineIndex)
  const rest = newlineIndex === -1 ? "" : rawSection.slice(newlineIndex)

  const existingMarkerTitle = parseSectionMarkerLine(firstLine)
  const existingHeadingMatch = ATX_HEADING_RE.exec(firstLine)
  const existingHeadingTitle = existingHeadingMatch ? stripClosingHashes(existingHeadingMatch[2] ?? "") : null
  const resolvedTitle = existingMarkerTitle || existingHeadingTitle || fallbackTitle.trim() || "Untitled section"

  if (targetLevel === 0) {
    if (existingMarkerTitle !== null) {
      return rawSection
    }
    return `${formatSectionMarker(resolvedTitle)}${rest}`
  }

  const clamped = Math.max(1, Math.min(6, targetLevel))
  if (existingMarkerTitle !== null) {
    return `${"#".repeat(clamped)} ${resolvedTitle}${rest}`
  }
  const replaced = firstLine.replace(/^( {0,3})#{1,6}([ \t]+)/, `$1${"#".repeat(clamped)}$2`)
  return `${replaced}${rest}`
}

function detectLeadingFrontMatterEndLine(lines: readonly string[]): number {
  if (lines.length < 2 || !FRONT_MATTER_OPEN_RE.test(lines[0] ?? "")) {
    return -1
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (FRONT_MATTER_CLOSE_RE.test(lines[index] ?? "")) {
      return index
    }
  }
  return -1
}

function advanceHtmlCommentState(line: string, currentlyInComment: boolean): boolean {
  let inComment = currentlyInComment
  let cursor = 0
  while (cursor < line.length) {
    if (inComment) {
      const endIdx = line.indexOf("-->", cursor)
      if (endIdx === -1) {
        return true
      }
      inComment = false
      cursor = endIdx + 3
    } else {
      const startIdx = line.indexOf("<!--", cursor)
      if (startIdx === -1) {
        return false
      }
      const endIdx = line.indexOf("-->", startIdx + 4)
      if (endIdx === -1) {
        return true
      }
      cursor = endIdx + 3
    }
  }
  return inComment
}

/** Normalizes section body prose so minor line-ending or trailing-whitespace edits do not break hashes. */
export function normalizeSectionBody(body: string): string {
  const normalizedLines = body
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+$/, ""))
  return normalizedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** Computes a deterministic SHA-256 hex digest of a normalized section body. */
export function hashSectionBody(body: string): string {
  return crypto.createHash("sha256").update(normalizeSectionBody(body), "utf8").digest("hex")
}

/** SHA-256 hash of an empty section body, shared across reconciler matching passes. */
export const EMPTY_BODY_HASH = hashSectionBody("")

function stripClosingHashes(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) {
    return ""
  }
  if (/^#+$/.test(trimmed)) {
    return ""
  }
  return trimmed.replace(TRAILING_HASHES_RE, "").trim()
}

/**
 * Parses plain Markdown into an optional top `# H1` article title, optional preamble,
 * and an ordered hierarchy of `H2`–`H6` heading sections while ignoring `#` lines inside code fences.
 */
export function parseMarkdownSections(markdown: string): ParsedMarkdownDocument {
  const hasBom = markdown.startsWith("\uFEFF")
  const withoutBom = hasBom ? markdown.slice(1) : markdown
  const lineEnding: "\n" | "\r\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n"
  const trailingNewline = withoutBom.endsWith("\n")
  const normalized = withoutBom.replaceAll("\r\n", "\n")

  if (normalized.length === 0) {
    return {
      title: null,
      rawTitleLine: null,
      titleLine: null,
      preamble: "",
      rawHeaderBlock: "",
      sections: [],
      lineEnding,
      trailingNewline: false,
      hasBom,
    }
  }

  const lines = normalized.split("\n")
  // Strip the artificial empty element created after a trailing newline so line numbers stay accurate.
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop()
  }

  // Preserve user-authored YAML front matter verbatim without parsing `#` YAML comments as headings.
  const frontMatterEndLine = detectLeadingFrontMatterEndLine(lines)
  const contentStartLine = frontMatterEndLine >= 0 ? frontMatterEndLine + 1 : 0

  const rawHeadings: RawHeading[] = []
  let activeFence: ActiveFence | null = null
  let inHtmlComment = false

  for (let index = contentStartLine; index < lines.length; index += 1) {
    const line = lines[index] ?? ""

    if (activeFence !== null) {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch) {
        const fenceToken = closeMatch[1] ?? ""
        if (fenceToken[0] === activeFence.char && fenceToken.length >= activeFence.length) {
          activeFence = null
        }
      }
      continue
    }

    if (inHtmlComment) {
      inHtmlComment = advanceHtmlCommentState(line, true)
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      const fenceToken = openMatch[1] ?? ""
      const infoString = openMatch[2] ?? ""
      const fenceChar = fenceToken[0] === "~" ? "~" : "`"
      // CommonMark: backtick fence info strings cannot contain backticks (avoids inline ```code```).
      if (fenceChar === "~" || !infoString.includes("`")) {
        activeFence = { char: fenceChar, length: fenceToken.length }
        continue
      }
    }

    const markerTitle = parseSectionMarkerLine(line)
    if (markerTitle !== null) {
      rawHeadings.push({
        lineIndex: index,
        level: 0,
        text: markerTitle,
      })
      continue
    }

    const headingMatch = ATX_HEADING_RE.exec(line)
    if (headingMatch) {
      const hashes = headingMatch[1] ?? ""
      const text = stripClosingHashes(headingMatch[2] ?? "")
      if (text) {
        rawHeadings.push({
          lineIndex: index,
          level: hashes.length,
          text,
        })
      }
    }

    inHtmlComment = advanceHtmlCommentState(line, false)
  }

  // A single top `# H1` before any non-blank prose or lower heading (after optional front matter) maps to the article title.
  const h1Headings = rawHeadings.filter(heading => heading.level === 1)
  let title: string | null = null
  let rawTitleLine: string | null = null
  let titleLine: number | null = null
  let sectionHeadings = rawHeadings

  const firstHeading = rawHeadings[0]
  if (h1Headings.length === 1 && firstHeading && firstHeading.level === 1) {
    const hasProseBeforeH1 = lines.slice(contentStartLine, firstHeading.lineIndex).some(line => line.trim().length > 0)
    if (!hasProseBeforeH1) {
      title = firstHeading.text
      rawTitleLine = lines[firstHeading.lineIndex] ?? null
      titleLine = firstHeading.lineIndex + 1
      sectionHeadings = rawHeadings.slice(1)
    }
  }

  const firstSectionLineIndex = sectionHeadings[0]?.lineIndex ?? lines.length
  const headerSlice = lines.slice(0, firstSectionLineIndex)
  let headerEndIndex = headerSlice.length - 1
  while (headerEndIndex >= 0 && (headerSlice[headerEndIndex] ?? "").trim() === "") {
    headerEndIndex -= 1
  }
  const rawHeaderBlock = headerEndIndex >= 0 ? headerSlice.slice(0, headerEndIndex + 1).join("\n") : ""

  const preambleStartLineIndex = titleLine !== null ? titleLine : contentStartLine
  const preambleLines = lines.slice(preambleStartLineIndex, firstSectionLineIndex)
  const preamble = preambleLines.join("\n").trim()

  const sections: ParsedMarkdownSection[] = []
  const ancestorStack: Array<{ index: number; level: number; headingText: string }> = []
  const childCounts = new Map<number | null, number>()

  for (let index = 0; index < sectionHeadings.length; index += 1) {
    const current = sectionHeadings[index]
    if (!current) {
      continue
    }
    const nextLineIndex = sectionHeadings[index + 1]?.lineIndex ?? lines.length

    let lastContentLineIndex = nextLineIndex - 1
    while (lastContentLineIndex > current.lineIndex && (lines[lastContentLineIndex] ?? "").trim() === "") {
      lastContentLineIndex -= 1
    }

    const rawSection = lines.slice(current.lineIndex, lastContentLineIndex + 1).join("\n")

    const bodyLines = lines.slice(current.lineIndex + 1, lastContentLineIndex + 1)
    let firstBodyLine = 0
    while (firstBodyLine < bodyLines.length && (bodyLines[firstBodyLine] ?? "").trim() === "") {
      firstBodyLine += 1
    }
    const body = bodyLines.slice(firstBodyLine).join("\n")

    // Untitled `P` (`level === 0`) sections attach under the active heading (or root) without becoming heading ancestors.
    if (current.level > 0) {
      while (ancestorStack.length > 0) {
        const top = ancestorStack[ancestorStack.length - 1]
        if (!top || top.level < current.level) {
          break
        }
        ancestorStack.pop()
      }
    }

    const parent = ancestorStack.length > 0 ? (ancestorStack[ancestorStack.length - 1] ?? null) : null
    const parentIndex = parent ? parent.index : null
    const order = childCounts.get(parentIndex) ?? 0
    childCounts.set(parentIndex, order + 1)

    const headingPath = [...ancestorStack.map(entry => entry.headingText), current.text]

    sections.push({
      headingText: current.text,
      headingLevel: current.level,
      headingPath,
      parentIndex,
      order,
      body,
      rawSection,
      startLine: current.lineIndex + 1,
      endLine: lastContentLineIndex + 1,
      contentHash: hashSectionBody(body),
    })

    if (current.level > 0) {
      ancestorStack.push({
        index,
        level: current.level,
        headingText: current.text,
      })
    }
  }

  return {
    title,
    rawTitleLine,
    titleLine,
    preamble,
    rawHeaderBlock,
    sections,
    lineEnding,
    trailingNewline,
    hasBom,
  }
}
