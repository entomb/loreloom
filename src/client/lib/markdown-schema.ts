import type { AnyExtension, JSONContent } from "@tiptap/core"
import { Node, createDocument, getSchema, mergeAttributes, nodeInputRule } from "@tiptap/core"
import { Image, inputRegex as imageInputRegex } from "@tiptap/extension-image"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import { Placeholder } from "@tiptap/extension-placeholder"
import { TableKit } from "@tiptap/extension-table"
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

export interface SplitFrontMatterResult {
  frontMatter: string | null
  body: string
}

const MARKDOWN_INDENTATION = { style: "space", size: 2 } as const
const ALLOWED_LINK_SCHEMES = new Set(["http", "https", "mailto"])
const ALLOWED_IMAGE_SCHEMES = new Set(["http", "https"])
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const REMOTE_IMAGE_URL_RE = /^https?:/i
const WHITESPACE_RE = /\s/
const EMPTY_PARAGRAPH_MARKDOWN = "&nbsp;"
const NBSP_CHAR = "\u00a0"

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
const FOOTNOTE_REF_TOKEN_RE = /^\[\^([^\]\s]+)\](?!:)/
const FOOTNOTE_DEF_START_RE = /^[ \t]{0,3}\[\^[^\]\s]+\]:/m
const FOOTNOTE_DEF_LINE_RE = /^[ \t]{0,3}\[\^([^\]\s]+)\]:[ \t]+([^\n]+)(?:\n|$)/
const FOOTNOTE_INDENTED_CONTINUATION_RE = /^(?:[ \t]*\n)?(?: {2,}|\t)\S/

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

interface MarkedTableCellLike {
  text?: string
  tokens?: MarkedTokenLike[]
  align?: "left" | "center" | "right" | null
}

