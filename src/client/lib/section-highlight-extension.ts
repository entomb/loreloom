import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import { Plugin, PluginKey } from "@milkdown/kit/prose/state"
import type { EditorView } from "@milkdown/kit/prose/view"
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view"
import { $prose } from "@milkdown/kit/utils"
import type { SectionGutterItem } from "@shared/domain-types"

export const SECTION_HIGHLIGHT_FOCUS_CLASS = "loreloom-section-highlight-focus"
export const SECTION_HIGHLIGHT_TARGET_CLASS = "loreloom-section-highlight-target"
export const SECTION_HIGHLIGHT_FIRST_CLASS = "loreloom-section-highlight-first"
export const SECTION_HIGHLIGHT_CONT_CLASS = "loreloom-section-highlight-cont"
export const SECTION_HIGHLIGHT_LAST_CLASS = "loreloom-section-highlight-last"

/** Heading node located inside the Draft document, in document order. */
export interface SectionHeading {
  /** Position directly before the heading node (valid input for `view.nodeDOM`). */
  pos: number
  text: string
  level: number
}

/** Top-level Draft blocks covered by one Blueprint section. */
export interface SectionBlockRange {
  /** Position of the section's matched heading node. */
  headingPos: number
  /** Before/after positions of each top-level block in the section, in document order. */
  blocks: Array<{ from: number; to: number }>
}

/** Highlight inputs pushed from React into the ProseMirror plugin. */
export interface SectionHighlightInput {
  focusedNodeId: string | null
  chatTargetNodeId: string | null
  sectionGutter: readonly SectionGutterItem[]
}

interface SectionHighlightState {
  input: SectionHighlightInput
  decorations: DecorationSet
}

const EMPTY_INPUT: SectionHighlightInput = { focusedNodeId: null, chatTargetNodeId: null, sectionGutter: [] }

/** Plugin key, doubled as the transaction meta key that carries the next `SectionHighlightInput`. */
export const SECTION_HIGHLIGHT_META_KEY = new PluginKey<SectionHighlightState>("loreloomSectionHighlight")

/**
 * Collects top-level heading nodes in document order, dropping a single leading `# H1` that acts as the article title.
 * Mirrors the server-side `parseMarkdownSections` title rule (ignoring headings nested inside blockquotes/lists and
 * keeping a lone `# H1` when prose precedes it) so heading indexes line up with `sectionIndex`.
 */
export function collectSectionHeadings(doc: ProseMirrorNode): SectionHeading[] {
  const headings: SectionHeading[] = []
  let firstNonEmptyBlockPos: number | null = null

  doc.forEach((node, offset) => {
    if (firstNonEmptyBlockPos === null && (node.type.name !== "paragraph" || node.textContent.trim().length > 0)) {
      firstNonEmptyBlockPos = offset
    }
    if (node.type.name === "heading") {
      const level = typeof node.attrs.level === "number" ? node.attrs.level : 2
      headings.push({ pos: offset, text: node.textContent.trim(), level })
    } else if (node.type.name === "sectionMarker") {
      const title = typeof node.attrs.title === "string" ? node.attrs.title.trim() : ""
      headings.push({ pos: offset, text: title, level: 0 })
    }
  })

  const h1Count = headings.filter(heading => heading.level === 1).length
  const firstHeading = headings[0]
  return h1Count === 1 && firstHeading?.level === 1 && firstHeading.pos === firstNonEmptyBlockPos
    ? headings.slice(1)
    : headings
}

/** Matches a section by outline index, falling back to a normalized title match when the index disagrees. */
export function matchSectionHeading(
  headings: readonly SectionHeading[],
  target: { sectionIndex: number | null; title: string }
): SectionHeading | null {
  const title = target.title.trim().toLowerCase()
  const byIndex =
    target.sectionIndex !== null && target.sectionIndex >= 0 && target.sectionIndex < headings.length
      ? headings[target.sectionIndex]
      : undefined

  if (!byIndex || byIndex.text.toLowerCase() !== title) {
    const byTitle = headings.find(heading => heading.text.toLowerCase() === title)
    if (byTitle) {
      return byTitle
    }
  }
  return byIndex ?? null
}

/**
 * Maps every linked section in `sectionGutter` to the top-level Draft blocks it covers: from its heading up to
 * (excluding) the next section heading, matching the server's `ParsedMarkdownSection` line range.
 */
