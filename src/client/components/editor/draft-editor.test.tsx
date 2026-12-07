import { EditorView as CmEditorView } from "@codemirror/view"
import { CrepeBuilder } from "@milkdown/crepe/builder"
import { editorViewCtx, remarkStringifyOptionsCtx } from "@milkdown/kit/core"
import { listenerConfigCtx } from "@milkdown/kit/plugin/listener"
import { trailingConfig } from "@milkdown/kit/plugin/trailing"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SectionGutterItem, StudioSettingsPatch } from "@shared/domain-types"
import { DraftEditor } from "@/components/editor/draft-editor"
import type { DraftEditorProps } from "@/components/editor/draft-editor"
import { CANONICAL_REMARK_STRINGIFY_OPTIONS } from "@/components/editor/milkdown-rich-editor"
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

async function renderSourceEditor(session: ArticleDocumentSession, props: Partial<DraftEditorProps> = {}) {
  const view = render(
    <TooltipProvider>
      <DraftEditor session={session} showSourceLineNumbers {...props} />
    </TooltipProvider>
  )
  const contentEl = await view.findByLabelText(`Markdown source for ${FILE_PATH}`)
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

  it("renders CodeMirror 6 Source mode with Wrap toggle beside Find, native line numbers, and soft wrap enabled", async () => {
    const { getByRole, sourceWrapper, getLineNumberElements } = await renderSourceEditor(makeSession(MARKDOWN))

    const wrapToggle = getByRole("button", { name: "Toggle word wrap" })
    const findToggle = getByRole("button", { name: "Find and replace" })
    expect(wrapToggle.getAttribute("aria-pressed")).toBe("true")
    expect(wrapToggle.parentElement).toBe(findToggle.parentElement)
    expect(sourceWrapper.dataset.wordWrap).toBe("true")
    expect(sourceWrapper.querySelector(".cm-lineWrapping")).not.toBeNull()
    expect(getLineNumberElements().map(el => el.textContent?.trim())).toEqual(["1", "2", "3", "4", "5"])
  })

  it("toggles CodeMirror 6 line wrapping locally and keeps section highlights intact", async () => {
    const { container, getByRole, sourceWrapper } = await renderSourceEditor(makeSession(MARKDOWN), {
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

  it("lets the host control wrap through sourceWordWrap and onToggleSourceWordWrap", async () => {
    const session = makeSession(MARKDOWN)
    const onToggleSourceWordWrap = vi.fn<() => void>()
    const { getByRole, rerender, sourceWrapper } = await renderSourceEditor(session, {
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

  it("hides CodeMirror line numbers when showSourceLineNumbers is false and hides Wrap toggle in Rich mode", async () => {
    const { container, getByRole, queryByRole } = await renderSourceEditor(makeSession(MARKDOWN), {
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
    const { container, getByLabelText, getByRole, getByText } = await renderSourceEditor(session)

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

  it("preserves exact byte equality across view-only Rich / Source / Preview switches on LF and CRLF documents", async () => {
    const richMarkdownLf = [
      "---",
      "title: Byte Equality",
      "tags: [draft, milkdown]",
      "---",
      "",
      "# Byte Equality",
      "",
      "<!-- section: Opening Note -->",
      "",
      "Intro paragraph with <kbd>Cmd</kbd> + <kbd>S</kbd> shortcut.",
      "",
      "<!-- author note: keep verbatim -->",
      "",
      "<details>",
      "<summary>Details</summary>",
      "",
      "Hidden body.",
      "</details>",
      "",
      "| Column | Value |",
      "| :--- | ---: |",
      "| Alpha | 42 |",
      "",
      "- [x] Ship Milkdown",
      "- [ ] Celebrate",
      "",
      "Linked image [![Badge](./img/badge.png)](https://example.com).",
      "",
      "Reference[^note].",
      "",
      "[^note]: Footnote line one.",
      "",
      "    Footnote paragraph two.",
      "",
    ].join("\n")

    for (const sample of [richMarkdownLf, richMarkdownLf.replace(/\n/g, "\r\n")]) {
      const session = new ArticleDocumentSession({
        writeFile: async (path, content) => ({ path, content, mtimeMs: 2, hash: "h_saved" }),
      })
      session.open(
        { workspacePath: "/tmp/ws", filePath: "posts/roundtrip.md" },
        { path: "posts/roundtrip.md", content: sample, mtimeMs: 1, hash: "h1" }
      )

      const { container, getByRole, unmount } = render(
        <TooltipProvider>
          <DraftEditor session={session} autosaveEnabled={false} />
        </TooltipProvider>
      )

      await waitFor(() => {
        expect(container.querySelector(".ProseMirror")?.textContent).toContain("Byte Equality")
      })

      fireEvent.click(getByRole("button", { name: "Source" }))
      fireEvent.click(getByRole("button", { name: "Preview" }))
      expect(container.querySelector('[data-loreloom-preview="true"]')).not.toBeNull()
      fireEvent.click(getByRole("button", { name: "Rich" }))

      await waitFor(() => {
        expect(container.querySelector(".ProseMirror")?.textContent).toContain("Byte Equality")
      })

      expect(session.getSnapshot().draftContent).toBe(sample)
      expect(session.getSnapshot().isDirty).toBe(false)
      unmount()
    }
  })

  it("keeps untouched blocks byte-for-byte identical when editing one paragraph and preserves CRLF line endings", async () => {
    const crlfDoc = [
      "---",
      "title: Preserve Untouched",
      "---",
      "",
      "Editable opening paragraph.",
      "",
      "<!-- section: Raw Block -->",
      "",
      "Inline <kbd>Esc</kbd> and [![Badge](./img/badge.png)](https://example.com).",
      "",
      "| Col A | Col B |",
      "| :--- | ---: |",
      "| One | Two |",
      "",
      "- [x] Kept task",
      "",
    ].join("\r\n")

    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 2, hash: "h_saved" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/crlf.md" },
      { path: "posts/crlf.md", content: crlfDoc, mtimeMs: 1, hash: "h1" }
    )

    const { container } = render(
      <TooltipProvider>
        <DraftEditor session={session} autosaveEnabled={false} />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Editable opening paragraph.")
    })

    // Verify canonical remarkStringifyOptions pinning on edited blocks via CrepeBuilder directly.
    const root = document.createElement("div")
    document.body.appendChild(root)
    const canonicalMarkdown = [
      "Editable paragraph.",
      "",
      "<!-- author note -->",
      "",
      "| Col A | Col B |",
      "| :--- | ---: |",
      "| One | Two |",
      "",
      "* Untouched star list",
      "",
      "___",
      "",
    ].join("\n")

    let lastSerialized = ""
    const crepe = new CrepeBuilder({ root, defaultValue: canonicalMarkdown, preserveSource: true })
    crepe.editor.config(ctx => {
      ctx.update(remarkStringifyOptionsCtx, prev => ({
        ...prev,
        ...CANONICAL_REMARK_STRINGIFY_OPTIONS,
      }))
      ctx.set(listenerConfigCtx, { debounce: 0 })
      ctx.set(trailingConfig.key, {
        shouldAppend: () => false,
        getNode: state => state.schema.nodes.paragraph?.create() ?? state.doc,
      })
    })
    crepe.on(listener => {
      listener.markdownUpdated((_ctx, markdown) => {
        lastSerialized = markdown
      })
    })
    await crepe.create()
    try {
      crepe.editor.action(ctx => {
        const view = ctx.get(editorViewCtx)
        view.dispatch(view.state.tr.insertText("Updated ", 1))
      })
      await waitFor(() => {
        expect(lastSerialized).toContain("Updated Editable paragraph.")
      })
      // Untouched comment, aligned table, star bullet, and thematic break stay byte-identical!
      expect(lastSerialized).toContain("<!-- author note -->")
      expect(lastSerialized).toContain("| Col A | Col B |\n| :--- | ---: |\n| One | Two |")
      expect(lastSerialized).toContain("* Untouched star list")
      expect(lastSerialized).toContain("___")
    } finally {
      await crepe.destroy()
      root.remove()
    }

    // Verify DraftEditor CRLF round-trip when editing via Find & Replace in Rich mode.
    const findToggle = container.ownerDocument.querySelector('button[aria-label="Find and replace"]') as HTMLElement
    fireEvent.click(findToggle)
    const findInput = container.ownerDocument.querySelector('input[aria-label="Find in file"]') as HTMLInputElement
    fireEvent.change(findInput, { target: { value: "Editable opening" } })
    const showReplaceBtn = container.ownerDocument.querySelector('button[aria-label="Show replace"]') as HTMLElement
    fireEvent.click(showReplaceBtn)
    const replaceInput = container.ownerDocument.querySelector('input[aria-label="Replace text"]') as HTMLInputElement
    fireEvent.change(replaceInput, { target: { value: "Revised opening" } })
    const replaceBtn = [...container.ownerDocument.querySelectorAll("button")].find(
      btn => btn.textContent?.trim() === "Replace"
    ) as HTMLElement
    fireEvent.click(replaceBtn)

    await waitFor(() => {
      expect(session.getSnapshot().draftContent).toContain("Revised opening paragraph.")
    })
    const updated = session.getSnapshot().draftContent
    expect(updated.slice(0, 38)).toBe("---\r\ntitle: Preserve Untouched\r\n---\r\n\r")
    expect(updated).toContain("---\r\ntitle: Preserve Untouched\r\n---\r\n\r\n")
    expect(updated).toContain("<!-- section: Raw Block -->")
    expect(updated).toContain("| Col A | Col B |\r\n| :--- | ---: |\r\n| One | Two |")
    expect(updated).toContain("Inline <kbd>Esc</kbd> and [![Badge](./img/badge.png)](https://example.com).")
    // Ensure zero stray bare LF lines were introduced in a CRLF file.
    expect(updated.replace(/\r\n/g, "")).not.toContain("\n")
  })

  it("renders read-only Preview mode with preserved frontmatter bar, hidden section markers, safe local images, and blocked remote fetches", () => {
    const jsScheme = "javascript"
    const previewDoc = [
      "---",
      "title: Preview Article",
      "draft: true",
      "---",
      "",
      "# Preview Article",
      "",
      "<!-- section: Silent Marker -->",
      "",
      `Body with [Safe](https://example.com) and [Bad](${jsScheme}:alert(1)).`,
      "",
      "![Local](./img/hero.png)",
      "",
      "![Remote](https://example.com/remote.png)",
      "",
    ].join("\n")

    const session = makeSession(previewDoc, "source")
    const { container, getByRole, queryByRole } = render(
      <TooltipProvider>
        <DraftEditor session={session} autosaveEnabled={false} />
      </TooltipProvider>
    )

    fireEvent.click(getByRole("button", { name: "Preview" }))

    expect(session.getSnapshot().editorMode).toBe("preview")
    expect(getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe("true")
    // Rich toolbar, Word Wrap, and Find & Replace are hidden in read-only Preview mode.
    expect(queryByRole("toolbar", { name: "Rich text formatting" })).toBeNull()
    expect(queryByRole("button", { name: "Toggle word wrap" })).toBeNull()
    expect(queryByRole("button", { name: "Find and replace" })).toBeNull()

    // Preserved YAML frontmatter bar is shown and raw YAML is omitted from Preview prose.
    expect(getByRole("region", { name: "Preserved YAML front matter" })).not.toBeNull()
    const previewEl = container.querySelector('[data-loreloom-preview="true"]')
    expect(previewEl).not.toBeNull()
    expect(previewEl?.textContent).not.toContain("draft: true")
    expect(previewEl?.textContent).not.toContain("Silent Marker")
    expect(previewEl?.textContent).toContain("Preview Article")

    // Safe local image resolves through /api/workspace/asset; remote image never emits <img>.
    const localImg = previewEl?.querySelector("img.loreloom-image")
    expect(localImg?.getAttribute("src")).toBe("/api/workspace/asset?src=.%2Fimg%2Fhero.png&from=posts%2Fwrap.md")
    expect(previewEl?.querySelector('img[src^="https://"]')).toBeNull()
    expect(previewEl?.querySelector('[data-remote-src="https://example.com/remote.png"]')).not.toBeNull()

    // Strict link protocol allowlist holds in Preview mode.
    const safeLink = getByRole("link", { name: "Safe" })
    expect(safeLink.getAttribute("href")).toBe("https://example.com")
    expect(queryByRole("link", { name: "Bad" })).toBeNull()
  })

  it("preserves CRLF, aligns Find highlights on multi-line CRLF files, and reverts Source Replace All in one Undo", async () => {
    const crlfSource = "Line 1\r\nLine 2 target\r\nLine 3 target\r\n"
    const session = makeSession(crlfSource, "source")
    const { container, contentEl, getByLabelText, getByRole, getByText } = await renderSourceEditor(session)

    expect(session.getSnapshot().draftContent).toBe(crlfSource)
    expect(session.getSnapshot().isDirty).toBe(false)

    fireEvent.click(getByRole("button", { name: "Find and replace" }))
    fireEvent.change(getByLabelText("Find in file"), { target: { value: "target" } })
    expect(getByText("1 / 2")).not.toBeNull()

    // Every highlight span must cover the exact matched word with zero CRLF offset drift.
    const matchSpans = [...container.querySelectorAll(".loreloom-find-match")]
    expect(matchSpans.map(span => span.textContent)).toEqual(["target", "target"])

    fireEvent.click(getByRole("button", { name: "Show replace" }))
    fireEvent.change(getByLabelText("Replace text"), { target: { value: "fixed" } })
    fireEvent.click(getByRole("button", { name: "Replace all" }))

    expect(session.getSnapshot().draftContent).toBe("Line 1\r\nLine 2 fixed\r\nLine 3 fixed\r\n")

    // Single Undo inside CodeMirror reverts the entire Replace All atomically while keeping CRLF intact.
    fireEvent.keyDown(contentEl, { key: "z", ctrlKey: true })
    expect(session.getSnapshot().draftContent).toBe(crlfSource)
  })

  it("resets CodeMirror EditorState on file switch so Undo never leaks previous file contents", async () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 2, hash: "h_saved" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/file-a.md" },
      { path: "posts/file-a.md", content: "# File A\n\nAlpha prose.\n", mtimeMs: 1, hash: "h_a" }
    )
    session.setEditorMode("source")

    const { findByLabelText, getByLabelText, getByRole } = render(
      <TooltipProvider>
        <DraftEditor session={session} autosaveEnabled={false} />
      </TooltipProvider>
    )
    await findByLabelText("Markdown source for posts/file-a.md")

    // Edit File A in Source mode so it has a non-empty undo stack.
    fireEvent.click(getByRole("button", { name: "Find and replace" }))
    fireEvent.change(getByLabelText("Find in file"), { target: { value: "Alpha" } })
    fireEvent.click(getByRole("button", { name: "Show replace" }))
    fireEvent.change(getByLabelText("Replace text"), { target: { value: "Edited Alpha" } })
    fireEvent.click(getByRole("button", { name: "Replace all" }))
    expect(session.getSnapshot().draftContent).toBe("# File A\n\nEdited Alpha prose.\n")

    // Switch to File B (with CRLF) while staying in Source mode.
    const fileBContent = "# File B\r\n\r\nBeta prose.\r\n"
    act(() => {
      session.open(
        { workspacePath: "/tmp/ws", filePath: "posts/file-b.md" },
        { path: "posts/file-b.md", content: fileBContent, mtimeMs: 2, hash: "h_b" }
      )
      session.setEditorMode("source")
    })

    const fileBEditor = getByLabelText("Markdown source for posts/file-b.md")
    fireEvent.keyDown(fileBEditor, { key: "z", ctrlKey: true })
    expect(session.getSnapshot().draftContent).toBe(fileBContent)

    // Editing File B preserves its CRLF separator.
    fireEvent.change(getByLabelText("Find in file"), { target: { value: "Beta" } })
    fireEvent.change(getByLabelText("Replace text"), { target: { value: "Edited Beta" } })
    fireEvent.click(getByRole("button", { name: "Replace all" }))
    expect(session.getSnapshot().draftContent).toBe("# File B\r\n\r\nEdited Beta prose.\r\n")
  })

  it("shows the lossy Rich confirmation banner when switching Preview -> Rich on reference-link files", () => {
    const lossyMarkdown = "Read the [architecture guide][arch].\n\n[arch]: https://example.com/arch\n"
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 2, hash: "h_saved" }),
    })
    session.open(
      { workspacePath: "/tmp/ws", filePath: "posts/lossy.md" },
      { path: "posts/lossy.md", content: lossyMarkdown, mtimeMs: 1, hash: "h_lossy" }
    )
    expect(session.getSnapshot().editorMode).toBe("source")

    const { getByRole, queryByRole } = render(
      <TooltipProvider>
        <DraftEditor session={session} autosaveEnabled={false} />
      </TooltipProvider>
    )

    fireEvent.click(getByRole("button", { name: "Preview" }))
    expect(session.getSnapshot().editorMode).toBe("preview")

    fireEvent.click(getByRole("button", { name: "Rich" }))
    expect(session.getSnapshot().editorMode).toBe("preview")
    expect(getByRole("alert").textContent).toContain("reference links")

    fireEvent.click(getByRole("button", { name: "Stay in Preview" }))
    expect(queryByRole("alert")).toBeNull()
    expect(session.getSnapshot().editorMode).toBe("preview")

    fireEvent.click(getByRole("button", { name: "Rich" }))
    fireEvent.click(getByRole("button", { name: "Switch to Rich anyway" }))
    expect(session.getSnapshot().editorMode).toBe("rich")
  })

  it("shows a Blueprint button beside Ask AI for linked section selections in both Source and Rich modes", async () => {
    const onJumpToBlueprintNode = vi.fn<(nodeId: string) => void>()
    const onTargetSelection = vi.fn<(text: string) => void>()
    const gutterItem: SectionGutterItem = {
      ...DETAILS_ITEM,
      startLine: 4,
      endLine: 5,
    }

    // 1. Source mode: selecting inside line 5 shows both Ask AI and Blueprint; selecting preamble line 3 hides Blueprint.
    const sourceSession = makeSession(MARKDOWN, "source")
    const {
      sourceWrapper,
      getByRole,
      queryByRole,
      unmount: unmountSource,
    } = await renderSourceEditor(sourceSession, {
      sectionGutter: [gutterItem],
      onJumpToBlueprintNode,
      onTargetSelection,
    })

    const cmView = CmEditorView.findFromDOM(sourceWrapper.querySelector(".cm-editor") as HTMLElement)
    expect(cmView).not.toBeNull()

    const detailsLine = cmView!.state.doc.line(5)
    act(() => {
      cmView!.dispatch({ selection: { anchor: detailsLine.from, head: detailsLine.to } })
    })

    expect(getByRole("button", { name: "Ask AI" })).not.toBeNull()
    const sourceBpBtn = getByRole("button", { name: "Blueprint" })
    fireEvent.click(sourceBpBtn)
    expect(onJumpToBlueprintNode).toHaveBeenCalledExactlyOnceWith("sec_details")

    // Selecting preamble line 3 (outside any linked section) hides Blueprint while keeping Ask AI.
    const preambleLine = cmView!.state.doc.line(3)
    act(() => {
      cmView!.dispatch({ selection: { anchor: preambleLine.from, head: preambleLine.from + 11 } })
    })
    expect(getByRole("button", { name: "Ask AI" })).not.toBeNull()
    expect(queryByRole("button", { name: "Blueprint" })).toBeNull()
    unmountSource()

    // 2. Rich mode: selecting text inside a linked section shows Blueprint beside Ask AI in the floating bubble.
    onJumpToBlueprintNode.mockClear()
    const richSession = makeSession(MARKDOWN, "rich")
    const {
      container,
      rerender,
      getByRole: getRichRole,
      queryByRole: queryRichRole,
    } = render(
      <TooltipProvider>
        <DraftEditor
          session={richSession}
          sectionGutter={[gutterItem]}
          onJumpToBlueprintNode={onJumpToBlueprintNode}
          onTargetSelection={onTargetSelection}
          autosaveEnabled={false}
        />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toContain("Short line")
    })

    rerender(
      <TooltipProvider>
        <DraftEditor
          session={richSession}
          sectionGutter={[gutterItem]}
          jumpTarget={{
            nodeId: "sec_details",
            title: "Details",
            sectionIndex: 0,
            startLine: 4,
            searchText: "Short line",
            nonce: 1,
          }}
          onJumpToBlueprintNode={onJumpToBlueprintNode}
          onTargetSelection={onTargetSelection}
          autosaveEnabled={false}
        />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(getRichRole("toolbar", { name: "Selection actions" })).not.toBeNull()
    })
    const richBubble = getRichRole("toolbar", { name: "Selection actions" })
    expect(richBubble.className).toContain("w-max")
    expect(richBubble.className).toContain("whitespace-nowrap")
    expect(getRichRole("button", { name: "Ask AI" }).className).toContain("whitespace-nowrap")
    expect(getRichRole("button", { name: "Blueprint" }).className).toContain("whitespace-nowrap")

    fireEvent.click(getRichRole("button", { name: "Blueprint" }))
    expect(onJumpToBlueprintNode).toHaveBeenCalledExactlyOnceWith("sec_details")

    // Selecting text inside the leading H1 title hides the Blueprint button while keeping Ask AI.
    rerender(
      <TooltipProvider>
        <DraftEditor
          session={richSession}
          sectionGutter={[gutterItem]}
          jumpTarget={{
            nodeId: "",
            title: "Wrapped guide",
            sectionIndex: null,
            startLine: 1,
            searchText: "Wrapped guide",
            nonce: 2,
          }}
          onJumpToBlueprintNode={onJumpToBlueprintNode}
          onTargetSelection={onTargetSelection}
          autosaveEnabled={false}
        />
      </TooltipProvider>
    )
    await waitFor(() => {
      expect(queryRichRole("button", { name: "Blueprint" })).toBeNull()
    })
    expect(getRichRole("button", { name: "Ask AI" })).not.toBeNull()
  })

  it("renders icon buttons in the Rich contextual table controls bar with accessible tooltips", async () => {
    const tableDoc = ["# Table Doc", "", "| Col A | Col B |", "| --- | --- |", "| Alpha | Beta |", ""].join("\n")
    const session = makeSession(tableDoc, "rich")
    const { container, rerender, getByRole } = render(
      <TooltipProvider>
        <DraftEditor session={session} autosaveEnabled={false} />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror table")).not.toBeNull()
    })

    // Place selection inside a table cell so Milkdown reports `inTable: true`.
    rerender(
      <TooltipProvider>
        <DraftEditor
          session={session}
          jumpTarget={{
            nodeId: "",
            title: "Table",
            sectionIndex: null,
            startLine: 5,
            searchText: "Alpha",
            nonce: 1,
          }}
          autosaveEnabled={false}
        />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Table controls" })).not.toBeNull()
    })

    for (const label of ["Add row", "Add column", "Remove row", "Remove column", "Delete table"]) {
      const btn = getByRole("button", { name: label })
      expect(btn.querySelector("svg")).not.toBeNull()
      expect(btn.textContent?.trim()).toBe("")
    }

    expect(container.querySelectorAll(".ProseMirror tbody tr")).toHaveLength(2)
    fireEvent.click(getByRole("button", { name: "Add row" }))
    await waitFor(() => {
      expect(container.querySelectorAll(".ProseMirror tbody tr")).toHaveLength(3)
    })
  })

  it("highlights focused and chat-targeted sections in Preview mode (including untitled P markers) and syncs on click", () => {
    const onActiveSectionChange = vi.fn<(nodeId: string | null) => void>()
    const previewMarkdown = [
      "# Preview Title",
      "",
      "<!-- section: Intro -->",
      "",
      "Untitled intro paragraph one.",
      "",
      "Untitled intro paragraph two.",
      "",
      "## Deep Dive",
      "",
      "Deep dive body.",
      "",
    ].join("\n")
    const gutter: SectionGutterItem[] = [
      {
        nodeId: "sec_intro",
        parentId: null,
        order: 0,
        depth: 0,
        title: "Intro",
        status: "synced",
        headingLevel: 0,
        headingPath: ["Intro"],
        startLine: 3,
        endLine: 7,
        sectionIndex: 0,
      },
      {
        nodeId: "sec_deep",
        parentId: null,
        order: 1,
        depth: 0,
        title: "Deep Dive",
        status: "synced",
        headingLevel: 2,
        headingPath: ["Deep Dive"],
        startLine: 9,
        endLine: 11,
        sectionIndex: 1,
      },
    ]

    const session = makeSession(previewMarkdown, "source")
    session.setEditorMode("preview")

    const { container, getByText } = render(
      <TooltipProvider>
        <DraftEditor
          session={session}
          sectionGutter={gutter}
          highlightedNodeId="sec_intro"
          chatTargetNodeId="sec_deep"
          onActiveSectionChange={onActiveSectionChange}
          autosaveEnabled={false}
        />
      </TooltipProvider>
    )

    const previewEl = container.querySelector('[data-loreloom-preview="true"]') as HTMLElement
    expect(previewEl).not.toBeNull()
    expect(previewEl.textContent).not.toContain("<!-- section:")

    // Untitled P section highlights its two prose paragraphs cleanly without highlighting the zero-height anchor.
    const focusedBlocks = [...previewEl.querySelectorAll(".loreloom-section-highlight-focus")]
    expect(focusedBlocks.map(el => el.tagName)).toEqual(["P", "P"])
    expect(focusedBlocks[0]?.className).toContain("loreloom-section-highlight-first")
    expect(focusedBlocks[1]?.className).toContain("loreloom-section-highlight-cont")
    expect(focusedBlocks[1]?.className).toContain("loreloom-section-highlight-last")

    // Chat-targeted heading section gets the stronger target highlight classes.
    const targetedBlocks = [...previewEl.querySelectorAll(".loreloom-section-highlight-target")]
    expect(targetedBlocks.map(el => el.tagName)).toEqual(["H2", "P"])
    expect(targetedBlocks[0]?.className).toContain("loreloom-section-highlight-first")
    expect(targetedBlocks[1]?.className).toContain("loreloom-section-highlight-last")

    // Clicking inside each Preview section reports its Blueprint nodeId; clicking H1 reports null.
    fireEvent.click(getByText("Deep dive body."))
    expect(onActiveSectionChange).toHaveBeenLastCalledWith("sec_deep")

    fireEvent.click(getByText("Untitled intro paragraph two."))
    expect(onActiveSectionChange).toHaveBeenLastCalledWith("sec_intro")

    fireEvent.click(getByText("Preview Title"))
    expect(onActiveSectionChange).toHaveBeenLastCalledWith(null)
  })
})
