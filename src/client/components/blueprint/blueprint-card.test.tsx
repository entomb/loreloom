import { cleanup, fireEvent, render } from "@testing-library/react"
import type { ReactElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ItemInstance } from "@headless-tree/core"
import type { BlueprintNode, SectionGutterItem } from "@shared/domain-types"
import { BlueprintCard } from "@/components/blueprint/blueprint-card"
import type { BlueprintCardProps } from "@/components/blueprint/blueprint-card"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { BlueprintTreeNodeRecord } from "@/hooks/use-blueprint-controller"

const NODE: BlueprintNode = {
  id: "sec_1",
  parentId: null,
  order: 0,
  title: "Opening",
  prompt: "Introduce the problem",
  status: "synced",
  anchor: { headingText: "Opening", headingLevel: 2, headingPath: ["Opening"], contentHash: "h_open" },
}

const GUTTER_ITEM: SectionGutterItem = {
  nodeId: "sec_1",
  parentId: null,
  order: 0,
  depth: 0,
  title: "Opening",
  status: "synced",
  headingLevel: 2,
  headingPath: ["Opening"],
  startLine: 3,
  endLine: 5,
  sectionIndex: 0,
}

const noop = () => {}
const noopAsync = async () => {}

/** Minimal headless-tree item: the card only reads props and toggles expansion through it. */
function makeItem() {
  return {
    getProps: () => ({ role: "treeitem" }),
    isExpanded: () => true,
    expand: vi.fn<() => void>(),
    collapse: vi.fn<() => void>(),
  } as unknown as ItemInstance<BlueprintTreeNodeRecord>
}

function makeCardProps(overrides: Partial<BlueprintCardProps> = {}): BlueprintCardProps {
  return {
    item: makeItem(),
    node: NODE,
    parentNode: null,
    level: 0,
    headingLevel: 2,
    hasChildren: false,
    isExpanded: true,
    isFiltered: false,
    isPromptCollapsed: false,
    isProsePreviewOpen: false,
    gutterItem: GUTTER_ITEM,
    sectionBody: "Body text.",
    pendingProposal: null,
    isActiveChatTarget: false,
    isFocused: false,
    isTransientJump: false,
    isBeingDragged: false,
    isDropBefore: false,
    isDropAfter: false,
    isDropInside: false,
    canAddChild: true,
    canOutdent: false,
    canIndent: false,
    canRunAgentActions: true,
    agentDisabledReason: "",
    hasGenerateSectionAction: true,
    hasGenerateBranchAction: false,
    hasTargetInChatAction: true,
    onFocusNode: vi.fn<(nodeId: string) => void>(),
    onRegisterCardRef: noop,
    onRegisterTitleInputRef: noop,
    onTitleChange: noop,
    onPromptChange: noop,
    onBlurText: noop,
    onAddChildSection: noop,
    onDeleteNode: noop,
    onKeepUnlinkedForRegen: noop,
    onIndentNode: noop,
    onOutdentNode: noop,
    onTogglePromptCollapsed: noop,
    onToggleCollapseSection: noop,
    onToggleProsePreview: noop,
    onJumpToDraftSection: vi.fn<(item: SectionGutterItem) => void>(),
    onTargetNodeInChat: vi.fn<(node: BlueprintNode) => void>(),
    onToggleChatTargetNode: vi.fn<(node: BlueprintNode) => void>(),
    onResetChatTarget: vi.fn<() => void>(),
    onGenerateSection: noopAsync,
    onGenerateBranch: noopAsync,
    onDragStart: noop,
    onDragEnd: noop,
    onDragOver: noop,
    onDragLeave: noop,
    onDrop: noop,
    ...overrides,
  }
}

function wrapCard(props: BlueprintCardProps): ReactElement {
  return (
    <TooltipProvider>
      <BlueprintCard {...props} />
    </TooltipProvider>
  )
}

