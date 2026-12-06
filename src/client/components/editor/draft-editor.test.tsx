import { cleanup, fireEvent, render } from "@testing-library/react"
import { createDocument, getSchema } from "@tiptap/core"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SectionGutterItem, StudioSettingsPatch } from "@shared/domain-types"
import { DraftEditor } from "@/components/editor/draft-editor"
import type { DraftEditorProps } from "@/components/editor/draft-editor"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { findMatchesInProseMirrorDoc, findTextMatchesInString } from "@/lib/find-highlight-extension"
import { getHeadlessMarkdownExtensions } from "@/lib/markdown/codec"
import {
  StudioTestProviders,
  makeTestStudioSettingsContext,
  makeTestWorkspaceContext,
} from "@/test-utils/studio-context-fixtures"

const FILE_PATH = "posts/wrap.md"
const MARKDOWN = [
  "# Wrapped guide",
  "",
  "A paragraph long enough to wrap across several rows once the pane is narrow.",
  "## Details",
  "Short line",
].join("\n")
const LOGICAL_LINES = MARKDOWN.split("\n")
// One row is ~22.75px; the long paragraph wraps to four rows and the last line to two.
const WRAPPED_HEIGHTS = [22.75, 22.75, 91, 22.75, 45.5]
const HEIGHTS_BY_TEXT: ReadonlyMap<string, number> = new Map(
  LOGICAL_LINES.map((line, idx) => [line, WRAPPED_HEIGHTS[idx] ?? 0])
)
const DETAILS_ITEM: SectionGutterItem = {
  nodeId: "sec_details",
  parentId: null,
  order: 0,
  depth: 0,
  title: "Details",
  status: "synced",
  headingLevel: 2,
  headingPath: ["Details"],
  startLine: 4,
  endLine: 4,
  sectionIndex: 0,
}

function makeSession(content: string): ArticleDocumentSession {
  const session = new ArticleDocumentSession({
    writeFile: async (path, nextContent) => ({
      path,
      content: nextContent,
      mtimeMs: 1_700_000_000_000,
      hash: "h_saved",
    }),
  })
  session.open(
    { workspacePath: "/ws-a", filePath: FILE_PATH },
    { path: FILE_PATH, content, mtimeMs: 1_700_000_000_000, hash: "h1" }
  )
  session.setEditorMode("source")
  return session
}

function renderSourceEditor(session: ArticleDocumentSession, props: Partial<DraftEditorProps> = {}) {
  const view = render(
    <TooltipProvider>
      <DraftEditor session={session} showSourceLineNumbers {...props} />
    </TooltipProvider>
  )
  const textarea = view.getByLabelText(`Markdown source for ${FILE_PATH}`) as HTMLTextAreaElement
  // The gutter and measurement mirror are aria-hidden, so they are queried structurally next to the textarea.
  return {
    ...view,
    textarea,
    getGutter: () => textarea.previousElementSibling as HTMLElement | null,
    getMirror: () => textarea.parentElement?.nextElementSibling as HTMLElement | null,
  }
}

interface FakeRectHandle {
  /** Line texts that were measured, in measurement order. */
  measured: string[]
  /** Changes the scrollport width the textarea reports, as a classic scrollbar or a pane resize would. */
  setScrollportWidth: (width: number) => void
  /** Changes the font sentinel's reported width, as a swap to a font with different metrics would. */
  setSentinelWidth: (width: number) => void
}

/**
 * Fakes the wrapped height reported for each mirror line, keyed by its text, since happy-dom has no layout engine.
 */
