import { describe, expect, it } from "vitest"
import type { DiscoveredSkill } from "@shared/domain-types"
import { filterSkillsForQuery, getSuggestionEmptyMessage } from "./chat-composer"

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
