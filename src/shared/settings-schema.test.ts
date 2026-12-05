import { describe, expect, it } from "vitest"
import { THEME_IDS } from "./domain-types.js"
import {
  createDefaultStudioSettings,
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_THEME_ID,
  EDITOR_FONT_CSS,
  EDITOR_MONO_FONT_CSS,
  getBootThemeConfig,
  LIGHT_THEME_IDS,
  mergeStudioSettings,
  normalizeUiScale,
  parseSettingsPatch,
  PROSE_WIDTH_CSS,
  resolveContentFontSizePreset,
  resolveLegacyThemeId,
  SettingsValidationError,
  stepUiScale,
  UI_FONT_CSS,
  UI_SCALE_STEPS,
} from "./settings-schema.js"
import {
  DEFAULT_STUDIO_SETTINGS as CLIENT_DEFAULT_SETTINGS,
  DEFAULT_THEME_ID as CLIENT_DEFAULT_THEME_ID,
  LIGHT_THEMES,
} from "../client/lib/themes/themes.js"
import { AppError } from "../server/lib/app-error.js"
import {
  createDefaultStudioSettings as createServerDefaultSettings,
  parseSettingsPatch as parseServerSettingsPatch,
} from "../server/studio/settings-service.js"

describe("settings-schema canonical defaults & boot config", () => {
  it("exposes nord as default theme and loreloom-light as default light theme across shared, server, and client", () => {
    expect(DEFAULT_THEME_ID).toBe("nord")
    expect(DEFAULT_LIGHT_THEME_ID).toBe("loreloom-light")
    expect(CLIENT_DEFAULT_THEME_ID).toBe(DEFAULT_THEME_ID)

    const fresh = createDefaultStudioSettings()
    expect(fresh).toEqual(DEFAULT_STUDIO_SETTINGS)
    expect(fresh).toEqual(createServerDefaultSettings())
    expect(fresh).toEqual(CLIENT_DEFAULT_SETTINGS)
    expect(fresh.updates.checkOnStartup).toBe(false)
    expect(fresh.agent.enrichModelsFromCatalog).toBe(false)

    // Mutating a fresh copy must not pollute DEFAULT_STUDIO_SETTINGS.
    fresh.editor.fontSize = 20
    fresh.agent.disabledProviders.push("openai")
    expect(DEFAULT_STUDIO_SETTINGS.editor.fontSize).toBe(16)
    expect(DEFAULT_STUDIO_SETTINGS.agent.disabledProviders).toEqual([])
  })

  it("maps legacy theme aliases consistently to loreloom-light and nord", () => {
    expect(resolveLegacyThemeId("light")).toBe("loreloom-light")
    expect(resolveLegacyThemeId("dark")).toBe("nord")
    expect(resolveLegacyThemeId("tokyo-night")).toBe("tokyo-night")
    expect(resolveLegacyThemeId("unknown-theme")).toBeNull()
    expect(resolveLegacyThemeId(null)).toBeNull()
  })

  it("keeps getBootThemeConfig() aligned with THEME_IDS, LIGHT_THEME_IDS, and client theme definitions", () => {
    const boot = getBootThemeConfig()
    const clientLightIds = LIGHT_THEMES.map(theme => theme.id)

    expect(boot.defaultTheme).toBe("nord")
    expect(boot.defaultLightTheme).toBe("loreloom-light")
    expect(boot.validThemes).toEqual([...THEME_IDS])
    expect(boot.lightThemes).toEqual([...LIGHT_THEME_IDS])
    expect([...boot.lightThemes].toSorted()).toEqual([...clientLightIds].toSorted())
    expect(boot.legacyThemeAliases).toEqual({
      light: "loreloom-light",
      dark: "nord",
    })
    expect(boot.uiFontMap).toEqual(UI_FONT_CSS)
    expect(boot.fontMap).toEqual(EDITOR_FONT_CSS)
    expect(boot.monoFontMap).toEqual(EDITOR_MONO_FONT_CSS)
    expect(boot.widthMap).toEqual(PROSE_WIDTH_CSS)
    expect(boot.uiScaleSteps).toEqual([...UI_SCALE_STEPS])
    expect(boot.defaults).toMatchObject({
      uiScale: 100,
      uiFontFamily: "inter",
      fontFamily: "serif",
      monoFontFamily: "jetbrains",
      fontSize: 16,
      minFontSize: 14,
      maxFontSize: 20,
      proseWidth: "comfortable",
    })
  })

  it("normalizes and steps uiScale cleanly along the 50%–200% ladder and maps content font size presets", () => {
    expect(UI_SCALE_STEPS).toEqual([50, 67, 75, 90, 100, 110, 125, 133, 150, 167, 200])
    expect(normalizeUiScale(10)).toBe(50)
    expect(normalizeUiScale(66)).toBe(67)
    expect(normalizeUiScale(100)).toBe(100)
    expect(normalizeUiScale(166)).toBe(167)
    expect(normalizeUiScale(999)).toBe(200)
    expect(normalizeUiScale(Number.NaN)).toBe(100)

    expect(stepUiScale(50, -1)).toBe(50)
    expect(stepUiScale(50, 1)).toBe(67)
    expect(stepUiScale(100, 1)).toBe(110)
    expect(stepUiScale(100, -1)).toBe(90)
    expect(stepUiScale(200, 1)).toBe(200)

    expect(resolveContentFontSizePreset(14)).toBe("small")
    expect(resolveContentFontSizePreset(15)).toBe("medium")
    expect(resolveContentFontSizePreset(16)).toBe("medium")
    expect(resolveContentFontSizePreset(18)).toBe("large")
    expect(resolveContentFontSizePreset(20)).toBe("large")
  })
})

