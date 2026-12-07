import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { EditorView as CmEditorView } from "@codemirror/view"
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

/** Line numbers whose CodeMirror gutter element carries the given highlight class. */
function highlightedCmGutterLines(container: HTMLElement, className: string): number[] {
  return [...container.querySelectorAll(`.cm-lineNumbers .cm-gutterElement.${className}`)]
    .map(row => Number((row.textContent ?? "").trim()))
    .filter(num => Number.isFinite(num) && num > 0)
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
    expect(focus.mock.contexts).not.toContain(container.querySelector(".ProseMirror"))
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

  it("tints the section's lines in CodeMirror Source mode without stealing focus from Blueprint inputs", async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    const { container, findByLabelText, getByRole } = render(
      <Harness
        tab="split"
        fixture={makeFixture("source")}
        chatTarget={{ kind: "node", nodeId: "sec_2", title: "Methods" }}
      />
    )
    const sourceContent = await findByLabelText("Markdown source for posts/guide.md")
    expect(container.querySelector(".ProseMirror")).toBeNull()

    await waitFor(() => {
      expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-target")).toEqual([7, 8, 9])
    })
    expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-focus")).toEqual([])

    // Focusing Opening tints lines 3–5 while preserving the chat-target highlight on 7–9.
    const openingTitle = getByRole("textbox", { name: "Section title for Opening" })
    act(() => {
      openingTitle.focus()
    })
    await waitFor(() => {
      expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-focus")).toEqual([3, 4, 5])
    })
    expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-target")).toEqual([7, 8, 9])

    // Focusing Methods lets the deeper chat-target highlight win over focus without stealing focus from the Blueprint input.
    const methodsTitle = getByRole("textbox", { name: "Section title for Methods" })
    act(() => {
      methodsTitle.focus()
    })
    await waitFor(() => {
      expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-focus")).toEqual([])
    })
    expect(highlightedCmGutterLines(container, "loreloom-cm-gutter-target")).toEqual([7, 8, 9])
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(focus.mock.contexts).not.toContain(sourceContent)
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
    const { getAllByRole, findByLabelText, rerender } = render(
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

    // Unlike the passive follow, an explicit jump focuses the CodeMirror Source surface.
    const sourceContent = await findByLabelText("Markdown source for posts/guide.md")
    await waitFor(() => {
      expect(document.activeElement).toBe(sourceContent)
    })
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

  it("suppresses passive Blueprint focus highlight in Document view while keeping explicit AI chat target highlight", async () => {
    const fixture = makeFixture("rich")
    const { container, getByRole, rerender } = render(
      <Harness tab="split" fixture={fixture} chatTarget={{ kind: "node", nodeId: "sec_2", title: "Methods" }} />
    )

    act(() => {
      getByRole("textbox", { name: "Section title for Opening" }).focus()
    })
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
      expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
    })

    // Switching to Document view (`draft`) hides passive Blueprint focus highlight but keeps chat target highlight.
    rerender(<Harness tab="draft" fixture={fixture} chatTarget={{ kind: "node", nodeId: "sec_2", title: "Methods" }} />)
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual([])
      expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
    })
  })

  it("syncs Draft cursor and Preview clicks back to the active Blueprint card with thin vs thick borders and no scroll bounce", async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
    const fixture = makeFixture("source")
    const { container, findByLabelText, getByRole, getByText } = render(
      <Harness tab="split" fixture={fixture} chatTarget={{ kind: "node", nodeId: "sec_1", title: "Opening" }} />
    )

    const sourceContent = await findByLabelText("Markdown source for posts/guide.md")
    const openingCard = getByRole("textbox", { name: "Section title for Opening" }).closest(
      "[role='treeitem']"
    ) as HTMLElement
    const methodsCard = getByRole("textbox", { name: "Section title for Methods" }).closest(
      "[role='treeitem']"
    ) as HTMLElement

    // Chat-targeted Opening card uses the thick primary border + ring.
    expect(openingCard.getAttribute("data-active-chat-target")).toBe("true")
    expect(openingCard.className).toContain("border-accent-warm")
    expect(openingCard.className).toContain("ring-2")

    // Focusing Source and moving the cursor into Methods activates Methods in Blueprint without stealing focus.
    const cmView = CmEditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)
    expect(cmView).not.toBeNull()
    scrollIntoView.mockClear()

    act(() => {
      const methodsBodyLine = cmView!.state.doc.line(9)
      cmView!.dispatch({ selection: { anchor: methodsBodyLine.from } })
    })
    act(() => {
      cmView!.focus()
    })

    await waitFor(() => {
      expect(methodsCard.getAttribute("data-focused")).toBe("true")
    })
    // Active (non-targeted) card uses the thin 1px primary border without ring-2.
    expect(methodsCard.className).toContain("border-accent-warm/75")
    expect(methodsCard.className).not.toContain("ring-2")
    expect(document.activeElement).toBe(sourceContent)
    // Blueprint card scrolls passively into view (`block: "nearest"`).
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" })
    expect(scrollIntoView.mock.contexts).toContain(methodsCard)

    // Switch to Preview mode and verify section highlights + click-to-sync without bouncing scroll back to Preview.
    fireEvent.click(getByRole("button", { name: "Preview" }))
    await waitFor(() => {
      expect(highlightedTags(container, SECTION_HIGHLIGHT_TARGET_CLASS)).toEqual(["H2", "P"])
      expect(highlightedTags(container, SECTION_HIGHLIGHT_FOCUS_CLASS)).toEqual(["H2", "P"])
    })

    scrollIntoView.mockClear()
    fireEvent.click(getByText("Opening body."))
    await waitFor(() => {
      expect(openingCard.getAttribute("data-focused")).toBe("true")
      expect(methodsCard.getAttribute("data-focused")).toBeNull()
    })
    const scrolledAfterPreviewClick = scrollIntoView.mock.contexts as Element[]
    expect(scrolledAfterPreviewClick).toContain(openingCard)
    expect(scrolledAfterPreviewClick).not.toContain(container.querySelector(".loreloom-preview-md h2"))
  })
})
