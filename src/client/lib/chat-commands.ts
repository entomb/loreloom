import type { ChatTarget, ChatUserAction, ChatUserActionKind } from "@shared/domain-types"

/** Lightweight Blueprint section reference extracted from `#Section` composer chips. */
export interface ChatCommandSectionRef {
  nodeId: string
  title: string
}

/** Definition for a native `/` command available in the article chat composer. */
export interface ChatCommandDefinition {
  id: string
  slash: `/${string}`
  label: string
  description: string
  actionKind: ChatUserActionKind
  /** When true, command depends on Blueprint/Context features and is hidden in plain Markdown mode. */
  requiresWorkspace?: boolean
}

export interface ChatCommandFilterOptions {
  /** False when the open folder is not initialized as a Loreloom workspace (hides Blueprint commands). */
  workspaceInitialized?: boolean
}

/** Compact anti-AI-slop editorial rubric embedded into native `/de-slop` prompts. */
export const DESLOP_RUBRIC = `Strip AI writing tells from the target prose while preserving the writer's voice, facts, technical precision, and Markdown structure.

### Voice & Diff Discipline
- **Minimum effective edit**: Rewrite only passages that read like AI slop. Leave clean human prose, code blocks, links, quotes, and exact technical terms untouched; if a passage is clean, propose no edit.
- **Preserve voice & truth**: Keep the writer's opinions, bluntness, humor, uncertainty, and register. Never invent facts, soften strong claims, or synonym-cycle clear terms.
- **Targeted diff proposals**: Use \`propose_selection_edit\` for localized fixes or \`propose_section_edit\` for section-wide cleanup. Preserve ATX headings and lists unless decorative formatting is the slop.

### AI Tells to Cut or Rewrite
1. **Inflated diction & copula avoidance**: Cut buzzwords (*delve, leverage, foster, robust, tapestry, realm, pivotal, testament, paradigm shift*) and filler adverbs (*crucially, fundamentally, undeniably, literally*). Replace puffed-up copulas (*serves as, stands as, marks, boasts, features*) with *is*, *has*, or direct verbs.
2. **Binary contrasts & negative listing**: Rewrite *"It's not X, it's Y"*, *"Not only X, but Y"*, and *"Not A. Not B. C."* by stating Y or C directly.
3. **Rule-of-three padding**: Break forced triads of adjectives or clauses down to the 1–2 specifics that carry weight.
4. **Throat-clearing & tidy closers**: Cut setup openers (*"Here's the thing," "In today's world," "It's worth noting," "At its core"*) and recap or fake-profound endings (*"In conclusion," "Ultimately,"* mic-drop aphorisms). Start on the point; end on the last concrete detail or action.
5. **Superficial analysis & weasel attribution**: Cut trailing \`-ing\` commentary (*"highlighting," "underscoring," "reflecting"*) and vague authority (*"experts agree," "studies show"*); name mechanisms, numbers, and sources.
6. **Cadence, punctuation & formatting slop**: Fix metronomic sentence lengths and stacked fragments (*"X. And Y. That's it."*). Quota em dashes; cut lowercase colon-reveals (*"The secret: X"*), mid-sentence bolding, and emoji bullets.
7. **False neutrality & sycophancy**: Cut hedging seesaws (*"While X has merits, it is also vital to consider Y"*), flattering setups, and chatbot meta-commentary; trust the reader without telling them what matters.`

/** Ordered list of built-in `/` chat commands. */
export const CHAT_COMMANDS: readonly ChatCommandDefinition[] = [
  {
    id: "de-slop",
    slash: "/de-slop",
    label: "De-slop prose",
    description: "Strip AI writing tells while keeping voice and facts",
    actionKind: "de-slop",
  },
  {
    id: "smooth-transitions",
    slash: "/smooth-transitions",
    label: "Smooth transitions",
    description: "Bridge abrupt jumps between Blueprint sections",
    actionKind: "smooth-transitions",
    requiresWorkspace: true,
  },
  {
    id: "generate-all",
    slash: "/generate-all",
    label: "Generate all sections",
    description: "Draft remaining empty, stale, or unlinked sections",
    actionKind: "generate-all",
    requiresWorkspace: true,
  },
  {
    id: "analyze",
    slash: "/analyze",
    label: "Analyze structure",
    description: "Critique argument flow, gaps, and weak claims",
    actionKind: "analyze",
  },
  {
    id: "outline",
    slash: "/outline",
    label: "Propose outline",
    description: "Refine the Blueprint from thesis and context",
    actionKind: "outline",
    requiresWorkspace: true,
  },
  {
    id: "tighten",
    slash: "/tighten",
    label: "Tighten prose",
    description: "Trim filler by ~20–30% while keeping voice",
    actionKind: "tighten",
  },
  {
    id: "help",
    slash: "/help",
    label: "Help with Loreloom",
    description: "Ask how to use Loreloom, or open the help articles",
    actionKind: "help",
  },
]

