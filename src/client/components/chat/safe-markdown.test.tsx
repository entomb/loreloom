import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SafeMarkdown } from "@/components/chat/safe-markdown"

describe("SafeMarkdown wiki links", () => {
  afterEach(() => {
    cleanup()
  })

  it("keeps relative .md links inert by default so chat output can never navigate the shell", () => {
    render(<SafeMarkdown>See [Basics](../blueprint/basics.md).</SafeMarkdown>)

    expect(screen.getByText("Basics").tagName).toBe("SPAN")
    expect(screen.queryByRole("link")).toBeNull()
  })

  it("routes relative .md links to onWikiLink without opening them when a handler is provided", () => {
    const onWikiLink = vi.fn<(href: string) => void>()
    render(<SafeMarkdown onWikiLink={onWikiLink}>See [Basics](../blueprint/basics.md).</SafeMarkdown>)

    const link = screen.getByRole("link", { name: "Basics" })
    expect(link.getAttribute("href")).toBe("../blueprint/basics.md")
    expect(link.hasAttribute("target")).toBe(false)
    fireEvent.click(link)
    expect(onWikiLink).toHaveBeenCalledExactlyOnceWith("../blueprint/basics.md")
  })

  it("keeps the strict external-link policy for everything else when onWikiLink is provided", () => {
    const jsScheme = "javascript"
    const onWikiLink = vi.fn<(href: string) => void>()
    const markdown = [
      "Visit [Docs](https://example.com).",
      "",
      `Blocked: [XSS](${jsScheme}:alert(1)), [Obfuscated](< ${jsScheme}:alert(1).md>), [TabScheme](java&#x09;script:alert(1).md), [Internal](/settings), and [Jump](#section).`,
    ].join("\n")
    render(<SafeMarkdown onWikiLink={onWikiLink}>{markdown}</SafeMarkdown>)

    const docs = screen.getByRole("link", { name: "Docs" })
    expect(docs.getAttribute("target")).toBe("_blank")
    expect(docs.getAttribute("rel")).toBe("noopener noreferrer")
    fireEvent.click(docs)
    expect(onWikiLink).not.toHaveBeenCalled()
    expect(screen.getByText("XSS").tagName).toBe("SPAN")
    expect(screen.getByText("Obfuscated").tagName).toBe("SPAN")
    expect(screen.getByText("TabScheme").tagName).toBe("SPAN")
    expect(screen.getByText("Internal").tagName).toBe("SPAN")
    expect(screen.getByText("Jump").tagName).toBe("SPAN")
  })
})

describe("SafeMarkdown image security across surfaces", () => {
  afterEach(() => {
    cleanup()
  })

  it("never emits <img src='http(s)://...'> and blocks unsafe image schemes in Chat and Help", () => {
    const jsScheme = "javascript"
    const markdown = [
      "![Remote](https://example.com/tracker.png)",
      "",
      "![Local](./images/diagram.png)",
      "",
      `![Blocked](${jsScheme}:alert(1))`,
    ].join("\n")

    const { container } = render(<SafeMarkdown>{markdown}</SafeMarkdown>)

    expect(container.querySelector("img")).toBeNull()
    const remote = container.querySelector('[data-remote-src="https://example.com/tracker.png"]')
    expect(remote).not.toBeNull()
    expect(remote?.textContent).toContain("Remote")
    expect(container.querySelector('[data-image-blocked="true"]')?.textContent).toContain("Blocked image")
    expect(container.textContent).toContain("Local")
  })

  it("resolves relative workspace images via /api/workspace/asset only when localImageFromFilePath is provided", () => {
    const markdown = "![Diagram](./img/arch.png)\n\n![Remote](https://example.com/remote.png)\n"
    const { container } = render(<SafeMarkdown localImageFromFilePath="posts/guide.md">{markdown}</SafeMarkdown>)

    const img = container.querySelector("img.loreloom-image")
    expect(img).not.toBeNull()
    expect(img?.getAttribute("src")).toBe("/api/workspace/asset?src=.%2Fimg%2Farch.png&from=posts%2Fguide.md")
    expect(img?.getAttribute("data-loreloom-src")).toBe("./img/arch.png")
    expect(container.querySelector('img[src^="https://"]')).toBeNull()
    expect(container.querySelector('[data-remote-src="https://example.com/remote.png"]')).not.toBeNull()
  })
})
