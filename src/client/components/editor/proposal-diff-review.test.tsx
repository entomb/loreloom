import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import type { EditProposal } from "@shared/domain-types"
import { ProposalDiffReview } from "@/components/editor/proposal-diff-review"

const noopAsync = async () => {}
const noop = () => {}

function makeProposal(overrides: Partial<EditProposal> = {}): EditProposal {
  return {
    id: `prop_${Math.random().toString(36).slice(2, 8)}`,
    articleId: "art_test",
    filePath: "posts/guide.md",
    kind: "selection",
    nodeId: null,
    originalText: "Original passage.",
    proposedText: "Revised passage.",
    rationale: "Test rationale",
    status: "pending",
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

function renderReview(proposals: EditProposal[], overrides: Record<string, unknown> = {}) {
  return render(
    <ProposalDiffReview
      proposals={proposals}
      article={null}
      selectedProposalId={null}
      expanded
      surface="bottom"
      defaultLayout="unified"
      processingProposalId={null}
      error={null}
      onExpandedChange={noop}
      onSelectProposal={noop}
      onAcceptProposal={noopAsync}
      onRejectProposal={noopAsync}
      onReviseProposal={noop}
      onClearError={noop}
      {...overrides}
    />
  )
}

describe("ProposalDiffReview accept-all batch action", () => {
  afterEach(() => {
    cleanup()
  })

  it("does not render Accept all when only 1 pending proposal exists", () => {
    renderReview([makeProposal({ id: "prop_one" })], { onAcceptAllProposals: noopAsync })
    expect(screen.queryByRole("button", { name: /accept all/i })).toBeNull()
  })

  it("renders Accept all (2) inside the multi-proposal strip, not the single-proposal action group", () => {
    const { container } = renderReview([makeProposal({ id: "prop_a" }), makeProposal({ id: "prop_b" })], {
      onAcceptAllProposals: noopAsync,
    })
    const acceptAll = screen.getByRole("button", { name: "Accept all (2)" })
    expect(acceptAll).toBeDefined()

    const strip = acceptAll.closest("div.flex.shrink-0.items-center.justify-between")
    expect(strip).not.toBeNull()
    // Single-proposal Accept buttons live in the sub-header with exact accessible name "Accept".
    const singleAccepts = screen.getAllByRole("button", { name: "Accept" })
    expect(singleAccepts.length).toBeGreaterThan(0)
    for (const single of singleAccepts) {
      expect(strip?.contains(single)).toBe(false)
    }
    expect(container.textContent).toContain("Accept all (2)")
  })

  it("opens a confirmation dialog and only invokes onAcceptAllProposals after confirming", async () => {
    let acceptAllCalls = 0
    const onAcceptAllProposals = async () => {
      acceptAllCalls += 1
    }
    renderReview([makeProposal({ id: "prop_a" }), makeProposal({ id: "prop_b" })], {
      onAcceptAllProposals,
    })

    fireEvent.click(screen.getByRole("button", { name: "Accept all (2)" }))
    await waitFor(() => {
      expect(screen.getByText("Accept all 2 pending edits?")).toBeDefined()
    })
    expect(acceptAllCalls).toBe(0)

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => {
      expect(screen.queryByText("Accept all 2 pending edits?")).toBeNull()
    })
    expect(acceptAllCalls).toBe(0)

    fireEvent.click(screen.getByRole("button", { name: "Accept all (2)" }))
    await waitFor(() => {
      expect(screen.getByText("Accept all 2 pending edits?")).toBeDefined()
    })
    const confirmButtons = screen.getAllByRole("button", { name: "Accept all 2" })
    expect(confirmButtons.length).toBeGreaterThan(0)
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!)
    await waitFor(() => {
      expect(acceptAllCalls).toBe(1)
    })
  })

  it("extracts the proposed heading when a section proposal references an unlinked node ID", async () => {
    renderReview(
      [
        makeProposal({
          id: "prop_sec_1",
          kind: "section",
          nodeId: "sec_26bcd3c1",
          originalText: "",
          proposedText: "### Adding a theme\n\nBody copy.",
        }),
        makeProposal({ id: "prop_sec_2" }),
      ],
      { onAcceptAllProposals: noopAsync }
    )

    fireEvent.click(screen.getByRole("button", { name: "Accept all (2)" }))
    await waitFor(() => {
      expect(screen.getByText("Accept all 2 pending edits?")).toBeDefined()
    })
    expect(screen.getByText("Adding a theme")).toBeDefined()
    expect(screen.queryByText(/sec_26bcd3c1/)).toBeNull()
  })
})
