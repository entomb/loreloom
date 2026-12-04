import { describe, expect, it } from "vitest"
import {
  buildChatCommandSubmission,
  CHAT_COMMANDS,
  DESLOP_RUBRIC,
  filterChatCommands,
  findChatCommand,
  listChatCommands,
  parseLeadingSlashCommand,
} from "./chat-commands"

describe("chat-commands", () => {
  it("lists and filters all seven native slash commands", () => {
    const all = listChatCommands()
    expect(all).toHaveLength(7)
    expect(all.map(cmd => cmd.slash)).toEqual([
      "/de-slop",
      "/smooth-transitions",
      "/generate-all",
      "/analyze",
      "/outline",
      "/tighten",
      "/help",
    ])

    expect(filterChatCommands("").map(c => c.id)).toEqual(CHAT_COMMANDS.map(c => c.id))
    expect(filterChatCommands("slop").map(c => c.id)).toEqual(["de-slop"])
    expect(filterChatCommands("/SMOOTH").map(c => c.id)).toEqual(["smooth-transitions"])
    expect(filterChatCommands("thesis").map(c => c.id)).toEqual(["outline"])
    expect(filterChatCommands("nonexistent")).toEqual([])

    expect(findChatCommand("/de-slop")?.actionKind).toBe("de-slop")
    expect(findChatCommand("ANALYZE")?.actionKind).toBe("analyze")
    expect(findChatCommand("unknown")).toBeUndefined()
  })

  it("opens the help reader locally for bare /help and asks the docs for /help <question>", () => {
    const help = findChatCommand("help")!
    expect(help.actionKind).toBe("help")

    const bare = buildChatCommandSubmission({ command: help, target: { kind: "article" } })
    expect(bare).toEqual({ prompt: "", action: { kind: "help", label: "/help" }, clientAction: "open-help" })

    const question = buildChatCommandSubmission({
      command: help,
      userNote: "  How do I restore an old version?  ",
      target: { kind: "node", nodeId: "sec_1", title: "Opening" },
      sectionTargets: [{ nodeId: "sec_1", title: "Opening" }],
    })
    expect(question.clientAction).toBeUndefined()
    expect(question.action).toEqual({ kind: "help", label: "/help", subject: "How do I restore an old version?" })
    expect(question.prompt).toContain("Question: How do I restore an old version?")
    expect(question.prompt).toContain("`search_help`")
    expect(question.prompt).toContain("`read_help`")
    // A how-to question is not an editing task, so it must not inherit article scope instructions.
    expect(question.prompt).not.toContain("Target")
    expect(question.prompt).not.toContain("nodeId")
    expect(question.prompt).not.toContain("Writer note:")
  })

  it("truncates long /help questions in the action pill but keeps them intact in the prompt", () => {
    const longQuestion = "How do I ".concat("very-long-question ".repeat(12)).trim()
    const built = buildChatCommandSubmission({ command: findChatCommand("help")!, userNote: longQuestion })

    expect(built.action.subject?.length).toBeLessThanOrEqual(80)
    expect(built.action.subject).toMatch(/…$/)
    expect(built.prompt).toContain(`Question: ${longQuestion}`)
  })

  it("parses leading slash commands while preserving trailing user notes", () => {
    const parsed = parseLeadingSlashCommand("  /de-slop   keep the opening joke and cut em dashes  ")
    expect(parsed?.command.id).toBe("de-slop")
    expect(parsed?.remainder).toBe("keep the opening joke and cut em dashes")

    const bare = parseLeadingSlashCommand("/tighten")
    expect(bare?.command.id).toBe("tighten")
    expect(bare?.remainder).toBe("")

    expect(parseLeadingSlashCommand("Explain /de-slop to me")).toBeNull()
    expect(parseLeadingSlashCommand("/unknown-cmd foo")).toBeNull()
  })

  it("builds /de-slop prompts embedding the compact rubric for targeted and full-article scopes", () => {
    const deslop = findChatCommand("de-slop")!

    const fullArticle = buildChatCommandSubmission({
      command: deslop,
      target: { kind: "article" },
    })
    expect(fullArticle.action).toEqual({
      kind: "de-slop",
      label: "/de-slop",
      subject: "Full article",
    })
    expect(fullArticle.prompt).toContain(DESLOP_RUBRIC)
    expect(fullArticle.prompt).toContain("get_blueprint")
    expect(fullArticle.prompt).toContain("propose_section_edit")
    expect(fullArticle.prompt).toContain("propose_selection_edit")
    expect(fullArticle.prompt).not.toContain("Writer note:")

    const sectionTargeted = buildChatCommandSubmission({
      command: deslop,
      target: { kind: "node", nodeId: "node_intro", title: "Opening Hook" },
      userNote: "Keep the dry humor intact.",
    })
    expect(sectionTargeted.action).toEqual({
      kind: "de-slop",
      label: "/de-slop",
      subject: "Opening Hook · Keep the dry humor intact.",
    })
    expect(sectionTargeted.prompt).toContain('"Opening Hook" (nodeId: node_intro)')
    expect(sectionTargeted.prompt).toContain("Writer note:\nKeep the dry humor intact.")
    expect(sectionTargeted.prompt).toContain(DESLOP_RUBRIC)

    const selectionTargeted = buildChatCommandSubmission({
      command: deslop,
      target: { kind: "selection", text: "In today's fast-paced world, this serves as a testament." },
      userNote: "Make it direct.",
    })
    expect(selectionTargeted.action).toEqual({
      kind: "de-slop",
      label: "/de-slop",
      subject: "Selection · Make it direct.",
    })
    expect(selectionTargeted.prompt).toContain("highlighted selection")
    expect(selectionTargeted.prompt).toContain("propose_selection_edit")
    expect(selectionTargeted.prompt).toContain("Writer note:\nMake it direct.")
  })

  it("supports multiple #Section chips and keeps /analyze chat-only", () => {
    const analyze = findChatCommand("analyze")!
    const multiSection = buildChatCommandSubmission({
      command: analyze,
      target: { kind: "article" },
      sectionTargets: [
        { nodeId: "n1", title: "Problem Statement" },
        { nodeId: "n2", title: "Architecture" },
        { nodeId: "n1", title: "Problem Statement" },
      ],
      userNote: "Check whether Architecture actually answers the problem.",
    })

    expect(multiSection.action).toEqual({
      kind: "analyze",
      label: "/analyze",
      subject: "2 sections · Check whether Architecture actually answers the…",
    })
    expect(multiSection.prompt).toContain('"Problem Statement" (nodeId: n1)')
    expect(multiSection.prompt).toContain('"Architecture" (nodeId: n2)')
    expect(multiSection.prompt).toContain("do NOT call `propose_section_edit`")
    expect(multiSection.prompt).toContain("Writer note:\nCheck whether Architecture actually answers the problem.")
  })

  it("builds prompts and action metadata for /smooth-transitions, /generate-all, /outline, and /tighten", () => {
    const smooth = buildChatCommandSubmission({ command: findChatCommand("smooth-transitions")! })
    expect(smooth.action).toEqual({ kind: "smooth-transitions", label: "/smooth-transitions", subject: "Full article" })
    expect(smooth.prompt).toContain("propose_section_edit")

    const genAll = buildChatCommandSubmission({ command: findChatCommand("generate-all")! })
    expect(genAll.action).toEqual({ kind: "generate-all", label: "/generate-all", subject: "Full article" })
    expect(genAll.prompt).toContain("empty, stale, or unlinked Blueprint sections")

    const outline = buildChatCommandSubmission({ command: findChatCommand("outline")! })
    expect(outline.action).toEqual({ kind: "outline", label: "/outline", subject: "Full article" })
    expect(outline.prompt).toContain("update_blueprint")

    const tighten = buildChatCommandSubmission({
      command: findChatCommand("tighten")!,
      sectionTargets: [{ nodeId: "node_close", title: "Conclusion" }],
    })
    expect(tighten.action).toEqual({ kind: "tighten", label: "/tighten", subject: "Conclusion" })
    expect(tighten.prompt).toContain("20–30%")
    expect(tighten.prompt).toContain("nodeId: node_close")
  })
})
