import { cleanup } from "@testing-library/react"
import { Editor } from "@tiptap/core"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SectionGutterItem } from "@shared/domain-types"
import { createMarkdownEditorExtensions } from "@/lib/markdown-schema"
import {
  SECTION_HIGHLIGHT_FOCUS_CLASS,
  SECTION_HIGHLIGHT_META_KEY,
  SECTION_HIGHLIGHT_TARGET_CLASS,
  SectionHighlightExtension,
  collectSectionHeadings,
  matchSectionHeading,
  resolveSectionBlockRanges,
  syncSectionHighlight,
} from "@/lib/section-highlight-extension"

const ARTICLE_MARKDOWN = [
  "# Article Title",
  "",
  "Intro paragraph before any section.",
  "",
  "## Opening",
  "",
  "Opening body.",
  "",
  "### Hook",
  "",
  "- Hook point one",
  "- Hook point two",
  "",
  "## Methods",
  "",
  "> A quote",
  "",
  "### Setup",
  "",
  "| Col | Value |",
  "| --- | --- |",
  "| a | 1 |",
  "",
  "## Closing",
  "",
  "Closing body.",
].join("\n")

function makeGutterItem(nodeId: string, title: string, sectionIndex: number | null) {
  return {
    nodeId,
    parentId: null,
    order: 0,
    depth: 0,
    title,
    status: "synced",
    headingLevel: 2,
    headingPath: [title],
    startLine: sectionIndex === null ? null : 1,
    endLine: sectionIndex === null ? null : 2,
    sectionIndex,
  } satisfies SectionGutterItem
}

/** Mirrors the server-side section list for `ARTICLE_MARKDOWN` (title H1 dropped, H2/H3 in document order). */
const GUTTER: readonly SectionGutterItem[] = [
  makeGutterItem("opening", "Opening", 0),
  { ...makeGutterItem("hook", "Hook", 1), headingLevel: 3 },
  makeGutterItem("methods", "Methods", 2),
  { ...makeGutterItem("setup", "Setup", 3), headingLevel: 3 },
  makeGutterItem("closing", "Closing", 4),
  makeGutterItem("unlinked", "Nowhere", null),
]

const editors: Editor[] = []

function createFixtureEditor(markdown = ARTICLE_MARKDOWN): Editor {
  const editor = new Editor({
    extensions: [...createMarkdownEditorExtensions(), SectionHighlightExtension],
    content: markdown,
    contentType: "markdown",
  })
  editors.push(editor)
  return editor
}

function topLevelBlocks(doc: ProseMirrorNode) {
  const blocks: Array<{ type: string; from: number; to: number }> = []
  doc.forEach((child, offset) => {
    blocks.push({ type: child.type.name, from: offset, to: offset + child.nodeSize })
  })
  return blocks
}

function spans(blocks: ReturnType<typeof topLevelBlocks>) {
  return blocks.map(({ from, to }) => ({ from, to }))
}

/** Tag names of decorated elements, in document order. */
function decoratedTags(editor: Editor, className: string) {
  return Array.from(editor.view.dom.querySelectorAll(`.${className}`), element => element.tagName)
}

function sync(editor: Editor, focusedNodeId: string | null, chatTargetNodeId: string | null) {
  syncSectionHighlight(editor, { focusedNodeId, chatTargetNodeId, sectionGutter: GUTTER })
}

describe("section highlight heading matcher", () => {
  it("collects headings in document order and drops a single leading H1 article title", () => {
    const { doc } = createFixtureEditor().state
    const headings = collectSectionHeadings(doc)
    const headingBlocks = topLevelBlocks(doc).filter(block => block.type === "heading")

    expect(headings.map(heading => heading.text)).toEqual(["Opening", "Hook", "Methods", "Setup", "Closing"])
    expect(headings.map(heading => heading.level)).toEqual([2, 3, 2, 3, 2])
    expect(headings.map(heading => heading.pos)).toEqual(headingBlocks.slice(1).map(block => block.from))
  })

  it("keeps every heading when there is no lone leading H1 title and ignores headings inside code fences", () => {
    const { doc } = createFixtureEditor(
      ["Intro prose first.", "", "# One", "", "```md", "## Not a heading", "```", "", "# Two"].join("\n")
    ).state

    expect(collectSectionHeadings(doc).map(heading => heading.text)).toEqual(["One", "Two"])
  })

  it("keeps a lone H1 when prose precedes it and ignores headings nested inside blockquotes", () => {
    const { doc } = createFixtureEditor(
      ["Intro prose before H1.", "", "# Only H1", "", "> ## Quoted heading", "", "## Real section"].join("\n")
    ).state

    expect(collectSectionHeadings(doc).map(heading => heading.text)).toEqual(["Only H1", "Real section"])
  })

  it("matches by section index and falls back to a normalized title when the index disagrees", () => {
    const { doc } = createFixtureEditor().state
    const headings = collectSectionHeadings(doc)

    expect(matchSectionHeading(headings, { sectionIndex: 2, title: "Methods" })?.text).toBe("Methods")
    expect(matchSectionHeading(headings, { sectionIndex: 0, title: "  CLOSING " })?.text).toBe("Closing")
    expect(matchSectionHeading(headings, { sectionIndex: 1, title: "Renamed heading" })?.text).toBe("Hook")
    expect(matchSectionHeading(headings, { sectionIndex: 99, title: "Missing" })).toBeNull()
    expect(matchSectionHeading(headings, { sectionIndex: null, title: "Missing" })).toBeNull()
  })
})

