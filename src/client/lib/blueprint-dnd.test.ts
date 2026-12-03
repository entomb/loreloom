import { describe, expect, it } from "vitest"
import type { BlueprintNode } from "@shared/domain-types"
import {
  applyBlueprintDropIntent,
  canDropAtBlueprintRoot,
  computeBlueprintDropIntent,
  countBlueprintDescendants,
  buildBlueprintChildrenMap,
} from "./blueprint-dnd"

function makeNode(id: string, parentId: string | null, order: number): BlueprintNode {
  return {
    id,
    parentId,
    order,
    title: id,
    prompt: "",
    status: "empty",
    anchor: null,
  }
}

describe("blueprint-dnd", () => {
  it("computes before, inside, and after intents from pointer Y ratios", () => {
    const nodes = [makeNode("a", null, 0), makeNode("b", null, 1), makeNode("c", null, 2)]

    const beforeIntent = computeBlueprintDropIntent({
      pointerY: 110,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "c",
      targetNodeId: "b",
      nodes,
    })
    expect(beforeIntent).toEqual({
      targetNodeId: "b",
      position: "before",
      targetParentId: null,
      insertionIndex: 1,
    })

    const insideIntent = computeBlueprintDropIntent({
      pointerY: 150,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "c",
      targetNodeId: "b",
      nodes,
    })
    expect(insideIntent).toEqual({
      targetNodeId: "b",
      position: "inside",
      targetParentId: "b",
    })

    const afterIntent = computeBlueprintDropIntent({
      pointerY: 190,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "a",
      targetNodeId: "b",
      nodes,
    })
    expect(afterIntent).toEqual({
      targetNodeId: "b",
      position: "after",
      targetParentId: null,
      insertionIndex: 2,
    })
  })

  it("rejects drops onto self or own descendants", () => {
    const nodes = [makeNode("a", null, 0), makeNode("b", "a", 0), makeNode("c", "b", 0)]

    expect(
      computeBlueprintDropIntent({
        pointerY: 150,
        rectTop: 100,
        rectHeight: 100,
        draggedNodeId: "a",
        targetNodeId: "a",
        nodes,
      })
    ).toBeNull()

    expect(
      computeBlueprintDropIntent({
        pointerY: 150,
        rectTop: 100,
        rectHeight: 100,
        draggedNodeId: "a",
        targetNodeId: "c",
        nodes,
      })
    ).toBeNull()
  })

  it("falls back to sibling placement when nesting would exceed H6 depth", () => {
    const nodes = [
      makeNode("d0", null, 0),
      makeNode("d1", "d0", 0),
      makeNode("d2", "d1", 0),
      makeNode("d3", "d2", 0),
      makeNode("d4", "d3", 0),
      makeNode("leaf", null, 1),
    ]

    // Node d4 is already at depth 4 (H6), so nesting inside d4 is invalid and falls back to after d4 under d3.
    const intent = computeBlueprintDropIntent({
      pointerY: 160,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "leaf",
      targetNodeId: "d4",
      nodes,
    })
    expect(intent).toEqual({
      targetNodeId: "d4",
      position: "after",
      targetParentId: "d3",
      insertionIndex: 1,
    })
  })

  it("applies sibling reorder and nesting drops and detects no-op moves", () => {
    const nodes = [makeNode("a", null, 0), makeNode("b", null, 1), makeNode("c", null, 2)]

    const moveCBeforeA = computeBlueprintDropIntent({
      pointerY: 105,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "c",
      targetNodeId: "a",
      nodes,
    })
    expect(moveCBeforeA).not.toBeNull()
    const reordered = applyBlueprintDropIntent(nodes, "c", moveCBeforeA!)
    expect({ changed: reordered.changed, ids: reordered.nodes.map(n => n.id) }).toEqual({
      changed: true,
      ids: ["c", "a", "b"],
    })

    const nestCInsideA = computeBlueprintDropIntent({
      pointerY: 150,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "c",
      targetNodeId: "a",
      nodes,
    })
    const nested = applyBlueprintDropIntent(nodes, "c", nestCInsideA!)
    expect({ changed: nested.changed, parentId: nested.nodes.find(n => n.id === "c")?.parentId }).toEqual({
      changed: true,
      parentId: "a",
    })

    // Dragging "a" directly before "b" leaves the tree unchanged.
    const noOpIntent = computeBlueprintDropIntent({
      pointerY: 105,
      rectTop: 100,
      rectHeight: 100,
      draggedNodeId: "a",
      targetNodeId: "b",
      nodes,
    })
    expect(noOpIntent).not.toBeNull()
    const noOp = applyBlueprintDropIntent(nodes, "a", noOpIntent!)
    expect(noOp.changed).toBe(false)
  })

  it("counts nested descendants and detects root unnest eligibility", () => {
    const nodes = [makeNode("a", null, 0), makeNode("b", "a", 0), makeNode("c", "b", 0), makeNode("d", null, 1)]
    const childrenMap = buildBlueprintChildrenMap(nodes)

    expect(countBlueprintDescendants("a", childrenMap)).toBe(2)
    expect(countBlueprintDescendants("d", childrenMap)).toBe(0)
    expect({
      nestedCanDrop: canDropAtBlueprintRoot(nodes, "b"),
      rootCanDrop: canDropAtBlueprintRoot(nodes, "a"),
    }).toEqual({
      nestedCanDrop: true,
      rootCanDrop: false,
    })
  })
})