interface MarkedTokenLike {
  type?: string
  raw?: string
  text?: string
  depth?: number
  lang?: string
  href?: string
  title?: string | null
  tag?: string
  label?: string
  ordered?: boolean
  start?: number | string
  task?: boolean
  checked?: boolean
  tokens?: MarkedTokenLike[]
  nestedTokens?: MarkedTokenLike[]
  items?: MarkedTokenLike[]
  align?: Array<"left" | "center" | "right" | null>
  header?: MarkedTableCellLike[]
  rows?: MarkedTableCellLike[][]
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
  | { type: "image"; href: string; title: string | null; alt: string }
  | {
      type: "table"
      align: Array<"left" | "center" | "right" | null>
      header: CanonicalToken[][]
      rows: CanonicalToken[][][]
    }
  | { type: "footnoteRef"; label: string }
  | { type: "footnoteDef"; label: string; children: CanonicalToken[] }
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
 * Validates and normalizes a Markdown image `src` URL.
 * Allows `http:`, `https:`, and relative workspace paths (`./img/a.png`, `../a.png`, `images/a.png`, `/img/a.png`).
 * Rejects dangerous or unsupported schemes (`javascript:`, `vbscript:`, `data:`, `file:`, protocol-relative `//`, and `#` fragments).
 */
export function sanitizeMarkdownImageUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlCharacter(trimmed) || WHITESPACE_RE.test(trimmed)) {
    return null
  }

  // Reject protocol-relative URLs, fragment-only URLs, and Windows backslashes.
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.includes("\\")) {
    return null
  }

  const schemeMatch = URI_SCHEME_RE.exec(trimmed)
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase()
    if (!ALLOWED_IMAGE_SCHEMES.has(scheme)) {
      return null
    }
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === `${scheme}:` && parsed.hostname.length > 0 ? trimmed : null
    } catch {
      return null
    }
  }

  // Reject obfuscated schemes containing a colon before any path, query, or fragment delimiter.
  const firstDelimiterIdx = trimmed.search(/[/?#]/)
  const leadingSegment = firstDelimiterIdx === -1 ? trimmed : trimmed.slice(0, firstDelimiterIdx)
  if (leadingSegment.includes(":")) {
    return null
  }

  return trimmed
}

/** Returns true when an image URL is safe for Markdown parsing, editor insertion, and HTML export. */
export function isSafeMarkdownImageUrl(rawUrl: string): boolean {
  return sanitizeMarkdownImageUrl(rawUrl) !== null
}

/** Returns true when an image URL targets an external `http:` or `https:` origin. */
export function isRemoteImageUrl(rawUrl: string): boolean {
  return REMOTE_IMAGE_URL_RE.test(rawUrl.trim())
}

interface RawLineSpan {
  text: string
  endWithNewline: number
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

/**
 * Canonical Paragraph node matching TipTap's StarterKit Paragraph, except single-image paragraphs stay
 * wrapped in a paragraph so `SafeImage` (`inline: true`) remains schema-valid both standalone and inline.
 */
const LoreloomParagraph = Node.create({
  name: "paragraph",
  priority: 1000,
  group: "block",
  content: "inline*",
  parseHTML() {
    return [{ tag: "p" }]
  },
  renderHTML({ HTMLAttributes }) {
    return ["p", HTMLAttributes, 0]
  },
  parseMarkdown: (token, helpers) => {
    const tokens = token.tokens ?? []
    const content = helpers.parseInline(tokens)
    if (
      tokens.length === 1 &&
      tokens[0]?.type === "text" &&
      (tokens[0].raw === EMPTY_PARAGRAPH_MARKDOWN ||
        tokens[0].text === EMPTY_PARAGRAPH_MARKDOWN ||
        tokens[0].raw === NBSP_CHAR ||
        tokens[0].text === NBSP_CHAR) &&
      content.length === 1 &&
      content[0]?.type === "text" &&
      (content[0].text === EMPTY_PARAGRAPH_MARKDOWN || content[0].text === NBSP_CHAR)
    ) {
      return helpers.createNode("paragraph", undefined, [])
    }
    return helpers.createNode("paragraph", undefined, content)
  },
  renderMarkdown: (node, helpers, ctx) => {
    if (!node) {
      return ""
    }
    const content = Array.isArray(node.content) ? node.content : []
    if (content.length === 0) {
      const previousContent = Array.isArray(ctx?.previousNode?.content) ? ctx.previousNode.content : []
      return ctx?.previousNode?.type === "paragraph" && previousContent.length === 0 ? EMPTY_PARAGRAPH_MARKDOWN : ""
    }
    return helpers.renderChildren(content)
  },
  addCommands() {
    return {
      setParagraph:
        () =>
        ({ commands }) =>
          commands.setNode(this.name),
    }
  },
  addKeyboardShortcuts() {
    return {
      "Mod-Alt-0": () => this.editor.commands.setParagraph(),
    }
  },
})

/**
 * Inline-capable Markdown Image node that:
 * - Preserves `![alt](src)` and `![alt](src "title")` verbatim in Markdown serialization.
 * - Rejects unsafe protocols (`javascript:`, `vbscript:`, `data:`, `file:`) on render, paste, and insertion.
 * - Renders remote `http:`/`https:` images as non-fetching placeholders in Rich mode so zero unsolicited network calls leak.
 */
const SafeImage = Image.extend({
  parseHTML() {
    return [
      {
        tag: "img[src]",
        getAttrs: element => {
          if (typeof element === "string") {
            return false
          }
          const rawSrc = element.getAttribute("src") ?? ""
          const safeSrc = sanitizeMarkdownImageUrl(rawSrc)
          if (!safeSrc) {
            return false
          }
          return {
            src: safeSrc,
            alt: element.getAttribute("alt"),
            title: element.getAttribute("title"),
          }
        },
      },
      {
        tag: "span[data-image-node][data-remote-src]",
        getAttrs: element => {
          if (typeof element === "string") {
            return false
          }
          const rawSrc = element.getAttribute("data-remote-src") ?? ""
          const safeSrc = sanitizeMarkdownImageUrl(rawSrc)
          if (!safeSrc) {
            return false
          }
          return {
            src: safeSrc,
            alt: element.getAttribute("data-alt"),
            title: element.getAttribute("data-title"),
          }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    const rawSrc = typeof HTMLAttributes.src === "string" ? HTMLAttributes.src : ""
    const alt = typeof HTMLAttributes.alt === "string" ? HTMLAttributes.alt : ""
    const title = typeof HTMLAttributes.title === "string" ? HTMLAttributes.title : ""
    const safeSrc = sanitizeMarkdownImageUrl(rawSrc)

    if (!safeSrc) {
      return [
        "span",
        {
          class: "loreloom-image-placeholder loreloom-image-blocked",
          "data-image-node": "true",
          "data-image-blocked": "true",
          "data-alt": alt,
          contenteditable: "false",
        },
        alt ? `[Blocked image: ${alt}]` : "[Blocked image]",
      ]
    }

    // Never emit `src="http(s)://..."` on live Rich-mode DOM `<img>` so external hosts are never auto-fetched.
    if (isRemoteImageUrl(safeSrc)) {
      const label = alt ? `${alt} (${safeSrc})` : safeSrc
      return [
        "span",
        {
          class: "loreloom-image-placeholder loreloom-image-remote",
          "data-image-node": "true",
          "data-remote-src": safeSrc,
          "data-alt": alt,
          ...(title ? { "data-title": title } : {}),
          title: title || safeSrc,
          contenteditable: "false",
        },
        label,
      ]
    }

    return [
      "img",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        src: safeSrc,
        alt,
        ...(title ? { title } : {}),
        loading: "lazy",
        referrerpolicy: "no-referrer",
        class: "loreloom-image",
      }),
    ]
  },

  addCommands() {
    return {
      setImage:
        options =>
        ({ commands }) => {
          const safeSrc = sanitizeMarkdownImageUrl(options.src ?? "")
          if (!safeSrc) {
            return false
          }
          return commands.insertContent({
            type: this.name,
            attrs: {
              ...options,
              src: safeSrc,
            },
          })
        },
    }
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: imageInputRegex,
        type: this.type,
        getAttributes: match => {
          const alt = match[2]
          const rawSrc = match[3]
          const title = match[4]
          const safeSrc = sanitizeMarkdownImageUrl(rawSrc ?? "")
          if (!safeSrc) {
            return false
          }
          return {
            src: safeSrc,
            alt: alt ?? "",
            title: title ?? null,
          }
        },
      }),
    ]
  },
})

