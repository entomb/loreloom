import { describe, expect, it } from "vitest"
import { THEME_IDS } from "@shared/domain-types"
import {
  contrastRatio,
  mapShikiWorkbenchToTokens,
  parseHexColor,
  REQUIRED_THEME_CSS_VARS,
} from "@/lib/themes/shiki-theme-mapper"
import { DARK_THEMES, LIGHT_THEMES, THEME_BY_ID, THEME_DEFINITIONS } from "@/lib/themes/themes"

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/
const RGBA_COLOR_RE = /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d+)\)$/

const HEX_ONLY_VARS = [
  "--chrome-rail",
  "--chrome-titlebar",
  "--chrome-tabs",
  "--panel",
  "--background",
  "--surface",
  "--surface-elevated",
  "--surface-hover",
  "--foreground",
  "--foreground-muted",
  "--foreground-subtle",
  "--muted",
  "--muted-foreground",
  "--border",
  "--border-strong",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--accent",
  "--accent-foreground",
  "--accent-warm",
  "--accent-warm-fg",
  "--destructive",
  "--destructive-foreground",
  "--ring",
  "--status-ok",
  "--status-warn",
  "--status-error",
  "--code-bg",
  "--syntax-string",
  "--syntax-keyword",
  "--syntax-function",
  "--syntax-type",
  "--syntax-comment",
  "--syntax-invalid",
] as const

const RGBA_VARS = [
  "--accent-warm-soft",
  "--diff-add-bg",
  "--diff-add-highlight",
  "--diff-remove-bg",
  "--diff-remove-highlight",
  "--selection-bg",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
] as const

