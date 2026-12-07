import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import { IdeShell } from "@/components/shell/ide-shell"
import { WorkspacePickerModal } from "@/components/workspace/workspace-picker-modal"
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
    expect(initializeWorkspace).toHaveBeenCalledExactlyOnceWith()
  })

  it("keeps the title bar, activity rail, and bottom status bar free of redundant controls in initialized workspaces", () => {
    renderShell(true)

    const header = document.querySelector("header")
    expect(header).not.toBeNull()
    // Title bar retains only the two sidebar toggles on the right (no Zen, Theme, or Settings duplicates).
    expect(header?.querySelector('button[aria-label="Toggle Left sidebar"]')).not.toBeNull()
    expect(header?.querySelector('button[aria-label="Toggle Chat panel"]')).not.toBeNull()
    expect(header?.querySelector('button[aria-label="Enter Zen Focus Mode"]')).toBeNull()
    expect(header?.querySelector('button[aria-label="Switch color theme"]')).toBeNull()
    expect(header?.querySelector('button[aria-label="Open Studio Settings"]')).toBeNull()

    // Activity Rail omits file-scoped History on top while keeping Zen, Theme, Help, and Settings at the bottom.
    const rail = screen.getByRole("navigation", { name: "Workspace Activity Rail" })
    expect(rail.querySelector('button[aria-label="Article History"]')).toBeNull()
    expect(rail.querySelector('button[aria-label="Explorer"]')).not.toBeNull()
    expect(rail.querySelector('button[aria-label="Search Workspace"]')).not.toBeNull()
    expect(rail.querySelector('button[aria-label="Zen Focus Mode"]')).not.toBeNull()
    expect(rail.querySelector('button[aria-label="Switch color theme"]')).not.toBeNull()
    expect(rail.querySelector('button[aria-label="Help"]')).not.toBeNull()
    expect(rail.querySelector('button[aria-label="Settings"]')).not.toBeNull()

    // Bottom status bar omits duplicate About logo and file-scoped History button.
    const footer = document.querySelector("footer")
    expect(footer?.querySelector('button[aria-label="About Loreloom"]')).toBeNull()
  })

  it("shows a dismissible large-folder warning banner and guards beforeunload when dirty", () => {
    const session = new ArticleDocumentSession({
      writeFile: async (path, content) => ({ path, content, mtimeMs: 1, hash: "h2" }),
    })
    session.open(
      { workspacePath: "/tmp/huge-folder", filePath: "notes.md" },
      // Heading-only document verifies TipTap does not inject a trailing paragraph and mark a fresh file dirty on mount.
      { path: "notes.md", content: "# Notes\n", mtimeMs: 1, hash: "h1" }
    )

    const Wrapper = createClientTestWrapper({ autoStartSse: false })
    render(
      <Wrapper>
        <StudioSettingsProvider value={makeTestStudioSettingsContext()}>
          <WorkspaceProvider
            value={makeTestWorkspaceContext({
              workspace: {
                path: "/tmp/huge-folder",
                name: "huge-folder",
                openedAt: "2026-01-01T00:00:00.000Z",
                initialized: false,
                watcherPaused: true,
                treeTruncated: true,
              },
              activeFilePath: "notes.md",
              activeFile: { path: "notes.md", content: "# Notes\n", mtimeMs: 1, hash: "h1" },
              documentSession: session,
            })}
          >
            <ArticleSessionProvider
              blueprintValue={makeTestBlueprintContext()}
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

    expect(screen.getByText(/Large folder — live folder watching is paused/i)).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss large folder warning" }))
    expect(screen.queryByText(/Large folder — live folder watching is paused/i)).toBeNull()

    // Clean buffer should not block unload; dirty buffer must call preventDefault().
    expect(session.getSnapshot().isDirty).toBe(false)
    const cleanEvent = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    session.applyLocalEdit("# Notes\n\nUnsaved line.\n")
    expect(session.getSnapshot().isDirty).toBeTruthy()
    const dirtyEvent = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBeTruthy()
  })

  it("shows native Open File and Open Folder actions in Electron Local mode inside WorkspacePickerModal", async () => {
    const pickFile = vi.fn<() => Promise<null>>(async () => null)
    const pickFolder = vi.fn<() => Promise<null>>(async () => null)
    const Wrapper = createClientTestWrapper({ autoStartSse: false })
    const desktopBackend = makeTestStudioSettingsContext().desktopBackend

    render(
      <Wrapper>
        <WorkspacePickerModal
          open
          onOpenChange={() => {}}
          currentWorkspace={null}
          recents={[]}
          onOpenWorkspace={async () => {}}
          desktopBackend={{
            ...desktopBackend,
            isElectron: true,
            backendState: {
              target: { kind: "local" },
              url: "http://127.0.0.1:41001",
              port: 41001,
              platform: "linux",
              wslSupported: false,
              switching: false,
              status: "running",
              crashError: null,
            },
            pickFile,
            pickFolder,
          }}
        />
      </Wrapper>
    )

    fireEvent.click(screen.getByRole("button", { name: "Open File…" }))
    expect(pickFile).toHaveBeenCalledExactlyOnceWith()
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "Open Folder…" }).hasAttribute("disabled")).toBe(false)
    })
    fireEvent.click(screen.getByRole("button", { name: "Open Folder…" }))
    expect(pickFolder).toHaveBeenCalledExactlyOnceWith()
  })

  it("hides the initialization banner and restores Blueprint/History controls when initialized", () => {
    renderShell(true)

    expect(screen.queryByText(/This folder is not a Loreloom workspace/i)).toBeNull()
    expect(screen.getByRole("tab", { name: /Blueprint/i })).not.toBeNull()
    expect(screen.getByRole("tab", { name: /Split/i })).not.toBeNull()
    expect(screen.getByRole("button", { name: "Toggle Article History" })).not.toBeNull()
  })
})