describe("section block ranges", () => {
  it("maps each linked section to its heading and the blocks up to the next section heading", () => {
    const { doc } = createFixtureEditor().state
    const blocks = topLevelBlocks(doc)

    expect(blocks.map(block => block.type)).toEqual([
      "heading",
      "paragraph",
      "heading",
      "paragraph",
      "heading",
      "bulletList",
      "heading",
      "blockquote",
      "heading",
      "table",
      "heading",
      "paragraph",
    ])

    const ranges = resolveSectionBlockRanges(doc, GUTTER)

    // The H1 title and preamble belong to no section.
    expect(ranges.size).toBe(5)
    expect(ranges.has("unlinked")).toBe(false)
    expect(ranges.get("opening")).toEqual({ headingPos: blocks[2]!.from, blocks: spans(blocks.slice(2, 4)) })
    expect(ranges.get("hook")).toEqual({ headingPos: blocks[4]!.from, blocks: spans(blocks.slice(4, 6)) })
    expect(ranges.get("methods")).toEqual({ headingPos: blocks[6]!.from, blocks: spans(blocks.slice(6, 8)) })
    expect(ranges.get("setup")).toEqual({ headingPos: blocks[8]!.from, blocks: spans(blocks.slice(8, 10)) })
    // The last section runs to the end of the document.
    expect(ranges.get("closing")).toEqual({ headingPos: blocks[10]!.from, blocks: spans(blocks.slice(10, 12)) })
  })

  it("returns no ranges when the gutter is empty or only holds unlinked items", () => {
    const { doc } = createFixtureEditor().state

    expect(resolveSectionBlockRanges(doc, []).size).toBe(0)
    expect(resolveSectionBlockRanges(doc, [GUTTER[5]!]).size).toBe(0)
  })

  it("ends a section at the next heading in the document even when the gutter lists no later section", () => {
    const { doc } = createFixtureEditor().state
    const blocks = topLevelBlocks(doc)

    const partial = resolveSectionBlockRanges(doc, [GUTTER[0]!])

    expect(partial.get("opening")).toEqual({ headingPos: blocks[2]!.from, blocks: spans(blocks.slice(2, 4)) })
  })

  it("keeps the indexed heading when the title does not match and no heading shares the title", () => {
    const { doc } = createFixtureEditor().state
    const blocks = topLevelBlocks(doc)

    const renamed = resolveSectionBlockRanges(doc, [makeGutterItem("ghost", "Renamed in outline", 0)])

    expect(renamed.get("ghost")).toEqual({ headingPos: blocks[2]!.from, blocks: spans(blocks.slice(2, 4)) })
  })
})

describe("section highlight extension", () => {
  afterEach(() => {
    cleanup()
    while (editors.length > 0) {
      editors.pop()?.destroy()
    }
    vi.restoreAllMocks()
  })

  it("decorates the focused section faintly and the chat target more strongly, with the target winning", () => {
    const editor = createFixtureEditor()
    const htmlBefore = editor.getHTML()

    sync(editor, null, null)
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    sync(editor, "opening", null)
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    sync(editor, "opening", "hook")
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H3", "UL"])

    // Both on one section: only the deeper chat-target highlight remains.
    sync(editor, "hook", "hook")
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H3", "UL"])

    // Table sections decorate exactly one element per block (the table wrapper node view).
    sync(editor, null, "setup")
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toHaveLength(2)

    sync(editor, null, null)
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    expect(editor.getHTML()).toBe(htmlBefore)
  })

  it("ignores unknown, unlinked, and non-node highlight requests", () => {
    const editor = createFixtureEditor()

    sync(editor, "unlinked", "missing-node")
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])
    expect(SECTION_HIGHLIGHT_META_KEY.getState(editor.state)?.input.focusedNodeId).toBe("unlinked")
  })

  it("leaves Markdown serialization byte-for-byte unchanged while decorations are active", () => {
    const plain = createFixtureEditor()
    const decorated = createFixtureEditor()
    sync(decorated, "methods", "closing")

    expect(decorated.getMarkdown()).toBe(plain.getMarkdown())

    // Identical edits on both editors must still serialize identically.
    for (const editor of [plain, decorated]) {
      editor.commands.insertContentAt(topLevelBlocks(editor.state.doc)[7]!.to, "Added inside Methods.")
    }
    expect(decorated.getMarkdown()).toBe(plain.getMarkdown())
    expect(decoratedTags(decorated, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "BLOCKQUOTE", "P"])
    expect(decoratedTags(decorated, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
  })

  it("recomputes decorations on document changes without touching the transaction history", () => {
    const editor = createFixtureEditor()
    sync(editor, "opening", null)

    editor.commands.insertContentAt(topLevelBlocks(editor.state.doc)[3]!.to, "Second opening paragraph.")
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P", "P"])

    // Decoration sync is history-free: one undo removes only the inserted paragraph.
    editor.commands.undo()
    expect(decoratedTags(editor, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(editor.can().undo()).toBe(false)
  })

  it("skips the dispatch when the highlight inputs are unchanged", () => {
    const editor = createFixtureEditor()
    const dispatch = vi.spyOn(editor.view, "dispatch")

    sync(editor, "opening", "hook")
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())
    expect(SECTION_HIGHLIGHT_META_KEY.getState(editor.state)?.input).toEqual({
      focusedNodeId: "opening",
      chatTargetNodeId: "hook",
      sectionGutter: GUTTER,
    })

    sync(editor, "opening", "hook")
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())

    // Equal gutter contents in a fresh array are still "unchanged" (React fallback arrays).
    syncSectionHighlight(editor, {
      focusedNodeId: "opening",
      chatTargetNodeId: "hook",
      sectionGutter: GUTTER.map(item => ({ ...item })),
    })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())
  })
})