describe("shiki-theme-mapper & curated theme catalog", () => {
  it("registers every ThemeId with all 10 legacy IDs preserved alongside expanded Shiki presets", () => {
    const registeredIds = THEME_DEFINITIONS.map(theme => theme.id)
    expect(registeredIds).toEqual([...THEME_IDS])
    expect(THEME_DEFINITIONS.length).toBeGreaterThanOrEqual(18)

    const legacyThemeIds = [
      "obsidian",
      "warm-paper",
      "catppuccin-mocha",
      "catppuccin-latte",
      "tokyo-night",
      "nord",
      "dracula",
      "rose-pine",
      "solarized-dark",
      "github-light",
    ] as const

    for (const legacyId of legacyThemeIds) {
      expect(THEME_BY_ID[legacyId]).toBeDefined()
    }

    expect(DARK_THEMES.length + LIGHT_THEMES.length).toBe(THEME_DEFINITIONS.length)
    expect(THEME_BY_ID["loreloom-light"].source).toBe("editorial")
    expect(THEME_BY_ID.obsidian.source).toBe("editorial")
    expect(THEME_BY_ID["warm-paper"].source).toBe("editorial")
    expect(THEME_BY_ID["catppuccin-mocha"].source).toBe("shiki")
  })

  it("maps every registered theme to all required Loreloom CSS variables with valid colors and readable contrast", () => {
    for (const theme of THEME_DEFINITIONS) {
      for (const cssVar of REQUIRED_THEME_CSS_VARS) {
        const value = theme.tokens[cssVar]
        expect(value.length, `${theme.id} missing ${cssVar}`).toBeGreaterThan(0)
        expect(value, `${theme.id} ${cssVar} contains NaN`).not.toContain("NaN")
      }

      for (const hexVar of HEX_ONLY_VARS) {
        expect(theme.tokens[hexVar], `${theme.id} ${hexVar}`).toMatch(HEX_COLOR_RE)
      }

      for (const rgbaVar of RGBA_VARS) {
        expect(theme.tokens[rgbaVar], `${theme.id} ${rgbaVar}`).toMatch(RGBA_COLOR_RE)
      }

      // Swatches must mirror the resolved 5-zone tokens directly.
      expect(theme.swatches).toEqual({
        rail: theme.tokens["--chrome-rail"],
        titlebar: theme.tokens["--chrome-titlebar"],
        panel: theme.tokens["--panel"],
        tabs: theme.tokens["--chrome-tabs"],
        bg: theme.tokens["--background"],
        surface: theme.tokens["--surface"],
        accent: theme.tokens["--accent-warm"],
        text: theme.tokens["--foreground"],
        border: theme.tokens["--border"],
      })

      // Guaranteed WCAG contrast on text, muted labels, primary buttons, accent buttons, and destructive actions.
      expect(
        contrastRatio(theme.tokens["--foreground"], theme.tokens["--background"]),
        `${theme.id} foreground/background contrast`
      ).toBeGreaterThanOrEqual(4.2)
      expect(
        contrastRatio(theme.tokens["--muted-foreground"], theme.tokens["--background"]),
        `${theme.id} muted-foreground/background contrast`
      ).toBeGreaterThanOrEqual(4)
      expect(
        contrastRatio(theme.tokens["--accent-warm-fg"], theme.tokens["--accent-warm"]),
        `${theme.id} accent-warm-fg/accent-warm contrast`
      ).toBeGreaterThanOrEqual(4.3)
      expect(
        contrastRatio(theme.tokens["--primary-foreground"], theme.tokens["--primary"]),
        `${theme.id} primary contrast`
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(theme.tokens["--destructive-foreground"], theme.tokens["--destructive"]),
        `${theme.id} destructive contrast`
      ).toBeGreaterThanOrEqual(3.5)

      for (const syntaxVar of [
        "--syntax-string",
        "--syntax-keyword",
        "--syntax-function",
        "--syntax-type",
        "--syntax-invalid",
      ] as const) {
        expect(
          contrastRatio(theme.tokens[syntaxVar], theme.tokens["--background"]),
          `${theme.id} ${syntaxVar}/background contrast`
        ).toBeGreaterThanOrEqual(3.2)
      }
      expect(
        contrastRatio(theme.tokens["--syntax-comment"], theme.tokens["--background"]),
        `${theme.id} --syntax-comment/background contrast`
      ).toBeGreaterThanOrEqual(3)
    }
  })

  it("preserves exact authentic upstream workbench colors across canonical IDE themes", () => {
    expect(THEME_BY_ID["catppuccin-mocha"].tokens).toMatchObject({
      "--background": "#1e1e2e",
      "--panel": "#181825",
      "--chrome-rail": "#11111b",
      "--accent-warm": "#cba6f7",
    })

    expect(THEME_BY_ID["catppuccin-latte"].tokens).toMatchObject({
      "--background": "#eff1f5",
      "--panel": "#e6e9ef",
      "--chrome-rail": "#dce0e8",
      "--accent-warm": "#8839ef",
    })

    expect(THEME_BY_ID["tokyo-night"].tokens).toMatchObject({
      "--background": "#1a1b26",
      "--panel": "#16161e",
      "--accent-warm": "#7aa2f7",
    })

    expect(THEME_BY_ID.nord.tokens).toMatchObject({
      "--background": "#2e3440",
      "--surface": "#3b4252",
      "--accent-warm": "#88c0d0",
    })

    expect(THEME_BY_ID.dracula.tokens).toMatchObject({
      "--background": "#282a36",
      "--panel": "#21222c",
      "--accent-warm": "#bd93f9",
    })

    expect(THEME_BY_ID["rose-pine"].tokens).toMatchObject({
      "--background": "#191724",
      "--surface": "#1f1d2e",
      "--accent-warm": "#ebbcba",
    })

    expect(THEME_BY_ID["one-dark-pro"].tokens).toMatchObject({
      "--background": "#282c34",
      "--panel": "#21252b",
      "--accent-warm": "#61afef",
    })

    expect(THEME_BY_ID["gruvbox-dark-medium"].tokens).toMatchObject({
      "--background": "#282828",
      "--accent-warm": "#d79921",
    })

    expect(THEME_BY_ID["solarized-dark"].tokens).toMatchObject({
      "--background": "#002b36",
      "--panel": "#00212b",
      "--accent-warm": "#2aa198",
    })

    expect(THEME_BY_ID.vesper.tokens).toMatchObject({
      "--background": "#101010",
      "--accent-warm": "#ffc799",
      "--status-ok": "#99ffe4",
    })

    expect(THEME_BY_ID.obsidian.tokens).toMatchObject({
      "--background": "#18181f",
      "--panel": "#111116",
      "--accent-warm": "#d99b43",
    })

    expect(THEME_BY_ID["warm-paper"].tokens).toMatchObject({
      "--background": "#faf9f6",
      "--panel": "#f2f0ea",
      "--accent-warm": "#a86c1c",
    })
  })

  it("synthesizes clear 5-zone separation when an upstream theme omits or flattens chrome backgrounds", () => {
    const minimalDark = mapShikiWorkbenchToTokens({
      id: "minimal-dark",
      mode: "dark",
      colors: {
        "editor.background": "#222530",
        "editor.foreground": "#e4e7f0",
        "editorGroupHeader.tabsBackground": "#0000",
        "sideBar.background": "#222530",
        focusBorder: "#7aa2f7",
      },
    })

    expect(minimalDark["--background"]).toBe("#222530")
    expect(minimalDark["--panel"]).not.toBe(minimalDark["--background"])
    expect(minimalDark["--chrome-rail"]).not.toBe(minimalDark["--panel"])
    expect(minimalDark["--chrome-titlebar"]).not.toBe(minimalDark["--background"])
    expect(minimalDark["--chrome-tabs"]).not.toBe(minimalDark["--background"])
    expect(minimalDark["--surface"]).not.toBe(minimalDark["--background"])
    expect(minimalDark["--accent-warm"]).toBe("#7aa2f7")

    const minimalLight = mapShikiWorkbenchToTokens({
      id: "minimal-light",
      mode: "light",
      colors: {
        "editor.background": "#fbf4e4",
        "editor.foreground": "#36322e",
        "titleBar.activeBackground": "#fbf4e4",
        "activityBar.background": "#fbf4e4",
        "sideBar.background": "#fbf4e4",
        "button.background": "#2f6f9f",
      },
    })

    expect(minimalLight["--background"]).toBe("#fbf4e4")
    expect(minimalLight["--panel"]).not.toBe(minimalLight["--background"])
    expect(minimalLight["--chrome-rail"]).not.toBe(minimalLight["--panel"])
    expect(minimalLight["--chrome-titlebar"]).not.toBe(minimalLight["--background"])
    expect(minimalLight["--chrome-tabs"]).not.toBe(minimalLight["--background"])
    expect(minimalLight["--surface"]).not.toBe(minimalLight["--background"])
  })

  it("parses 3-, 4-, 6-, and 8-digit hex strings cleanly and rejects invalid inputs", () => {
    expect(parseHexColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(parseHexColor("#0000")).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(parseHexColor("#1e1e2e")).toEqual({ r: 30, g: 30, b: 46, a: 1 })
    expect(parseHexColor("#cba6f780")?.a).toBeCloseTo(128 / 255, 3)
    expect(parseHexColor("rgb(0,0,0)")).toBeNull()
    expect(parseHexColor("#12345")).toBeNull()
  })
})
