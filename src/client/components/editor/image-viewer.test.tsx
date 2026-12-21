import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ImageViewer } from "@/components/editor/image-viewer"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkspacePane } from "@/components/workspace/workspace-pane"
import { WorkspaceTree } from "@/components/workspace/workspace-tree"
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

const noop = () => {}
const noopAsync = async () => {}

describe("Image viewer", () => {
  afterEach(() => {
    cleanup()
  })

  it("supports zoom buttons, slider, drag panning, and resetting to 100%", () => {
    render(
      <TooltipProvider>
        <ImageViewer src="/api/workspace/asset?src=assets%2Fhero.png" alt="hero.png" filePath="assets/hero.png" />
      </TooltipProvider>
    )

    const img = screen.getByAltText("hero.png") as HTMLImageElement
    const viewport = screen.getByTestId("image-viewport")
    const slider = screen.getByLabelText("Image zoom") as HTMLInputElement
    const resetButton = screen.getByRole("button", { name: "100%" }) as HTMLButtonElement

    expect(viewport.className).toContain("loreloom-image-checkerboard")
    expect(img.getAttribute("draggable")).toBe("false")
    expect(slider.value).toBe("100")
    expect(resetButton.disabled).toBe(true)

    fireEvent.click(screen.getByLabelText("Zoom in image"))
    expect(slider.value).toBe("110")
    expect(img.style.transform).toContain("scale(1.1)")
    expect(resetButton.disabled).toBe(false)

    fireEvent.click(screen.getByLabelText("Zoom out image"))
    fireEvent.click(screen.getByLabelText("Zoom out image"))
    expect(slider.value).toBe("90")

    fireEvent.change(slider, { target: { value: "250" } })
    expect(slider.value).toBe("250")
    expect(img.style.transform).toContain("scale(2.5)")

    // Happy-dom lacks pointer capture methods on elements.
    viewport.setPointerCapture = () => {}
    viewport.releasePointerCapture = () => {}
    viewport.hasPointerCapture = () => true

    fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 145, clientY: 130 })
    fireEvent.pointerUp(viewport, { pointerId: 1 })
    expect(img.style.transform).toBe("translate(45px, 30px) scale(2.5)")

    fireEvent.click(resetButton)
    expect(slider.value).toBe("100")
    expect(img.style.transform).toBe("translate(0px, 0px) scale(1)")
  })

  it("shows a fallback message when an image fails to load", () => {
    render(
      <TooltipProvider>
        <ImageViewer
          src="/api/workspace/asset?src=assets%2Fmissing.png"
          alt="missing.png"
          filePath="assets/missing.png"
        />
      </TooltipProvider>
    )

    fireEvent.error(screen.getByAltText("missing.png"))
    expect(screen.getByText("Unable to load image")).not.toBeNull()
    expect(screen.getByText("assets/missing.png")).not.toBeNull()
  })

  it("renders ImageViewer inside WorkspacePane and omits Duplicate on image rows in WorkspaceTree", () => {
    const Wrapper = createClientTestWrapper({ autoStartSse: false })
    const workspaceValue = makeTestWorkspaceContext({
      activeFilePath: "assets/hero.png",
      activeFile: null,
      openTabs: ["post.md", "assets/hero.png"],
      tree: [
        { path: "post.md", name: "post.md", kind: "file", parentPath: null },
        {
          path: "assets",
          name: "assets",
          kind: "folder",
          parentPath: null,
          children: [{ path: "assets/hero.png", name: "hero.png", kind: "file", parentPath: "assets" }],
        },
      ],
    })

    render(
      <Wrapper>
        <StudioSettingsProvider value={makeTestStudioSettingsContext()}>
          <WorkspaceProvider value={workspaceValue}>
            <ArticleSessionProvider
              blueprintValue={makeTestBlueprintContext()}
              proposalsValue={makeTestProposalsContext()}
              historyValue={makeTestHistoryContext()}
              runtimeValue={makeTestAgentRuntimeContext()}
              streamingChatValue={makeTestStreamingChatContext()}
            >
              <TooltipProvider>
                <WorkspaceTree
                  nodes={workspaceValue.tree}
                  activeFilePath="assets/hero.png"
                  collapseTrigger={0}
                  pendingCreate={null}
                  onCancelCreate={noop}
                  onRequestCreateInFolder={noop}
                  onSelectFile={noopAsync}
                  onCreateFile={noopAsync}
                  onCreateFolder={noopAsync}
                  onRenameEntry={noopAsync}
                  onMoveEntry={noopAsync}
                  onDeleteEntry={noopAsync}
                  onDuplicateFile={noopAsync}
                />
                <WorkspacePane
                  activeTab="draft"
                  onTabChange={noop}
                  onSelectTab={noop}
                  onCloseTab={noop}
                  onCloseOtherTabs={noop}
                  onCloseAllTabs={noop}
                />
              </TooltipProvider>
            </ArticleSessionProvider>
          </WorkspaceProvider>
        </StudioSettingsProvider>
      </Wrapper>
    )

    expect(screen.getByTestId("image-viewport")).not.toBeNull()
    expect(screen.getByText("Image")).not.toBeNull()
    expect(screen.queryByRole("tab", { name: "Blueprint" })).toBeNull()
    expect(screen.queryByLabelText("Export article")).toBeNull()
    expect(screen.queryByLabelText("Duplicate hero.png")).toBeNull()
    expect(screen.getByLabelText("Duplicate post.md")).not.toBeNull()
  })
})
