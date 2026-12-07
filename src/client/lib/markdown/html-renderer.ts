import type { JSONContent } from "@tiptap/core"
import {
  escapeHtml,
  sanitizeExternalMarkdownLinkUrl,
  sanitizeMarkdownImageUrl,
  sanitizeMarkdownLinkUrl,
} from "@/lib/markdown/sanitize"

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

/** Renders a canonical TipTap `JSONContent` tree into clean, sanitized semantic HTML. */
export function renderJsonNodeToHtml(node: JSONContent): string {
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
    case "sectionMarker": {
      // Untitled (`P`) Blueprint comment markers are editor-only structure hints and never render in exported HTML.
      return ""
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
