import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { IdeShell } from "@/components/shell/ide-shell"
import { ArticleSessionProvider } from "@/context/article-session-context"
import { StudioSettingsProvider } from "@/context/studio-settings-context"
import { WorkspaceProvider } from "@/context/workspace-context"
import { createClientTestWrapper } from "@/test-utils/fake-transport"
import {
  makeTestAgentRuntimeContext,
  makeTestBlueprintContext,
  makeTestHistoryContext,
  makeTestProposalsContext,
  makeTestStreamingChatContext,
  makeTestStudioSettingsContext,
  makeTestWorkspaceContext,
} from "@/test-utils/studio-context-fixtures"

function renderShell(
  initialized: boolean,
  initializeWorkspace = vi.fn<() => Promise<void>>(async () => {}),
  blueprintOverride?: Parameters<typeof makeTestBlueprintContext>[0]
) {
  const Wrapper = createClientTestWrapper({ autoStartSse: false })
  const workspaceValue = makeTestWorkspaceContext({
    workspace: {
      path: "/tmp/plain-notes",
      name: "plain-notes",
      openedAt: "2026-01-01T00:00:00.000Z",
      initialized,
    },
    activeFilePath: "notes.md",
    activeFile: {
      path: "notes.md",
      content: "# Notes\n\nPlain text.\n",
      mtimeMs: 1_700_000_000_000,
      hash: "h_notes",
    },
    openTabs: ["notes.md"],
    tree: [{ path: "notes.md", name: "notes.md", kind: "file", parentPath: null }],
    initializeWorkspace,
  })

  return render(
    <Wrapper>
      <StudioSettingsProvider value={makeTestStudioSettingsContext()}>
        <WorkspaceProvider value={workspaceValue}>
          <ArticleSessionProvider
            blueprintValue={makeTestBlueprintContext(blueprintOverride)}
            proposalsValue={makeTestProposalsContext()}
            historyValue={makeTestHistoryContext()}
            runtimeValue={makeTestAgentRuntimeContext()}
            streamingChatValue={makeTestStreamingChatContext()}
          >
            <IdeShell />
          </ArticleSessionProvider>
        </WorkspaceProvider>
      </StudioSettingsProvider>
    </Wrapper>
  )
}

describe("Plain Markdown mode (uninitialized folder)", () => {
  afterEach(() => {
    cleanup()
  })

  it("shows the initialization banner, hides Blueprint/History/Context controls, and initializes on click", () => {
    const initializeWorkspace = vi.fn<() => Promise<void>>(async () => {})
    renderShell(false, initializeWorkspace, {
      article: {
        sidecar: {
          version: 1,
          articleId: "virtual-notes",
          filePath: "notes.md",
          thesis: "",
          contextPaths: [],
          opencodeSessionId: null,
          nodes: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        revision: "rev-1",
        persisted: false,
        resolvedContextFiles: [],
        contextResolutions: [],
        articleTitle: "Notes",
        sections: [],
        sectionGutter: [
          {
            nodeId: "h-1",
            parentId: null,
            order: 0,
            depth: 0,
            title: "Overview Section",
            status: "unlinked",
            headingLevel: 2,
            headingPath: ["Overview Section"],
            startLine: 1,
            endLine: 3,
            sectionIndex: 0,
          },
        ],
        orderMatchesDraft: true,
      },
    })

    expect(screen.getByText(/This folder is not a Loreloom workspace/i)).not.toBeNull()
    const initButton = screen.getByRole("button", { name: "Initialize workspace" })
    expect(screen.queryByRole("tab", { name: /Blueprint/i })).toBeNull()
    expect(screen.queryByRole("tab", { name: /Split/i })).toBeNull()
    expect(screen.queryByRole("button", { name: "Toggle Article History" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Article History" })).toBeNull()
    expect(screen.queryByText(/Attached Context/i)).toBeNull()

    // Outline toggle still works as a plain Markdown heading TOC without Blueprint status controls.
    fireEvent.click(screen.getByRole("button", { name: "Toggle section outline" }))
    expect(screen.getByRole("button", { name: /Overview Section/ })).not.toBeNull()
    expect(screen.queryByTitle("Jump to Blueprint card")).toBeNull()

    fireEvent.click(initButton)
    expect(initializeWorkspace).toHaveBeenCalled()
  })

  it("hides the initialization banner and restores Blueprint/History controls when initialized", () => {
    renderShell(true)

    expect(screen.queryByText(/This folder is not a Loreloom workspace/i)).toBeNull()
    expect(screen.getByRole("tab", { name: /Blueprint/i })).not.toBeNull()
    expect(screen.getByRole("tab", { name: /Split/i })).not.toBeNull()
    expect(screen.getByRole("button", { name: "Toggle Article History" })).not.toBeNull()
  })
})
