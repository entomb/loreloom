import { createElement } from "react"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"
import { DraftEditor } from "@/components/editor/draft-editor"
import { SafeMarkdown } from "@/components/chat/safe-markdown"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { renderMarkdownToHtml as exportRenderMarkdownToHtml } from "@/lib/export-article"
import {
  MarkdownEditorCodec,
  checkMarkdownRichCompatibility,
  createMarkdownEditorExtensions,
  formatUnsupportedConstructList,
  getHeadlessMarkdownExtensions,
  renderMarkdownToHtml,
} from "@/lib/markdown/codec"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown/codec"
import { extractYamlFrontMatter, joinFrontMatter, splitFrontMatter } from "@/lib/markdown/front-matter"
import {
  isRemoteImageUrl,
  sanitizeExternalMarkdownLinkUrl,
  sanitizeMarkdownImageUrl,
  sanitizeMarkdownLinkUrl,
} from "@/lib/markdown/sanitize"

describe("checkMarkdownRichCompatibility — lossy Markdown regression corpus", () => {
  const lossyFixtures: Array<{
    name: string
    markdown: string
    expectedReason: UnsupportedMarkdownConstruct
  }> = [
    {
      name: "Markdown image wrapped in link",
      markdown: "[![Build badge](badge.svg)](https://example.com)\n",
      expectedReason: "images",
    },
    {
      name: "Unsafe javascript: image URL",
      markdown: `![Bad image](${"javascript"}:alert(1))\n`,
      expectedReason: "images",
    },
    {
      name: "Data URI image",
      markdown: "![Embedded](data:image/png;base64,iVBORw0KGgo=)\n",
      expectedReason: "images",
    },
    {
      name: "Raw block HTML (<details>)",
      markdown: "<details>\n<summary>Expand notes</summary>\n\nHidden details.\n\n</details>\n",
      expectedReason: "HTML",
    },
    {
      name: "Inline HTML tags",
      markdown: 'Paragraph with <span class="note">inline HTML</span> and a <br/> break.\n',
      expectedReason: "HTML",
    },
    {
      name: "Raw HTML inside GFM table cell",
      markdown: "| Col A | Col B |\n| --- | --- |\n| <span>inline</span> | clean |\n",
      expectedReason: "HTML",
    },
    {
      name: "Raw HTML inside GFM task item",
      markdown: "- [ ] Task with <kbd>Cmd+S</kbd>\n",
      expectedReason: "HTML",
    },
    {
      name: "HTML comment",
      markdown: "First paragraph.\n\n<!-- editorial reminder: verify quote -->\n\nSecond paragraph.\n",
      expectedReason: "HTML",
    },
    {
      name: "Multi-paragraph indented footnote definition",
      markdown: "Claim[^long].\n\n[^long]: First paragraph.\n\n    Second indented paragraph.\n",
      expectedReason: "footnotes",
    },
    {
      name: "Ordered GFM task list",
      markdown: "1. [ ] Ordered task\n2. [x] Done ordered task\n",
      expectedReason: "task lists",
    },
    {
      name: "Reference-link definition",
      markdown: "Read the [architecture guide][arch].\n\n[arch]: https://example.com/arch\n",
      expectedReason: "reference links",
    },
    {
      name: "Unused reference-link definition",
      markdown: "Regular paragraph.\n\n[unused]: https://example.com/unused\n",
      expectedReason: "reference links",
    },
  ]

  it.each(lossyFixtures)("flags $name as lossy ($expectedReason)", ({ markdown, expectedReason }) => {
    const result = checkMarkdownRichCompatibility(markdown)
    expect(result.lossless).toBe(false)
    expect(result.reasons).toContain(expectedReason)
  })

  it("collects multiple remaining unsupported constructs in deterministic order without duplicates", () => {
    const markdown = [
      "---",
      "title: Multi-feature doc",
      "---",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "[![Linked badge](badge.svg)](https://example.com)",
      "",
      "<!-- draft note -->",
      "",
      "Text[^long] with [ref][docs].",
      "",
      "1. [ ] Ordered todo",
      "",
      "[^long]: First paragraph.",
      "",
      "    Second indented paragraph.",
      "",
      "[docs]: https://example.com/docs",
    ].join("\n")

    const result = checkMarkdownRichCompatibility(markdown)
    expect(result.lossless).toBe(false)
    expect(result.reasons).toEqual(["images", "HTML", "footnotes", "task lists", "reference links"])
    expect(formatUnsupportedConstructList(result.reasons)).toBe("images, HTML, footnotes, task lists, reference links")
  })
})

