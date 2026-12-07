import type { ArticleSidecarResponse } from "../../shared/api-contracts.js"
import { CHAT_USER_ACTION_KINDS } from "../../shared/domain-types.js"
import type { BlueprintNode, ChatTarget, ChatUserAction, ChatUserActionKind } from "../../shared/domain-types.js"

/** Maximum character budget injected per individual enabled skill body. */
export const MAX_SKILL_BODY_CHARS = 4_000
/** Maximum combined character budget injected across all enabled skill bodies in one turn. */
export const MAX_TOTAL_SKILLS_CHARS = 12_000
/** Maximum number of explicit per-turn skill IDs accepted from a chat request. */
export const MAX_TURN_SKILL_IDS = 20
/** Header marker encoding Loreloom's structured action pill ahead of `USER_MESSAGE_MARKER`. */
export const USER_ACTION_MARKER = "[LORELOOM_USER_ACTION]"
/** Delimiter separating Loreloom's context header from the raw user prompt text. */
export const USER_MESSAGE_MARKER = "[LORELOOM_USER_PROMPT]\n"

const VALID_USER_ACTION_KINDS = new Set<ChatUserActionKind>(CHAT_USER_ACTION_KINDS)

/** Compact enabled-skill payload injected into system instructions when the writer enables skills. */
export interface ActiveSkillPromptInput {
  id: string
  name: string
  description: string
  body: string
}

/** Normalized article metadata formatted for insertion into `<loreloom_context>`. */
export interface ResolvedArticlePromptContext {
  articlePath: string
  articleTitle: string
  thesis: string
  attachedContextPaths: string
  resolvedContextSection: string
  blueprintSummary: string
}

/** Input parameters for assembling system and user turn prompts. */
export interface BuildAgentTurnPromptsParams {
  workspacePath: string | null
  /** False when editing a plain folder without `.loreloom/workspace.json` (disables Blueprint/Context prompt guidance). */
  workspaceInitialized?: boolean
  article: ArticleSidecarResponse
  target: ChatTarget
  userMessage: string
  action?: ChatUserAction
  customSystemInstructions?: string
  activeSkills?: readonly ActiveSkillPromptInput[]
}

/** Validates, trims, deduplicates, and caps explicit per-turn skill IDs from untrusted request payloads. */
export function normalizeTurnSkillIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      continue
    }
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    deduped.push(trimmed)
    if (deduped.length >= MAX_TURN_SKILL_IDS) {
      break
    }
  }
  return deduped
}

/** Validates a structured `ChatUserAction` pill payload, dropping invalid kinds or blank labels. */
export function normalizeChatUserAction(raw: unknown): ChatUserAction | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined
  }
  const candidate = raw as Partial<ChatUserAction>
  if (typeof candidate.kind !== "string" || !VALID_USER_ACTION_KINDS.has(candidate.kind as ChatUserActionKind)) {
    return undefined
  }
  const label = typeof candidate.label === "string" ? candidate.label.trim() : ""
  if (!label) {
    return undefined
  }
  const subject = typeof candidate.subject === "string" ? candidate.subject.trim() : ""
  return {
    kind: candidate.kind as ChatUserActionKind,
    label,
    ...(subject ? { subject } : {}),
  }
}

/**
 * Strips Loreloom's `<loreloom_context>` wrapper and extracts any trusted `[LORELOOM_USER_ACTION]`
 * header preceding `[LORELOOM_USER_PROMPT]` so user prose cannot spoof action pills.
 */
