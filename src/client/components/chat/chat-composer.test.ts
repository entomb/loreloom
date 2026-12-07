import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import { EditorState, TextSelection } from "@milkdown/kit/prose/state"
import { describe, expect, it } from "vitest"
import type { ChatTarget, DiscoveredSkill } from "@shared/domain-types"
import { filterChatCommands } from "@/lib/chat-commands"
import {
  collapseInlineWhitespace,
  docHasSubmittableContent,
  extractComposerSubmission,
} from "@/lib/chat-composer-submission"
import {
  chatComposerSchema,
  detectSuggestionTrigger,
  filterSkillsForQuery,
  getSuggestionEmptyMessage,
} from "./chat-composer"

const composerSchema = chatComposerSchema

function textNode(value: string): ProseMirrorNode {
  return composerSchema.text(value)
}

function chipNode(char: "/" | "$" | "#", id: string, label = id): ProseMirrorNode {
  return composerSchema.nodes.mention!.create({ id, label, mentionSuggestionChar: char })
}

function hardBreakNode(): ProseMirrorNode {
  return composerSchema.nodes.hardBreak!.create()
}

function makeDoc(paragraphs: ProseMirrorNode[][]): ProseMirrorNode {
  return composerSchema.nodes.doc!.create(
    null,
    paragraphs.map(children => composerSchema.nodes.paragraph!.create(null, children))
  )
}

function makeSkill(
  overrides: Partial<DiscoveredSkill> & Pick<DiscoveredSkill, "id" | "name" | "enabled">
): DiscoveredSkill {
  return {
    description: "Editorial helper skill",
    source: "loreloom",
    sourceLabel: "Loreloom",
    filePath: `/skills/${overrides.name}/SKILL.md`,
    directoryPath: `/skills/${overrides.name}`,
    removable: true,
    ...overrides,
  }
}

describe("chat-composer skill filtering", () => {
  it("shows only enabled skills when typing $ with or without a query", () => {
    const skills: DiscoveredSkill[] = [
      makeSkill({
        id: "local:disabled-alpha",
        name: "alpha-writer",
        source: "local",
        sourceLabel: "~/.claude/skills",
        description: "Disabled local skill",
        enabled: false,
      }),
      makeSkill({
        id: "loreloom:editorial-polish",
        name: "editorial-polish",
        description: "Polish clarity and structure",
        enabled: true,
      }),
      makeSkill({
        id: "workspace:brand-voice",
        name: "brand-voice",
        source: "workspace",
        sourceLabel: "Workspace",
        description: "Match company tone",
        enabled: false,
      }),
      makeSkill({
        id: "local:no-ai-slop",
        name: "no-ai-slop",
        source: "local",
        sourceLabel: "~/.agents/skills",
        description: "Remove AI writing tells",
        enabled: true,
      }),
    ]

    expect(filterSkillsForQuery(skills, "").map(skill => skill.id)).toEqual([
      "loreloom:editorial-polish",
      "local:no-ai-slop",
    ])
    expect(filterSkillsForQuery(skills, "polish").map(skill => skill.id)).toEqual(["loreloom:editorial-polish"])
    expect(filterSkillsForQuery(skills, "alpha")).toEqual([])
    expect(filterSkillsForQuery(skills, "brand-voice")).toEqual([])
    expect(filterSkillsForQuery(skills, "agents").map(skill => skill.id)).toEqual(["local:no-ai-slop"])
  })

  it("returns plain-English empty-state messages for enabled vs non-enabled skill states", () => {
    expect(getSuggestionEmptyMessage("skill", { hasEnabledSkills: false })).toBe(
      "No enabled skills. Turn on skills in Settings → Skills."
    )
    expect(getSuggestionEmptyMessage("skill", { hasEnabledSkills: true })).toBe("No matching enabled skills.")
    expect(getSuggestionEmptyMessage("command")).toBe("No matching commands.")
    expect(getSuggestionEmptyMessage("section")).toBe("No matching sections.")
  })
})

