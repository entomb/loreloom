import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { SettingsModal } from "@/components/settings/settings-modal"
import { HelpBrowser } from "@/help/help-browser"
import { makeTestStudioSettingsContext } from "@/test-utils/studio-context-fixtures"

describe("HelpBrowser reader", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders the outline and switches articles via outline, wiki links, and prev/next buttons", () => {
    render(<HelpBrowser />)

    const nav = screen.getByRole("navigation", { name: "Help sections" })
    expect(within(nav).getByRole("heading", { name: "Getting started" })).toBeDefined()
    expect(within(nav).getByRole("heading", { name: "AI & chat" })).toBeDefined()

    const articlePane = screen.getByRole("region", { name: "Help article" })
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Welcome to Loreloom" })).toBeDefined()

    // Navigate via an in-article wiki link.
    fireEvent.click(within(articlePane).getByRole("link", { name: "Set up AI" }))
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Set up AI" })).toBeDefined()

    // Navigate via Previous / Next footer buttons.
    fireEvent.click(screen.getByRole("button", { name: /^Previous article:/ }))
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Context files" })).toBeDefined()

    fireEvent.click(screen.getByRole("button", { name: /^Next article:/ }))
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Set up AI" })).toBeDefined()

    // Navigate via the sidebar outline.
    fireEvent.click(within(nav).getByRole("button", { name: "Review proposals" }))
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Review proposals" })).toBeDefined()
  })

  it("opens a deep-linked articleId and falls back to the first article for unknown ids", () => {
    render(<HelpBrowser articleId="ai-chat/review-proposals" />)
    const articlePane = screen.getByRole("region", { name: "Help article" })
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Review proposals" })).toBeDefined()

    cleanup()
    render(<HelpBrowser articleId="unknown/missing-article" />)
    const fallbackPane = screen.getByRole("region", { name: "Help article" })
    expect(within(fallbackPane).getByRole("heading", { level: 3, name: "Welcome to Loreloom" })).toBeDefined()
  })

  it("filters articles synchronously and shows an empty state when nothing matches", () => {
    render(<HelpBrowser />)

    const input = screen.getByRole("textbox", { name: "Search help articles" })
    fireEvent.change(input, { target: { value: "opencode" } })

    const resultsNav = screen.getByRole("navigation", { name: "Help search results" })
    fireEvent.click(within(resultsNav).getByRole("button", { name: /Set up AI/ }))

    const articlePane = screen.getByRole("region", { name: "Help article" })
    expect(within(articlePane).getByRole("heading", { level: 3, name: "Set up AI" })).toBeDefined()

    fireEvent.change(input, { target: { value: "zzzznonexistentterm" } })
    expect(screen.getByText(/No articles match/)).toBeDefined()

    // Clearing the query returns to the grouped outline.
    fireEvent.change(input, { target: { value: "" } })
    expect(screen.getByRole("navigation", { name: "Help sections" })).toBeDefined()
  })

  it("deep-links SettingsModal via initialSection help:<id> and resets when opening another section", () => {
    const studioCtx = makeTestStudioSettingsContext()
    const baseProps = {
      open: true,
      onOpenChange: () => {},
      settings: studioCtx.settingsController.settings,
      isSaving: false,
      error: null,
      agentStatus: null,
      isLoadingAgentStatus: false,
      isReconnectingAgent: false,
      skillsController: studioCtx.skillsController,
      updateController: studioCtx.updateController,
      appVersion: "0.4.6",
      onUpdateSettings: async () => {},
      onResetSettings: async () => {},
      onReconnectAgent: async () => {
        throw new Error("not used")
      },
      onClearError: () => {},
    }

    const { rerender } = render(<SettingsModal {...baseProps} initialSection="help:ai-chat/set-up-ai" />)
    expect(
      within(screen.getByRole("region", { name: "Help article" })).getByRole("heading", { level: 3, name: "Set up AI" })
    ).toBeDefined()

    rerender(<SettingsModal {...baseProps} initialSection="help:ai-chat/review-proposals" />)
    expect(
      within(screen.getByRole("region", { name: "Help article" })).getByRole("heading", {
        level: 3,
        name: "Review proposals",
      })
    ).toBeDefined()

    rerender(<SettingsModal {...baseProps} initialSection="appearance" />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    expect(
      within(screen.getByRole("region", { name: "Help article" })).getByRole("heading", {
        level: 3,
        name: "Welcome to Loreloom",
      })
    ).toBeDefined()
  })
})