/** Inline Markdown footnote reference (`[^1]`). */
const FootnoteRef = Node.create({
  name: "footnoteRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      label: { default: "" },
    }
  },
  parseHTML() {
    return [
      {
        tag: "sup[data-footnote-ref]",
        getAttrs: element => {
          if (typeof element === "string") {
            return false
          }
          const label = element.getAttribute("data-footnote-ref") ?? ""
          return label.length > 0 ? { label } : false
        },
      },
    ]
  },
  renderHTML({ node }) {
    const label = typeof node.attrs.label === "string" ? node.attrs.label : ""
    return ["sup", { "data-footnote-ref": label, class: "loreloom-footnote-ref" }, `[${label}]`]
  },
  markdownTokenName: "footnoteRef",
  markdownTokenizer: {
    name: "footnoteRef",
    level: "inline",
    start(src: string) {
      return src.indexOf("[^")
    },
    tokenize(src: string) {
      const match = FOOTNOTE_REF_TOKEN_RE.exec(src)
      if (!match?.[1]) {
        return undefined
      }
      return {
        type: "footnoteRef",
        raw: match[0],
        label: match[1],
      }
    },
  },
  parseMarkdown: (token, helpers) => {
    const label = typeof token.label === "string" ? token.label : ""
    return helpers.createNode("footnoteRef", { label })
  },
  renderMarkdown: node => {
    const label = typeof node.attrs?.label === "string" ? node.attrs.label : ""
    return `[^${label}]`
  },
})

