export interface ExtractedFrontMatter {
  frontMatter: string
  body: string
}

export interface SplitFrontMatterResult {
  frontMatter: string | null
  body: string
}

const FRONT_MATTER_OPEN_RE = /^---[ \t]*$/
const FRONT_MATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/
const YAML_TOP_LEVEL_KEY_RE = /^[A-Za-z0-9_.\-"'][^:\n]*:[ \t]*(?:.*)?$/
const YAML_COMMENT_RE = /^#/
const YAML_LIST_ITEM_RE = /^-[ \t]+/

interface RawLineSpan {
  text: string
  endWithNewline: number
}

/** Strips a leading UTF-8 BOM and normalizes CRLF/CR line endings to LF. */
export function normalizeLineEndings(markdown: string): string {
  return markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
}

function scanRawLines(input: string): RawLineSpan[] {
  const spans: RawLineSpan[] = []
  let lineStart = 0
  let idx = 0
  while (idx < input.length) {
    const ch = input.charCodeAt(idx)
    if (ch === 13 || ch === 10) {
      const text = input.slice(lineStart, idx)
      idx += ch === 13 && input.charCodeAt(idx + 1) === 10 ? 2 : 1
      spans.push({ text, endWithNewline: idx })
      lineStart = idx
      continue
    }
    idx += 1
  }
  if (lineStart < input.length || spans.length === 0) {
    spans.push({ text: input.slice(lineStart), endWithNewline: input.length })
  }
  return spans
}

function findYamlFrontMatterCloseLineIndex(lines: readonly string[]): number {
  if (lines.length < 3 || !FRONT_MATTER_OPEN_RE.test(lines[0] ?? "")) {
    return -1
  }

  let closeIndex = -1
  for (let idx = 1; idx < lines.length; idx += 1) {
    if (FRONT_MATTER_CLOSE_RE.test(lines[idx] ?? "")) {
      closeIndex = idx
      break
    }
  }
  if (closeIndex === -1) {
    return -1
  }

  const innerLines = lines.slice(1, closeIndex)
  const firstInnerLine = innerLines[0] ?? ""
  if (firstInnerLine.trim().length === 0) {
    return -1
  }

  let hasTopLevelKey = false
  for (const line of innerLines) {
    if (line.trim().length === 0 || line.startsWith(" ") || line.startsWith("\t")) {
      continue
    }
    if (YAML_TOP_LEVEL_KEY_RE.test(line)) {
      hasTopLevelKey = true
      continue
    }
    if (YAML_COMMENT_RE.test(line) || YAML_LIST_ITEM_RE.test(line)) {
      continue
    }
    return -1
  }

  return hasTopLevelKey ? closeIndex : -1
}

/**
 * Splits a leading YAML front-matter block (`--- ... ---` or `--- ... ...`) from the Markdown body,
 * preserving the exact original YAML bytes, delimiters, line endings, BOM, and blank-line separation
 * so `joinFrontMatter(frontMatter, body) === markdown`.
 */
export function splitFrontMatter(markdown: string): SplitFrontMatterResult {
  if (markdown.length === 0) {
    return { frontMatter: null, body: "" }
  }

  const hasBom = markdown.startsWith("\uFEFF")
  const spans = scanRawLines(markdown)
  const lineTexts = spans.map((span, idx) => (idx === 0 && hasBom ? span.text.slice(1) : span.text))
  const closeIndex = findYamlFrontMatterCloseLineIndex(lineTexts)
  if (closeIndex === -1) {
    return { frontMatter: null, body: markdown }
  }

  // Include immediately following blank separator lines inside `frontMatter` so re-attaching preserves spacing verbatim.
  let splitLineIndex = closeIndex
  while (splitLineIndex + 1 < spans.length) {
    const nextText = lineTexts[splitLineIndex + 1] ?? ""
    if (/^[ \t]*$/.test(nextText)) {
      splitLineIndex += 1
      continue
    }
    break
  }

  const splitOffset = spans[splitLineIndex]?.endWithNewline ?? markdown.length
  return {
    frontMatter: markdown.slice(0, splitOffset),
    body: markdown.slice(splitOffset),
  }
}

/**
 * Re-attaches a preserved YAML front-matter prefix onto a serialized Markdown body verbatim.
 * When `frontMatter` lacks a trailing newline and `body` is non-empty, inserts a clean blank-line separator.
 */
export function joinFrontMatter(frontMatter: string | null, body: string): string {
  if (frontMatter === null) {
    return body
  }
  if (body.length === 0) {
    return frontMatter
  }
  if (frontMatter.endsWith("\n") || frontMatter.endsWith("\r")) {
    return `${frontMatter}${body}`
  }
  const eol = frontMatter.includes("\r\n") ? "\r\n" : "\n"
  return `${frontMatter}${eol}${eol}${body}`
}

/**
 * Detects and splits a leading YAML front-matter block (`--- ... ---` or `--- ... ...`).
 * Ignores horizontal-rule separators followed by blank lines or plain prose.
 */
export function extractYamlFrontMatter(markdown: string): ExtractedFrontMatter | null {
  const normalized = normalizeLineEndings(markdown)
  const lines = normalized.split("\n")
  const closeIndex = findYamlFrontMatterCloseLineIndex(lines)
  if (closeIndex === -1) {
    return null
  }

  return {
    frontMatter: lines.slice(0, closeIndex + 1).join("\n"),
    body: lines.slice(closeIndex + 1).join("\n"),
  }
}
