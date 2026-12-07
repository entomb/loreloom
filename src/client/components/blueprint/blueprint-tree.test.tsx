import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ArticleSidecarResponse, DeleteSectionResponse } from "@shared/api-contracts"
import type { BlueprintNode, ParsedMarkdownSection, SectionGutterItem } from "@shared/domain-types"
import { BlueprintTree } from "@/components/blueprint/blueprint-tree"
import { TooltipProvider } from "@/components/ui/tooltip"

function makeArticleFixture(): ArticleSidecarResponse {
  const nodes: BlueprintNode[] = [
    {
      id: "sec_unlinked",
      parentId: null,
      order: 0,
      title: "Unlinked Idea",
      prompt: "Not in draft yet",
      status: "unlinked",
      anchor: null,
    },
    {
      id: "sec_empty_stub",
      parentId: null,
      order: 1,
      title: "Empty Stub",
      prompt: "",
      status: "empty",
      anchor: { headingText: "Empty Stub", headingLevel: 2, headingPath: ["Empty Stub"], contentHash: "empty" },
    },
    {
      id: "sec_with_prose",
      parentId: null,
      order: 2,
      title: "Written Section",
      prompt: "Cover architecture",
      status: "synced",
      anchor: {
        headingText: "Written Section",
        headingLevel: 2,
        headingPath: ["Written Section"],
        contentHash: "hash_prose",
      },
    },
    {
      id: "sec_parent_empty",
      parentId: null,
      order: 3,
      title: "Empty Parent",
      prompt: "",
      status: "empty",
      anchor: { headingText: "Empty Parent", headingLevel: 2, headingPath: ["Empty Parent"], contentHash: "empty" },
    },
    {
      id: "sec_child_prose",
      parentId: "sec_parent_empty",
      order: 0,
      title: "Written Child",
      prompt: "",
      status: "synced",
      anchor: {
        headingText: "Written Child",
        headingLevel: 3,
        headingPath: ["Empty Parent", "Written Child"],
        contentHash: "hash_child",
      },
    },
  ]

  const sections: ParsedMarkdownSection[] = [
    {
      order: 0,
      parentIndex: null,
      headingText: "Empty Stub",
      headingLevel: 2,
      headingPath: ["Empty Stub"],
      body: "   ",
      rawSection: "## Empty Stub",
      contentHash: "empty",
      startLine: 3,
      endLine: 3,
    },
    {
      order: 1,
      parentIndex: null,
      headingText: "Written Section",
      headingLevel: 2,
      headingPath: ["Written Section"],
      body: "Substantive draft prose that must require confirmation before deletion.",
      rawSection: "## Written Section\n\nSubstantive draft prose that must require confirmation before deletion.",
      contentHash: "hash_prose",
      startLine: 5,
      endLine: 7,
    },
    {
      order: 2,
      parentIndex: null,
      headingText: "Empty Parent",
      headingLevel: 2,
      headingPath: ["Empty Parent"],
      body: "",
      rawSection: "## Empty Parent",
      contentHash: "empty",
      startLine: 9,
      endLine: 9,
    },
    {
      order: 3,
      parentIndex: 2,
      headingText: "Written Child",
      headingLevel: 3,
      headingPath: ["Empty Parent", "Written Child"],
      body: "Nested child prose.",
      rawSection: "### Written Child\n\nNested child prose.",
      contentHash: "hash_child",
      startLine: 11,
      endLine: 13,
    },
  ]

  const sectionGutter: SectionGutterItem[] = [
    {
      nodeId: "sec_unlinked",
      parentId: null,
      order: 0,
      depth: 0,
      title: "Unlinked Idea",
      status: "unlinked",
      headingLevel: 2,
      headingPath: ["Unlinked Idea"],
      startLine: null,
      endLine: null,
      sectionIndex: null,
    },
    {
      nodeId: "sec_empty_stub",
      parentId: null,
      order: 1,
      depth: 0,
      title: "Empty Stub",
      status: "empty",
      headingLevel: 2,
      headingPath: ["Empty Stub"],
      startLine: 3,
      endLine: 3,
      sectionIndex: 0,
    },
    {
      nodeId: "sec_with_prose",
      parentId: null,
      order: 2,
      depth: 0,
      title: "Written Section",
      status: "synced",
      headingLevel: 2,
      headingPath: ["Written Section"],
      startLine: 5,
      endLine: 7,
      sectionIndex: 1,
    },
    {
      nodeId: "sec_parent_empty",
      parentId: null,
      order: 3,
      depth: 0,
      title: "Empty Parent",
      status: "empty",
      headingLevel: 2,
      headingPath: ["Empty Parent"],
      startLine: 9,
      endLine: 9,
      sectionIndex: 2,
    },
    {
      nodeId: "sec_child_prose",
      parentId: "sec_parent_empty",
      order: 0,
      depth: 1,
      title: "Written Child",
      status: "synced",
      headingLevel: 3,
      headingPath: ["Empty Parent", "Written Child"],
      startLine: 11,
      endLine: 13,
      sectionIndex: 3,
    },
  ]

  return {
    sidecar: {
      version: 1,
      articleId: "art_del",
      filePath: "posts/guide.md",
      thesis: "",
      contextPaths: [],
      opencodeSessionId: null,
      nodes,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    revision: "rev_1",
    persisted: true,
    resolvedContextFiles: [],
    contextResolutions: [],
    articleTitle: "Guide",
    sections,
    sectionGutter,
    orderMatchesDraft: true,
  }
}

describe("BlueprintTree smart section deletion", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("deletes unlinked nodes and linked empty stubs immediately without showing a confirmation dialog", async () => {
    const article = makeArticleFixture()
    const onDeleteSection = vi.fn<(nodeId: string, expectedRevision?: string) => Promise<DeleteSectionResponse | null>>(
      async nodeId => ({
        file: { path: "posts/guide.md", content: "# Guide\n", mtimeMs: 2, hash: "h2" },
        article: {
          ...article,
          revision: `rev_after_${nodeId}`,
          sidecar: {
            ...article.sidecar,
            nodes: article.sidecar.nodes.filter(node => node.id !== nodeId),
          },
        },
        changed: nodeId !== "sec_unlinked",
      })
    )

    const { getByRole, queryByRole } = render(
      <TooltipProvider>
        <BlueprintTree
          article={article}
          workspacePath="/ws-a"
          activeFileHash="h1"
          isSaving={false}
          isReordering={false}
          error={null}
          onClearError={() => {}}
          onUpdateBlueprint={async () => article}
          onReorderDraft={async () => null}
          onDeleteSection={onDeleteSection}
          onReconcileArticle={async () => article}
          onJumpToDraftSection={() => {}}
        />
      </TooltipProvider>
    )

    // Unlinked card deletes immediately with no confirmation dialog.
    fireEvent.click(getByRole("button", { name: "Delete section Unlinked Idea" }))
    expect(queryByRole("dialog")).toBeNull()
    await waitFor(() => {
      expect(onDeleteSection).toHaveBeenCalledWith("sec_unlinked", "rev_1")
    })

    // Linked empty stub also deletes immediately with no confirmation dialog.
    fireEvent.click(getByRole("button", { name: "Delete section Empty Stub" }))
    expect(queryByRole("dialog")).toBeNull()
    await waitFor(() => {
      expect(onDeleteSection).toHaveBeenCalledWith("sec_empty_stub", "rev_after_sec_unlinked")
    })
  })

  it("requires confirmation before deleting linked sections (or ancestors) with non-empty Draft prose", async () => {
    const article = makeArticleFixture()
    const onDeleteSection = vi.fn<(nodeId: string, expectedRevision?: string) => Promise<DeleteSectionResponse | null>>(
      async nodeId => ({
        file: { path: "posts/guide.md", content: "# Guide\n", mtimeMs: 2, hash: "h2" },
        article: {
          ...article,
          revision: `rev_after_${nodeId}`,
          sidecar: {
            ...article.sidecar,
            nodes: article.sidecar.nodes.filter(node => node.id !== nodeId && node.parentId !== nodeId),
          },
        },
        changed: true,
      })
    )

    const { getByRole, queryByRole } = render(
      <TooltipProvider>
        <BlueprintTree
          article={article}
          workspacePath="/ws-a"
          activeFileHash="h1"
          isSaving={false}
          isReordering={false}
          error={null}
          onClearError={() => {}}
          onUpdateBlueprint={async () => article}
          onReorderDraft={async () => null}
          onDeleteSection={onDeleteSection}
          onReconcileArticle={async () => article}
          onJumpToDraftSection={() => {}}
        />
      </TooltipProvider>
    )

    // Linked section with prose opens confirmation dialog; Cancel aborts cleanly.
    fireEvent.click(getByRole("button", { name: "Delete section Written Section" }))
    const dialog = getByRole("dialog", { name: "Delete section?" })
    expect(dialog.textContent).toContain("Written Section")
    expect(dialog.textContent).toContain("Draft prose")
    expect(dialog.textContent).toContain("History")
    expect(onDeleteSection).not.toHaveBeenCalled()

    fireEvent.click(getByRole("button", { name: "Cancel" }))
    await waitFor(() => {
      expect(queryByRole("dialog")).toBeNull()
    })
    expect(onDeleteSection).not.toHaveBeenCalled()

    // Parent with empty body but descendant prose also requires confirmation and executes on confirm.
    fireEvent.click(getByRole("button", { name: "Delete section Empty Parent" }))
    const parentDialog = getByRole("dialog", { name: "Delete section?" })
    expect(parentDialog.textContent).toContain("Empty Parent")
    expect(parentDialog.textContent).toContain("1 nested section")

    fireEvent.click(getByRole("button", { name: "Delete section" }))
    await waitFor(() => {
      expect(onDeleteSection).toHaveBeenCalledExactlyOnceWith("sec_parent_empty", "rev_1")
    })
  })
})
