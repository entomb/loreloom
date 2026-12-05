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