describe("settings-schema validation & merging", () => {
  it("coerces legacy narrow/wide proseWidth values to comfortable and ignores retired uiDensity on lenient loads", () => {
    const recovered = parseSettingsPatch(
      {
        theme: "catppuccin-latte",
        editor: {
          uiFontFamily: "system",
          fontFamily: "mono",
          monoFontFamily: "typewriter",
          fontSize: 18,
          proseWidth: "wide",
          uiDensity: "compact",
          uiScale: 125,
          diffReviewDisplay: "modal",
        },
      },
      { strict: false }
    )

    expect(recovered).toEqual({
      theme: "catppuccin-latte",
      editor: {
        uiFontFamily: "system",
        fontFamily: "mono",
        monoFontFamily: "typewriter",
        fontSize: 18,
        proseWidth: "comfortable",
        uiScale: 125,
        diffReviewDisplay: "modal",
      },
    })

    // Server wrapper maps SettingsValidationError into HTTP 400 AppError with VALIDATION_ERROR code.
    let thrown: unknown = null
    try {
      parseServerSettingsPatch({ theme: "invalid-theme" }, { strict: true })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(AppError)
    expect((thrown as AppError).statusCode).toBe(400)
    expect((thrown as AppError).code).toBe("VALIDATION_ERROR")
  })

  it("clamps fontSize, rejects credentialed or non-http URLs, and normalizes arrays", () => {
    const parsed = parseSettingsPatch(
      {
        theme: "tokyo-night",
        editor: { fontSize: 99, diffReviewDisplay: "drawer", uiFontFamily: "mono" },
        agent: {
          opencodeUrlOverride: "  http://127.0.0.1:4096///  ",
          disabledProviders: [" OpenAI ", "openai", "ANTHROPIC"],
          enabledSkillIds: [" local:a ", "local:a", "local:B"],
          customSystemInstructions: "  Be direct.  ",
        },
        updates: {
          dismissedVersion: "  v0.4.0  ",
        },
      },
      { strict: true }
    )

    expect(parsed).toEqual({
      theme: "tokyo-night",
      editor: { fontSize: 20, diffReviewDisplay: "drawer", uiFontFamily: "mono" },
      agent: {
        opencodeUrlOverride: "http://127.0.0.1:4096",
        disabledProviders: ["openai", "anthropic"],
        enabledSkillIds: ["local:a", "local:B"],
        customSystemInstructions: "Be direct.",
      },
      updates: {
        dismissedVersion: "0.4.0",
      },
    })

    expect(() =>
      parseSettingsPatch({ agent: { opencodeUrlOverride: "http://user:pass@127.0.0.1:4096" } }, { strict: true })
    ).toThrow(SettingsValidationError)

    expect(() =>
      parseSettingsPatch({ agent: { opencodeUrlOverride: "file:///etc/passwd" } }, { strict: true })
    ).toThrow(SettingsValidationError)
  })

  it("defaults sourceWordWrap on and validates it like the other editor booleans", () => {
    expect(DEFAULT_STUDIO_SETTINGS.editor).toMatchObject({ sourceWordWrap: true })
    expect(createDefaultStudioSettings().editor).toMatchObject({ sourceWordWrap: true })

    for (const strict of [true, false]) {
      expect(parseSettingsPatch({ editor: { sourceWordWrap: false } }, { strict })).toEqual({
        editor: { sourceWordWrap: false },
      })
    }

    expect(() => parseSettingsPatch({ editor: { sourceWordWrap: "no" } }, { strict: true })).toThrow(
      SettingsValidationError
    )
    // Lenient loads (disk/cache) drop the bad value so the factory default still applies.
    expect(parseSettingsPatch({ editor: { sourceWordWrap: 1 } }, { strict: false })).toEqual({})
  })

  it("deep-merges settings without mutating inputs", () => {
    const base = createDefaultStudioSettings()
    const merged = mergeStudioSettings(
      base,
      { theme: "dracula", editor: { fontSize: 18 }, agent: { disabledProviders: ["openai"] } },
      { editor: { proseWidth: "full", diffReviewDisplay: "modal" } }
    )

    expect(merged.theme).toBe("dracula")
    expect(merged.editor.fontSize).toBe(18)
    expect(merged.editor.proseWidth).toBe("full")
    expect(merged.editor.diffReviewDisplay).toBe("modal")
    expect(merged.agent.disabledProviders).toEqual(["openai"])
    expect(base.theme).toBe("nord")
    expect(base.editor.fontSize).toBe(16)
    expect(base.editor.proseWidth).toBe("comfortable")
  })
})
