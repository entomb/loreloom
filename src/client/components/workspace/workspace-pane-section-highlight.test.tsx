import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ArticleSidecarResponse, WorkspaceFileResponse } from "@shared/api-contracts"
import type { ArticleSidecar, BlueprintNode, ChatTarget, SectionGutterItem } from "@shared/domain-types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace/workspace-pane"
import { LoreloomClientProvider } from "@/lib/api-context"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { SECTION_HIGHLIGHT_FOCUS_CLASS, SECTION_HIGHLIGHT_TARGET_CLASS } from "@/lib/section-highlight-extension"
import { createFakeTransport } from "@/test-utils/fake-transport"
import {
  StudioTestProviders,
  makeTestBlueprintContext,
  makeTestProposalsContext,
  makeTestWorkspaceContext,
} from "@/test-utils/studio-context-fixtures"

const noop = () => {}
/** In-memory transport so the pane's UI-state lookups never reach the network. */
const fakeTransport = createFakeTransport()

const MARKDOWN = ["# Context Guide", "", "## Opening", "", "Opening body.", "", "## Methods", "", "Methods body."].join(
  "\n"
)

function makeNode(id: string, title: string, order: number): BlueprintNode {
  return {
    id,
    parentId: null,
    order,
    title,
    prompt: "",
    status: "synced",
    anchor: { headingText: title, headingLevel: 2, headingPath: [title], contentHash: `hash_${id}` },
  }
}

/** Mirrors the server's section line ranges for `MARKDOWN` (title H1 excluded). */
function makeSectionGutter(): SectionGutterItem[] {
  return [
    {
      nodeId: "sec_1",
      parentId: null,
      order: 0,
      depth: 0,
      title: "Opening",
      status: "synced",
      headingLevel: 2,
      headingPath: ["Opening"],
      startLine: 3,
      endLine: 5,
      sectionIndex: 0,
    },
    {
      nodeId: "sec_2",
      parentId: null,
      order: 1,
      depth: 0,
      title: "Methods",
      status: "synced",
      headingLevel: 2,
      headingPath: ["Methods"],
      startLine: 7,
      endLine: 9,
      sectionIndex: 1,
    },
  ]
}