describe("chat-composer submission serialization", () => {
  const articleTarget: ChatTarget = { kind: "article" }
  const selectionTarget: ChatTarget = {
    kind: "selection",
    text: "Selected sentence.",
    preview: "Selected sentence.",
  }

  it("detects submittable content and returns null for whitespace-only documents", () => {
    expect(collapseInlineWhitespace("  hello   world \n\t second   line  ")).toBe("hello world\nsecond line")

    const emptyDoc = makeDoc([[]])
    const whitespaceDoc = makeDoc([[textNode("   \t  ")], [textNode("  ")]])
    const mentionOnlyDoc = makeDoc([[chipNode("/", "de-slop", "de-slop")]])

    expect([
      docHasSubmittableContent(emptyDoc),
      docHasSubmittableContent(whitespaceDoc),
      docHasSubmittableContent(mentionOnlyDoc),
    ]).toEqual([false, false, true])

    expect(extractComposerSubmission(emptyDoc, articleTarget)).toBeNull()
    expect(extractComposerSubmission(whitespaceDoc, articleTarget)).toBeNull()
  })

  it("expands a /command chip with writer note and deduplicates $skill chips", () => {
    const doc = makeDoc([
      [
        chipNode("/", "de-slop", "de-slop"),
        textNode(" "),
        chipNode("$", "loreloom:anti-ai", "anti-ai"),
        textNode(" "),
        chipNode("$", "loreloom:anti-ai", "anti-ai"),
        textNode(" "),
        chipNode("$", "workspace:voice", "voice"),
        textNode(" keep technical jargon intact"),
      ],
    ])

    const result = extractComposerSubmission(doc, articleTarget)
    expect(result).not.toBeNull()
    expect(result?.action).toMatchObject({
      kind: "de-slop",
      label: "/de-slop",
    })
    expect(result?.skillIds).toEqual(["loreloom:anti-ai", "workspace:voice"])
    expect(result?.message).toContain("Run a native `/de-slop` pass")
    expect(result?.message).toContain("Writer note:\n$anti-ai $anti-ai $voice keep technical jargon intact")
  })

  it("resolves a plain-text leading /command and omits writer note when only chips follow", () => {
    const withNote = makeDoc([[textNode("/tighten preserve benchmarks")]])
    const noteResult = extractComposerSubmission(withNote, articleTarget)
    expect(noteResult?.action).toMatchObject({
      kind: "tighten",
      label: "/tighten",
      subject: "Full article · preserve benchmarks",
    })
    expect(noteResult?.message).toContain("Writer note:\npreserve benchmarks")

    const chipsOnlyAfterSlash = makeDoc([
      [
        textNode("/tighten "),
        chipNode("$", "loreloom:anti-ai", "anti-ai"),
        textNode(" "),
        chipNode("#", "node-1", "Intro"),
      ],
    ])
    const cleanResult = extractComposerSubmission(chipsOnlyAfterSlash, articleTarget)
    expect(cleanResult?.action).toMatchObject({
      kind: "tighten",
      label: "/tighten",
      subject: "Intro",
    })
    expect(cleanResult?.targetOverride).toEqual({
      kind: "node",
      nodeId: "node-1",
      title: "Intro",
    })
    expect(cleanResult?.skillIds).toEqual(["loreloom:anti-ai"])
    expect(cleanResult?.message).not.toContain("Writer note:")
  })

  it("flags bare /help as a local open-help action and expands /help <question> without article scope", () => {
    const bareChip = extractComposerSubmission(makeDoc([[chipNode("/", "help", "help")]]), articleTarget)
    expect(bareChip).toEqual({ message: "", action: { kind: "help", label: "/help" }, clientAction: "open-help" })

    const bareText = extractComposerSubmission(makeDoc([[textNode("/help")]]), selectionTarget)
    expect(bareText?.clientAction).toBe("open-help")

    const question = extractComposerSubmission(
      makeDoc([[chipNode("/", "help", "help"), textNode(" how do I restore an old version?")]]),
      selectionTarget
    )
    expect(question?.clientAction).toBeUndefined()
    expect(question?.action).toEqual({ kind: "help", label: "/help", subject: "how do I restore an old version?" })
    expect(question?.message).toContain("Question: how do I restore an old version?")
    expect(question?.message).not.toContain("highlighted selection")
    expect(question?.targetOverride).toBeUndefined()

    const withChips = extractComposerSubmission(
      makeDoc([
        [
          chipNode("/", "help", "/help"),
          textNode(" "),
          chipNode("#", "sec-1", "Intro"),
          textNode(" "),
          chipNode("$", "loreloom:voice", "voice"),
          textNode(" how do I export?"),
        ],
      ]),
      articleTarget
    )
    expect(withChips?.targetOverride).toBeUndefined()
    expect(withChips?.skillIds).toBeUndefined()
  })

  it("sets targetOverride for a single #section chip unless selection target is active", () => {
    const doc = makeDoc([
      [textNode("Rewrite "), chipNode("#", "sec-1", "Architecture"), textNode(" with clearer steps")],
    ])

    const articleResult = extractComposerSubmission(doc, articleTarget)
    expect(articleResult).toEqual({
      message: "Rewrite #Architecture with clearer steps",
      targetOverride: {
        kind: "node",
        nodeId: "sec-1",
        title: "Architecture",
      },
    })

    const selectionResult = extractComposerSubmission(doc, selectionTarget)
    expect(selectionResult?.targetOverride).toBeUndefined()
    expect(selectionResult?.message).toBe(
      [
        "Rewrite #Architecture with clearer steps",
        "[Referenced Blueprint Sections]",
        '- "Architecture" (nodeId: sec-1)',
      ].join("\n\n")
    )
  })

  it("appends deduplicated [Referenced Blueprint Sections] for multiple #section chips and preserves hardBreaks", () => {
    const doc = makeDoc([
      [
        textNode("Compare "),
        chipNode("#", "sec-1", "Intro"),
        textNode(" and "),
        chipNode("#", "sec-2", "Benchmarks"),
        textNode(" "),
        chipNode("#", "sec-1", "Intro"),
        hardBreakNode(),
        textNode("Align terminology."),
      ],
    ])

    const result = extractComposerSubmission(doc, articleTarget)
    expect(result?.targetOverride).toBeUndefined()
    expect(result?.message).toBe(
      [
        "Compare #Intro and #Benchmarks #Intro\nAlign terminology.",
        "[Referenced Blueprint Sections]",
        '- "Intro" (nodeId: sec-1)',
        '- "Benchmarks" (nodeId: sec-2)',
      ].join("\n\n")
    )
  })

  it("hides Blueprint slash commands and uses plain-file tool guidance when workspaceInitialized is false", () => {
    const plainCommands = filterChatCommands("", { workspaceInitialized: false }).map(cmd => cmd.id)
    expect(plainCommands).toEqual(["de-slop", "analyze", "tighten", "help"])
    expect(plainCommands).not.toContain("outline")
    expect(plainCommands).not.toContain("generate-all")
    expect(plainCommands).not.toContain("smooth-transitions")

    const outlineText = extractComposerSubmission(makeDoc([[textNode("/outline")]]), articleTarget, {
      workspaceInitialized: false,
    })
    expect(outlineText?.action).toBeUndefined()
    expect(outlineText?.message).toBe("/outline")

    const tighten = extractComposerSubmission(makeDoc([[textNode("/tighten")]]), articleTarget, {
      workspaceInitialized: false,
    })
    expect(tighten?.action).toEqual({ kind: "tighten", label: "/tighten", subject: "Full file" })
    expect(tighten?.message).toContain("propose_selection_edit")
    expect(tighten?.message).not.toContain("get_blueprint")
    expect(tighten?.message).not.toContain("propose_section_edit")
  })
})