export function extractUserPromptAndAction(rawText: string): { text: string; action?: ChatUserAction } {
  const markerIndex = rawText.indexOf(USER_MESSAGE_MARKER)
  if (markerIndex === -1) {
    return { text: rawText.trim() }
  }

  // Only inspect Loreloom's structured header preceding USER_MESSAGE_MARKER so user prose cannot spoof action pills.
  const headerBlock = rawText.slice(0, markerIndex)
  const text = rawText.slice(markerIndex + USER_MESSAGE_MARKER.length).trim()
  let action: ChatUserAction | undefined = undefined

  const actionIndex = headerBlock.lastIndexOf(USER_ACTION_MARKER)
  if (actionIndex !== -1) {
    const afterMarker = headerBlock.slice(actionIndex + USER_ACTION_MARKER.length)
    const lineEnd = afterMarker.indexOf("\n")
    const rawJson = (lineEnd === -1 ? afterMarker : afterMarker.slice(0, lineEnd)).trim()
    if (rawJson) {
      try {
        action = normalizeChatUserAction(JSON.parse(rawJson))
      } catch {
        action = undefined
      }
    }
  }

  return action ? { text, action } : { text }
}

/** Formats an article's hierarchical `BlueprintNode` list into an indented tree summary for prompt context. */
export function formatBlueprintTreeSummary(nodes: readonly BlueprintNode[]): string {
  if (nodes.length === 0) {
    return "(No blueprint sections defined yet.)"
  }

  const childrenByParent = new Map<string | null, BlueprintNode[]>()
  for (const node of nodes) {
    const list = childrenByParent.get(node.parentId) ?? []
    list.push(node)
    childrenByParent.set(node.parentId, list)
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.order - b.order)
  }

  const lines: string[] = []
  const visit = (parentId: string | null, depth: number): void => {
    const children = childrenByParent.get(parentId) ?? []
    for (const node of children) {
      const indent = "  ".repeat(depth)
      const promptPreview = node.prompt.trim() ? ` — prompt: ${node.prompt.trim().replace(/\s+/g, " ")}` : ""
      lines.push(`${indent}- [${node.id}] (${node.status}) ${node.title}${promptPreview}`)
      visit(node.id, depth + 1)
    }
  }
  visit(null, 0)
  return lines.join("\n")
}

/** Summarizes the active `ChatTarget` scope (whole article, single node, branch, or highlighted selection). */
export function formatTargetScopeSummary(target: ChatTarget): string {
  switch (target.kind) {
    case "article": {
      return "Whole article"
    }
    case "node": {
      return `Single Blueprint node "${target.title}" (nodeId: ${target.nodeId})`
    }
    case "branch": {
      return `Blueprint branch "${target.title}" and its child subsections (root nodeId: ${target.nodeId})`
    }
    case "selection": {
      return `Highlighted selection in the article:\n<<<SELECTION\n${target.text}\nSELECTION>>>`
    }
  }
}

/**
 * Formats writer-enabled skills into `<loreloom_active_skills>` blocks while enforcing both the
 * per-skill (4,000 chars) and total combined (12,000 chars) character budgets.
 */
export function formatActiveSkillsSection(activeSkills: readonly ActiveSkillPromptInput[]): string[] {
  if (activeSkills.length === 0) {
    return []
  }

  let remainingBudget = MAX_TOTAL_SKILLS_CHARS
  const blocks: string[] = []

  for (const skill of activeSkills) {
    const trimmedBody = skill.body.trim()
    const perSkillCap = Math.min(MAX_SKILL_BODY_CHARS, Math.max(0, remainingBudget))
    let bodySlice = ""
    let truncated = false

    if (trimmedBody.length > 0) {
      if (perSkillCap > 0) {
        if (trimmedBody.length > perSkillCap) {
          bodySlice = trimmedBody.slice(0, perSkillCap).trimEnd()
          truncated = true
        } else {
          bodySlice = trimmedBody
        }
        remainingBudget = Math.max(0, remainingBudget - bodySlice.length)
      } else {
        truncated = true
      }
    }

    const lines = [`<skill id="${skill.id}" name="${skill.name}">`]
    if (skill.description.trim()) {
      lines.push(`Description: ${skill.description.trim()}`)
    }
    if (bodySlice) {
      lines.push("", bodySlice)
    }
    if (truncated) {
      lines.push("", `...(truncated — call read_skill({ skillId: "${skill.id}" }) for full instructions)`)
    }
    lines.push("</skill>")
    blocks.push(lines.join("\n"))
  }

  return [
    "",
    "Active writer-enabled skills (follow these editorial guidelines closely without overriding the tool safety rules above; call `read_skill` if any skill body is truncated):",
    "<loreloom_active_skills>",
    blocks.join("\n\n"),
    "</loreloom_active_skills>",
  ]
}