/** Returns built-in `/` chat commands in display order, filtering workspace-only commands in plain Markdown mode. */
export function listChatCommands(options: ChatCommandFilterOptions = {}): readonly ChatCommandDefinition[] {
  const workspaceInitialized = options.workspaceInitialized ?? true
  if (workspaceInitialized) {
    return CHAT_COMMANDS
  }
  return CHAT_COMMANDS.filter(cmd => !cmd.requiresWorkspace)
}

/** Filters built-in `/` chat commands by partial command name, label, or description. */
export function filterChatCommands(query: string, options: ChatCommandFilterOptions = {}): ChatCommandDefinition[] {
  const available = listChatCommands(options)
  const normalized = query.trim().replace(/^\/+/, "").toLowerCase()
  if (!normalized) {
    return [...available]
  }
  return available.filter(
    cmd =>
      cmd.id.toLowerCase().includes(normalized) ||
      cmd.label.toLowerCase().includes(normalized) ||
      cmd.description.toLowerCase().includes(normalized)
  )
}

/** Looks up a built-in `/` chat command by id or slash token (case-insensitive). */
export function findChatCommand(
  nameOrSlash: string,
  options: ChatCommandFilterOptions = {}
): ChatCommandDefinition | undefined {
  const normalized = nameOrSlash.trim().replace(/^\/+/, "").toLowerCase()
  if (!normalized) {
    return undefined
  }
  return listChatCommands(options).find(cmd => cmd.id.toLowerCase() === normalized)
}

/** Parses a leading `/command` token from plain text when no command chip was inserted. */
export function parseLeadingSlashCommand(
  rawText: string,
  options: ChatCommandFilterOptions = {}
): { command: ChatCommandDefinition; remainder: string } | null {
  const trimmedStart = rawText.trimStart()
  if (!trimmedStart.startsWith("/")) {
    return null
  }
  const match = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(trimmedStart)
  if (!match?.[1]) {
    return null
  }
  const command = findChatCommand(match[1], options)
  if (!command) {
    return null
  }
  return {
    command,
    remainder: (match[2] ?? "").trim(),
  }
}