describe("checkMarkdownRichCompatibility — lossless Markdown corpus", () => {
  const losslessFixtures: Array<{ name: string; markdown: string }> = [
    {
      name: "empty file",
      markdown: "",
    },
    {
      name: "whitespace-only file",
      markdown: "   \n\n  ",
    },
    {
      name: "all heading levels and standard prose formatting",
      markdown: [
        "# Heading 1",
        "",
        "## Heading 2",
        "",
        "### Heading 3",
        "",
        "#### Heading 4",
        "",
        "##### Heading 5",
        "",
        "###### Heading 6",
        "",
        "A paragraph with **bold**, *italic*, `inline code`, ~~strikethrough~~, and [a link](https://example.com).",
      ].join("\n"),
    },
    {
      name: "bullet lists, ordered lists, blockquotes, fenced code, and horizontal rules",
      markdown: [
        "- Item one",
        "- Item two",
        "  - Nested item",
        "",
        "1. First step",
        "2. Second step",
        "",
        "> A thoughtful blockquote.",
        "",
        "```ts",
        "const answer = 42",
        "```",
        "",
        "---",
      ].join("\n"),
    },
    {
      name: "GFM table with alignment, inline marks, and escaped pipes",
      markdown: [
        "# Comparison",
        "",
        "| Feature | Alignment | Details |",
        "| :--- | :---: | ---: |",
        "| **Tables** | *Center* | `a \\| b` and [docs](https://example.com) |",
        "| Empty |  | Done |",
      ].join("\n"),
    },
    {
      name: "GFM table inside blockquote",
      markdown: "> | A | B |\n> | - | - |\n> | 1 | 2 |\n",
    },
    {
      name: "Markdown standalone, titled, inline, and remote images",
      markdown: [
        "# Visuals",
        "",
        "![Architecture diagram](./img/arch.png)",
        "",
        '![Studio diagram](images/studio.png "Studio overview")',
        "",
        "Inline ![icon](./icons/check.png) inside prose and remote ![chart](https://example.com/chart.png).",
      ].join("\n"),
    },
    {
      name: "GFM task lists including nested tasks and mixed bullet items",
      markdown: [
        "## Checklist",
        "",
        "- [ ] Verify outline",
        "- [x] Draft opening",
        "  - [ ] Nested subtask",
        "- Parent bullet",
        "  - [x] Nested under bullet",
      ].join("\n"),
    },
    {
      name: "YAML front matter with nested tags and body prose",
      markdown: [
        "---",
        "title: My Post",
        "draft: true",
        "tags:",
        "  - writing",
        "---",
        "",
        "# My Post",
        "",
        "Body.",
        "",
      ].join("\n"),
    },
    {
      name: "YAML front matter with CRLF and dot terminator",
      markdown: "---\r\ntitle: Draft Essay\r\n...\r\n\r\nBody text.\r\n",
    },
    {
      name: "Footnotes with prose and URL definitions",
      markdown: [
        "This claim needs a citation[^1] and a link[^ref-1].",
        "",
        "[^1]: Primary source notes with **emphasis**.",
        "",
        "[^ref-1]: https://example.com/source",
      ].join("\n"),
    },
    {
      name: "benign normalizations (setext headings, closing ATX #, indented code, CRLF, underscore emphasis)",
      markdown: [
        "Document Title",
        "==============",
        "",
        "Section Subtitle",
        "----------------",
        "",
        "### Closing Hashes ###",
        "",
        "Paragraph with __bold__, _italic_, and <https://example.com>.",
        "",
        "    const indented = true",
        "",
        "* Star bullet",
        "+ Plus bullet",
        "",
        "1) Paren ordered",
        "2) Second ordered",
        "",
        "***",
      ].join("\r\n"),
    },
    {
      name: "prose with ampersands and angle brackets",
      markdown: "Research & Development notes: stop when x < y and y > z.\n",
    },
    {
      name: "document bracketed by horizontal rules is not mistaken for YAML front matter",
      markdown: "---\n\nOpening epigraph paragraph.\n\n---\n\n# Main Heading\n",
    },
    {
      name: "unsupported constructs inside fenced code blocks and inline code spans",
      markdown: [
        "# Code Examples",
        "",
        "Use `| a | b |`, `![alt](x.png)`, `<!-- comment -->`, and `[^1]` inside prose.",
        "",
        "```markdown",
        "---",
        "title: Example",
        "---",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "![alt](img.png)",
        "<details><summary>Hi</summary></details>",
        "<!-- comment -->",
        "- [ ] task item",
        "Footnote[^1]",
        "[^1]: Footnote def",
        "[ref]: https://example.com",
        "```",
      ].join("\n"),
    },
  ]

  it.each(losslessFixtures)("treats $name as lossless", ({ markdown }) => {
    const result = checkMarkdownRichCompatibility(markdown)
    expect(result).toEqual({ lossless: true, reasons: [] })
  })
})

