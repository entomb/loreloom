import type { BlueprintNode } from "@shared/domain-types"

/** Blueprint node paired with its resolved Markdown heading level (H2–H6) for AI generation prompts. */
export interface BlueprintGenerationNode {
  node: BlueprintNode
  headingLevel: number
}

/** Builds a targeted prompt to draft or revise one Blueprint section via `propose_section_edit`. */
export function buildGenerateSectionPrompt(node: BlueprintNode, headingLevel: number): string {
  const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
  const promptDetails = node.prompt.trim() ? `\nNode prompt:\n${node.prompt.trim()}` : ""
  return [
    `Draft or revise ONLY the Blueprint section "${node.title}" (nodeId: ${node.id}, heading: \`${hashes} ${node.title}\`).`,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read any attached context files so your prose matches the article's thesis, voice, and sibling structure without repeating parent or sibling sections.",
    `Then call \`propose_section_edit\` for nodeId "${node.id}" with the complete section Markdown starting with \`${hashes} ${node.title}\` and a concise rationale.`,
    promptDetails,
  ]
    .filter(Boolean)
    .join("\n")
}

/** Builds a prompt to expand a Blueprint branch and its child subsections in order. */
export function buildGenerateBranchPrompt(
  rootNode: BlueprintNode,
  branchNodes: readonly BlueprintGenerationNode[]
): string {
  const orderedList = branchNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    `Expand the Blueprint branch rooted at "${rootNode.title}" (nodeId: ${rootNode.id}) and its child subsections in order:`,
    orderedList,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first. Keep each parent and child section distinct without repeating points across siblings.",
    "Call `propose_section_edit` once for each node listed above in order, using its exact heading level and nodeId.",
  ].join("\n\n")
}

/** Builds a prompt to generate prose for all remaining empty, stale, or unlinked Blueprint sections. */
export function buildGenerateAllPrompt(targetNodes: readonly BlueprintGenerationNode[]): string {
  const orderedList = targetNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    "Generate prose for all remaining empty, stale, or unlinked Blueprint sections in order:",
    orderedList,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first so all sections cohere around the article thesis and voice without duplicating sibling content.",
    "Call `propose_section_edit` for each listed nodeId in order with its exact heading level and a concise rationale.",
  ].join("\n\n")
}

/** Builds a prompt asking the assistant to review and smooth transitions between consecutive sections. */
export function buildSmoothTransitionsPrompt(orderedNodes: readonly BlueprintGenerationNode[]): string {
  const outlineSummary = orderedNodes
    .map(({ node, headingLevel }, idx) => {
      const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
      return `${idx + 1}. \`${hashes} ${node.title}\` (nodeId: ${node.id})`
    })
    .join("\n")

  return [
    "Review the transitions between consecutive sections in this article (especially after Blueprint reordering):",
    outlineSummary,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly. Preserve the writer's voice and core arguments; only where a transition between adjacent sections is abrupt or references an outdated order, propose light bridging edits via `propose_section_edit`.",
  ].join("\n\n")
}
