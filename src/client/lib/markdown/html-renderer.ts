import type { AlignType, Nodes as MdastNode, Root, TableRow } from "mdast"
import {
  escapeHtml,
  sanitizeExternalMarkdownLinkUrl,
  sanitizeMarkdownImageUrl,
  sanitizeMarkdownLinkUrl,
} from "@/lib/markdown/sanitize"

const SECTION_MARKER_HTML_RE = /^<!--\s*section:\s*.+?\s*-->$/i

function renderChildren(children: readonly MdastNode[] | undefined): string {
  if (!children || children.length === 0) {
    return ""
  }
  return children.map(renderMdastNodeToHtml).join("")
}

function renderTableCell(cell: TableRow["children"][number], tag: "th" | "td", align: AlignType): string {
  const alignAttr = align === "left" || align === "center" || align === "right" ? ` style="text-align:${align}"` : ""
  return `<${tag}${alignAttr}>${renderChildren(cell.children)}</${tag}>`
}

/**
 * Renders a remark/GFM MDAST node into clean, sanitized semantic HTML.
 * Shares the same remark parser ecosystem used by Milkdown and SafeMarkdown,
 * omitting Loreloom `<!-- section: ... -->` markers and stripping unsafe URL schemes.
 */
export function renderMdastNodeToHtml(node: MdastNode): string {
  switch (node.type) {
    case "root": {
      return renderChildren(node.children)
    }
    case "paragraph": {
      return `<p>${renderChildren(node.children)}</p>`
    }
    case "heading": {
      const level = Math.max(1, Math.min(6, Math.round(node.depth)))
      return `<h${level}>${renderChildren(node.children)}</h${level}>`
    }
    case "blockquote": {
      return `<blockquote>${renderChildren(node.children)}</blockquote>`
    }
    case "list": {
      const isTaskList = !node.ordered && node.children.some(item => typeof item.checked === "boolean")
      if (isTaskList) {
        return `<ul data-type="taskList">${renderChildren(node.children)}</ul>`
      }
      if (node.ordered) {
        const startAttr = typeof node.start === "number" && node.start !== 1 ? ` start="${node.start}"` : ""
        return `<ol${startAttr}>${renderChildren(node.children)}</ol>`
      }
      return `<ul>${renderChildren(node.children)}</ul>`
    }
    case "listItem": {
      if (typeof node.checked === "boolean") {
        const checked = node.checked
        const checkedAttr = checked ? " checked" : ""
        return `<li data-type="taskItem" data-checked="${checked ? "true" : "false"}"><input type="checkbox" disabled${checkedAttr}>${renderChildren(node.children)}</li>`
      }
      return `<li>${renderChildren(node.children)}</li>`
    }
    case "table": {
      const alignList = node.align ?? []
      const [headerRow, ...bodyRows] = node.children
      const thead = headerRow
        ? `<thead><tr>${headerRow.children.map((cell, idx) => renderTableCell(cell, "th", alignList[idx] ?? null)).join("")}</tr></thead>`
        : ""
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                row =>
                  `<tr>${row.children.map((cell, idx) => renderTableCell(cell, "td", alignList[idx] ?? null)).join("")}</tr>`
              )
              .join("")}</tbody>`
          : ""
      return `<table>${thead}${tbody}</table>`
    }
    case "code": {
      const lang = (node.lang ?? "").trim()
      const classAttr = lang.length > 0 ? ` class="language-${escapeHtml(lang)}"` : ""
      return `<pre><code${classAttr}>${escapeHtml(node.value)}</code></pre>`
    }
    case "thematicBreak": {
      return "<hr>"
    }
    case "break": {
      return "<br>"
    }
    case "strong": {
      return `<strong>${renderChildren(node.children)}</strong>`
    }
    case "emphasis": {
      return `<em>${renderChildren(node.children)}</em>`
    }
    case "delete": {
      return `<s>${renderChildren(node.children)}</s>`
    }
    case "inlineCode": {
      return `<code>${escapeHtml(node.value)}</code>`
    }
    case "link": {
      const innerHtml = renderChildren(node.children)
      const safeHref = sanitizeMarkdownLinkUrl(node.url, { allowRelative: true, allowAutoHttps: false })
      if (!safeHref) {
        return innerHtml
      }
      const titleAttr = node.title ? ` title="${escapeHtml(node.title)}"` : ""
      const isExternal = sanitizeExternalMarkdownLinkUrl(safeHref) !== null
      const targetAttrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ""
      return `<a href="${escapeHtml(safeHref)}"${targetAttrs}${titleAttr}>${innerHtml}</a>`
    }
    case "image": {
      const alt = node.alt ?? ""
      const safeSrc = sanitizeMarkdownImageUrl(node.url)
      if (!safeSrc) {
        return escapeHtml(alt)
      }
      const titleAttr = node.title ? ` title="${escapeHtml(node.title)}"` : ""
      return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}"${titleAttr}>`
    }
    case "footnoteReference": {
      const label = node.label ?? node.identifier
      return `<sup data-footnote-ref="${escapeHtml(label)}">[${escapeHtml(label)}]</sup>`
    }
    case "footnoteDefinition": {
      const label = node.label ?? node.identifier
      const firstChild = node.children[0]
      const bodyHtml =
        node.children.length === 1 && firstChild?.type === "paragraph"
          ? renderChildren(firstChild.children)
          : renderChildren(node.children)
      return `<div data-footnote-def="${escapeHtml(label)}"><span>[${escapeHtml(label)}]</span> ${bodyHtml}</div>`
    }
    case "html": {
      // Untitled (`P`) Blueprint section markers are editor-only hints and never emit into exported HTML.
      if (SECTION_MARKER_HTML_RE.test(node.value.trim())) {
        return ""
      }
      return escapeHtml(node.value)
    }
    case "text": {
      return escapeHtml(node.value)
    }
    default: {
      if ("children" in node && Array.isArray(node.children)) {
        return renderChildren(node.children as MdastNode[])
      }
      if ("value" in node && typeof node.value === "string") {
        return escapeHtml(node.value)
      }
      return ""
    }
  }
}

/** Renders a parsed remark/GFM MDAST root tree to clean, sanitized semantic HTML. */
export function renderMdastRootToHtml(root: Root): string {
  return renderMdastNodeToHtml(root)
}