/** Single-paragraph Markdown footnote definition (`[^1]: Note text.`). Multi-paragraph definitions remain guarded. */
const FootnoteDef = Node.create({
  name: "footnoteDef",
  group: "block",
  content: "inline*",
  defining: true,
  addAttributes() {
    return {
      label: { default: "" },
    }
  },
  parseHTML() {
    return [
      {
        tag: "div[data-footnote-def]",
        getAttrs: element => {
          if (typeof element === "string") {
            return false
          }
          const label = element.getAttribute("data-footnote-def") ?? ""
          return label.length > 0 ? { label } : false
        },
      },
    ]
  },
  renderHTML({ node }) {
    const label = typeof node.attrs.label === "string" ? node.attrs.label : ""
    return ["div", { "data-footnote-def": label, class: "loreloom-footnote-def" }, 0]
  },
  markdownTokenName: "footnoteDef",
  markdownTokenizer: {
    name: "footnoteDef",
    level: "block",
    start(src) {
      return src.search(FOOTNOTE_DEF_START_RE)
    },
    tokenize(src, _tokens, lexer) {
      const match = FOOTNOTE_DEF_LINE_RE.exec(src)
      if (!match?.[1] || !match[2]) {
        return undefined
      }
      // Decline indented multi-paragraph footnote continuations so the lossless guard keeps them safe in Source mode.
      const rest = src.slice(match[0].length)
      if (FOOTNOTE_INDENTED_CONTINUATION_RE.test(rest)) {
        return undefined
      }
      const content = match[2]
      return {
        type: "footnoteDef",
        raw: match[0],
        label: match[1],
        text: content,
        tokens: lexer.inlineTokens(content),
      }
    },
  },
  parseMarkdown: (token, helpers) => {
    const label = typeof token.label === "string" ? token.label : ""
    return helpers.createNode("footnoteDef", { label }, helpers.parseInline(token.tokens ?? []))
  },
  renderMarkdown: (node, helpers) => {
    const label = typeof node.attrs?.label === "string" ? node.attrs.label : ""
    return `[^${label}]: ${helpers.renderChildren(node)}`
  },
})

