import { CrepeBuilder } from "@milkdown/crepe/builder"
import { editorViewCtx } from "@milkdown/kit/core"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SectionGutterItem, StudioSettingsPatch } from "@shared/domain-types"
import { DraftEditor } from "@/components/editor/draft-editor"
import type { DraftEditorProps } from "@/components/editor/draft-editor"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { findMatchesInProseMirrorDoc, findTextMatchesInString } from "@/lib/find-highlight-extension"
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

function makeSession(content: string, mode: "rich" | "source" = "source"): ArticleDocumentSession {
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
  if (mode === "source") {
    session.setEditorMode("source")
  }
  return session
}

function renderSourceEditor(session: ArticleDocumentSession, props: Partial<DraftEditorProps> = {}) {
  const view = render(
    <TooltipProvider>
      <DraftEditor session={session} showSourceLineNumbers {...props} />
    </TooltipProvider>
  )
  const contentEl = view.getByLabelText(`Markdown source for ${FILE_PATH}`)
  const sourceWrapper = view.container.querySelector('[data-loreloom-source-editor="codemirror"]') as HTMLElement
  return {
    ...view,
    contentEl,
    sourceWrapper,
    getLineNumberElements: () =>
      [...view.container.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].filter(
        el => (el as HTMLElement).style.visibility !== "hidden" && /^\d+$/.test((el.textContent ?? "").trim())
      ),
  }
}