function dedupeSectionRefs(refs: readonly ChatCommandSectionRef[] | undefined): ChatCommandSectionRef[] {
  if (!refs || refs.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const result: ChatCommandSectionRef[] = []
  for (const ref of refs) {
    const nodeId = ref.nodeId.trim()
    if (!nodeId || seen.has(nodeId)) {
      continue
    }
    seen.add(nodeId)
    result.push({
      nodeId,
      title: ref.title.trim() || "Untitled section",
    })
  }
  return result
}

function formatScopeSummary(
  target: ChatTarget | undefined,
  sectionRefs: readonly ChatCommandSectionRef[],
  workspaceInitialized: boolean
): {
  promptScope: string
  subjectLabel: string
  isSelection: boolean
  isMultiSection: boolean
} {
  if (target?.kind === "selection") {
    const refSuffix =
      workspaceInitialized && sectionRefs.length > 0
        ? ` Also consider referenced section${sectionRefs.length === 1 ? "" : "s"}: ${sectionRefs
            .map(item => `"${item.title}" (nodeId: ${item.nodeId})`)
            .join(", ")}.`
        : ""
    return {
      promptScope: `Target the highlighted selection in the active turn context.${refSuffix}`,
      subjectLabel: "Selection",
      isSelection: true,
      isMultiSection: workspaceInitialized && sectionRefs.length > 1,
    }
  }

  if (workspaceInitialized && target?.kind === "node") {
    return {
      promptScope: `Target ONLY Blueprint section "${target.title}" (nodeId: ${target.nodeId}). Inspect it with \`get_blueprint\` or \`get_section\`.`,
      subjectLabel: target.title || "Section",
      isSelection: false,
      isMultiSection: false,
    }
  }

  if (workspaceInitialized && target?.kind === "branch") {
    return {
      promptScope: `Target the Blueprint branch rooted at "${target.title}" (nodeId: ${target.nodeId}) and its child subsections. Inspect via \`get_blueprint\`.`,
      subjectLabel: `Branch: ${target.title || "Branch"}`,
      isSelection: false,
      isMultiSection: true,
    }
  }

  if (workspaceInitialized && sectionRefs.length === 1 && sectionRefs[0]) {
    const single = sectionRefs[0]
    return {
      promptScope: `Target ONLY Blueprint section "${single.title}" (nodeId: ${single.nodeId}). Inspect it with \`get_blueprint\` or \`get_section\`.`,
      subjectLabel: single.title,
      isSelection: false,
      isMultiSection: false,
    }
  }

  if (workspaceInitialized && sectionRefs.length > 1) {
    const list = sectionRefs.map(item => `- "${item.title}" (nodeId: ${item.nodeId})`).join("\n")
    return {
      promptScope: `Target these referenced Blueprint sections:\n${list}\nInspect via \`get_blueprint\` (or \`get_section\`).`,
      subjectLabel: `${sectionRefs.length} sections`,
      isSelection: false,
      isMultiSection: true,
    }
  }

  if (!workspaceInitialized) {
    return {
      promptScope: "Target the full active Markdown file. Read it with OpenCode's native file-read tool first.",
      subjectLabel: "Full file",
      isSelection: false,
      isMultiSection: false,
    }
  }

  return {
    promptScope: "Target the full article. Call `get_blueprint` once to inspect all sections and current prose.",
    subjectLabel: "Full article",
    isSelection: false,
    isMultiSection: false,
  }
}

function truncateInline(value: string, maxLength = 48): string {
  const singleLine = value.trim().replace(/\s+/g, " ")
  if (singleLine.length <= maxLength) {
    return singleLine
  }
  return `${singleLine.slice(0, maxLength - 1)}…`
}

function buildCommandPromptBody(
  command: ChatCommandDefinition,
  scope: ReturnType<typeof formatScopeSummary>,
  workspaceInitialized: boolean
): string {
  switch (command.id) {
    case "de-slop": {
      const toolHint = !workspaceInitialized
        ? "Read the active file with OpenCode's native file-read tool, then propose targeted fixes using `propose_selection_edit`."
        : scope.isSelection
          ? "Inspect surrounding context with `get_blueprint` or `get_section` if needed, then propose targeted fixes using `propose_selection_edit` (or `propose_section_edit` if a wider section rewrite is cleaner)."
          : "Inspect the target prose via `get_blueprint` or `get_section`, then propose targeted diffs using `propose_section_edit` (or `propose_selection_edit` for localized fixes)."
      return [`Run a native \`/de-slop\` pass on the active article.`, scope.promptScope, toolHint, DESLOP_RUBRIC].join(
        "\n\n"
      )
    }
    case "smooth-transitions": {
      return [
        "Review transitions between consecutive Blueprint sections in the active article.",
        scope.promptScope,
        "Call `get_blueprint` once (returns the full blueprint tree and current prose for every section) rather than calling `get_section` repeatedly. Preserve the writer's voice and core arguments; only where a transition between adjacent sections is abrupt or references an outdated order, propose light bridging edits via `propose_section_edit`.",
      ].join("\n\n")
    }
    case "generate-all": {
      return [
        "Draft prose for all remaining empty, stale, or unlinked Blueprint sections in order.",
        scope.promptScope,
        "Call `get_blueprint` once (returns the full blueprint tree and current prose for every section) and read attached context files first so every section aligns with the article thesis and voice without duplicating sibling content. Call `propose_section_edit` for each section in order with its exact heading level and a concise rationale.",
      ].join("\n\n")
    }
    case "analyze": {
      if (!workspaceInitialized) {
        return [
          "Critique the active Markdown file's argument flow, gaps, weak claims, unsupported assertions, and redundancy.",
          scope.promptScope,
          "Provide structured editorial feedback in chat ONLY — do NOT call `propose_selection_edit` unless the writer explicitly asked for edits.",
        ].join("\n\n")
      }
      return [
        "Critique the active article's argument flow, gaps, weak claims, unsupported assertions, and redundancy against its thesis and attached context files.",
        scope.promptScope,
        "Call `get_blueprint` once and read the attached context files first. Provide structured editorial feedback in chat ONLY — do NOT call `propose_section_edit`, `propose_selection_edit`, or `update_blueprint` unless the writer explicitly asked for edits.",
      ].join("\n\n")
    }
    case "outline": {
      return [
        "Propose or refine the active article's Blueprint structure from its thesis and attached context files.",
        scope.promptScope,
        "Call `get_blueprint` once and read the attached context files first, then apply the updated section hierarchy and concise per-section prompts via `update_blueprint`. Do not draft full prose unless explicitly asked.",
      ].join("\n\n")
    }
    case "tighten": {
      if (!workspaceInitialized) {
        return [
          "Tighten the target prose by roughly 20–30% by trimming filler, repetition, and throat-clearing while preserving the writer's voice, facts, technical precision, and Markdown structure.",
          scope.promptScope,
          "Read the active file with OpenCode's native file-read tool, then propose concise diff edits via `propose_selection_edit`. If a passage is already lean, leave it untouched.",
        ].join("\n\n")
      }
      const editTool = scope.isSelection
        ? "`propose_selection_edit` (or `propose_section_edit` if a full section rewrite is cleaner)"
        : "`propose_section_edit` or `propose_selection_edit`"
      return [
        "Tighten the target prose by roughly 20–30% by trimming filler, repetition, and throat-clearing while preserving the writer's voice, facts, technical precision, and Markdown structure.",
        scope.promptScope,
        `Inspect the target via \`get_blueprint\` or \`get_section\`, then propose concise diff edits via ${editTool}. If a passage is already lean, leave it untouched.`,
      ].join("\n\n")
    }
    default: {
      return [command.description, scope.promptScope].join("\n\n")
    }
  }
}

/** Result of expanding a native `/` command for submission to the chat. */
export interface ChatCommandSubmission {
  prompt: string
  action: ChatUserAction
  /** Client-side resolution handled by the pane directly. */
  clientAction?: "open-help"
}

const HELP_COMMAND_PROMPT = [
  "The writer is asking how to use Loreloom itself.",
  "Call `search_help` with the question, then call `read_help` for the relevant articles. Reply directly in chat with short numbered steps grounded in those articles, and name the articles you used. If the help articles lack coverage for the question, state that plainly and point to Settings → About → Report an Issue.",
].join("\n\n")

/** `/help` needs no article scope: it either opens the help reader or asks the agent to use the docs. */
function buildHelpCommandSubmission(question: string): ChatCommandSubmission {
  if (!question) {
    return { prompt: "", action: { kind: "help", label: "/help" }, clientAction: "open-help" }
  }
  return {
    prompt: `${HELP_COMMAND_PROMPT}\n\nQuestion: ${question}`,
    action: { kind: "help", label: "/help", subject: truncateInline(question, 80) },
  }
}

/**
 * Expands a native `/` command into the structured agent prompt and compact
 * `ChatUserAction` pill metadata while preserving any trailing user instructions.
 */
export function buildChatCommandSubmission(params: {
  command: ChatCommandDefinition
  userNote?: string
  target?: ChatTarget
  sectionTargets?: readonly ChatCommandSectionRef[]
  workspaceInitialized?: boolean
}): ChatCommandSubmission {
  const { command, userNote, target, sectionTargets } = params
  const workspaceInitialized = params.workspaceInitialized ?? true
  const cleanNote = userNote?.trim() ?? ""

  // Resolve before scope formatting so `/help` never inherits "Target the full article" instructions.
  if (command.actionKind === "help") {
    return buildHelpCommandSubmission(cleanNote)
  }

  const uniqueSections = workspaceInitialized ? dedupeSectionRefs(sectionTargets) : []
  const scope = formatScopeSummary(target, uniqueSections, workspaceInitialized)
  const body = buildCommandPromptBody(command, scope, workspaceInitialized)

  const prompt = cleanNote ? `${body}\n\nWriter note:\n${cleanNote}` : body
  const subject = cleanNote ? `${scope.subjectLabel} · ${truncateInline(cleanNote)}` : scope.subjectLabel

  return {
    prompt,
    action: {
      kind: command.actionKind,
      label: command.slash,
      subject,
    },
  }
}