describe("splitFrontMatter, joinFrontMatter, and lossless Rich round-trips", () => {
  it("splits and re-attaches YAML front matter byte-for-byte across LF, CRLF, dot terminator, BOM, and blank lines", () => {
    const samples = [
      "---\ntitle: My Post\ndraft: true\ntags:\n  - writing\n---\n\n# My Post\n\nBody.\n",
      "---\ntitle: Tight\n---\n# No Blank Line\n",
      "---\r\ntitle: Draft Essay\r\n...\r\n\r\nBody text.\r\n",
      "\uFEFF---\ntitle: BOM Post\n---\n\nBody.\n",
      "---\ntitle: Front Matter Only\n---\n",
    ]

    for (const sample of samples) {
      const { frontMatter, body } = splitFrontMatter(sample)
      expect(frontMatter).not.toBeNull()
      expect(joinFrontMatter(frontMatter, body)).toBe(sample)
    }

    const noFrontMatter = "---\n\nOpening epigraph.\n\n---\n\n# Heading\n"
    expect(splitFrontMatter(noFrontMatter)).toEqual({ frontMatter: null, body: noFrontMatter })
    expect(joinFrontMatter(null, noFrontMatter)).toBe(noFrontMatter)
    expect(joinFrontMatter("---\ntitle: Manual\n---", "# Heading\n")).toBe("---\ntitle: Manual\n---\n\n# Heading\n")
  })

  it("extracts leading YAML front matter while ignoring horizontal rules", () => {
    const extracted = extractYamlFrontMatter("---\ntitle: Hello\n---\n\n# Heading\n")
    expect(extracted).toEqual({
      frontMatter: "---\ntitle: Hello\n---",
      body: "\n# Heading\n",
    })
    expect(extractYamlFrontMatter("---\n\nNot front matter.\n\n---\n")).toBeNull()
  })

  it("round-trips GFM tables, images, task lists, footnotes, and preserved front matter through MarkdownEditorCodec", () => {
    const codec = new MarkdownEditorCodec()

    const tableMd = ["| Feature | Status | Notes |", "| :--- | :---: | ---: |", "| **Tables** | *Ready* | `v3` |"].join(
      "\n"
    )
    const serializedTable = codec.serialize(codec.parse(tableMd))
    expect(serializedTable).toContain("| Feature")
    expect(serializedTable).toContain("| **Tables**")
    expect(serializedTable).toContain(":---")
    expect(serializedTable).toContain("---:")

    const imageMd = '![Architecture diagram](./img/arch.png)\n\n![Titled](./img/title.png "Diagram")'
    const serializedImages = codec.serialize(codec.parse(imageMd))
    expect(serializedImages).toContain("![Architecture diagram](./img/arch.png)")
    expect(serializedImages).toContain('![Titled](./img/title.png "Diagram")')

    const taskMd = "- [ ] todo\n- [x] done"
    expect(codec.serialize(codec.parse(taskMd))).toBe("- [ ] todo\n- [x] done")

    const footnoteMd = "This claim needs a citation[^1].\n\n[^1]: Primary source notes."
    expect(codec.serialize(codec.parse(footnoteMd))).toBe(footnoteMd)

    const frontMatterDoc = "---\ntitle: My Post\ndraft: true\ntags:\n  - writing\n---\n\n# My Post\n\nBody.\n"
    const { frontMatter, body } = splitFrontMatter(frontMatterDoc)
    const editedBody = `${codec.serialize(codec.parse(body.replace("Body.", "Edited body.")))}\n`
    const rejoined = joinFrontMatter(frontMatter, editedBody)
    expect(rejoined).toBe("---\ntitle: My Post\ndraft: true\ntags:\n  - writing\n---\n\n# My Post\n\nEdited body.\n")
    expect(rejoined).not.toContain("## title")
  })
})