function mockMirrorLineHeights(heightsByText: ReadonlyMap<string, number>): FakeRectHandle {
  const measured: string[] = []
  let scrollportWidth = 0
  let sentinelWidth = 0
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function fakeRect(this: Element) {
    // The textarea's reported width stands in for the scrollport the mirror has to match.
    if (this instanceof HTMLTextAreaElement) {
      return { height: 0, width: scrollportWidth } as DOMRect
    }
    const parent = this.parentElement
    const mirror = parent?.parentElement ?? null
    const isSentinel = parent !== null && parent.classList.contains("invisible") && this === parent.firstElementChild
    if (isSentinel) {
      return { height: 0, width: sentinelWidth } as DOMRect
    }
    const isMirrorLine = mirror !== null && mirror.classList.contains("invisible") && parent === mirror.lastElementChild
    if (!isMirrorLine) {
      return { height: 0, width: 0 } as DOMRect
    }
    const text = this.textContent ?? ""
    measured.push(text)
    return { height: heightsByText.get(text === "\u00a0" ? "" : text) ?? 0, width: 0 } as DOMRect
  })
  return {
    measured,
    setScrollportWidth: width => (scrollportWidth = width),
    setSentinelWidth: width => (sentinelWidth = width),
  }
}

/** Stand-in for ResizeObserver that lets a test deliver size-change notifications by hand. */
class FakeResizeObserver implements ResizeObserver {
  static latest: FakeResizeObserver | null = null
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.latest = this
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}

  notify(...targets: Array<Element | null>): void {
    this.callback(
      targets.map(target => ({ target }) as ResizeObserverEntry),
      this as unknown as ResizeObserver
    )
  }
}

function getGutterRowHeights(gutter: HTMLElement | null): Array<string | undefined> {
  return Array.from(gutter?.children ?? [], row => (row as HTMLElement).style.height || undefined)
}

