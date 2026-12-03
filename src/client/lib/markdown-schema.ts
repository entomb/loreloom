import type { AnyExtension, JSONContent } from "@tiptap/core"
import { Placeholder } from "@tiptap/extension-placeholder"
import { Markdown, MarkdownManager } from "@tiptap/markdown"
import { StarterKit } from "@tiptap/starter-kit"

export type UnsupportedMarkdownConstruct =
  | "YAML front matter"
  | "tables"
  | "images"
  | "HTML"
  | "footnotes"
  | "task lists"
  | "reference links"
  | "unsupported Markdown syntax"

export interface MarkdownCompatibilityResult {
  lossless: boolean
  reasons: UnsupportedMarkdownConstruct[]
}

export interface MarkdownExtensionOptions {
  /** Optional placeholder text for interactive DraftEditor instances; omitted in headless mode. */
  placeholder?: string
}

export interface SanitizeLinkOptions {
  /** Allow root-relative (`/docs/intro.md`), relative (`./`, `../`), and `#fragment` URLs. Defaults to true. */
  allowRelative?: boolean
  /** Automatically prefix bare domains like `example.com` with `https://`. Defaults to true. */
  allowAutoHttps?: boolean
}

export interface ExtractedFrontMatter {
  frontMatter: string
  body: string
}

const MARKDOWN_INDENTATION = { style: "space", size: 2 } as const
const ALLOWED_LINK_SCHEMES = new Set(["http", "https", "mailto"])
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const WHITESPACE_RE = /\s/

function hasControlCharacter(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx)
    // Reject ASCII C0 control characters (0–31) and DEL (127).
    if (code <= 31 || code === 127) {
      return true
    }
  }
  return false
}

const FRONT_MATTER_OPEN_RE = /^---[ \t]*$/
const FRONT_MATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/
const YAML_TOP_LEVEL_KEY_RE = /^[A-Za-z0-9_.\-"'][^:\n]*:[ \t]*(?:.*)?$/
const YAML_COMMENT_RE = /^#/
const YAML_LIST_ITEM_RE = /^-[ \t]+/

const FOOTNOTE_REF_RE = /(?:^|[^\\])\[\^[^\]\s]+\]/
const FOOTNOTE_DEF_RE = /^[ \t]{0,3}\[\^[^\]\s]+\]:/m

const CONSTRUCT_DISPLAY_ORDER: readonly UnsupportedMarkdownConstruct[] = [
  "YAML front matter",
  "tables",
  "images",
  "HTML",
  "footnotes",
  "task lists",
  "reference links",
  "unsupported Markdown syntax",
]

interface MarkedTokenLike {
  type?: string
  raw?: string
  text?: string
  depth?: number
  lang?: string
  href?: string
  title?: string | null
  tag?: string
  ordered?: boolean
  start?: number | string
  task?: boolean
  checked?: boolean
  tokens?: MarkedTokenLike[]
  items?: MarkedTokenLike[]
  header?: Array<{ tokens?: MarkedTokenLike[] }>
  rows?: Array<Array<{ tokens?: MarkedTokenLike[] }>>
}

type MarkedTokensList = MarkedTokenLike[] & {
  links?: Record<string, { href?: string; title?: string | null }>
}

type CanonicalToken =
  | { type: "heading"; depth: number; children: CanonicalToken[] }
  | { type: "paragraph"; children: CanonicalToken[] }
  | { type: "text"; text: string }
  | { type: "strong" | "em" | "del" | "blockquote"; children: CanonicalToken[] }
  | { type: "codespan"; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "hr" }
  | { type: "br" }
  | { type: "link"; href: string; title: string | null; children: CanonicalToken[] }
  | {
      type: "list"
      ordered: boolean
      start: number | null
      items: Array<{ task: boolean; checked: boolean | null; children: CanonicalToken[] }>
    }
  | { type: "other"; tokenType: string; raw: string }

function normalizeLineEndings(markdown: string): string {
  return markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
}

/**
 * Validates and normalizes a Markdown link URL against a strict protocol allowlist.
 * Allows `http:`, `https:`, `mailto:`, optional relative paths (`/`, `./`, `../`) and `#` anchors,
 * and rejects dangerous schemes such as `javascript:`, `vbscript:`, `data:`, and `file:`.
 */