describe("sanitizeMarkdownLinkUrl, sanitizeExternalMarkdownLinkUrl, and sanitizeMarkdownImageUrl", () => {
  it("accepts allowed protocols, relative paths, anchors, and bare domains", () => {
    expect(sanitizeMarkdownLinkUrl("https://example.com")).toBe("https://example.com")
    expect(sanitizeMarkdownLinkUrl("http://localhost:3000")).toBe("http://localhost:3000")
    expect(sanitizeMarkdownLinkUrl("mailto:user@example.com")).toBe("mailto:user@example.com")
    expect(sanitizeMarkdownLinkUrl("/docs/intro.md")).toBe("/docs/intro.md")
    expect(sanitizeMarkdownLinkUrl("./intro.md")).toBe("./intro.md")
    expect(sanitizeMarkdownLinkUrl("../guide/intro.md")).toBe("../guide/intro.md")
    expect(sanitizeMarkdownLinkUrl("#section-1")).toBe("#section-1")
    expect(sanitizeMarkdownLinkUrl("example.com")).toBe("https://example.com")
    expect(sanitizeMarkdownLinkUrl("docs.example.com/guide?tab=1#top")).toBe("https://docs.example.com/guide?tab=1#top")
  })

  it("rejects dangerous protocols, obfuscated schemes, and protocol-relative URLs", () => {
    const jsScheme = "javascript"
    expect(sanitizeMarkdownLinkUrl(`${jsScheme}:alert(1)`)).toBeNull()
    expect(sanitizeMarkdownLinkUrl(`${jsScheme.toUpperCase()}:void(0)`)).toBeNull()
    expect(sanitizeMarkdownLinkUrl(`  JavaScript:alert(1)  `)).toBeNull()
    expect(sanitizeMarkdownLinkUrl("java\tscript:alert(1)")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("java\nscript:alert(1)")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("data:text/html,<script>alert(1)</script>")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("vbscript:msgbox(1)")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("file:///etc/passwd")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("//evil.example.com/phish")).toBeNull()
    expect(sanitizeMarkdownLinkUrl("   ")).toBeNull()
  })

  it("restricts external read-only links strictly to http:, https:, and mailto:", () => {
    const jsScheme = "javascript"
    expect(sanitizeExternalMarkdownLinkUrl("https://example.com/docs")).toBe("https://example.com/docs")
    expect(sanitizeExternalMarkdownLinkUrl("http://localhost:3000")).toBe("http://localhost:3000")
    expect(sanitizeExternalMarkdownLinkUrl("mailto:editor@example.com")).toBe("mailto:editor@example.com")
    expect(sanitizeExternalMarkdownLinkUrl("/docs/intro.md")).toBeNull()
    expect(sanitizeExternalMarkdownLinkUrl("#section-1")).toBeNull()
    expect(sanitizeExternalMarkdownLinkUrl("example.com")).toBeNull()
    expect(sanitizeExternalMarkdownLinkUrl(`${jsScheme}:alert(1)`)).toBeNull()
    expect(sanitizeExternalMarkdownLinkUrl("data:text/html,hi")).toBeNull()
  })

  it("sanitizes image URLs to allow relative workspace paths and http/https while blocking script schemes", () => {
    const jsScheme = "javascript"
    expect(sanitizeMarkdownImageUrl("./img/arch.png")).toBe("./img/arch.png")
    expect(sanitizeMarkdownImageUrl("../assets/hero.webp")).toBe("../assets/hero.webp")
    expect(sanitizeMarkdownImageUrl("images/studio.png")).toBe("images/studio.png")
    expect(sanitizeMarkdownImageUrl("/assets/logo.png")).toBe("/assets/logo.png")
    expect(sanitizeMarkdownImageUrl("https://example.com/chart.png")).toBe("https://example.com/chart.png")
    expect(sanitizeMarkdownImageUrl("http://localhost:3000/a.png")).toBe("http://localhost:3000/a.png")
    expect(isRemoteImageUrl("https://example.com/chart.png")).not.toBe(false)
    expect(isRemoteImageUrl("./img/arch.png")).toBe(false)

    expect(sanitizeMarkdownImageUrl(`${jsScheme}:alert(1)`)).toBeNull()
    expect(sanitizeMarkdownImageUrl("vbscript:msgbox(1)")).toBeNull()
    expect(sanitizeMarkdownImageUrl("data:text/html,<script>alert(1)</script>")).toBeNull()
    expect(sanitizeMarkdownImageUrl("data:image/svg+xml,<svg onload=alert(1)>")).toBeNull()
    expect(sanitizeMarkdownImageUrl("file:///etc/passwd")).toBeNull()
    expect(sanitizeMarkdownImageUrl("//evil.example/img.png")).toBeNull()
    expect(sanitizeMarkdownImageUrl("#fragment")).toBeNull()
    expect(sanitizeMarkdownImageUrl("path with spaces.png")).toBeNull()
    expect(sanitizeMarkdownImageUrl(String.raw`images\win.png`)).toBeNull()
  })
})