export function resolveSectionBlockRanges(
  doc: ProseMirrorNode,
  sectionGutter: readonly SectionGutterItem[]
): Map<string, SectionBlockRange> {
  const ranges = new Map<string, SectionBlockRange>()
  if (sectionGutter.length === 0) {
    return ranges
  }

  const headings = collectSectionHeadings(doc)
  const headingIndexByPos = new Map(headings.map((heading, index) => [heading.pos, index]))
  const headingIndexByNodeId = new Map<string, number>()

  for (const item of sectionGutter) {
    if (item.sectionIndex === null) {
      continue
    }
    const heading = matchSectionHeading(headings, item)
    const headingIndex = heading ? headingIndexByPos.get(heading.pos) : undefined
    if (headingIndex !== undefined) {
      headingIndexByNodeId.set(item.nodeId, headingIndex)
    }
  }
  if (headingIndexByNodeId.size === 0) {
    return ranges
  }

  // Section N spans from its heading to the next heading in the document, whatever the gutter lists.
  const blocksByHeading = headings.map(() => [] as SectionBlockRange["blocks"])
  // Blocks are visited in order, so one forward cursor finds the only section each block can overlap.
  let sectionIndex = 0
  doc.forEach((node, offset) => {
    while ((headings[sectionIndex + 1]?.pos ?? Infinity) <= offset) {
      sectionIndex += 1
    }
    // Blocks before the first section heading (article title, preamble) belong to no section.
    const sectionStart = headings[sectionIndex]?.pos
    if (sectionStart !== undefined && offset + node.nodeSize > sectionStart) {
      blocksByHeading[sectionIndex]?.push({ from: offset, to: offset + node.nodeSize })
    }
  })

  for (const [nodeId, headingIndex] of headingIndexByNodeId) {
    const heading = headings[headingIndex]
    if (heading) {
      ranges.set(nodeId, { headingPos: heading.pos, blocks: blocksByHeading[headingIndex] ?? [] })
    }
  }
  return ranges
}

/**
 * Resolves the linked Blueprint `nodeId` whose top-level Draft section contains ProseMirror position `pos`,
 * or `null` when `pos` lies in the article title, preamble, or outside any linked section.
 */
export function resolveSectionNodeIdForProseMirrorPos(
  doc: ProseMirrorNode,
  pos: number,
  sectionGutter: readonly SectionGutterItem[]
): string | null {
  if (sectionGutter.length === 0) {
    return null
  }
  const ranges = resolveSectionBlockRanges(doc, sectionGutter)
  for (const [nodeId, range] of ranges) {
    const first = range.blocks[0]
    const last = range.blocks[range.blocks.length - 1]
    if (first && last && pos >= first.from && pos <= last.to) {
      return nodeId
    }
  }
  return null
}

/**
 * Resolves the linked Blueprint `nodeId` covering 1-based Source line `lineNumber`,
 * or `null` when the line lies in frontmatter, article title, preamble, or outside any linked section.
 */
export function resolveSectionNodeIdForSourceLine(
  lineNumber: number,
  sectionGutter: readonly SectionGutterItem[]
): string | null {
  if (lineNumber < 1 || sectionGutter.length === 0) {
    return null
  }
  let bestNodeId: string | null = null
  let bestSpan = Infinity
  for (const item of sectionGutter) {
    if (item.startLine === null || item.endLine === null) {
      continue
    }
    if (lineNumber >= item.startLine && lineNumber <= item.endLine) {
      const span = item.endLine - item.startLine
      if (span <= bestSpan) {
        bestSpan = span
        bestNodeId = item.nodeId
      }
    }
  }
  return bestNodeId
}

const PREVIEW_HIGHLIGHT_CLASSES = [
  SECTION_HIGHLIGHT_FOCUS_CLASS,
  SECTION_HIGHLIGHT_TARGET_CLASS,
  SECTION_HIGHLIGHT_FIRST_CLASS,
  SECTION_HIGHLIGHT_CONT_CLASS,
  SECTION_HIGHLIGHT_LAST_CLASS,
] as const

interface PreviewSectionHeading extends SectionHeading {
  element: HTMLElement
  childIndex: number
}

