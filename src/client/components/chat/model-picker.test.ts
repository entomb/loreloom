import { describe, expect, it } from "vitest"
import type { AgentModelOption } from "@shared/domain-types"
import { filterPickerModels, selectRecommendedModels } from "./model-picker"

function makeModel(
  overrides: Partial<AgentModelOption> & Pick<AgentModelOption, "modelID" | "name">
): AgentModelOption {
  return {
    providerID: "opencode",
    providerName: "OpenCode",
    free: false,
    releaseDate: "2026-03-01",
    family: "Other",
    rawFamily: null,
    status: "active",
    reasoning: false,
    supportsTools: true,
    ...overrides,
  }
}

describe("model-picker helpers", () => {
  it("excludes fable and astra models from Recommended so real Claude and GPT models win", () => {
    const models: AgentModelOption[] = [
      makeModel({
        modelID: "claude-fable-4-6",
        name: "Claude Fable 4.6",
        family: "Claude",
        rawFamily: "claude-fable",
        releaseDate: "2026-04-01",
      }),
      makeModel({
        modelID: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        family: "Claude",
        rawFamily: "claude-sonnet",
        releaseDate: "2026-03-15",
      }),
      makeModel({
        modelID: "gpt-5.4-astra",
        name: "GPT-5.4 Astra",
        family: "GPT",
        rawFamily: "gpt-astra",
        releaseDate: "2026-04-01",
      }),
      makeModel({
        modelID: "gpt-5.4",
        name: "GPT-5.4",
        family: "GPT",
        rawFamily: "gpt",
        releaseDate: "2026-03-10",
      }),
      makeModel({
        modelID: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        family: "Gemini",
        releaseDate: "2026-03-05",
      }),
    ]

    const recommended = selectRecommendedModels(models, new Set())
    expect(recommended.map(item => item.modelID)).toEqual(["claude-sonnet-4-6", "gpt-5.4", "gemini-2.5-pro"])
    // Main catalog still retains fable/astra models when not searching or when searching.
    expect(filterPickerModels(models, "all", false).map(item => item.modelID)).toContain("claude-fable-4-6")
    expect(filterPickerModels(models, "all", true).map(item => item.modelID)).toContain("gpt-5.4-astra")
  })

  it("guarantees at least one HY/MiniMax/Kimi/GLM model in Recommended when top 6 would otherwise crowd them out", () => {
    const models: AgentModelOption[] = [
      makeModel({
        modelID: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        family: "Claude",
        releaseDate: "2026-03-20",
      }),
      makeModel({ modelID: "gpt-5.4", name: "GPT-5.4", family: "GPT", releaseDate: "2026-03-18" }),
      makeModel({ modelID: "gemini-2.5-pro", name: "Gemini 2.5 Pro", family: "Gemini", releaseDate: "2026-03-16" }),
      makeModel({ modelID: "deepseek-r2", name: "DeepSeek R2", family: "DeepSeek", releaseDate: "2026-03-14" }),
      makeModel({ modelID: "qwen-3.5", name: "Qwen 3.5", family: "Qwen", releaseDate: "2026-03-12" }),
      makeModel({ modelID: "grok-4", name: "Grok 4", family: "Grok", releaseDate: "2026-03-10" }),
      makeModel({
        modelID: "glm-5.3-flash",
        name: "GLM 5.3 Flash",
        family: "GLM",
        free: true,
        releaseDate: "2026-03-05",
      }),
      makeModel({
        modelID: "hy4-flash-free",
        name: "HY 4 Flash",
        family: "HY",
        rawFamily: "hy-flash-free",
        free: true,
        releaseDate: null,
      }),
      makeModel({
        modelID: "minimax-m3.1-flash-free",
        name: "MiniMax M3.1 Flash",
        family: "MiniMax",
        free: true,
        releaseDate: null,
      }),
      makeModel({
        modelID: "kimi-k3.1-pro",
        name: "Kimi K3.1 Pro",
        family: "Kimi",
        releaseDate: null,
      }),
    ]

    const recommended = selectRecommendedModels(models, new Set())
    expect(recommended).toHaveLength(6)
    expect(recommended.map(item => item.modelID)).toEqual([
      "claude-sonnet-4-6",
      "gpt-5.4",
      "gemini-2.5-pro",
      "deepseek-r2",
      "qwen-3.5",
      "glm-5.3-flash",
    ])
  })

  it("picks the newest undated HY/MiniMax/Kimi/GLM model when none have release dates", () => {
    const models: AgentModelOption[] = [
      makeModel({
        modelID: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        family: "Claude",
        releaseDate: "2026-03-20",
      }),
      makeModel({ modelID: "gpt-5.4", name: "GPT-5.4", family: "GPT", releaseDate: "2026-03-18" }),
      makeModel({ modelID: "gemini-2.5-pro", name: "Gemini 2.5 Pro", family: "Gemini", releaseDate: "2026-03-16" }),
      makeModel({ modelID: "deepseek-r2", name: "DeepSeek R2", family: "DeepSeek", releaseDate: "2026-03-14" }),
      makeModel({ modelID: "qwen-3.5", name: "Qwen 3.5", family: "Qwen", releaseDate: "2026-03-12" }),
      makeModel({ modelID: "grok-4", name: "Grok 4", family: "Grok", releaseDate: "2026-03-10" }),
      makeModel({
        modelID: "hy4-flash-free",
        name: "HY 4 Flash",
        family: "HY",
        free: true,
        releaseDate: null,
      }),
    ]

    const recommended = selectRecommendedModels(models, new Set())
    expect(recommended).toHaveLength(6)
    expect(recommended[5]?.modelID).toBe("hy4-flash-free")
  })

  it("filters models with All, Free, and Flash chips", () => {
    const models: AgentModelOption[] = [
      makeModel({ modelID: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", family: "Claude", free: false }),
      makeModel({ modelID: "hy4-flash-free", name: "HY 4 Flash", family: "HY", free: true }),
      makeModel({ modelID: "gemini-2.5-flash", name: "Gemini 2.5 Flash", family: "Gemini", free: false }),
      makeModel({
        modelID: "claude-old",
        name: "Claude Old",
        family: "Claude",
        free: true,
        status: "deprecated",
      }),
    ]

    expect(filterPickerModels(models, "all", false).map(item => item.modelID)).toEqual([
      "claude-sonnet-4-6",
      "hy4-flash-free",
      "gemini-2.5-flash",
    ])
    expect(filterPickerModels(models, "free", false).map(item => item.modelID)).toEqual(["hy4-flash-free"])
    expect(filterPickerModels(models, "flash", false).map(item => item.modelID)).toEqual([
      "hy4-flash-free",
      "gemini-2.5-flash",
    ])
    expect(filterPickerModels(models, "free", true).map(item => item.modelID)).toEqual(["hy4-flash-free", "claude-old"])
  })
})