describe("renderMarkdownToHtml & shared canonical schema", () => {
  it("shares one canonical TipTap schema across headless and interactive extension builders", () => {
    const headless = getHeadlessMarkdownExtensions()
    const interactive = createMarkdownEditorExtensions({ placeholder: "Start writing..." })
    const codec = new MarkdownEditorCodec(headless)
    expect(headless.length).toBeGreaterThanOrEqual(7)
    expect(interactive).toHaveLength(headless.length + 2)
    expect(codec.serialize(codec.parse("# Title\n\nBody"))).toBe("# Title\n\nBody")
  })

  it("round-trips untitled P section comment markers losslessly and omits them from exported HTML", () => {
    const codec = new MarkdownEditorCodec()
    const markdown = [
      "# Title",
      "",
      "<!-- section: Opening Hook -->",
      "",
      "First paragraph without a heading.",
      "",
      "## Next Section",
      "",
      "Second paragraph.",
    ].join("\n")

    const compat = codec.checkRichCompatibility(markdown)
    expect(compat).toEqual({ lossless: true, reasons: [] })

    const roundTripped = codec.serialize(codec.parse(markdown))
    expect(roundTripped).toContain("<!-- section: Opening Hook -->")
    expect(roundTripped).toContain("First paragraph without a heading.")

    const html = codec.renderToHtml(markdown)
    expect(html).toContain("<p>First paragraph without a heading.</p>")
    expect(html).not.toContain("Opening Hook")
  })

  it("renders headings, tables, images, task lists, footnotes, code, and safe links identically across markdown codec and export-article", () => {
    const markdown = [
      "# Article Title",
      "",
      "Read **carefully**[^1] and visit [Docs](https://example.com/docs) or [Overview](#overview).",
      "",
      "| Feature | Status |",
      "| :--- | ---: |",
      "| Tables | **Ready** |",
      "",
      '![Architecture diagram](./img/arch.png "System overview")',
      "",
      "- [ ] Verify outline",
      "- [x] Draft opening",
      "",
      "```ts",
      "const ok = a < b && c > d",
      "```",
      "",
      "[^1]: Primary source note.",
    ].join("\n")

    const html = renderMarkdownToHtml(markdown)
    expect(exportRenderMarkdownToHtml(markdown)).toBe(html)
    expect(html).toContain("<h1>Article Title</h1>")
    expect(html).toContain("<strong>carefully</strong>")
    expect(html).toContain('<sup data-footnote-ref="1">[1]</sup>')
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>')
    expect(html).toContain('<a href="#overview">Overview</a>')
    expect(html).toContain(
      '<table><thead><tr><th style="text-align:left">Feature</th><th style="text-align:right">Status</th></tr></thead><tbody><tr><td style="text-align:left">Tables</td><td style="text-align:right"><strong>Ready</strong></td></tr></tbody></table>'
    )
    expect(html).toContain('<img src="./img/arch.png" alt="Architecture diagram" title="System overview">')
    expect(html).toContain(
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><input type="checkbox" disabled><p>Verify outline</p></li><li data-type="taskItem" data-checked="true"><input type="checkbox" disabled checked><p>Draft opening</p></li></ul>'
    )
    expect(html).toContain('<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d</code></pre>')
    expect(html).toContain('<div data-footnote-def="1"><span>[1]</span> Primary source note.</div>')
  })

  it("strips YAML front matter so metadata never becomes a bogus heading in HTML export", () => {
    const markdown = [
      "---",
      "title: Secret Front Matter",
      "author: Jane Doe",
      "---",
      "",
      "# Real Heading",
      "",
      "Body paragraph.",
    ].join("\n")

    const html = renderMarkdownToHtml(markdown)
    expect(html).not.toContain("Secret Front Matter")
    expect(html).not.toContain("<h2>")
    expect(html).toContain("<h1>Real Heading</h1>")
    expect(html).toContain("<p>Body paragraph.</p>")
  })

  it("omits unsafe javascript:, data:, and vbscript: link and image URLs from exported HTML", () => {
    const jsScheme = "javascript"
    const markdown = [
      `Click [bad js](${jsScheme}:alert(1)) or [bad data](data:text/html,hi) or [bad vbs](vbscript:run).`,
      "",
      `![Blocked js image](${jsScheme}:alert(1)) and ![Blocked vbs image](vbscript:run).`,
      "",
      "Safe [site](https://example.com) and ![Chart](./img/chart.png) stay rendered.",
    ].join("\n")

    const html = renderMarkdownToHtml(markdown)
    expect(html).not.toContain(`${jsScheme}:`)
    expect(html).not.toContain("data:text/html")
    expect(html).not.toContain("vbscript:")
    expect(html).toContain("bad js")
    expect(html).toContain("Blocked js image")
    expect(html).not.toContain('<img src="javascript')
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">site</a>')
    expect(html).toContain('<img src="./img/chart.png" alt="Chart">')
  })
})

