import { $nodeSchema, $remark } from "@milkdown/kit/utils"
import { formatSectionMarker } from "@shared/domain-types"
import type { Html, Root, RootContent } from "mdast"

const SECTION_MARKER_COMMENT_RE = /^<!--\s*section:\s*(.+?)\s*-->$/i

interface SectionMarkerMdastNode {
  type: "sectionMarker"
  title: string
  position?: Html["position"]
}

function extractSectionMarkerTitle(child: RootContent): string | null {
  if (child.type === "html") {
    const match = SECTION_MARKER_COMMENT_RE.exec(child.value.trim())
    return match?.[1]?.trim() || null
  }
  // Milkdown's commonmark remarkHtmlTransformer wraps standalone HTML blocks in a single-child paragraph.
  if (child.type === "paragraph" && child.children.length === 1 && child.children[0]?.type === "html") {
    const match = SECTION_MARKER_COMMENT_RE.exec(child.children[0].value.trim())
    return match?.[1]?.trim() || null
  }
  return null
}

/**
 * Remark plugin that upgrades top-level `<!-- section: Title -->` HTML comment nodes into dedicated
 * `sectionMarker` MDAST nodes (preserving `position` so Milkdown's `preserveSource` tracks them cleanly).
 */
export const remarkSectionMarkerPlugin = $remark("loreloom-section-marker", () => () => (tree: Root) => {
  if (!Array.isArray(tree.children)) {
    return
  }
  for (let idx = 0; idx < tree.children.length; idx += 1) {
    const child = tree.children[idx]
    if (!child) {
      continue
    }
    const title = extractSectionMarkerTitle(child)
    if (!title) {
      continue
    }
    const markerNode: SectionMarkerMdastNode = {
      type: "sectionMarker",
      title,
      ...(child.position ? { position: child.position } : {}),
    }
    tree.children[idx] = markerNode as unknown as RootContent
  }
})

/**
 * Untitled (`P`) Blueprint section delimiter (`<!-- section: Title -->`) rendered as a non-editable
 * divider pill in Milkdown Rich mode and serialized back to Markdown verbatim.
 */
export const sectionMarkerSchema = $nodeSchema("sectionMarker", () => ({
  group: "block",
  atom: true,
  selectable: true,
  isolating: true,
  marks: "",
  attrs: {
    title: { default: "", validate: "string" },
  },
  parseDOM: [
    {
      tag: "div[data-section-marker]",
      getAttrs: dom => {
        if (!(dom instanceof HTMLElement)) {
          return false
        }
        const title = (dom.getAttribute("data-section-marker") ?? "").trim()
        return title.length > 0 ? { title } : false
      },
    },
  ],
  toDOM: node => {
    const title = typeof node.attrs.title === "string" ? node.attrs.title : ""
    return [
      "div",
      {
        "data-section-marker": title,
        class: "loreloom-section-marker",
        contenteditable: "false",
      },
      ["span", { class: "loreloom-section-marker-badge" }, "P"],
      ["span", { class: "loreloom-section-marker-label" }, title],
    ]
  },
  parseMarkdown: {
    match: node => node.type === "sectionMarker",
    runner: (state, node, type) => {
      const rawTitle = (node as { title?: unknown }).title
      const title = typeof rawTitle === "string" ? rawTitle.trim() : ""
      state.addNode(type, { title })
    },
  },
  toMarkdown: {
    match: node => node.type.name === "sectionMarker",
    runner: (state, node) => {
      const title = typeof node.attrs.title === "string" ? node.attrs.title : ""
      state.addNode("html", undefined, formatSectionMarker(title))
    },
  },
}))

export const sectionMarkerPlugins = [remarkSectionMarkerPlugin, sectionMarkerSchema].flat()
