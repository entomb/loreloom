import type { Nodes as MdastNode, Root } from "mdast"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { normalizeLineEndings, splitFrontMatter } from "@/lib/markdown/front-matter"
import { renderMdastRootToHtml } from "@/lib/markdown/html-renderer"
import { isSafeMarkdownImageUrl } from "@/lib/markdown/sanitize"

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

const markdownParser = unified().use(remarkParse).use(remarkGfm)

function scanMdastForMilkdownLossyConstructs(node: MdastNode, found: Set<UnsupportedMarkdownConstruct>): void {
  // Never inspect code blocks or inline code spans so Markdown examples inside code never false-positive.
  if (node.type === "code" || node.type === "inlineCode") {
    return
  }

  switch (node.type) {
    case "definition":
    case "linkReference":
    case "imageReference": {
      // Milkdown preserves reference links on untouched blocks via `preserveSource: true`.
      // Editing a block containing a reference link inlines the resolved URL and drops the `[ref]:` definition.
      found.add("reference links")
      break
    }
    case "image": {
      if (!isSafeMarkdownImageUrl(node.url)) {
        found.add("images")
      }
      break
    }
    default: {
      break
    }
  }

  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      scanMdastForMilkdownLossyConstructs(child as MdastNode, found)
    }
  }
}

/**
 * Headless Markdown parser, compatibility checker, and HTML renderer shared across
 * `ArticleDocumentSession`, `DraftEditor`, and HTML export (`export-article.ts`).
 *
 * Uses the same `unified` + `remark-parse` + `remark-gfm` stack as Milkdown and `SafeMarkdown`,
 * running purely in Node and browsers with zero DOM or TipTap dependencies.
 */
export class MarkdownEditorCodec {
  /** Parses Markdown (with GFM tables, task lists, strikethrough, and footnotes) into a remark MDAST root. */
  parse(markdown: string): Root {
    return markdownParser.parse(normalizeLineEndings(markdown))
  }

  /**
   * Checks whether a Markdown document can be edited in Milkdown Rich view without silent loss.
   *
   * With Milkdown `commonmark` + `gfm` + `preserveSource: true`, custom `sectionMarker`, and YAML front-matter
   * preservation (`splitFrontMatter`), tables, task lists (ordered & unordered), multi-paragraph footnotes,
   * linked images, raw HTML, HTML comments, and `<!-- section: ... -->` markers all round-trip losslessly.
   * Only reference-link definitions (inlined if their block is edited) and unsafe image URLs remain guarded.
   */
  checkRichCompatibility(markdown: string): MarkdownCompatibilityResult {
    const { body: rawBody } = splitFrontMatter(markdown)
    const body = normalizeLineEndings(rawBody)
    if (body.trim().length === 0) {
      return { lossless: true, reasons: [] }
    }

    const found = new Set<UnsupportedMarkdownConstruct>()
    try {
      const tree = this.parse(body)
      scanMdastForMilkdownLossyConstructs(tree, found)
    } catch {
      found.add("unsupported Markdown syntax")
    }

    const reasons = CONSTRUCT_DISPLAY_ORDER.filter(construct => found.has(construct))
    return {
      lossless: reasons.length === 0,
      reasons,
    }
  }

  /**
   * Renders Markdown into clean, sanitized semantic HTML via the shared remark/GFM AST.
   * Strips leading YAML front matter and omits unsafe link/image protocols (`javascript:`, `vbscript:`, `data:`, `file:`).
   */
  renderToHtml(markdown: string): string {
    const { body: rawBody } = splitFrontMatter(markdown)
    const body = normalizeLineEndings(rawBody)
    if (body.trim().length === 0) {
      return ""
    }
    return renderMdastRootToHtml(this.parse(body))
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

/** Renders Markdown into sanitized semantic HTML using the shared remark/GFM pipeline. */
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