function makeArticle(filePath: string, articleId = "art_highlight"): ArticleSidecarResponse {
  const sidecar: ArticleSidecar = {
    version: 1,
    articleId,
    filePath,
    thesis: "Context-wired thesis",
    contextPaths: [],
    opencodeSessionId: null,
    nodes: [makeNode("sec_1", "Opening", 0), makeNode("sec_2", "Methods", 1)],
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
  return {
    sidecar,
    revision: "rev_1",
    persisted: true,
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: "Context Guide",
    sections: [],
    sectionGutter: makeSectionGutter(),
    orderMatchesDraft: true,
  }
}

function makeSession(file: WorkspaceFileResponse, mode: "rich" | "source"): ArticleDocumentSession {
  const session = new ArticleDocumentSession({
    writeFile: async (path, content) => ({ path, content, mtimeMs: 1_700_000_000_001, hash: "h2" }),
  })
  session.open({ workspacePath: "/ws-a", filePath: file.path }, file)
  if (mode === "source") {
    session.setEditorMode("source")
  }
  return session
}

interface Fixture {
  file: WorkspaceFileResponse
  session: ArticleDocumentSession
  article: ArticleSidecarResponse
}

function makeFixture(mode: "rich" | "source", path = "posts/guide.md"): Fixture {
  const file: WorkspaceFileResponse = { path, content: MARKDOWN, mtimeMs: 1_700_000_000_000, hash: "h1" }
  return { file, session: makeSession(file, mode), article: makeArticle(path) }
}

interface HarnessProps {
  tab: WorkspaceTab
  fixture: Fixture
  chatTarget?: ChatTarget
  onTabChange?: (tab: WorkspaceTab) => void
}

function Harness({ tab, fixture, chatTarget = { kind: "article" }, onTabChange = noop }: HarnessProps) {
  return (
    <TooltipProvider>
      <LoreloomClientProvider api={fakeTransport} autoStartSse={false}>
        <StudioTestProviders
          workspaceValue={makeTestWorkspaceContext({
            openTabs: [fixture.file.path],
            activeFilePath: fixture.file.path,
            activeFile: fixture.file,
            documentSession: fixture.session,
          })}
          blueprintValue={makeTestBlueprintContext({ article: fixture.article })}
          proposalsValue={makeTestProposalsContext({ activeChatTarget: chatTarget })}
        >
          <WorkspacePane
            activeTab={tab}
            onTabChange={onTabChange}
            onSelectTab={noop}
            onCloseTab={noop}
            onCloseOtherTabs={noop}
            onCloseAllTabs={noop}
          />
        </StudioTestProviders>
      </LoreloomClientProvider>
    </TooltipProvider>
  )
}

/** Tag names of highlighted Draft blocks, in document order. */
function highlightedTags(container: HTMLElement, className: string) {
  return Array.from(container.querySelectorAll(`.${className}`), element => element.tagName)
}

/** Line numbers whose gutter row carries the given single highlight class. */
function highlightedLineNumbers(textarea: HTMLTextAreaElement, className: string) {
  const gutter = textarea.previousElementSibling
  if (!gutter) {
    return []
  }
  return [...gutter.children].filter(row => row.classList.contains(className)).map(row => Number(row.textContent))
}

describe("WorkspacePane Blueprint ↔ Draft section highlighting", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("highlights the focused card's section in Rich mode and scrolls it into view without stealing focus", async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    const { container, getByRole } = render(<Harness tab="split" fixture={makeFixture("rich")} />)

    expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    const titleInput = getByRole("textbox", { name: "Section title for Opening" })
    act(() => {
      titleInput.focus()
    })

    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    })
    expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual([])

    // Passive follow: the Draft heading scrolls with `nearest` while the Blueprint card never scrolls.
    // Keyboard focus stays in the Blueprint input.
    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" })
    })
    const scrolled = scrollIntoView.mock.contexts as Element[]
    expect(scrolled).toContain(container.querySelector("h2"))
    expect(scrolled).not.toContain(titleInput.closest("[role='treeitem']"))
    expect(focus.mock.contexts).not.toContain(container.querySelector(".tiptap"))
    expect(document.activeElement).toBe(titleInput)
  })

  it("gives the chat target the deeper highlight and lets it win over the focused section", async () => {
    const { container, getByRole } = render(
      <Harness
        tab="split"
        fixture={makeFixture("rich")}
        chatTarget={{ kind: "node", nodeId: "sec_2", title: "Methods" }}
      />
    )

    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
    })
    expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])

    // Focusing another card adds the faint highlight next to the chat target.
    act(() => {
      getByRole("textbox", { name: "Section title for Opening" }).focus()
    })
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    })
    expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])

    // Focusing the targeted card itself leaves only the deeper highlight.
    act(() => {
      getByRole("textbox", { name: "Section title for Methods" }).focus()
    })
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
    })
    expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
  })

  it("clears the chat target highlight when the chat scope returns to the whole article", async () => {
    const fixture = makeFixture("rich")
    const { container, rerender } = render(
      <Harness tab="split" fixture={fixture} chatTarget={{ kind: "branch", nodeId: "sec_1", title: "Opening" }} />
    )
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
    })

    rerender(<Harness tab="split" fixture={fixture} />)

    await waitFor(() => {
      expect(container.querySelector(`.${SECTION_HIGHLIGHT_TARGET_CLASS}`)).toBeNull()
    })
  })

  it("tints the section's line numbers in Source mode and scrolls the textarea without focusing it", async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    const { container, getByLabelText, getByRole } = render(
      <Harness
        tab="split"
        fixture={makeFixture("source")}
        chatTarget={{ kind: "node", nodeId: "sec_2", title: "Methods" }}
      />
    )
    const textarea = getByLabelText("Markdown source for posts/guide.md") as HTMLTextAreaElement
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 9000 })
    Object.defineProperty(textarea, "clientHeight", { configurable: true, value: 5000 })

    // One gutter row per line keeps the numbers aligned with the file; only the chat target is tinted so far.
    const gutter = textarea.previousElementSibling as HTMLElement
    expect([...gutter.children].map(row => row.textContent)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"])
    expect(highlightedLineNumbers(textarea, "bg-accent-warm-soft")).toEqual([7, 8, 9])
    expect(highlightedLineNumbers(textarea, "bg-surface-hover/80")).toEqual([])
    expect(container.querySelector(".tiptap")).toBeNull()

    // A focused section already in view leaves the scroll position and the caret alone.
    const openingTitle = getByRole("textbox", { name: "Section title for Opening" })
    act(() => {
      openingTitle.focus()
    })
    await waitFor(() => {
      expect(highlightedLineNumbers(textarea, "bg-surface-hover/80")).toEqual([3, 4, 5])
    })
    expect(textarea.scrollTop).toBe(0)
    expect(highlightedLineNumbers(textarea, "bg-accent-warm-soft")).toEqual([7, 8, 9])

    // An off-screen section scrolls the textarea and its gutter, never the focus or selection.
    const methodsTitle = getByRole("textbox", { name: "Section title for Methods" })
    act(() => {
      methodsTitle.focus()
    })
    await waitFor(() => {
      expect(textarea.scrollTop).toBeGreaterThan(0)
    })
    // Line 7 starts at 6/9 of the scroll height; the section is placed a quarter viewport below the top.
    expect(textarea.scrollTop).toBeCloseTo((6 / 9) * 9000 - 5000 * 0.25, 5)
    expect(gutter.scrollTop).toBe(textarea.scrollTop)
    expect(highlightedLineNumbers(textarea, "bg-surface-hover/80")).toEqual([])
    expect(highlightedLineNumbers(textarea, "bg-accent-warm-soft")).toEqual([7, 8, 9])
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(focus.mock.contexts).not.toContain(textarea)
    expect(document.activeElement).toBe(methodsTitle)
  })

  it("forgets the focused section when the writer switches files", async () => {
    const { container, getByRole, rerender } = render(<Harness tab="split" fixture={makeFixture("rich")} />)
    act(() => {
      getByRole("textbox", { name: "Section title for Opening" }).focus()
    })
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    })

    // The next file reuses the same node ids, so only the file-scoped reset can clear the highlight.
    rerender(<Harness tab="split" fixture={makeFixture("rich", "posts/other.md")} />)

    await waitFor(() => {
      expect(container.querySelector(`.${SECTION_HIGHLIGHT_FOCUS_CLASS}`)).toBeNull()
    })
  })

  it("offers Open in Draft only while the Draft is hidden, and switches to the Draft when clicked", () => {
    const onTabChange = vi.fn<(tab: WorkspaceTab) => void>()
    const fixture = makeFixture("rich")
    const { queryByRole, getAllByRole, rerender } = render(
      <Harness tab="split" fixture={fixture} onTabChange={onTabChange} />
    )
    expect(queryByRole("button", { name: /Open in Draft/ })).toBeNull()

    // Both linked cards offer the link while the Draft pane is hidden.
    rerender(<Harness tab="blueprint" fixture={fixture} onTabChange={onTabChange} />)
    const openButtons = getAllByRole("button", { name: /Open in Draft/ })
    expect(openButtons).toHaveLength(2)
    fireEvent.click(openButtons[0]!)
    expect(onTabChange).toHaveBeenCalledExactlyOnceWith("draft")
  })

  it("lands the explicit Open in Draft jump when the Draft mounts with the jump already pending", async () => {
    // StrictMode replays mount effects in development. A jump marked handled before its frame fires gets dropped.
    const onTabChange = vi.fn<(tab: WorkspaceTab) => void>()
    const fixture = makeFixture("source")
    const { getAllByRole, getByLabelText, rerender } = render(
      <StrictMode>
        <Harness tab="blueprint" fixture={fixture} onTabChange={onTabChange} />
      </StrictMode>
    )

    fireEvent.click(getAllByRole("button", { name: /Open in Draft/ })[1]!)
    expect(onTabChange).toHaveBeenCalledExactlyOnceWith("draft")

    rerender(
      <StrictMode>
        <Harness tab="draft" fixture={fixture} onTabChange={onTabChange} />
      </StrictMode>
    )

    // Unlike the passive follow, an explicit jump moves the cursor: the "Methods" heading line is selected.
    const textarea = getByLabelText("Markdown source for posts/guide.md") as HTMLTextAreaElement
    await waitFor(() => {
      expect(document.activeElement).toBe(textarea)
    })
    const lines = MARKDOWN.split("\n")
    const methodsLineStart = lines.slice(0, 6).reduce((offset, line) => offset + line.length + 1, 0)
    expect(textarea.selectionStart).toBe(methodsLineStart)
    expect(textarea.selectionEnd).toBe(methodsLineStart + lines[6]!.length)
  })

  it("separates File, Blueprint view, Draft view, and Rich editing bars cleanly in Split and Draft views", () => {
    const fixture = makeFixture("rich")
    const { getByRole, queryByRole, rerender } = render(<Harness tab="split" fixture={fixture} />)

    // File layer: view switcher (with Document label), Re-sync, Export, History (save state moved to status bar; manual Save only when autosave is off).
    expect(getByRole("tab", { name: "Document" })).not.toBeNull()
    expect(queryByRole("button", { name: "Save" })).toBeNull()
    expect(getByRole("button", { name: "Re-sync outline from file" })).not.toBeNull()
    expect(getByRole("button", { name: "Export article" })).not.toBeNull()
    expect(getByRole("button", { name: "Toggle Article History" })).not.toBeNull()

    // Blueprint view layer: single Add section button, AI actions, Filter, and inline Blueprint search.
    expect(getByRole("button", { name: "Add section" })).not.toBeNull()
    expect(getByRole("button", { name: "Blueprint AI actions" })).not.toBeNull()
    fireEvent.click(getByRole("button", { name: "Search blueprint sections" }))
    const bpSearchInput = getByRole("textbox", { name: "Search blueprint sections input" })
    fireEvent.change(bpSearchInput, { target: { value: "Methods" } })
    expect(queryByRole("textbox", { name: "Section title for Opening" })).toBeNull()
    expect(getByRole("textbox", { name: "Section title for Methods" })).not.toBeNull()
    fireEvent.keyDown(bpSearchInput, { key: "Escape" })
    expect(getByRole("textbox", { name: "Section title for Opening" })).not.toBeNull()

    // Split mode hides Outline completely to avoid duplicating the Blueprint pane.
    expect(queryByRole("button", { name: "Toggle section outline" })).toBeNull()
    expect(getByRole("button", { name: "Find and replace" })).not.toBeNull()
    const formattingBar = getByRole("toolbar", { name: "Rich text formatting" })
    expect(formattingBar).not.toBeNull()
    expect(getByRole("button", { name: "Heading level" })).not.toBeNull()
    expect(getByRole("button", { name: "List style" })).not.toBeNull()

    // Draft-only mode shows the compact icon+count Outline button and places the Rich bar beside the Outline aside.
    rerender(<Harness tab="draft" fixture={fixture} />)
    const outlineButton = getByRole("button", { name: "Toggle section outline" })
    expect(outlineButton.textContent?.trim()).toBe("2")
    const outlineAside = document.querySelector('aside[aria-label="Draft section outline"]')
    expect(outlineAside).not.toBeNull()
    expect(outlineAside?.contains(getByRole("toolbar", { name: "Rich text formatting" }))).toBe(false)

    // Switching to Source hides the Rich editing bar.
    fireEvent.click(getByRole("button", { name: "Source" }))
    expect(queryByRole("toolbar", { name: "Rich text formatting" })).toBeNull()
  })
})
