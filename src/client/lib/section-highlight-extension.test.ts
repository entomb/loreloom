import { CrepeBuilder } from "@milkdown/crepe/builder"
import { commandsCtx, editorViewCtx } from "@milkdown/kit/core"
import { undoCommand } from "@milkdown/kit/plugin/history"
import { trailingConfig } from "@milkdown/kit/plugin/trailing"
import { undoDepth } from "@milkdown/kit/prose/history"
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import type { EditorView } from "@milkdown/kit/prose/view"
import { cleanup } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SectionGutterItem } from "@shared/domain-types"
import { sectionMarkerPlugins } from "@/lib/milkdown/section-marker"
import {
  SECTION_HIGHLIGHT_CONT_CLASS,
  SECTION_HIGHLIGHT_FIRST_CLASS,
  SECTION_HIGHLIGHT_FOCUS_CLASS,
  SECTION_HIGHLIGHT_LAST_CLASS,
  SECTION_HIGHLIGHT_META_KEY,
  SECTION_HIGHLIGHT_TARGET_CLASS,
  collectSectionHeadings,
  matchSectionHeading,
  resolveSectionBlockRanges,
  resolveSectionNodeIdForProseMirrorPos,
  resolveSectionNodeIdForSourceLine,
  sectionHighlightPlugin,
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

interface FixtureEditor {
  crepe: CrepeBuilder
  root: HTMLDivElement
  view: EditorView
}

const fixtures: FixtureEditor[] = []

async function createFixtureEditor(markdown = ARTICLE_MARKDOWN): Promise<FixtureEditor> {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const crepe = new CrepeBuilder({
    root,
    defaultValue: markdown,
    preserveSource: true,
  })
  crepe.editor
    .config(ctx => {
      ctx.set(trailingConfig.key, {
        shouldAppend: () => false,
        getNode: state => state.schema.nodes.paragraph?.create() ?? state.doc,
      })
    })
    .use(sectionMarkerPlugins)
    .use(sectionHighlightPlugin)

  await crepe.create()
  const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
  const fixture = { crepe, root, view }
  fixtures.push(fixture)
  return fixture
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
function decoratedTags(view: EditorView, className: string) {
  return Array.from(view.dom.querySelectorAll(`.${className}`), element => element.tagName)
}

function sync(view: EditorView, focusedNodeId: string | null, chatTargetNodeId: string | null) {
  syncSectionHighlight(view, { focusedNodeId, chatTargetNodeId, sectionGutter: GUTTER })
}

async function cleanupFixtures() {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()
    if (fixture) {
      await fixture.crepe.destroy()
      fixture.root.remove()
    }
  }
}

describe("section highlight heading matcher", () => {
  afterEach(async () => {
    cleanup()
    await cleanupFixtures()
    vi.restoreAllMocks()
  })

  it("collects headings in document order and drops a single leading H1 article title", async () => {
    const { view } = await createFixtureEditor()
    const { doc } = view.state
    const headings = collectSectionHeadings(doc)
    const headingBlocks = topLevelBlocks(doc).filter(block => block.type === "heading")

    expect(headings.map(heading => heading.text)).toEqual(["Opening", "Hook", "Methods", "Setup", "Closing"])
    expect(headings.map(heading => heading.level)).toEqual([2, 3, 2, 3, 2])
    expect(headings.map(heading => heading.pos)).toEqual(headingBlocks.slice(1).map(block => block.from))
  })

  it("keeps every heading when there is no lone leading H1 title and ignores headings inside code fences", async () => {
    const { view } = await createFixtureEditor(
      ["Intro prose first.", "", "# One", "", "```md", "## Not a heading", "```", "", "# Two"].join("\n")
    )

    expect(collectSectionHeadings(view.state.doc).map(heading => heading.text)).toEqual(["One", "Two"])
  })

  it("keeps a lone H1 when prose precedes it and ignores headings nested inside blockquotes", async () => {
    const { view } = await createFixtureEditor(
      ["Intro prose before H1.", "", "# Only H1", "", "> ## Quoted heading", "", "## Real section"].join("\n")
    )

    expect(collectSectionHeadings(view.state.doc).map(heading => heading.text)).toEqual(["Only H1", "Real section"])
  })

  it("collects untitled P section markers (<!-- section: Title -->) alongside headings", async () => {
    const { view } = await createFixtureEditor(
      ["# Title", "", "<!-- section: Opening Hook -->", "", "Hook prose.", "", "## Body", "", "Body prose."].join("\n")
    )

    expect(
      collectSectionHeadings(view.state.doc).map(heading => ({ text: heading.text, level: heading.level }))
    ).toEqual([
      { text: "Opening Hook", level: 0 },
      { text: "Body", level: 2 },
    ])
  })

  it("matches by section index and falls back to a normalized title when the index disagrees", async () => {
    const { view } = await createFixtureEditor()
    const headings = collectSectionHeadings(view.state.doc)

    expect(matchSectionHeading(headings, { sectionIndex: 2, title: "Methods" })?.text).toBe("Methods")
    expect(matchSectionHeading(headings, { sectionIndex: 0, title: "  CLOSING " })?.text).toBe("Closing")
    expect(matchSectionHeading(headings, { sectionIndex: 1, title: "Renamed heading" })?.text).toBe("Hook")
    expect(matchSectionHeading(headings, { sectionIndex: 99, title: "Missing" })).toBeNull()
    expect(matchSectionHeading(headings, { sectionIndex: null, title: "Missing" })).toBeNull()
  })
})

describe("section block ranges", () => {
  afterEach(async () => {
    cleanup()
    await cleanupFixtures()
  })

  it("maps each linked section to its heading and the blocks up to the next section heading", async () => {
    const { view } = await createFixtureEditor()
    const { doc } = view.state
    const blocks = topLevelBlocks(doc)

    expect(blocks.map(block => block.type)).toEqual([
      "heading",
      "paragraph",
      "heading",
      "paragraph",
      "heading",
      "bullet_list",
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

  it("returns no ranges when the gutter is empty or only holds unlinked items", async () => {
    const { view } = await createFixtureEditor()
    const { doc } = view.state

    expect(resolveSectionBlockRanges(doc, []).size).toBe(0)
    expect(resolveSectionBlockRanges(doc, [GUTTER[5]!]).size).toBe(0)
  })

  it("ends a section at the next heading in the document even when the gutter lists no later section", async () => {
    const { view } = await createFixtureEditor()
    const { doc } = view.state
    const blocks = topLevelBlocks(doc)

    const partial = resolveSectionBlockRanges(doc, [GUTTER[0]!])

    expect(partial.get("opening")).toEqual({ headingPos: blocks[2]!.from, blocks: spans(blocks.slice(2, 4)) })
  })

  it("keeps the indexed heading when the title does not match and no heading shares the title", async () => {
    const { view } = await createFixtureEditor()
    const { doc } = view.state
    const blocks = topLevelBlocks(doc)

    const renamed = resolveSectionBlockRanges(doc, [makeGutterItem("ghost", "Renamed in outline", 0)])

    expect(renamed.get("ghost")).toEqual({ headingPos: blocks[2]!.from, blocks: spans(blocks.slice(2, 4)) })
  })
})

describe("section highlight Milkdown plugin", () => {
  afterEach(async () => {
    cleanup()
    await cleanupFixtures()
    vi.restoreAllMocks()
  })

  it("decorates the focused section faintly and the chat target more strongly, with the target winning", async () => {
    const { view } = await createFixtureEditor()

    sync(view, null, null)
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    sync(view, "opening", null)
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FIRST_CLASS)).toEqual(["H2"])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_CONT_CLASS)).toEqual(["P"])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_LAST_CLASS)).toEqual(["P"])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    sync(view, "opening", "hook")
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H3", "UL"])

    // Both on one section: only the deeper chat-target highlight remains.
    sync(view, "hook", "hook")
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H3", "UL"])

    // Table sections decorate both heading and table block.
    sync(view, null, "setup")
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toHaveLength(2)

    sync(view, null, null)
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])
  })

  it("ignores unknown, unlinked, and non-node highlight requests", async () => {
    const { view } = await createFixtureEditor()

    sync(view, "unlinked", "missing-node")
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    expect(decoratedTags(view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])
    expect(SECTION_HIGHLIGHT_META_KEY.getState(view.state)?.input.focusedNodeId).toBe("unlinked")
  })

  it("leaves Markdown serialization byte-for-byte unchanged while decorations are active", async () => {
    const plain = await createFixtureEditor()
    const decorated = await createFixtureEditor()
    sync(decorated.view, "methods", "closing")

    expect(decorated.crepe.getMarkdown()).toBe(plain.crepe.getMarkdown())

    // Identical edits on both editors must still serialize identically.
    for (const fixture of [plain, decorated]) {
      const insertPos = topLevelBlocks(fixture.view.state.doc)[7]!.to
      const paragraph = fixture.view.state.schema.nodes.paragraph!.create(
        null,
        fixture.view.state.schema.text("Added inside Methods.")
      )
      fixture.view.dispatch(fixture.view.state.tr.insert(insertPos, paragraph))
    }
    expect(decorated.crepe.getMarkdown()).toBe(plain.crepe.getMarkdown())
    expect(decoratedTags(decorated.view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "BLOCKQUOTE", "P"])
    expect(decoratedTags(decorated.view, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
  })

  it("recomputes decorations on document changes without touching the transaction history", async () => {
    const { crepe, view } = await createFixtureEditor()
    sync(view, "opening", null)

    const insertPos = topLevelBlocks(view.state.doc)[3]!.to
    const paragraph = view.state.schema.nodes.paragraph!.create(
      null,
      view.state.schema.text("Second opening paragraph.")
    )
    view.dispatch(view.state.tr.insert(insertPos, paragraph))
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P", "P"])

    // Decoration sync is history-free: one undo removes only the inserted paragraph.
    crepe.editor.action(ctx => ctx.get(commandsCtx).call(undoCommand.key))
    expect(decoratedTags(view, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    expect(undoDepth(view.state)).toBe(0)
  })

  it("skips the dispatch when the highlight inputs are unchanged", async () => {
    const { view } = await createFixtureEditor()
    const dispatch = vi.spyOn(view, "dispatch")

    sync(view, "opening", "hook")
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())
    expect(SECTION_HIGHLIGHT_META_KEY.getState(view.state)?.input).toEqual({
      focusedNodeId: "opening",
      chatTargetNodeId: "hook",
      sectionGutter: GUTTER,
    })

    sync(view, "opening", "hook")
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())

    // Equal gutter contents in a fresh array are still "unchanged" (React fallback arrays).
    syncSectionHighlight(view, {
      focusedNodeId: "opening",
      chatTargetNodeId: "hook",
      sectionGutter: GUTTER.map(item => ({ ...item })),
    })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything())
  })

  it("resolves linked Blueprint nodeIds for ProseMirror selection positions and Source 1-based line numbers", async () => {
    const { view } = await createFixtureEditor()
    const blocks = topLevelBlocks(view.state.doc)

    // Title H1 and preamble paragraph resolve to null.
    expect(resolveSectionNodeIdForProseMirrorPos(view.state.doc, blocks[0]!.from + 1, GUTTER)).toBeNull()
    expect(resolveSectionNodeIdForProseMirrorPos(view.state.doc, blocks[1]!.from + 1, GUTTER)).toBeNull()
    // Blocks inside linked sections resolve to their section nodeId.
    expect(resolveSectionNodeIdForProseMirrorPos(view.state.doc, blocks[3]!.from + 1, GUTTER)).toBe("opening")
    expect(resolveSectionNodeIdForProseMirrorPos(view.state.doc, blocks[5]!.from + 1, GUTTER)).toBe("hook")
    expect(resolveSectionNodeIdForProseMirrorPos(view.state.doc, blocks[11]!.from + 1, GUTTER)).toBe("closing")

    const lineGutter: readonly SectionGutterItem[] = [
      { ...makeGutterItem("opening", "Opening", 0), startLine: 5, endLine: 7 },
      { ...makeGutterItem("hook", "Hook", 1), startLine: 9, endLine: 12 },
      makeGutterItem("unlinked", "Nowhere", null),
    ]
    expect(resolveSectionNodeIdForSourceLine(1, lineGutter)).toBeNull()
    expect(resolveSectionNodeIdForSourceLine(6, lineGutter)).toBe("opening")
    expect(resolveSectionNodeIdForSourceLine(10, lineGutter)).toBe("hook")
    expect(resolveSectionNodeIdForSourceLine(20, lineGutter)).toBeNull()
  })
})