function createCanonicalStarterKit(): AnyExtension {
  return StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    // Replaced with LoreloomParagraph so inline SafeImage nodes stay schema-valid inside standalone paragraphs.
    paragraph: false,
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

/** Returns the headless TipTap schema extensions shared by MarkdownManager, DraftEditor, and HTML export. */
export function getHeadlessMarkdownExtensions(): AnyExtension[] {
  return [
    createCanonicalStarterKit(),
    LoreloomParagraph,
    TableKit.configure({
      table: {
        resizable: false,
      },
    }),
    TaskList,
    TaskItem.configure({
      nested: true,
    }),
    SafeImage.configure({
      inline: true,
      allowBase64: false,
    }),
    FootnoteRef,
    FootnoteDef,
  ]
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

function containsImageToken(tokens: readonly MarkedTokenLike[] | undefined): boolean {
  if (!tokens) {
    return false
  }
  for (const token of tokens) {
    if (!token || typeof token !== "object") {
      continue
    }
    if (token.type === "image") {
      return true
    }
    if (Array.isArray(token.tokens) && containsImageToken(token.tokens)) {
      return true
    }
  }
  return false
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

    if (token.type === "taskList") {
      for (const item of token.items ?? []) {
        scanTokensForUnsupportedConstructs(item.tokens, found)
        scanTokensForUnsupportedConstructs(item.nestedTokens, found)
      }
      continue
    }

    if (token.type === "image") {
      if (!isSafeMarkdownImageUrl(token.href ?? "")) {
        found.add("images")
      }
      continue
    }

    if (token.type === "link") {
      // TipTap's Link mark only applies to text nodes and drops the outer link on linked images (`[![a](b)](c)`).
      if (containsImageToken(token.tokens)) {
        found.add("images")
      }
      scanTokensForUnsupportedConstructs(token.tokens, found)
      continue
    }

    if (token.type === "footnoteRef") {
      continue
    }

    if (token.type === "footnoteDef") {
      scanTokensForUnsupportedConstructs(token.tokens, found)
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
        const leadingRaw = (item.raw ?? item.text ?? "").replace(/^\s*(?:\d+[.)]\s+|[-+*]\s+)/, "")
        if (token.ordered && (item.task || /^\[[ xX]\][ \t]+/.test(leadingRaw))) {
          found.add("task lists")
        }
        // Skip the leading checkbox token on supported unordered GFM task items before scanning nested content.
        const itemTokens =
          !token.ordered && item.task ? (item.tokens ?? []).filter(child => child.type !== "checkbox") : item.tokens
        scanTokensForUnsupportedConstructs(itemTokens, found)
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

function canonicalizeTableCellTokens(tokens: readonly MarkedTokenLike[] | undefined): CanonicalToken[] {
  const normalized = canonicalizeMarkedTokens(tokens)
  if (normalized.length === 0) {
    return []
  }
  const first = normalized[0]
  if (first?.type === "text") {
    first.text = first.text.trimStart()
  }
  const last = normalized[normalized.length - 1]
  if (last?.type === "text") {
    last.text = last.text.trimEnd()
  }
  return normalized.filter(token => !(token.type === "text" && token.text.length === 0))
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
    case "image": {
      return {
        type: "image",
        href: token.href ?? "",
        title: token.title ?? null,
        alt: normalizeInlineText(token.text ?? ""),
      }
    }
    case "table": {
      const align = (token.align ?? []).map(entry =>
        entry === "left" || entry === "center" || entry === "right" ? entry : null
      )
      return {
        type: "table",
        align,
        header: (token.header ?? []).map(cell => canonicalizeTableCellTokens(cell.tokens)),
        rows: (token.rows ?? []).map(row => row.map(cell => canonicalizeTableCellTokens(cell.tokens))),
      }
    }
    case "footnoteRef": {
      return {
        type: "footnoteRef",
        label: token.label ?? "",
      }
    }
    case "footnoteDef": {
      return {
        type: "footnoteDef",
        label: token.label ?? "",
        children: canonicalizeMarkedTokens(token.tokens),
      }
    }
    case "taskList": {
      return {
        type: "list",
        ordered: false,
        start: null,
        items: (token.items ?? []).map(item => {
          const inlineChildren = canonicalizeMarkedTokens(item.tokens)
          const nestedChildren = canonicalizeMarkedTokens(item.nestedTokens)
          const children: CanonicalToken[] = []
          if (inlineChildren.length > 0) {
            children.push({ type: "paragraph", children: inlineChildren })
          }
          children.push(...nestedChildren)
          return {
            task: true,
            checked: Boolean(item.checked),
            children,
          }
        }),
      }
    }
    case "list": {
      return {
        type: "list",
        ordered: Boolean(token.ordered),
        start: token.ordered ? (token.start === "" || token.start === undefined ? 1 : Number(token.start)) : null,
        items: (token.items ?? []).map(item => {
          const filteredTokens =
            !token.ordered && item.task ? (item.tokens ?? []).filter(child => child.type !== "checkbox") : item.tokens
          return {
            task: Boolean(item.task),
            checked: typeof item.checked === "boolean" ? item.checked : null,
            children: canonicalizeMarkedTokens(filteredTokens),
          }
        }),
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
    // TipTap normalizes mixed bullet markers (`*`, `+`, `-`) into `-` and splits mixed bullet/task lists.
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

function renderTableCellToHtml(node: JSONContent, tag: "th" | "td"): string {
  const attrs: string[] = []
  const align = node.attrs?.align
  if (align === "left" || align === "center" || align === "right") {
    attrs.push(`style="text-align:${align}"`)
  }
  if (typeof node.attrs?.colspan === "number" && node.attrs.colspan > 1) {
    attrs.push(`colspan="${Math.round(node.attrs.colspan)}"`)
  }
  if (typeof node.attrs?.rowspan === "number" && node.attrs.rowspan > 1) {
    attrs.push(`rowspan="${Math.round(node.attrs.rowspan)}"`)
  }
  const attrString = attrs.length > 0 ? ` ${attrs.join(" ")}` : ""
  const children = node.content ?? []
  const innerHtml =
    children.length === 1 && children[0]?.type === "paragraph"
      ? renderJsonContentArrayToHtml(children[0].content)
      : renderJsonContentArrayToHtml(children)
  return `<${tag}${attrString}>${innerHtml}</${tag}>`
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
    case "taskList": {
      return `<ul data-type="taskList">${renderJsonContentArrayToHtml(node.content)}</ul>`
    }
    case "taskItem": {
      const checked = Boolean(node.attrs?.checked)
      const checkedAttr = checked ? " checked" : ""
      return `<li data-type="taskItem" data-checked="${checked ? "true" : "false"}"><input type="checkbox" disabled${checkedAttr}>${renderJsonContentArrayToHtml(node.content)}</li>`
    }
    case "table": {
      const rows = node.content ?? []
      const headerRows: JSONContent[] = []
      const bodyRows: JSONContent[] = []
      let readingHeader = true
      for (const row of rows) {
        const cells = row.content ?? []
        const isHeaderRow = cells.length > 0 && cells.every(cell => cell.type === "tableHeader")
        if (readingHeader && isHeaderRow) {
          headerRows.push(row)
        } else {
          readingHeader = false
          bodyRows.push(row)
        }
      }
      const thead = headerRows.length > 0 ? `<thead>${renderJsonContentArrayToHtml(headerRows)}</thead>` : ""
      const tbody = bodyRows.length > 0 ? `<tbody>${renderJsonContentArrayToHtml(bodyRows)}</tbody>` : ""
      return `<table>${thead}${tbody}</table>`
    }
    case "tableRow": {
      return `<tr>${renderJsonContentArrayToHtml(node.content)}</tr>`
    }
    case "tableHeader": {
      return renderTableCellToHtml(node, "th")
    }
    case "tableCell": {
      return renderTableCellToHtml(node, "td")
    }
    case "image": {
      const rawSrc = typeof node.attrs?.src === "string" ? node.attrs.src : ""
      const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : ""
      const safeSrc = sanitizeMarkdownImageUrl(rawSrc)
      if (!safeSrc) {
        // Strip unsafe image schemes to plain escaped alt text instead of emitting dangerous `src` attributes.
        return escapeHtml(alt)
      }
      const titleAttr =
        typeof node.attrs?.title === "string" && node.attrs.title.length > 0
          ? ` title="${escapeHtml(node.attrs.title)}"`
          : ""
      return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}"${titleAttr}>`
    }
    case "footnoteRef": {
      const label = typeof node.attrs?.label === "string" ? node.attrs.label : ""
      return `<sup data-footnote-ref="${escapeHtml(label)}">[${escapeHtml(label)}]</sup>`
    }
    case "footnoteDef": {
      const label = typeof node.attrs?.label === "string" ? node.attrs.label : ""
      return `<div data-footnote-def="${escapeHtml(label)}"><span>[${escapeHtml(label)}]</span> ${renderJsonContentArrayToHtml(node.content)}</div>`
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
  private readonly schema: ReturnType<typeof getSchema>

  constructor(extensions: AnyExtension[] = getHeadlessMarkdownExtensions()) {
    this.schema = getSchema(extensions)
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
   * Splits leading YAML front matter (preserved verbatim outside ProseMirror), scans for unsupported constructs,
   * validates against the live ProseMirror schema, and verifies canonicalized round-trip fidelity.
   */
  checkRichCompatibility(markdown: string): MarkdownCompatibilityResult {
    const { body: rawBody } = splitFrontMatter(markdown)
    const body = normalizeLineEndings(rawBody)
    if (body.trim().length === 0) {
      return { lossless: true, reasons: [] }
    }

    const found = new Set<UnsupportedMarkdownConstruct>()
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

    // Verify both ProseMirror schema validity and semantic round-trip fidelity through TipTap's pipeline.
    try {
      const parsed = this.parse(body)
      const pmDoc = createDocument(parsed, this.schema)
      pmDoc.check()
      const roundTripped = this.serialize(pmDoc.toJSON())
      const roundTrippedTokens = this.manager.instance.lexer(roundTripped) as MarkedTokensList
      const inputCanonical = JSON.stringify(canonicalizeMarkedTokens(inputTokens))
      const outputCanonical = JSON.stringify(canonicalizeMarkedTokens(roundTrippedTokens))
      if (inputCanonical !== outputCanonical && found.size === 0) {
        found.add("unsupported Markdown syntax")
      }
    } catch {
      if (found.size === 0) {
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
   * and omits unsafe link/image protocols (`javascript:`, `vbscript:`, `data:`, `file:`).
   */
  renderToHtml(markdown: string): string {
    const { body: rawBody } = splitFrontMatter(markdown)
    const body = normalizeLineEndings(rawBody)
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