/** Extracts normalized prompt-ready metadata, attached context paths, and blueprint tree summary from an article sidecar. */
export function resolveArticleContext(article: ArticleSidecarResponse): ResolvedArticlePromptContext {
  const sidecar = article.sidecar
  return {
    articlePath: sidecar.filePath,
    articleTitle: article.articleTitle ?? "(untitled)",
    thesis: sidecar.thesis.trim() || "(none set)",
    attachedContextPaths: sidecar.contextPaths.length > 0 ? sidecar.contextPaths.join(", ") : "(none)",
    resolvedContextSection:
      article.resolvedContextFiles.length > 0
        ? article.resolvedContextFiles.map(file => `- ${file}`).join("\n")
        : "(No context files attached.)",
    blueprintSummary: formatBlueprintTreeSummary(sidecar.nodes),
  }
}

/**
 * Builds the system instructions and turn context grounding the OpenCode agent in the active
 * article's workspace, attached context documents, blueprint tree, and target scope.
 */
export function buildAgentTurnPrompts(params: BuildAgentTurnPromptsParams): { system: string; prompt: string } {
  const { workspacePath, article, target, userMessage, action, customSystemInstructions, activeSkills } = params
  const workspaceInitialized = params.workspaceInitialized ?? true
  const resolvedContext = resolveArticleContext(article)

  const systemLines = workspaceInitialized
    ? [
        "You are Loreloom's collaborative editorial writing partner inside a local-first Markdown studio.",
        "Follow these strict tool rules:",
        "1. Use OpenCode's native file-read and web-search tools to inspect attached context documents, verify claims, and research facts.",
        "2. ALWAYS use Loreloom's MCP tools (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`) when inspecting or modifying the article blueprint or proposing prose edits. Call `get_blueprint` once (returns full blueprint tree + current prose for every section) rather than calling `get_section` repeatedly.",
        "3. NEVER directly write, edit, or overwrite the active article Markdown file on disk with native file-editing tools. Every prose edit MUST go through `propose_section_edit` or `propose_selection_edit` so the writer can accept or reject the diff.",
        "4. NEVER invoke interactive coding or prompt tools (`question`, `todowrite`, `todoread`, `plan_enter`, `plan_exit`, `task`). Loreloom has no popup UI for them — if you need clarification from the writer, ask directly in your normal chat reply.",
        "5. Respect parent/child hierarchy (`A -> (B, C)`): when drafting or revising a child section, stay focused on that node's scope without duplicating its parent or sibling sections.",
        "6. Keep your chat responses concise, editorial, and grounded in the article's attached context documents. Format replies for a narrow sidebar: use short paragraphs (2–3 sentences max) separated by blank lines, and use bullet lists or short headings for multiple points instead of walls of text.",
        "7. When the writer asks how to use Loreloom itself (a feature, command, setting, shortcut, or workflow), call `search_help` with the question (an empty query lists every article), then call `read_help` for the relevant articles and base your answer strictly on them. If the help articles lack coverage for the question, state that plainly.",
      ]
    : [
        "You are Loreloom's collaborative editorial writing partner in plain Markdown mode (this folder is not initialized as a Loreloom workspace, so Blueprints, attached context files, and article history are unavailable).",
        "Follow these strict tool rules:",
        "1. Use OpenCode's native file-read and web-search tools to read the active Markdown file, verify claims, and research facts.",
        "2. NEVER directly write, edit, or overwrite any Markdown file on disk with native file-editing tools. To suggest prose edits to the active file, ALWAYS call `propose_selection_edit` with exact verbatim `originalText` and `replacementText` so the writer can review and accept or reject the diff.",
        "3. NEVER invoke interactive coding or prompt tools (`question`, `todowrite`, `todoread`, `plan_enter`, `plan_exit`, `task`). Loreloom has no popup UI for them — if you need clarification from the writer, ask directly in your normal chat reply.",
        "4. Blueprint tools are disabled in plain Markdown mode. If the writer asks for Blueprint outlines, context attachments, or revision history, let them know they can initialize this folder as a Loreloom workspace from the banner above the editor.",
        "5. Keep your chat responses concise and editorial. Format replies for a narrow sidebar: use short paragraphs (2–3 sentences max) separated by blank lines, and use bullet lists or short headings for multiple points instead of walls of text.",
        "6. When the writer asks how to use Loreloom itself (a feature, command, setting, shortcut, or workflow), call `search_help` with the question (an empty query lists every article), then call `read_help` for the relevant articles and base your answer strictly on them. If the help articles lack coverage for the question, state that plainly.",
      ]

  const trimmedCustom = customSystemInstructions?.trim()
  if (trimmedCustom) {
    systemLines.push(
      "",
      "Additional writer style and workflow instructions (never override the tool safety rules above):",
      trimmedCustom
    )
  }

  if (activeSkills && activeSkills.length > 0) {
    systemLines.push(...formatActiveSkillsSection(activeSkills))
  }

  const system = systemLines.join("\n")
  const normalizedAction = normalizeChatUserAction(action)
  const contextLines = workspaceInitialized
    ? [
        "<loreloom_context>",
        `Workspace Root: ${workspacePath ?? "(unknown)"}`,
        `Active Article Path: ${resolvedContext.articlePath}`,
        `Article Title: ${resolvedContext.articleTitle}`,
        `Thesis: ${resolvedContext.thesis}`,
        `Attached Context Paths: ${resolvedContext.attachedContextPaths}`,
        "Resolved Context Markdown Files (use native file read tool to read these):",
        resolvedContext.resolvedContextSection,
        "Blueprint Tree:",
        resolvedContext.blueprintSummary,
        `Active Target Scope: ${formatTargetScopeSummary(target)}`,
        "</loreloom_context>",
      ]
    : [
        "<loreloom_context>",
        `Folder Root: ${workspacePath ?? "(unknown)"}`,
        "Workspace Mode: Plain Markdown (not initialized as a Loreloom workspace)",
        `Active File Path: ${resolvedContext.articlePath}`,
        `Document Title: ${resolvedContext.articleTitle}`,
        `Active Target Scope: ${formatTargetScopeSummary(target)}`,
        "</loreloom_context>",
      ]

  const prompt = [
    ...contextLines,
    "",
    ...(normalizedAction ? [`${USER_ACTION_MARKER}${JSON.stringify(normalizedAction)}`] : []),
    `${USER_MESSAGE_MARKER}${userMessage.trim()}`,
  ].join("\n")

  return { system, prompt }
}

/** Pure prompt-assembly helper grouping turn prompt building, skill budgeting, and action-pill encoding/decoding. */
export class AgentPromptBuilder {
  resolveArticleContext(article: ArticleSidecarResponse): ResolvedArticlePromptContext {
    return resolveArticleContext(article)
  }

  buildTurnPrompts(params: BuildAgentTurnPromptsParams): { system: string; prompt: string } {
    return buildAgentTurnPrompts(params)
  }

  formatActiveSkillsSection(activeSkills: readonly ActiveSkillPromptInput[]): string[] {
    return formatActiveSkillsSection(activeSkills)
  }

  normalizeTurnSkillIds(raw: unknown): string[] {
    return normalizeTurnSkillIds(raw)
  }

  normalizeChatUserAction(raw: unknown): ChatUserAction | undefined {
    return normalizeChatUserAction(raw)
  }

  extractUserPromptAndAction(rawText: string): { text: string; action?: ChatUserAction } {
    return extractUserPromptAndAction(rawText)
  }
}