describe("DraftEditor CodeMirror 6 Source mode & Milkdown Rich mode", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("renders CodeMirror 6 Source mode with Wrap toggle beside Find, native line numbers, and soft wrap enabled", () => {
    const { getByRole, sourceWrapper, getLineNumberElements } = renderSourceEditor(makeSession(MARKDOWN))

    const wrapToggle = getByRole("button", { name: "Toggle word wrap" })
    const findToggle = getByRole("button", { name: "Find and replace" })
    expect(wrapToggle.getAttribute("aria-pressed")).toBe("true")
    expect(wrapToggle.parentElement).toBe(findToggle.parentElement)
    expect(sourceWrapper.dataset.wordWrap).toBe("true")
    expect(sourceWrapper.querySelector(".cm-lineWrapping")).not.toBeNull()
    expect(getLineNumberElements().map(el => el.textContent?.trim())).toEqual(["1", "2", "3", "4", "5"])
  })

  it("toggles CodeMirror 6 line wrapping locally and keeps section highlights intact", () => {
    const { container, getByRole, sourceWrapper } = renderSourceEditor(makeSession(MARKDOWN), {
      sectionGutter: [DETAILS_ITEM],
      highlightedNodeId: DETAILS_ITEM.nodeId,
    })

    expect(sourceWrapper.dataset.wordWrap).toBe("true")
    expect(container.querySelector(".loreloom-cm-line-focus")).not.toBeNull()

    fireEvent.click(getByRole("button", { name: "Toggle word wrap" }))

    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("false")
    expect(sourceWrapper.dataset.wordWrap).toBe("false")
    expect(sourceWrapper.querySelector(".cm-lineWrapping")).toBeNull()
    expect(container.querySelector(".loreloom-cm-line-focus")).not.toBeNull()
  })

  it("lets the host control wrap through sourceWordWrap and onToggleSourceWordWrap", () => {
    const session = makeSession(MARKDOWN)
    const onToggleSourceWordWrap = vi.fn<() => void>()
    const { getByRole, rerender, sourceWrapper } = renderSourceEditor(session, {
      sourceWordWrap: false,
      onToggleSourceWordWrap,
    })

    expect(getByRole("button", { name: "Toggle word wrap" }).getAttribute("aria-pressed")).toBe("false")
    expect(sourceWrapper.dataset.wordWrap).toBe("false")

    fireEvent.click(getByRole("button", { name: "Toggle word wrap" }))
    expect(onToggleSourceWordWrap).toHaveBeenCalledExactlyOnceWith()
    expect(sourceWrapper.dataset.wordWrap).toBe("false")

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
    expect(sourceWrapper.dataset.wordWrap).toBe("true")
  })

  it("hides CodeMirror line numbers when showSourceLineNumbers is false and hides Wrap toggle in Rich mode", () => {
    const { container, getByRole, queryByRole } = renderSourceEditor(makeSession(MARKDOWN), {
      showSourceLineNumbers: false,
    })
    expect(container.querySelector(".cm-lineNumbers")).toBeNull()

    fireEvent.click(getByRole("button", { name: "Rich" }))
    expect(queryByRole("button", { name: "Toggle section outline" })).not.toBeNull()
    expect(queryByRole("button", { name: "Toggle word wrap" })).toBeNull()
  })

  it("persists the wrap toggle through WorkspacePane settings", () => {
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

  it("supports in-file Find and Replace in CodeMirror Source mode and finds formatted matches in Milkdown ProseMirror docs", async () => {
    expect(findTextMatchesInString("Alpha beta alpha", "alpha", false)).toEqual([
      { start: 0, end: 5 },
      { start: 11, end: 16 },
    ])
    expect(findTextMatchesInString("Alpha beta alpha", "alpha", true)).toEqual([{ start: 11, end: 16 }])

    const root = document.createElement("div")
    document.body.appendChild(root)
    const crepe = new CrepeBuilder({ root, defaultValue: "Hello **world** and hello world!\n" })
    await crepe.create()
    try {
      const doc = crepe.editor.action(ctx => ctx.get(editorViewCtx).state.doc)
      expect(findMatchesInProseMirrorDoc(doc, "hello world", false)).toHaveLength(2)
    } finally {
      await crepe.destroy()
      root.remove()
    }

    const session = makeSession("foo bar foo\n")
    const { container, getByLabelText, getByRole, getByText } = renderSourceEditor(session)

    fireEvent.click(getByRole("button", { name: "Find and replace" }))
    fireEvent.change(getByLabelText("Find in file"), { target: { value: "foo" } })
    expect(getByText("1 / 2")).not.toBeNull()
    expect(container.querySelectorAll(".loreloom-find-match").length).toBeGreaterThanOrEqual(2)

    fireEvent.click(getByRole("button", { name: "Show replace" }))
    fireEvent.change(getByLabelText("Replace text"), { target: { value: "baz" } })
    fireEvent.click(getByRole("button", { name: "Replace all" }))

    expect(session.getSnapshot().draftContent).toBe("baz bar baz\n")
  })

  it("resolves local relative images through /api/workspace/asset while blocking remote image fetches", async () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 1, hash: "h2" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/guide.md" },
      {
        path: "posts/guide.md",
        content: "![Diagram](./img/arch.png)\n\n![Remote](https://example.com/pic.png)\n",
        mtimeMs: 1,
        hash: "h1",
      }
    )

    const { container } = render(
      <TooltipProvider>
        <DraftEditor session={session} />
      </TooltipProvider>
    )

    await waitFor(() => {
      const img = container.querySelector("img.loreloom-image")
      expect(img).not.toBeNull()
      expect(img?.getAttribute("src")).toBe("/api/workspace/asset?src=.%2Fimg%2Farch.png&from=posts%2Fguide.md")
      expect(img?.getAttribute("data-loreloom-src")).toBe("./img/arch.png")
    })
    expect(container.querySelector('img[src^="https://"]')).toBeNull()
    expect(container.querySelector('[data-remote-src="https://example.com/pic.png"]')).not.toBeNull()
  })

  it("stays stable under React 19 StrictMode across file switches, external SSE reloads, and Rich/Source mode toggles", async () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 2, hash: "h_saved" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/alpha.md" },
      { path: "posts/alpha.md", content: "# Alpha\n", mtimeMs: 1, hash: "h_alpha_1" }
    )

    const { container, getByRole } = render(
      <StrictMode>
        <TooltipProvider>
          <DraftEditor session={session} autosaveEnabled={false} />
        </TooltipProvider>
      </StrictMode>
    )

    await waitFor(() => {
      expect(container.querySelectorAll(".milkdown")).toHaveLength(1)
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Alpha")
    })
    // Heading-only file must not become dirty on mount (trailing paragraph disabled).
    expect(session.getSnapshot().isDirty).toBe(false)

    // External SSE reload updates Milkdown cleanly.
    act(() => {
      session.applyExternalReload(
        { path: "posts/alpha.md", content: "# Alpha Reloaded\n\nFresh body.\n", mtimeMs: 2, hash: "h_alpha_2" },
        "/tmp/ws"
      )
    })
    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Alpha Reloaded")
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Fresh body.")
    })

    // Switching files updates Milkdown without duplicating roots.
    act(() => {
      session.open(
        { workspacePath: "/tmp/ws", filePath: "posts/beta.md" },
        {
          path: "posts/beta.md",
          content: "# Beta\n\n<!-- section: Intro -->\n\nBeta prose.\n",
          mtimeMs: 3,
          hash: "h_beta_1",
        }
      )
    })
    await waitFor(() => {
      expect(container.querySelectorAll(".milkdown")).toHaveLength(1)
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Beta prose.")
      expect(container.querySelector('[data-section-marker="Intro"]')).not.toBeNull()
    })

    // Toggling Rich -> Source -> Rich mounts CodeMirror 6 and cleanly restores Milkdown.
    fireEvent.click(getByRole("button", { name: "Source" }))
    expect(container.querySelector('[data-loreloom-source-editor="codemirror"]')).not.toBeNull()
    expect(container.querySelector(".milkdown")).toBeNull()

    fireEvent.click(getByRole("button", { name: "Rich" }))
    await waitFor(() => {
      expect(container.querySelectorAll(".milkdown")).toHaveLength(1)
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Beta prose.")
    })
  })
})