export function sanitizeMarkdownLinkUrl(rawUrl: string, options: SanitizeLinkOptions = {}): string | null {
  const { allowRelative = true, allowAutoHttps = true } = options
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlCharacter(trimmed)) {
    return null
  }

  // Reject protocol-relative URLs (e.g. `//evil.example`) to avoid ambiguous scheme inheritance.
  if (trimmed.startsWith("//")) {
    return null
  }

  if (trimmed.startsWith("#")) {
    return allowRelative ? trimmed : null
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return allowRelative && !WHITESPACE_RE.test(trimmed) ? trimmed : null
  }

  const schemeMatch = URI_SCHEME_RE.exec(trimmed)
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase()
    if (!ALLOWED_LINK_SCHEMES.has(scheme)) {
      return null
    }
    if (scheme === "mailto") {
      const target = trimmed.slice("mailto:".length).trim()
      return target.length > 0 && !WHITESPACE_RE.test(target) ? trimmed : null
    }
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === `${scheme}:` && parsed.hostname.length > 0 ? trimmed : null
    } catch {
      return null
    }
  }

  if (!allowAutoHttps || WHITESPACE_RE.test(trimmed)) {
    return null
  }

  // Reject obfuscated schemes containing a colon before any path, query, or fragment delimiter.
  const firstDelimiterIdx = trimmed.search(/[/?#]/)
  const authorityPart = firstDelimiterIdx === -1 ? trimmed : trimmed.slice(0, firstDelimiterIdx)
  if (authorityPart.includes(":")) {
    return null
  }

  const candidate = `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== "https:" || !parsed.hostname.includes(".")) {
      return null
    }
    return candidate
  } catch {
    return null
  }
}

/**
 * Validates URLs for read-only Markdown views (ChatPane, Blueprint prose preview),
 * restricting clickable links strictly to `http:`, `https:`, and `mailto:`.
 */
export function sanitizeExternalMarkdownLinkUrl(rawUrl: string): string | null {
  return sanitizeMarkdownLinkUrl(rawUrl, { allowRelative: false, allowAutoHttps: false })
}

/** Returns true when a URL is safe for TipTap Link marks in Rich mode. */
export function isSafeMarkdownLinkUrl(rawUrl: string): boolean {
  return sanitizeMarkdownLinkUrl(rawUrl, { allowRelative: true, allowAutoHttps: false }) !== null
}

/**
 * Detects and splits a leading YAML front-matter block (`--- ... ---` or `--- ... ...`).
 * Ignores horizontal-rule separators followed by blank lines or plain prose.
 */
export function extractYamlFrontMatter(markdown: string): ExtractedFrontMatter | null {
  const normalized = normalizeLineEndings(markdown)
  const lines = normalized.split("\n")
  if (lines.length < 3 || !FRONT_MATTER_OPEN_RE.test(lines[0] ?? "")) {
    return null
  }

  let closeIndex = -1
  for (let idx = 1; idx < lines.length; idx += 1) {
    if (FRONT_MATTER_CLOSE_RE.test(lines[idx] ?? "")) {
      closeIndex = idx
      break
    }
  }
  if (closeIndex === -1) {
    return null
  }

  const innerLines = lines.slice(1, closeIndex)
  const firstInnerLine = innerLines[0] ?? ""
  if (firstInnerLine.trim().length === 0) {
    return null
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
    return null
  }

  if (!hasTopLevelKey) {
    return null
  }

  return {
    frontMatter: lines.slice(0, closeIndex + 1).join("\n"),
    body: lines.slice(closeIndex + 1).join("\n"),
  }
}

function createCanonicalStarterKit(): AnyExtension {
  return StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    link: {
      openOnClick: false,
      autolink: true,
      isAllowedUri: url => isSafeMarkdownLinkUrl(url),
      HTMLAttributes: {
        rel: "noopener noreferrer",
        target: "_blank",
      },
    },
    // Standard Markdown has no native underline token; keep serialization clean without HTML <u>.
    underline: false,
  })
}

/** Returns the headless TipTap schema extensions shared by MarkdownManager and HTML export. */
export function getHeadlessMarkdownExtensions(): AnyExtension[] {
  return [createCanonicalStarterKit()]
}

/** Builds the canonical TipTap extension list for interactive DraftEditor instances. */
export function createMarkdownEditorExtensions(options: MarkdownExtensionOptions = {}): AnyExtension[] {
  const extensions: AnyExtension[] = [...getHeadlessMarkdownExtensions()]
  if (options.placeholder !== undefined) {
    extensions.push(
      Placeholder.configure({
        placeholder: options.placeholder,
      })
    )
  }
  extensions.push(
    Markdown.configure({
      indentation: MARKDOWN_INDENTATION,
    })
  )
  return extensions
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function scanTokensForUnsupportedConstructs(
  tokens: readonly MarkedTokenLike[] | undefined,
  found: Set<UnsupportedMarkdownConstruct>
): void {
  if (!tokens) {
    return
  }

  for (const token of tokens) {
    if (!token || typeof token !== "object") {
      continue
    }

    // Never inspect code blocks or inline code spans so Markdown examples inside code do not false-positive.
    if (token.type === "code" || token.type === "codespan") {
      continue
    }

    if (token.type === "table") {
      found.add("tables")
      for (const cell of token.header ?? []) {
        scanTokensForUnsupportedConstructs(cell.tokens, found)
      }
      for (const row of token.rows ?? []) {
        for (const cell of row) {
          scanTokensForUnsupportedConstructs(cell.tokens, found)
        }
      }
      continue
    }

    if (token.type === "image") {
      found.add("images")
      continue
    }

    if (token.type === "html") {
      found.add("HTML")
      continue
    }

    if (token.type === "checkbox") {
      found.add("task lists")
      continue
    }

    if (token.type === "def") {
      if (typeof token.tag === "string" && token.tag.startsWith("^")) {
        found.add("footnotes")
      } else {
        found.add("reference links")
      }
      continue
    }

    if (token.type === "list") {
      for (const item of token.items ?? []) {
        if (item.task) {
          found.add("task lists")
        }
        scanTokensForUnsupportedConstructs(item.tokens, found)
      }
      continue
    }

    if (Array.isArray(token.tokens) && token.tokens.length > 0) {
      scanTokensForUnsupportedConstructs(token.tokens, found)
      continue
    }

    if (token.type === "text") {
      const raw = token.raw ?? token.text ?? ""
      if (FOOTNOTE_DEF_RE.test(raw) || FOOTNOTE_REF_RE.test(raw)) {
        found.add("footnotes")
      }
    }
  }
}

function normalizeInlineText(text: string): string {
  return decodeBasicHtmlEntities(text).replace(/\s+/g, " ")
}

function canonicalizeMarkedToken(token: MarkedTokenLike): CanonicalToken | null {
  if (!token || typeof token !== "object" || token.type === "space") {
    return null
  }

  switch (token.type) {
    case "heading": {
      return {
        type: "heading",
        depth: typeof token.depth === "number" ? token.depth : 1,
        children: canonicalizeMarkedTokens(token.tokens),
      }
    }
    case "paragraph": {
      const children = canonicalizeMarkedTokens(token.tokens)
      if (children.length === 0) {
        return null
      }
      // TipTap serializes extra blank lines as `&nbsp;` paragraphs; ignore empty whitespace-only paragraphs.
      if (children.length === 1 && children[0]?.type === "text" && /^[\s\u00a0]*$/.test(children[0].text)) {
        return null
      }
      return { type: "paragraph", children }
    }
    case "text": {
      if (Array.isArray(token.tokens) && token.tokens.length > 0) {
        return { type: "paragraph", children: canonicalizeMarkedTokens(token.tokens) }
      }
      return { type: "text", text: normalizeInlineText(token.text ?? "") }
    }
    case "escape": {
      return { type: "text", text: normalizeInlineText(token.text ?? "") }
    }
    case "strong":
    case "em":
    case "del":
    case "blockquote": {
      return {
        type: token.type,
        children: canonicalizeMarkedTokens(token.tokens),
      }
    }
    case "codespan": {
      return { type: "codespan", text: token.text ?? "" }
    }
    case "code": {
      return {
        type: "code",
        lang: (token.lang ?? "").trim(),
        text: token.text ?? "",
      }
    }
    case "hr": {
      return { type: "hr" }
    }
    case "br": {
      return { type: "br" }
    }
    case "link": {
      return {
        type: "link",
        href: token.href ?? "",
        title: token.title ?? null,
        children: canonicalizeMarkedTokens(token.tokens),
      }
    }
    case "list": {
      return {
        type: "list",
        ordered: Boolean(token.ordered),
        start: token.ordered ? (token.start === "" || token.start === undefined ? 1 : Number(token.start)) : null,
        items: (token.items ?? []).map(item => ({
          task: Boolean(item.task),
          checked: typeof item.checked === "boolean" ? item.checked : null,
          children: canonicalizeMarkedTokens(item.tokens),
        })),
      }
    }
    default: {
      return {
        type: "other",
        tokenType: token.type ?? "unknown",
        raw: token.raw ?? "",
      }
    }
  }
}

function canonicalizeMarkedTokens(tokens: readonly MarkedTokenLike[] | undefined): CanonicalToken[] {
  if (!tokens) {
    return []
  }

  const result: CanonicalToken[] = []
  for (const token of tokens) {
    const normalized = canonicalizeMarkedToken(token)
    if (!normalized) {
      continue
    }
    // Merge adjacent leaf text nodes (including unescaped punctuation from `escape` tokens) before comparison.
    const previous = result[result.length - 1]
    if (normalized.type === "text" && previous?.type === "text") {
      previous.text = `${previous.text}${normalized.text}`.replace(/\s+/g, " ")
      continue
    }
    // TipTap normalizes mixed bullet markers (`*`, `+`, `-`) into `-`, which merges consecutive unordered lists.
    if (normalized.type === "list" && !normalized.ordered && previous?.type === "list" && !previous.ordered) {
      previous.items.push(...normalized.items)
      continue
    }
    result.push(normalized)
  }
  return result
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function getMarkHtmlRank(type: string): number {
  switch (type) {
    case "code": {
      return 0
    }
    case "italic": {
      return 1
    }
    case "bold": {
      return 2
    }
    case "strike": {
      return 3
    }
    case "link": {
      return 4
    }
    default: {
      return 5
    }
  }
}

function renderMarkWrappedHtml(innerHtml: string, marks: NonNullable<JSONContent["marks"]>): string {
  // Apply inline code innermost and links outermost so exported markup is always cleanly nested.
  const ordered = marks.toSorted((a, b) => getMarkHtmlRank(a.type) - getMarkHtmlRank(b.type))

  let html = innerHtml
  for (const mark of ordered) {
    switch (mark.type) {
      case "code": {
        html = `<code>${html}</code>`
        break
      }
      case "bold": {
        html = `<strong>${html}</strong>`
        break
      }
      case "italic": {
        html = `<em>${html}</em>`
        break
      }
      case "strike": {
        html = `<s>${html}</s>`
        break
      }
      case "link": {
        const rawHref = typeof mark.attrs?.href === "string" ? mark.attrs.href : ""
        const safeHref = sanitizeMarkdownLinkUrl(rawHref, { allowRelative: true, allowAutoHttps: false })
        if (!safeHref) {
          // Strip unsafe link protocols to plain escaped text instead of emitting dangerous `href`s.
          break
        }
        const title =
          typeof mark.attrs?.title === "string" && mark.attrs.title.length > 0
            ? ` title="${escapeHtml(mark.attrs.title)}"`
            : ""
        const isExternal = sanitizeExternalMarkdownLinkUrl(safeHref) !== null
        const targetAttrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ""
        html = `<a href="${escapeHtml(safeHref)}"${targetAttrs}${title}>${html}</a>`
        break
      }
      default: {
        break
      }
    }
  }
  return html
}

function renderJsonContentArrayToHtml(nodes: readonly JSONContent[] | undefined): string {
  if (!nodes || nodes.length === 0) {
    return ""
  }
  return nodes.map(renderJsonNodeToHtml).join("")
}

function renderJsonNodeToHtml(node: JSONContent): string {
  switch (node.type) {
    case "doc": {
      return renderJsonContentArrayToHtml(node.content)
    }
    case "paragraph": {
      return `<p>${renderJsonContentArrayToHtml(node.content)}</p>`
    }
    case "heading": {
      const rawLevel = typeof node.attrs?.level === "number" ? node.attrs.level : 1
      const level = Math.max(1, Math.min(6, Math.round(rawLevel)))
      return `<h${level}>${renderJsonContentArrayToHtml(node.content)}</h${level}>`
    }
    case "bulletList": {
      return `<ul>${renderJsonContentArrayToHtml(node.content)}</ul>`
    }
    case "orderedList": {
      const start = typeof node.attrs?.start === "number" && node.attrs.start !== 1 ? node.attrs.start : null
      const startAttr = start !== null ? ` start="${start}"` : ""
      return `<ol${startAttr}>${renderJsonContentArrayToHtml(node.content)}</ol>`
    }
    case "listItem": {
      return `<li>${renderJsonContentArrayToHtml(node.content)}</li>`
    }
    case "blockquote": {
      return `<blockquote>${renderJsonContentArrayToHtml(node.content)}</blockquote>`
    }
    case "codeBlock": {
      const rawCode = (node.content ?? []).map(child => child.text ?? "").join("")
      const language = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : ""
      const classAttr = language.length > 0 ? ` class="language-${escapeHtml(language)}"` : ""
      return `<pre><code${classAttr}>${escapeHtml(rawCode)}</code></pre>`
    }
    case "horizontalRule": {
      return "<hr>"
    }
    case "hardBreak": {
      return "<br>"
    }
    case "text": {
      const escaped = escapeHtml(node.text ?? "")
      if (node.marks && node.marks.length > 0) {
        return renderMarkWrappedHtml(escaped, node.marks)
      }
      return escaped
    }
    default: {
      if (node.content && node.content.length > 0) {
        return renderJsonContentArrayToHtml(node.content)
      }
      return node.text ? escapeHtml(node.text) : ""
    }
  }
}

/**
 * Canonical headless Markdown codec shared across DraftEditor compatibility checks and HTML export.
 * Runs purely in Node and browsers without touching DOM globals.
 */
export class MarkdownEditorCodec {
  private readonly manager: MarkdownManager

  constructor(extensions: AnyExtension[] = getHeadlessMarkdownExtensions()) {
    this.manager = new MarkdownManager({
      extensions,
      indentation: MARKDOWN_INDENTATION,
    })
  }

  /** Parses Markdown into the canonical TipTap JSON document. */
  parse(markdown: string): JSONContent {
    return this.manager.parse(normalizeLineEndings(markdown))
  }

  /** Serializes a TipTap JSON document back to Markdown using the canonical extension schema. */
  serialize(doc: JSONContent): string {
    return this.manager.serialize(doc)
  }

  /**
   * Checks whether a Markdown document can be edited in Rich view without losing structure or content.
   * Combines explicit construct detection with a canonicalized `MarkdownManager` round-trip check.
   */
  checkRichCompatibility(markdown: string): MarkdownCompatibilityResult {
    const normalized = normalizeLineEndings(markdown)
    if (normalized.trim().length === 0) {
      return { lossless: true, reasons: [] }
    }

    const found = new Set<UnsupportedMarkdownConstruct>()
    const frontMatter = extractYamlFrontMatter(normalized)
    const body = frontMatter ? frontMatter.body : normalized
    if (frontMatter) {
      found.add("YAML front matter")
    }

    const inputTokens = this.manager.instance.lexer(body) as MarkedTokensList
    scanTokensForUnsupportedConstructs(inputTokens, found)

    if (inputTokens.links) {
      for (const linkTag of Object.keys(inputTokens.links)) {
        if (linkTag.startsWith("^")) {
          found.add("footnotes")
        } else {
          found.add("reference links")
        }
      }
    }

    // Also verify semantic round-trip fidelity through TipTap's own parse + serialize pipeline.
    if (body.trim().length > 0) {
      const roundTripped = this.serialize(this.parse(body))
      const roundTrippedTokens = this.manager.instance.lexer(roundTripped) as MarkedTokensList
      const inputCanonical = JSON.stringify(canonicalizeMarkedTokens(inputTokens))
      const outputCanonical = JSON.stringify(canonicalizeMarkedTokens(roundTrippedTokens))
      if (inputCanonical !== outputCanonical && found.size === 0) {
        found.add("unsupported Markdown syntax")
      }
    }

    const reasons = CONSTRUCT_DISPLAY_ORDER.filter(construct => found.has(construct))
    return {
      lossless: reasons.length === 0,
      reasons,
    }
  }

  /**
   * Renders Markdown into clean, sanitized semantic HTML using the canonical TipTap schema.
   * Strips leading YAML front matter so metadata is not converted into bogus headings,
   * and omits unsafe link protocols (`javascript:`, `vbscript:`, `data:`, `file:`).
   */
  renderToHtml(markdown: string): string {
    const normalized = normalizeLineEndings(markdown)
    const frontMatter = extractYamlFrontMatter(normalized)
    const body = frontMatter ? frontMatter.body : normalized
    if (body.trim().length === 0) {
      return ""
    }
    const parsed = this.parse(body)
    return renderJsonNodeToHtml(parsed)
  }
}

let defaultCodec: MarkdownEditorCodec | null = null

/** Returns the shared singleton `MarkdownEditorCodec` instance. */
export function getDefaultMarkdownCodec(): MarkdownEditorCodec {
  if (!defaultCodec) {
    defaultCodec = new MarkdownEditorCodec()
  }
  return defaultCodec
}

/** Checks whether Markdown can safely round-trip through Rich view without silent loss. */
export function checkMarkdownRichCompatibility(markdown: string): MarkdownCompatibilityResult {
  return getDefaultMarkdownCodec().checkRichCompatibility(markdown)
}

/** Renders Markdown into sanitized semantic HTML using the shared canonical TipTap schema. */
export function renderMarkdownToHtml(markdown: string): string {
  return getDefaultMarkdownCodec().renderToHtml(markdown)
}

/** Formats unsupported construct names into a concise plain-English list for editor notices. */
export function formatUnsupportedConstructList(reasons: readonly UnsupportedMarkdownConstruct[]): string {
  if (reasons.length === 0) {
    return "unsupported Markdown"
  }
  return reasons.join(", ")
}