function collectPreviewSectionHeadings(container: HTMLElement): PreviewSectionHeading[] {
  const children = [...container.children].filter((el): el is HTMLElement => el instanceof HTMLElement)
  const headings: PreviewSectionHeading[] = []
  let firstNonEmptyIndex: number | null = null

  children.forEach((el, childIndex) => {
    const markerTitle = el.getAttribute("data-section-marker")
    const isEmptyParagraph = el.tagName === "P" && (el.textContent ?? "").trim().length === 0
    if (firstNonEmptyIndex === null && (!isEmptyParagraph || markerTitle !== null)) {
      firstNonEmptyIndex = childIndex
    }
    if (/^H[1-6]$/.test(el.tagName)) {
      headings.push({
        pos: childIndex,
        childIndex,
        element: el,
        text: (el.textContent ?? "").trim(),
        level: Number(el.tagName[1]),
      })
    } else if (markerTitle !== null) {
      headings.push({
        pos: childIndex,
        childIndex,
        element: el,
        text: markerTitle.trim(),
        level: 0,
      })
    }
  })

  const h1Count = headings.filter(heading => heading.level === 1).length
  const firstHeading = headings[0]
  return h1Count === 1 && firstHeading?.level === 1 && firstHeading.childIndex === firstNonEmptyIndex
    ? headings.slice(1)
    : headings
}

/** Locates a linked section heading or untitled `P` marker DOM element inside Draft Preview mode. */
export function findPreviewSectionHeadingElement(
  container: HTMLElement | null,
  target: { sectionIndex: number | null; title: string }
): HTMLElement | null {
  if (!container) {
    return null
  }
  const headings = collectPreviewSectionHeadings(container)
  const matched = matchSectionHeading(headings, target)
  return matched ? ((matched as PreviewSectionHeading).element ?? null) : null
}

/**
 * Tags direct block children in Preview mode with `data-loreloom-section-node-id` for click-to-sync
 * and applies continuous focus/chat-target section highlight classes without mutating Markdown.
 */
export function syncPreviewSectionHighlights(container: HTMLElement | null, input: SectionHighlightInput): void {
  if (!container) {
    return
  }
  const children = [...container.children].filter((el): el is HTMLElement => el instanceof HTMLElement)
  for (const el of children) {
    el.classList.remove(...PREVIEW_HIGHLIGHT_CLASSES)
    delete el.dataset.loreloomSectionNodeId
  }
  if (input.sectionGutter.length === 0 || children.length === 0) {
    return
  }

  const headings = collectPreviewSectionHeadings(container)
  if (headings.length === 0) {
    return
  }

  const headingIndexByPos = new Map(headings.map((heading, idx) => [heading.pos, idx]))
  const nodeIdByHeadingIndex = new Map<number, string>()
  const headingIndexByNodeId = new Map<string, number>()

  for (const item of input.sectionGutter) {
    if (item.sectionIndex === null) {
      continue
    }
    const matched = matchSectionHeading(headings, item)
    const headingIdx = matched ? headingIndexByPos.get(matched.pos) : undefined
    if (headingIdx !== undefined) {
      nodeIdByHeadingIndex.set(headingIdx, item.nodeId)
      headingIndexByNodeId.set(item.nodeId, headingIdx)
    }
  }

  const blocksByNodeId = new Map<string, HTMLElement[]>()
  for (let headingIdx = 0; headingIdx < headings.length; headingIdx += 1) {
    const nodeId = nodeIdByHeadingIndex.get(headingIdx)
    const startIdx = headings[headingIdx]?.childIndex
    if (!nodeId || startIdx === undefined) {
      continue
    }
    const endIdx = headings[headingIdx + 1]?.childIndex ?? children.length
    const sectionBlocks: HTMLElement[] = []
    for (let childIdx = startIdx; childIdx < endIdx; childIdx += 1) {
      const child = children[childIdx]
      if (!child) {
        continue
      }
      child.dataset.loreloomSectionNodeId = nodeId
      // Skip zero-height section marker anchors when assigning visible highlight boxes so the first real block gets top radius.
      if (!child.classList.contains("loreloom-preview-section-anchor")) {
        sectionBlocks.push(child)
      }
    }
    blocksByNodeId.set(nodeId, sectionBlocks)
  }

  // Apply focus first so explicit chat-target highlight always wins on the same section.
  for (const [nodeId, baseClass] of [
    [input.focusedNodeId, SECTION_HIGHLIGHT_FOCUS_CLASS],
    [input.chatTargetNodeId, SECTION_HIGHLIGHT_TARGET_CLASS],
  ] as const) {
    if (nodeId === null || !headingIndexByNodeId.has(nodeId)) {
      continue
    }
    const blocks = blocksByNodeId.get(nodeId) ?? []
    const lastIndex = blocks.length - 1
    blocks.forEach((el, index) => {
      el.classList.remove(...PREVIEW_HIGHLIGHT_CLASSES)
      el.classList.add(baseClass)
      if (index === 0) {
        el.classList.add(SECTION_HIGHLIGHT_FIRST_CLASS)
      } else {
        el.classList.add(SECTION_HIGHLIGHT_CONT_CLASS)
      }
      if (index === lastIndex) {
        el.classList.add(SECTION_HIGHLIGHT_LAST_CLASS)
      }
    })
  }
}