function stateAtEnd(nodes: ProseMirrorNode[]): EditorState {
  const doc = makeDoc([nodes])
  return EditorState.create({ doc, selection: TextSelection.atEnd(doc) })
}

describe("chat-composer ProseMirror suggestion triggers", () => {
  it("matches leading / commands at paragraph start or after hardBreak, but ignores mid-line slashes", () => {
    const startState = stateAtEnd([textNode("/tig")])
    expect(detectSuggestionTrigger(startState, { workspaceInitialized: true })).toEqual({
      kind: "command",
      char: "/",
      query: "tig",
      from: 1,
      to: 5,
    })

    const afterBreakState = stateAtEnd([textNode("line 1"), hardBreakNode(), textNode("/he")])
    expect(detectSuggestionTrigger(afterBreakState, { workspaceInitialized: true })).toEqual({
      kind: "command",
      char: "/",
      query: "he",
      from: 8,
      to: 11,
    })

    const midLineState = stateAtEnd([textNode("ask /help")])
    expect(detectSuggestionTrigger(midLineState, { workspaceInitialized: true })).toBeNull()
  })

  it("matches $ skills and # sections after whitespace and suppresses # in plain Markdown mode", () => {
    const skillState = stateAtEnd([textNode("use $edi")])
    expect(detectSuggestionTrigger(skillState, { workspaceInitialized: true })).toEqual({
      kind: "skill",
      char: "$",
      query: "edi",
      from: 5,
      to: 9,
    })

    const sectionState = stateAtEnd([textNode("rewrite #int")])
    expect(detectSuggestionTrigger(sectionState, { workspaceInitialized: true })).toEqual({
      kind: "section",
      char: "#",
      query: "int",
      from: 9,
      to: 13,
    })

    expect(detectSuggestionTrigger(sectionState, { workspaceInitialized: false })).toBeNull()
    const midWordHash = stateAtEnd([textNode("foo#bar")])
    const midWordDollar = stateAtEnd([textNode("cost$5")])
    expect(detectSuggestionTrigger(midWordHash, { workspaceInitialized: true })).toBeNull()
    expect(detectSuggestionTrigger(midWordDollar, { workspaceInitialized: true })).toBeNull()
  })
})