describe("DraftEditor Source mode word wrap", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("renders the Wrap toggle beside Outline and measures one gutter row per logical line while wrapping", () => {
    const { measured } = mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { getByRole, textarea, getGutter, getMirror } = renderSourceEditor(makeSession(MARKDOWN))

    const wrapToggle = getByRole("button", { name: "Toggle word wrap" })
    const outlineToggle = getByRole("button", { name: "Toggle section outline" })
    expect(wrapToggle.getAttribute("aria-pressed")).toBe("true")
    expect(wrapToggle.parentElement).toBe(outlineToggle.parentElement)

    expect(textarea.getAttribute("wrap")).toBe("soft")
    expect(textarea.className).toContain("whitespace-pre-wrap")
    expect(textarea.className).toContain("break-words")

    const gutter = getGutter()
    expect(gutter).not.toBeNull()
    expect(Array.from(gutter?.children ?? [], row => row.textContent)).toEqual(["1", "2", "3", "4", "5"])
    expect(getMirror()?.getAttribute("aria-hidden")).toBe("true")
    // Every logical line is measured once; blank lines keep a non-breaking space so they still measure a full row.
    expect(measured).toEqual(LOGICAL_LINES.map(line => (line.length > 0 ? line : "\u00a0")))
  })

  it("clears stretched gutter row heights and enables horizontal scrolling when wrap is toggled off locally", () => {
    mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { getByRole, textarea, getGutter, getMirror } = renderSourceEditor(makeSession(MARKDOWN), {
      sectionGutter: [DETAILS_ITEM],
      highlightedNodeId: DETAILS_ITEM.nodeId,
    })

    expect(getGutterRowHeights(getGutter())).toEqual(["22.75px", "22.75px", "91px", "22.75px", "45.5px"])

    fireEvent.click(getByRole("button", { name: "Toggle word wrap" }))

    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("false")
    expect(textarea.getAttribute("wrap")).toBe("off")
    expect(textarea.className).toContain("whitespace-pre")
    expect(textarea.className).toContain("overflow-x-auto")
    // Per-line rows remain mounted for section tinting, with all wrapped inline heights cleared.
    expect(Array.from(getGutter()?.children ?? [], row => row.textContent)).toEqual(["1", "2", "3", "4", "5"])
    expect(getGutterRowHeights(getGutter())).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect(getGutter()?.children[3]?.className).toContain("bg-surface-hover/80")
    expect(getMirror()).toBeNull()
  })

  it("lets the host control wrap through sourceWordWrap and onToggleSourceWordWrap", () => {
    const session = makeSession(MARKDOWN)
    const onToggleSourceWordWrap = vi.fn<() => void>()
    const { getByRole, rerender, textarea, getGutter } = renderSourceEditor(session, {
      sourceWordWrap: false,
      onToggleSourceWordWrap,
    })

    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("false")
    expect(textarea.getAttribute("wrap")).toBe("off")

    fireEvent.click(getByRole("button", { name: "Toggle word wrap" }))
    expect(onToggleSourceWordWrap).toHaveBeenCalledExactlyOnceWith()
    // Controlled: the editor never flips the value on its own.
    expect(textarea.getAttribute("wrap")).toBe("off")

    rerender(
      <TooltipProvider>
        <DraftEditor
          session={session}
          showSourceLineNumbers
          sourceWordWrap
          onToggleSourceWordWrap={onToggleSourceWordWrap}
        />
      </TooltipProvider>
    )
    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("true")
    expect(textarea.getAttribute("wrap")).toBe("soft")
    expect(Array.from(getGutter()?.children ?? [], row => row.textContent)).toEqual(["1", "2", "3", "4", "5"])
  })

  it("keeps wrapping without the gutter when Source line numbers are hidden", () => {
    const { textarea, getGutter, getMirror } = renderSourceEditor(makeSession(MARKDOWN), {
      showSourceLineNumbers: false,
    })

    expect(textarea.getAttribute("wrap")).toBe("soft")
    expect(textarea.className).toContain("whitespace-pre-wrap")
    expect(getGutter()).toBeNull()
    expect(getMirror()).toBeNull()
  })

  it("hides the Wrap toggle in Rich mode", () => {
    const session = makeSession(MARKDOWN)
    session.setEditorMode("rich")
    const { queryByRole } = render(
      <TooltipProvider>
        <DraftEditor session={session} />
      </TooltipProvider>
    )

    expect(queryByRole("button", { name: "Toggle section outline" })).not.toBeNull()
    expect(queryByRole("button", { name: "Toggle word wrap" })).toBeNull()
  })

  it("stretches each gutter row to its measured wrapped height", () => {
    mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { getGutter } = renderSourceEditor(makeSession(MARKDOWN))

    expect(getGutterRowHeights(getGutter())).toEqual(["22.75px", "22.75px", "91px", "22.75px", "45.5px"])
  })

  it("re-measures only the lines an edit touched", () => {
    const heightsByText = new Map(HEIGHTS_BY_TEXT).set("Shorter", 68.25)
    const { measured } = mockMirrorLineHeights(heightsByText)
    const { textarea, getGutter } = renderSourceEditor(makeSession(MARKDOWN))
    const firstPass = measured.length

    fireEvent.change(textarea, { target: { value: MARKDOWN.replace("Short line", "Shorter") } })

    expect(measured.slice(firstPass)).toEqual(["Shorter"])
    expect(getGutterRowHeights(getGutter())).toEqual(["22.75px", "22.75px", "91px", "22.75px", "68.25px"])
  })

  it("keeps every row aligned to its own line when a line is inserted above", () => {
    const heightsByText = new Map(HEIGHTS_BY_TEXT).set("Inserted tall line", 45.5)
    const { measured } = mockMirrorLineHeights(heightsByText)
    const { textarea, getGutter } = renderSourceEditor(makeSession(MARKDOWN))

    fireEvent.change(textarea, { target: { value: `Inserted tall line\n${MARKDOWN}` } })

    expect(measured.at(-1)).toBe("Inserted tall line")
    expect(Array.from(getGutter()?.children ?? [], row => row.textContent)).toEqual(["1", "2", "3", "4", "5", "6"])
    expect(getGutterRowHeights(getGutter())).toEqual(["45.5px", "22.75px", "22.75px", "91px", "22.75px", "45.5px"])
  })

  it("measures CRLF lines without their carriage return, as the textarea shows them", () => {
    const { measured } = mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { getGutter } = renderSourceEditor(makeSession(MARKDOWN.replaceAll("\n", "\r\n")))

    // Each line arrives with a trailing "\r"; the blank second line arrives as a bare "\r" and still measures a full row.
    expect(measured).toEqual(LOGICAL_LINES.map(line => (line.length > 0 ? line : "\u00a0")))
    expect(getGutterRowHeights(getGutter())).toEqual(["22.75px", "22.75px", "91px", "22.75px", "45.5px"])
  })

  it("re-measures nothing on ResizeObserver's initial report or a height-only resize, such as the selection strip", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    const { measured } = mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { textarea, getMirror, getGutter } = renderSourceEditor(makeSession(MARKDOWN))
    const sentinel = getMirror()?.firstElementChild ?? null
    const firstPass = measured.length

    // The observer reports both elements once when observation starts, at the size the layout effect just measured.
    FakeResizeObserver.latest!.notify(textarea, sentinel)
    // Showing the selection strip makes the textarea shorter without changing its scrollport width.
    FakeResizeObserver.latest!.notify(textarea)

    expect(measured).toHaveLength(firstPass)
    expect(getGutterRowHeights(getGutter())).toEqual(["22.75px", "22.75px", "91px", "22.75px", "45.5px"])
  })

  it("forgets cached heights when the scrollport width or the font metrics change", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    const { measured, setScrollportWidth, setSentinelWidth } = mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { textarea, getMirror } = renderSourceEditor(makeSession(MARKDOWN))
    const sentinel = getMirror()?.firstElementChild ?? null
    const firstPass = measured.length

    // A classic scrollbar appearing or a pane resize narrows the scrollport without any content change.
    setScrollportWidth(321)
    FakeResizeObserver.latest!.notify(textarea)
    expect(measured).toHaveLength(firstPass * 2)

    // The sentinel keeps its size through pure width changes, so a new size means the editor font's metrics moved.
    setSentinelWidth(97)
    FakeResizeObserver.latest!.notify(sentinel)
    expect(measured).toHaveLength(firstPass * 3)
  })

  it("scrolls outline jumps by measured wrapped heights instead of a line-count ratio", () => {
    mockMirrorLineHeights(HEIGHTS_BY_TEXT)
    const { getByRole, textarea } = renderSourceEditor(makeSession(MARKDOWN), { sectionGutter: [DETAILS_ITEM] })

    fireEvent.click(getByRole("button", { name: /Details/ }))

    // Line 4 starts after 22.75 + 22.75 + 91px of wrapped rows (happy-dom reports clientHeight as 0).
    expect(textarea.scrollTop).toBe(136.5)
    expect(textarea.selectionStart).toBe(MARKDOWN.indexOf("## Details"))
  })

  it("selects the exact heading and search match on CRLF files without drifting per preceding line", () => {
    const crlfMarkdown = MARKDOWN.replaceAll("\n", "\r\n")
    const session = makeSession(crlfMarkdown)
    const { getByRole, rerender, textarea } = renderSourceEditor(session, { sectionGutter: [DETAILS_ITEM] })

    // Mirror HTML `<textarea>` CRLF -> LF normalization on `.value` (happy-dom preserves `\r\n`, browsers strip `\r`).
    let normalizedValue = textarea.value.replace(/\r\n?/g, "\n")
    Object.defineProperty(textarea, "value", {
      configurable: true,
      get: () => normalizedValue,
      set: (next: string) => {
        normalizedValue = String(next).replace(/\r\n?/g, "\n")
      },
    })

    fireEvent.click(getByRole("button", { name: /Details/ }))
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("## Details")

    // Search-match jump with 1-based column + matchLength on line 5 ("Short line", matching "line" at column 7).
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      cb(0)
      return 1
    })
    rerender(
      <TooltipProvider>
        <DraftEditor
          session={session}
          showSourceLineNumbers
          sectionGutter={[DETAILS_ITEM]}
          jumpTarget={{
            nodeId: "",
            title: "Short line",
            sectionIndex: null,
            startLine: 5,
            filePath: FILE_PATH,
            column: 7,
            matchLength: 4,
            nonce: 1,
          }}
        />
      </TooltipProvider>
    )
    rafSpy.mockRestore()
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("line")
  })

  it("persists the toggle through WorkspacePane settings", () => {
    const file = { path: FILE_PATH, content: MARKDOWN, mtimeMs: 1_700_000_000_000, hash: "h1" }
    const session = makeSession(MARKDOWN)
    const updateSettings = vi.fn<(patch: StudioSettingsPatch) => Promise<null>>(async () => null)
    const settingsContext = makeTestStudioSettingsContext()
    settingsContext.settingsController.updateSettings = updateSettings

    const { getByRole } = render(
      <TooltipProvider>
        <StudioTestProviders
          workspaceValue={makeTestWorkspaceContext({
            openTabs: [FILE_PATH],
            activeFilePath: FILE_PATH,
            activeFile: file,
            documentSession: session,
          })}
          settingsValue={settingsContext}
        >
          <WorkspacePane
            activeTab="draft"
            onTabChange={() => {}}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onCloseOtherTabs={() => {}}
            onCloseAllTabs={() => {}}
          />
        </StudioTestProviders>
      </TooltipProvider>
    )

    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(getByRole("button", { name: "Toggle word wrap" }))
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ editor: { sourceWordWrap: false } })
  })

  it("supports in-file Find and Replace in Source mode and finds formatted matches in ProseMirror docs", () => {
    expect(findTextMatchesInString("Alpha beta alpha", "alpha", false)).toEqual([
      { start: 0, end: 5 },
      { start: 11, end: 16 },
    ])
    expect(findTextMatchesInString("Alpha beta alpha", "alpha", true)).toEqual([{ start: 11, end: 16 }])

    const schema = getSchema(getHeadlessMarkdownExtensions())
    const doc = createDocument(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Hello " },
              { type: "text", marks: [{ type: "bold" }], text: "world" },
              { type: "text", text: " and hello world!" },
            ],
          },
        ],
      },
      schema
    )
    expect(findMatchesInProseMirrorDoc(doc, "hello world", false)).toHaveLength(2)

    const session = makeSession("foo bar foo\n")
    const { getByLabelText, getByRole, getByText } = renderSourceEditor(session)

    fireEvent.click(getByRole("button", { name: "Find and replace" }))
    fireEvent.change(getByLabelText("Find in file"), { target: { value: "foo" } })
    expect(getByText("1 / 2")).not.toBeNull()

    fireEvent.click(getByRole("button", { name: "Show replace" }))
    fireEvent.change(getByLabelText("Replace text"), { target: { value: "baz" } })
    fireEvent.click(getByRole("button", { name: "Replace all" }))

    expect(session.getSnapshot().draftContent).toBe("baz bar baz\n")
  })

  it("resolves local relative images through /api/workspace/asset while keeping relative Markdown src intact", () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 1, hash: "h2" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/guide.md" },
      { path: "posts/guide.md", content: "![Diagram](./img/arch.png)\n", mtimeMs: 1, hash: "h1" }
    )

    const { container } = render(
      <TooltipProvider>
        <DraftEditor session={session} />
      </TooltipProvider>
    )

    const img = container.querySelector("img.loreloom-image")
    expect(img).not.toBeNull()
    expect(img?.getAttribute("src")).toBe("/api/workspace/asset?src=.%2Fimg%2Farch.png&from=posts%2Fguide.md")
    expect(img?.getAttribute("data-loreloom-src")).toBe("./img/arch.png")
  })
})