describe("BlueprintCard Draft navigation and focus reporting", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("drops the header go-to-line button and shows Open in Draft only on request", () => {
    const props = makeCardProps()
    const { queryByRole, getByRole, rerender } = render(wrapCard(props))

    expect(queryByRole("button", { name: "Jump to Draft section Opening" })).toBeNull()
    expect(queryByRole("button", { name: /Open in Draft/ })).toBeNull()

    rerender(wrapCard({ ...props, showOpenInDraftAction: true }))
    fireEvent.click(getByRole("button", { name: /Open in Draft/ }))
    expect(props.onJumpToDraftSection).toHaveBeenCalledExactlyOnceWith(GUTTER_ITEM)

    // Unlinked cards have nothing to open in the Draft.
    rerender(wrapCard({ ...props, showOpenInDraftAction: true, gutterItem: null }))
    expect(queryByRole("button", { name: /Open in Draft/ })).toBeNull()
  })

  it("reports focus on card click without toggling the chat target", () => {
    const props = makeCardProps()
    const { getByRole } = render(wrapCard(props))

    fireEvent.click(getByRole("treeitem"))

    expect(props.onFocusNode).toHaveBeenCalledExactlyOnceWith("sec_1")
    expect(props.onToggleChatTargetNode).not.toHaveBeenCalled()
    expect(props.onTargetNodeInChat).not.toHaveBeenCalled()
  })

  it("reports focus when the title input or notes textarea receives focus", () => {
    const props = makeCardProps()
    const { getByRole } = render(wrapCard(props))
    const titleInput = getByRole("textbox", { name: "Section title for Opening" })
    const notesTextarea = getByRole("textbox", { name: "Writing prompt for Opening" })

    fireEvent.focus(titleInput)
    expect(props.onFocusNode).toHaveBeenCalledExactlyOnceWith("sec_1")

    notesTextarea.focus()
    expect(document.activeElement).toBe(notesTextarea)
    expect(props.onFocusNode).toHaveBeenCalledTimes(2)

    // Focusing the card's own controls never retargets the AI chat scope.
    expect(props.onToggleChatTargetNode).not.toHaveBeenCalled()
  })

  it("keeps chat targeting explicit on the target dot without a duplicate chat-target icon", () => {
    const props = makeCardProps()
    const { getByRole, queryByRole } = render(wrapCard(props))

    fireEvent.click(getByRole("button", { name: "Target Opening in chat" }))
    expect(props.onFocusNode).toHaveBeenCalledExactlyOnceWith("sec_1")
    expect(props.onToggleChatTargetNode).toHaveBeenCalledExactlyOnceWith(NODE)
    expect(queryByRole("button", { name: "Target Opening in Chat" })).toBeNull()
  })

  it("omits footer word and line counts while keeping prose preview and stacked collapsed group indicators", () => {
    const expandSpy = vi.fn<() => void>()
    const collapsedItem = {
      ...makeItem(),
      isExpanded: () => false,
      expand: expandSpy,
    } as unknown as ItemInstance<BlueprintTreeNodeRecord>
    const props = makeCardProps({
      item: collapsedItem,
      hasChildren: true,
      collapsedDescendantCount: 3,
      isExpanded: false,
      sectionBody: "Some drafted prose.",
    })
    const { getByRole, getByTestId, queryByText } = render(wrapCard(props))

    expect(queryByText(/words/i)).toBeNull()
    expect(queryByText(/Lines 3/i)).toBeNull()
    expect(queryByText("synced")).toBeNull()
    expect(getByRole("button", { name: "Preview" })).not.toBeNull()

    const stack = getByTestId("collapsed-card-stack")
    expect(stack.getAttribute("data-layers")).toBe("3")

    fireEvent.click(getByRole("button", { name: "Expand 3 nested sections under Opening" }))
    expect(expandSpy).toHaveBeenCalledExactlyOnceWith()
  })

  it("shows non-synced status pills and replaces status with Diff when a proposal is pending", () => {
    const emptyNode: BlueprintNode = { ...NODE, status: "empty", anchor: null }
    const onReviewProposal = vi.fn<(proposalId: string) => void>()
    const { getByText, queryByText, rerender } = render(
      wrapCard(makeCardProps({ node: emptyNode, gutterItem: null, sectionBody: "" }))
    )

    expect(getByText("empty")).not.toBeNull()

    rerender(
      wrapCard(
        makeCardProps({
          node: emptyNode,
          gutterItem: null,
          sectionBody: "",
          pendingProposal: {
            id: "prop_diff_1",
            articleId: "art_1",
            filePath: "posts/guide.md",
            kind: "section",
            nodeId: emptyNode.id,
            originalText: "",
            proposedText: "## Opening\n\nNew text",
            rationale: "Draft opening",
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          onReviewProposal,
        })
      )
    )

    expect(getByText("Diff")).not.toBeNull()
    expect(queryByText("empty")).toBeNull()
  })

  it("clears the chat target from the dot when the section is already targeted", () => {
    const props = makeCardProps({ isActiveChatTarget: true })
    const { getByRole } = render(wrapCard(props))

    fireEvent.click(getByRole("button", { name: "Clear Opening as chat target" }))

    expect(props.onFocusNode).toHaveBeenCalledExactlyOnceWith("sec_1")
    expect(props.onResetChatTarget).toHaveBeenCalledExactlyOnceWith()
    expect(props.onToggleChatTargetNode).not.toHaveBeenCalled()
  })

  it("shows a thin primary border on the focused card and a thicker primary ring when chat-targeted", () => {
    const { getByRole, rerender } = render(wrapCard(makeCardProps({ isFocused: true })))
    const focusedCard = getByRole("treeitem")
    expect(focusedCard.getAttribute("data-focused")).toBe("true")
    expect([...focusedCard.classList]).toContain("border-accent-warm/75")
    expect([...focusedCard.classList]).not.toContain("ring-2")

    rerender(wrapCard(makeCardProps({ isFocused: true, isActiveChatTarget: true })))
    const targetedCard = getByRole("treeitem")
    expect(targetedCard.getAttribute("data-active-chat-target")).toBe("true")
    const targetedClasses = [...targetedCard.classList]
    expect(targetedClasses).not.toContain("border-accent-warm/75")
    expect(targetedClasses).toContain("border-accent-warm")
    expect(targetedClasses).toContain("ring-2")
  })

  it("renders a section type picker switching between depth-derived heading and untitled P text section", () => {
    const onHeadingLevelChange = vi.fn<(nodeId: string, level: 0 | 1 | 2 | 3 | 4 | 5 | 6) => void>()
    const { getByRole, getByText, rerender } = render(
      wrapCard(makeCardProps({ headingLevel: 2, onHeadingLevelChange }))
    )

    const pickerTrigger = getByRole("button", { name: "Section type for Opening" })
    expect(pickerTrigger.textContent).toBe("H2")
    fireEvent.click(pickerTrigger)
    fireEvent.click(getByText("Text only"))
    expect(onHeadingLevelChange).toHaveBeenCalledExactlyOnceWith("sec_1", 0)

    rerender(wrapCard(makeCardProps({ headingLevel: 0, onHeadingLevelChange })))
    const pTrigger = getByRole("button", { name: "Section type for Opening" })
    expect(pTrigger.textContent).toBe("P")
    fireEvent.click(pTrigger)
    fireEvent.click(getByText("Heading"))
    expect(onHeadingLevelChange).toHaveBeenLastCalledWith("sec_1", 2)
  })
})
