import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { SafeMarkdown } from "@/components/safe-markdown"
import { renderMarkdownToHtml as exportRenderMarkdownToHtml } from "@/lib/export-article"
import {
  MarkdownEditorCodec,
  checkMarkdownRichCompatibility,
  createMarkdownEditorExtensions,
  extractYamlFrontMatter,
  formatUnsupportedConstructList,
  getHeadlessMarkdownExtensions,
  renderMarkdownToHtml,
  sanitizeExternalMarkdownLinkUrl,
  sanitizeMarkdownLinkUrl,
} from "@/lib/markdown-schema"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown-schema"

describe("checkMarkdownRichCompatibility — lossy Markdown regression corpus", () => {
  const lossyFixtures: Array<{
    name: string
    markdown: string
    expectedReason: UnsupportedMarkdownConstruct
  }> = [
    {
      name: "GFM table",
      markdown: "# Comparison\n\n| Feature | Status |\n| --- | --- |\n| Tables | Guarded |\n",
      expectedReason: "tables",
    },
    {
      name: "GFM table inside blockquote",
      markdown: "> | A | B |\n> | - | - |\n> | 1 | 2 |\n",
      expectedReason: "tables",
    },
    {
      name: "Markdown image",
      markdown: "# Cover\n\n![Studio diagram](images/studio.png)\n",
      expectedReason: "images",
    },
    {
      name: "Markdown image wrapped in link",
      markdown: "[![Build badge](badge.svg)](https://example.com)\n",
      expectedReason: "images",
    },
    {
      name: "YAML front matter",
      markdown: "---\ntitle: Draft Essay\ndate: 2026-04-01\ntags:\n  - writing\n---\n\n# Draft Essay\n",
      expectedReason: "YAML front matter",
    },
    {
      name: "YAML front matter with CRLF and dot terminator",
      markdown: "---\r\ntitle: Draft Essay\r\n...\r\n\r\nBody text.\r\n",
      expectedReason: "YAML front matter",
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
      name: "HTML comment",
      markdown: "First paragraph.\n\n<!-- editorial reminder: verify quote -->\n\nSecond paragraph.\n",
      expectedReason: "HTML",
    },
    {
      name: "Footnotes with prose definition",
      markdown: "This claim needs a citation[^1].\n\n[^1]: Primary source notes.\n",
      expectedReason: "footnotes",
    },
    {
      name: "Footnotes with URL definition",
      markdown: "See reference[^ref-1].\n\n[^ref-1]: https://example.com/source\n",
      expectedReason: "footnotes",
    },
    {
      name: "GFM task list",
      markdown: "## Checklist\n\n- [ ] Verify outline\n- [x] Draft opening\n",
      expectedReason: "task lists",
    },
    {
      name: "Nested GFM task list",
      markdown: "- Parent item\n  - [ ] Nested task\n",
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

  it("collects multiple unsupported constructs in deterministic order without duplicates", () => {
    const markdown = [
      "---",
      "title: Multi-feature doc",
      "---",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "![Chart](chart.png)",
      "",
      "<!-- draft note -->",
      "",
      "Text[^1] with [ref][docs].",
      "",
      "- [ ] Todo item",
      "",
      "[^1]: Footnote text.",
      "",
      "[docs]: https://example.com/docs",
    ].join("\n")

    const result = checkMarkdownRichCompatibility(markdown)
    expect(result.lossless).toBe(false)
    expect(result.reasons).toEqual([
      "YAML front matter",
      "tables",
      "images",
      "HTML",
      "footnotes",
      "task lists",
      "reference links",
    ])
    expect(formatUnsupportedConstructList(result.reasons)).toBe(
      "YAML front matter, tables, images, HTML, footnotes, task lists, reference links"
    )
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

  it("extracts leading YAML front matter while ignoring horizontal rules", () => {
    const extracted = extractYamlFrontMatter("---\ntitle: Hello\n---\n\n# Heading\n")
    expect(extracted).toEqual({
      frontMatter: "---\ntitle: Hello\n---",
      body: "\n# Heading\n",
    })
    expect(extractYamlFrontMatter("---\n\nNot front matter.\n\n---\n")).toBeNull()
  })
})

describe("sanitizeMarkdownLinkUrl & sanitizeExternalMarkdownLinkUrl", () => {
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
})

describe("renderMarkdownToHtml & shared canonical schema", () => {
  it("shares one canonical TipTap schema across headless and interactive extension builders", () => {
    const headless = getHeadlessMarkdownExtensions()
    const interactive = createMarkdownEditorExtensions({ placeholder: "Start writing..." })
    const codec = new MarkdownEditorCodec(headless)
    expect(headless).toHaveLength(1)
    expect(interactive).toHaveLength(3)
    expect(codec.serialize(codec.parse("# Title\n\nBody"))).toBe("# Title\n\nBody")
  })

  it("renders standard headings, lists, code, and safe links identically across markdown-schema and export-article", () => {
    const markdown = [
      "# Article Title",
      "",
      "Read **carefully** and visit [Docs](https://example.com/docs) or [Overview](#overview).",
      "",
      "- Alpha",
      "- Beta",
      "",
      "```ts",
      "const ok = a < b && c > d",
      "```",
    ].join("\n")

    const html = renderMarkdownToHtml(markdown)
    expect(exportRenderMarkdownToHtml(markdown)).toBe(html)
    expect(html).toContain("<h1>Article Title</h1>")
    expect(html).toContain("<strong>carefully</strong>")
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>')
    expect(html).toContain('<a href="#overview">Overview</a>')
    expect(html).toContain("<ul><li><p>Alpha</p></li><li><p>Beta</p></li></ul>")
    expect(html).toContain('<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d</code></pre>')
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

  it("omits unsafe javascript:, data:, and vbscript: hrefs from exported HTML", () => {
    const jsScheme = "javascript"
    const markdown = [
      `Click [bad js](${jsScheme}:alert(1)) or [bad data](data:text/html,hi) or [bad vbs](vbscript:run).`,
      "",
      "Safe [site](https://example.com) stays linked.",
    ].join("\n")

    const html = renderMarkdownToHtml(markdown)
    expect(html).not.toContain(`${jsScheme}:`)
    expect(html).not.toContain("data:text/html")
    expect(html).not.toContain("vbscript:")
    expect(html).toContain("bad js")
    expect(html).toContain("bad data")
    expect(html).toContain("bad vbs")
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">site</a>')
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
