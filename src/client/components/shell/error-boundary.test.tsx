import { useState } from "react"
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ErrorBoundary } from "@/components/shell/error-boundary"
import { ArticleDocumentSession } from "@/lib/article-document-session"

function ExplodingChild({ shouldThrow, message }: { shouldThrow: boolean; message: string }) {
  if (shouldThrow) {
    throw new Error(message)
  }
  return <div data-testid="healthy-child">Pane content loaded</div>
}

describe("ErrorBoundary recovery and draft rescue", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("isolates a throwing pane without crashing its sibling and recovers on Reload pane", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const onReset = vi.fn<() => void>()

    function Harness() {
      const [shouldThrow, setShouldThrow] = useState(true)
      return (
        <div>
          <div data-testid="sibling-pane">Sibling stays alive</div>
          <ErrorBoundary
            name="Blueprint"
            onReset={() => {
              onReset()
              setShouldThrow(false)
            }}
          >
            <ExplodingChild shouldThrow={shouldThrow} message="Blueprint render failure" />
          </ErrorBoundary>
        </div>
      )
    }

    const { getByRole, getByTestId, getByText, queryByRole } = render(<Harness />)

    expect(getByTestId("sibling-pane").textContent).toBe("Sibling stays alive")
    expect(getByRole("alert")).not.toBeNull()
    expect(getByText("Blueprint ran into an error")).not.toBeNull()
    expect(getByText("Blueprint render failure")).not.toBeNull()
    expect(consoleErrorSpy.mock.calls.length).toBeGreaterThan(0)

    fireEvent.click(getByRole("button", { name: "Reload pane" }))

    expect(onReset).toHaveBeenCalledExactlyOnceWith()
    expect(queryByRole("alert")).toBeNull()
    expect(getByTestId("healthy-child").textContent).toBe("Pane content loaded")
  })

  it("clears a caught error automatically when resetKey changes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})

    const { rerender, getByRole, getByTestId, queryByRole } = render(
      <ErrorBoundary name="Draft Editor" resetKey="posts/broken.md">
        <ExplodingChild shouldThrow message="Corrupted table node" />
      </ErrorBoundary>
    )

    expect(getByRole("alert")).not.toBeNull()

    rerender(
      <ErrorBoundary name="Draft Editor" resetKey="posts/healthy.md">
        <ExplodingChild shouldThrow={false} message="Corrupted table node" />
      </ErrorBoundary>
    )

    expect(queryByRole("alert")).toBeNull()
    expect(getByTestId("healthy-child").textContent).toBe("Pane content loaded")
  })

  it("offers Copy current draft and Download .md rescue actions when given a documentSession", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const writtenTexts: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writtenTexts.push(text)
        },
      },
    })

    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({
        path,
        content,
        mtimeMs: 1_700_000_000_000,
        hash: "h2",
      }),
    })
    session.open(
      { workspacePath: "/ws", filePath: "posts/draft.md" },
      { path: "posts/draft.md", content: "# Saved draft", mtimeMs: 1_700_000_000_000, hash: "h1" }
    )
    session.applyLocalEdit("# Unsaved rescue prose")

    const { getByRole } = render(
      <ErrorBoundary name="Draft Editor" documentSession={session}>
        <ExplodingChild shouldThrow message="TipTap transaction crash" />
      </ErrorBoundary>
    )

    const copyButton = getByRole("button", { name: "Copy current draft" })
    const downloadButton = getByRole("button", { name: "Download .md" })
    expect(copyButton).not.toBeNull()
    expect(downloadButton).not.toBeNull()

    fireEvent.click(copyButton)

    await waitFor(() => {
      expect(writtenTexts).toEqual(["# Unsaved rescue prose"])
    })
  })
})