function buildSectionDecorations(doc: ProseMirrorNode, input: SectionHighlightInput): DecorationSet {
  if ((input.focusedNodeId === null && input.chatTargetNodeId === null) || input.sectionGutter.length === 0) {
    return DecorationSet.empty
  }

  const ranges = resolveSectionBlockRanges(doc, input.sectionGutter)
  // Focus is written first so the deeper chat-target highlight wins when both resolve to the same block.
  const highlightByPos = new Map<number, { to: number; className: string }>()
  for (const [nodeId, baseClass] of [
    [input.focusedNodeId, SECTION_HIGHLIGHT_FOCUS_CLASS],
    [input.chatTargetNodeId, SECTION_HIGHLIGHT_TARGET_CLASS],
  ] as const) {
    if (nodeId === null) {
      continue
    }
    const blocks = ranges.get(nodeId)?.blocks ?? []
    const lastIndex = blocks.length - 1
    blocks.forEach((block, index) => {
      const classes: string[] = [baseClass]
      if (index === 0) {
        classes.push(SECTION_HIGHLIGHT_FIRST_CLASS)
      } else {
        classes.push(SECTION_HIGHLIGHT_CONT_CLASS)
      }
      if (index === lastIndex) {
        classes.push(SECTION_HIGHLIGHT_LAST_CLASS)
      }
      highlightByPos.set(block.from, { to: block.to, className: classes.join(" ") })
    })
  }

  const decorations = [...highlightByPos]
    .toSorted(([left], [right]) => left - right)
    .map(([from, highlight]) => Decoration.node(from, highlight.to, { class: highlight.className }))
  return decorations.length === 0 ? DecorationSet.empty : DecorationSet.create(doc, decorations)
}

function createSectionHighlightPlugin(): Plugin<SectionHighlightState> {
  return new Plugin<SectionHighlightState>({
    key: SECTION_HIGHLIGHT_META_KEY,
    state: {
      init: () => ({ input: EMPTY_INPUT, decorations: DecorationSet.empty }),
      // oxlint-disable-next-line eslint/max-params
      apply(tr, value, _oldState, newState) {
        const input = tr.getMeta(SECTION_HIGHLIGHT_META_KEY) as SectionHighlightInput | undefined
        if (input === undefined && !tr.docChanged) {
          return value
        }
        const nextInput = input ?? value.input
        return { input: nextInput, decorations: buildSectionDecorations(newState.doc, nextInput) }
      },
    },
    props: {
      decorations: state => SECTION_HIGHLIGHT_META_KEY.getState(state)?.decorations,
    },
  })
}

/** Compares only the fields `resolveSectionBlockRanges` reads, so a re-fetched article with an equal outline is a no-op. */
function isSameGutterForHighlight(left: readonly SectionGutterItem[], right: readonly SectionGutterItem[]): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((item, index) => {
        const other = right[index]
        return (
          other !== undefined &&
          other.nodeId === item.nodeId &&
          other.sectionIndex === item.sectionIndex &&
          other.title === item.title
        )
      }))
  )
}

function isSameSectionHighlightInput(left: SectionHighlightInput, right: SectionHighlightInput): boolean {
  return (
    left.focusedNodeId === right.focusedNodeId &&
    left.chatTargetNodeId === right.chatTargetNodeId &&
    isSameGutterForHighlight(left.sectionGutter, right.sectionGutter)
  )
}

/** Pushes new highlight inputs into the Draft's plugin through a document-free, history-free transaction. */
export function syncSectionHighlight(view: EditorView | null | undefined, input: SectionHighlightInput): void {
  if (!view || view.isDestroyed) {
    return
  }
  const current = SECTION_HIGHLIGHT_META_KEY.getState(view.state)?.input
  if (current && isSameSectionHighlightInput(current, input)) {
    return
  }
  view.dispatch(
    view.state.tr
      .setMeta(SECTION_HIGHLIGHT_META_KEY, input)
      .setMeta("addToHistory", false)
      .setMeta("skipTrailingNode", true)
  )
}

/**
 * View-only Milkdown ProseMirror plugin for the focused and chat-targeted Blueprint sections.
 * Decorates top-level DOM nodes without touching document content or Markdown serialization.
 */
export const sectionHighlightPlugin = $prose(() => createSectionHighlightPlugin())
