import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import type { ChatTarget, ChatUserAction } from "@shared/domain-types"
import { buildChatCommandSubmission, findChatCommand, parseLeadingSlashCommand } from "@/lib/chat-commands"
import type { ChatCommandDefinition, ChatCommandSectionRef } from "@/lib/chat-commands"

export interface ChatComposerSubmission {
  message: string
  targetOverride?: ChatTarget
  action?: ChatUserAction
  skillIds?: string[]
  /** Client-side command resolution handled by the pane directly. */
  clientAction?: "open-help"
}

/** Normalizes repeated horizontal whitespace per line while preserving intentional line breaks. */
export function collapseInlineWhitespace(value: string): string {
  return value
    .split("\n")
    .map(line => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .trim()
}

/** Returns true when a composer document contains non-whitespace prose or at least one mention chip. */
export function docHasSubmittableContent(doc: ProseMirrorNode): boolean {
  if (doc.textBetween(0, doc.content.size, "\n").trim().length > 0) {
    return true
  }
  let hasMention = false
  doc.descendants(node => {
    if (node.type.name === "mention") {
      hasMention = true
      return false
    }
    return true
  })
  return hasMention
}

/**
 * Serializes a ProseMirror chat composer document into a structured submission payload,
 * resolving `/` commands, deduplicating `$skill` and `#section` chips, and applying target overrides.
 */
export function extractComposerSubmission(
  doc: ProseMirrorNode,
  currentTarget: ChatTarget,
  options: { workspaceInitialized?: boolean } = {}
): ChatComposerSubmission | null {
  const workspaceInitialized = options.workspaceInitialized ?? true
  let commandFromChip: ChatCommandDefinition | null = null
  const skillIds: string[] = []
  const seenSkillIds = new Set<string>()
  const sectionRefs: ChatCommandSectionRef[] = []
  const seenSectionIds = new Set<string>()

  const linesWithRefs: string[] = []
  const linesWithoutDirectives: string[] = []

  doc.forEach(block => {
    let inlineRefsLine = ""
    let plainLine = ""

    block.forEach(child => {
      if (child.isText) {
        const text = child.text ?? ""
        inlineRefsLine += text
        plainLine += text
        return
      }
      if (child.type.name === "hardBreak") {
        inlineRefsLine += "\n"
        plainLine += "\n"
        return
      }
      if (child.type.name === "mention") {
        const char = String(child.attrs.mentionSuggestionChar ?? "@")
        const id = String(child.attrs.id ?? "").trim()
        const label = String(child.attrs.label ?? id).trim()

        if (char === "/") {
          const matchedCommand = findChatCommand(id || label, { workspaceInitialized })
          if (matchedCommand && !commandFromChip) {
            commandFromChip = matchedCommand
            return
          }
          inlineRefsLine += `/${label}`
          plainLine += `/${label}`
          return
        }

        if (char === "$") {
          if (id && !seenSkillIds.has(id)) {
            seenSkillIds.add(id)
            skillIds.push(id)
          }
          inlineRefsLine += `$${label}`
          return
        }

        if (char === "#") {
          if (workspaceInitialized && id && !seenSectionIds.has(id)) {
            seenSectionIds.add(id)
            sectionRefs.push({
              nodeId: id,
              title: label || "Untitled section",
            })
          }
          inlineRefsLine += `#${label}`
          return
        }

        inlineRefsLine += `${char}${label}`
        plainLine += `${char}${label}`
      }
    })

    linesWithRefs.push(inlineRefsLine)
    linesWithoutDirectives.push(plainLine)
  })

  const proseWithRefs = collapseInlineWhitespace(linesWithRefs.join("\n"))
  const proseWithoutDirectives = collapseInlineWhitespace(linesWithoutDirectives.join("\n"))

  // Apply single #Section chip as node target unless a highlighted selection overrides it.
  const targetOverride: ChatTarget | undefined =
    currentTarget.kind !== "selection" && sectionRefs.length === 1 && sectionRefs[0]
      ? {
          kind: "node",
          nodeId: sectionRefs[0].nodeId,
          title: sectionRefs[0].title,
        }
      : undefined

  const effectiveTarget = targetOverride ?? currentTarget

  // Resolve either a `/` chip or a plain-text leading `/command` token.
  let activeCommand: ChatCommandDefinition | null = commandFromChip
  let commandUserNote = proseWithoutDirectives.length > 0 ? proseWithRefs : ""

  if (!activeCommand) {
    const parsed = parseLeadingSlashCommand(proseWithRefs, { workspaceInitialized })
    if (parsed) {
      activeCommand = parsed.command
      // If remaining prose only consists of `$skill` or `#section` chips, keep userNote clean.
      const remainderHasWords =
        parseLeadingSlashCommand(proseWithoutDirectives, { workspaceInitialized })?.remainder.trim().length ?? 0
      commandUserNote = remainderHasWords > 0 ? parsed.remainder : ""
    }
  }

  if (activeCommand) {
    const built = buildChatCommandSubmission({
      command: activeCommand,
      userNote: commandUserNote,
      target: effectiveTarget,
      sectionTargets: sectionRefs,
      workspaceInitialized,
    })
    // `/help` is independent of article targeting and editorial skills.
    if (activeCommand.actionKind === "help") {
      return {
        message: built.prompt,
        action: built.action,
        ...(built.clientAction ? { clientAction: built.clientAction } : {}),
      }
    }
    return {
      message: built.prompt,
      ...(targetOverride ? { targetOverride } : {}),
      action: built.action,
      ...(skillIds.length > 0 ? { skillIds } : {}),
    }
  }

  if (!proseWithRefs) {
    return null
  }

  const needsSectionContextBlock =
    sectionRefs.length > 1 || (currentTarget.kind === "selection" && sectionRefs.length > 0)

  const message = needsSectionContextBlock
    ? [
        proseWithRefs,
        "[Referenced Blueprint Sections]",
        ...sectionRefs.map(ref => `- "${ref.title}" (nodeId: ${ref.nodeId})`),
      ].join("\n\n")
    : proseWithRefs

  return {
    message,
    ...(targetOverride ? { targetOverride } : {}),
    ...(skillIds.length > 0 ? { skillIds } : {}),
  }
}
