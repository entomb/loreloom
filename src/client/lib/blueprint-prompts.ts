import type { BlueprintNode } from "@shared/domain-types"
import { formatSectionMarker } from "@shared/domain-types"

/** Blueprint node paired with its resolved Markdown heading level (`0` = untitled `P` section, `2`–`6` = `H2`–`H6`). */
export interface BlueprintGenerationNode {
  node: BlueprintNode
  headingLevel: number
}

function formatPromptSectionLine(node: BlueprintNode, headingLevel: number): string {
  if (headingLevel === 0) {
    return `${formatSectionMarker(node.title)} (untitled P text section — no visible Markdown heading)`
  }
  const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
  return `${hashes} ${node.title}`
}

/** Builds a targeted prompt to draft or revise one Blueprint section via `propose_section_edit`. */
export function buildGenerateSectionPrompt(node: BlueprintNode, headingLevel: number): string {
  const promptDetails = node.prompt.trim() ? `\nNode prompt:\n${node.prompt.trim()}` : ""
  if (headingLevel === 0) {
    const marker = formatSectionMarker(node.title)
    return [
      `Draft or revise ONLY the untitled Blueprint text section "${node.title}" (nodeId: ${node.id}, marker: \`${marker}\`, no visible heading).`,
      "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read any attached context files so your prose matches the article's thesis, voice, and sibling structure without repeating parent or sibling sections.",
      `Then call \`propose_section_edit\` for nodeId "${node.id}" with the complete section Markdown starting with \`${marker}\` followed by body prose (no \`#\` heading line) and a concise rationale.`,
      promptDetails,
    ]
      .filter(Boolean)
      .join("\n")
  }
  const hashes = "#".repeat(Math.max(2, Math.min(6, headingLevel)))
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
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${formatPromptSectionLine(node, headingLevel)}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    `Expand the Blueprint branch rooted at "${rootNode.title}" (nodeId: ${rootNode.id}) and its child subsections in order:`,
    orderedList,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first. Keep each parent and child section distinct without repeating points across siblings.",
    "Call `propose_section_edit` once for each node listed above in order, using its exact heading level (or `<!-- section: Title -->` marker for untitled P sections) and nodeId.",
  ].join("\n\n")
}

/** Builds a prompt to generate prose for all remaining empty, stale, or unlinked Blueprint sections. */
export function buildGenerateAllPrompt(targetNodes: readonly BlueprintGenerationNode[]): string {
  const orderedList = targetNodes
    .map(({ node, headingLevel }, idx) => {
      const promptHint = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      return `${idx + 1}. \`${formatPromptSectionLine(node, headingLevel)}\` (nodeId: ${node.id}, status: ${node.status})${promptHint}`
    })
    .join("\n")

  return [
    "Generate prose for all remaining empty, stale, or unlinked Blueprint sections in order:",
    orderedList,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly, and read attached context files first so all sections cohere around the article thesis and voice without duplicating sibling content.",
    "Call `propose_section_edit` for each listed nodeId in order with its exact heading level (or `<!-- section: Title -->` marker for untitled P sections) and a concise rationale.",
  ].join("\n\n")
}

/** Builds a prompt asking the assistant to review and smooth transitions between consecutive sections. */
export function buildSmoothTransitionsPrompt(orderedNodes: readonly BlueprintGenerationNode[]): string {
  const outlineSummary = orderedNodes
    .map(
      ({ node, headingLevel }, idx) =>
        `${idx + 1}. \`${formatPromptSectionLine(node, headingLevel)}\` (nodeId: ${node.id})`
    )
    .join("\n")

  return [
    "Review the transitions between consecutive sections in this article (especially after Blueprint reordering):",
    outlineSummary,
    "Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly. Preserve the writer's voice and core arguments; only where a transition between adjacent sections is abrupt or references an outdated order, propose light bridging edits via `propose_section_edit`.",
  ].join("\n\n")
}