describe("DraftEditor integration — YAML front matter, tables, task lists, and safe images", () => {
  afterEach(() => {
    cleanup()
  })

  it("opens front matter + table + task list + images directly in Rich mode and preserves all constructs verbatim on edit and save", async () => {
    const savedWrites: Array<{ path: string; content: string }> = []
    const initialContent = [
      "---",
      "title: Rich Extensions Post",
      "draft: true",
      "tags:",
      "  - writing",
      "  - markdown",
      "---",
      "",
      "# Rich Extensions Post",
      "",
      "Opening paragraph.",
      "",
      "| Feature | Status |",
      "| --- | --- |",
      "| Tables | Ready |",
      "",
      "- [ ] First item",
      "- [x] Second item",
      "",
      "![Local diagram](./img/arch.png)",
      "",
      "![Remote chart](https://example.com/chart.png)",
      "",
    ].join("\n")

    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => {
        savedWrites.push({ path, content })
        return { path, content, mtimeMs: 1_700_000_000_001, hash: `h_${savedWrites.length}` }
      },
    })

    session.open(
      { workspacePath: "/ws-rich", filePath: "posts/rich.md" },
      { path: "posts/rich.md", content: initialContent, mtimeMs: 1_700_000_000_000, hash: "h0" }
    )

    expect(session.getSnapshot().editorMode).toBe("rich")

    const { container, getByRole, getByLabelText, getByText } = render(
      createElement(TooltipProvider, null, createElement(DraftEditor, { session, autosaveEnabled: false }))
    )

    // Subtle front-matter indicator is visible and expandable in Rich mode without polluting ProseMirror.
    const toggleBtn = getByRole("button", { name: "Front matter preserved" })
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true")
    expect(getByText(/title: Rich Extensions Post/)).not.toBeNull()

    // Table, task list, and local image render in Rich mode; remote image renders as non-fetching placeholder.
    await waitFor(() => {
      expect(container.querySelector("table")).not.toBeNull()
      expect(container.querySelector('ul[data-type="taskList"]')).not.toBeNull()
      const localImg = container.querySelector('img[data-loreloom-src="./img/arch.png"]')
      expect(localImg).not.toBeNull()
      expect(localImg?.getAttribute("src")).toContain("/api/workspace/asset?src=.%2Fimg%2Farch.png")
    })
    expect(container.querySelector('img[src^="https://"]')).toBeNull()
    expect(container.querySelector('[data-remote-src="https://example.com/chart.png"]')).not.toBeNull()

    // Inline image bar rejects unsafe javascript: URLs and accepts safe relative paths.
    fireEvent.click(getByRole("button", { name: "Insert image" }))
    const urlInput = getByLabelText("Image URL") as HTMLInputElement
    fireEvent.change(urlInput, { target: { value: `${"javascript"}:alert(1)` } })
    fireEvent.click(getByRole("button", { name: "Insert" }))
    expect(getByRole("alert").textContent).toContain("Only relative workspace paths")

    // Insert a safe relative image, which triggers TipTap onUpdate -> session.applyLocalEdit -> save.
    fireEvent.change(urlInput, { target: { value: "./img/new-diagram.png" } })
    fireEvent.change(getByLabelText("Image alt text"), { target: { value: "New diagram" } })
    fireEvent.click(getByRole("button", { name: "Insert" }))

    await waitFor(() => {
      expect(session.getSnapshot()).toMatchObject({ isDirty: true })
    })

    await act(async () => {
      const flushResult = await session.flush({ saveSource: "manual" })
      expect(flushResult.status).toBe("saved")
    })

    expect(savedWrites).toHaveLength(1)
    const persisted = savedWrites[0]!.content
    // Exact YAML front matter preserved verbatim at top without becoming a bogus heading.
    expect(persisted).toMatch(
      /^---\ntitle: Rich Extensions Post\ndraft: true\ntags:\n {2}- writing\n {2}- markdown\n---\n\n/
    )
    expect(persisted).not.toContain("## title:")
    // Table, task list, existing images, and newly inserted image all persisted cleanly.
    expect(persisted).toContain("| Feature")
    expect(persisted).toContain("| Tables")
    expect(persisted).toContain("- [ ] First item")
    expect(persisted).toContain("- [x] Second item")
    expect(persisted).toContain("![Local diagram](./img/arch.png)")
    expect(persisted).toContain("![Remote chart](https://example.com/chart.png)")
    expect(persisted).toContain("![New diagram](./img/new-diagram.png)")

    // Clicking "Edit in Source" switches to Source mode with the full YAML + body intact, and returning to Rich preserves edits.
    fireEvent.click(getByRole("button", { name: "Edit in Source" }))
    const sourceTextarea = getByLabelText("Markdown source for posts/rich.md") as HTMLTextAreaElement
    expect(sourceTextarea.value).toContain("title: Rich Extensions Post")
    fireEvent.change(sourceTextarea, {
      target: { value: sourceTextarea.value.replace("draft: true", "draft: false") },
    })
    fireEvent.click(getByRole("button", { name: "Rich" }))
    await waitFor(() => {
      expect(session.getSnapshot().editorMode).toBe("rich")
      expect(getByText(/draft: false/)).not.toBeNull()
    })
  })
})

describe("SafeMarkdown component", () => {
  it("opens safe links in a new tab with noopener noreferrer and strips unsafe or relative URLs", () => {
    const jsScheme = "javascript"
    const markdown = [
      "Visit [Docs](https://example.com) or [Email](mailto:hi@example.com).",
      "",
      `Blocked: [XSS](${jsScheme}:alert(1)), [Data](data:text/html,boom), and [Internal](/settings).`,
    ].join("\n")

    const html = renderToStaticMarkup(createElement(SafeMarkdown, null, markdown))
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a>')
    expect(html).toContain('<a href="mailto:hi@example.com" target="_blank" rel="noopener noreferrer">Email</a>')
    expect(html).not.toContain(`${jsScheme}:`)
    expect(html).not.toContain("data:text/html")
    expect(html).not.toContain('href="/settings"')
    expect(html).toContain("<span>XSS</span>")
    expect(html).toContain("<span>Data</span>")
    expect(html).toContain("<span>Internal</span>")
  })
})
