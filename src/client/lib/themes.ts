import type { EditorFontFamily, ProseWidth, StudioSettings, ThemeId } from "@shared/domain-types"

export type ThemeAppearanceMode = "dark" | "light"

export interface ThemeSwatchPalette {
  bg: string
  panel: string
  surface: string
  accent: string
  text: string
  border: string
}

export interface ThemeDefinition {
  id: ThemeId
  name: string
  mode: ThemeAppearanceMode
  description: string
  swatches: ThemeSwatchPalette
}

export const DEFAULT_THEME_ID: ThemeId = "obsidian"

export const SETTINGS_CACHE_STORAGE_KEY = "loreloom-settings-cache"
export const LEGACY_THEME_STORAGE_KEY = "loreloom-theme"

export const THEME_DEFINITIONS: readonly ThemeDefinition[] = [
  {
    id: "obsidian",
    name: "Obsidian",
    mode: "dark",
    description: "Warm editorial charcoal with antique gold highlights",
    swatches: {
      bg: "#18181f",
      panel: "#111116",
      surface: "#21212a",
      accent: "#d99b43",
      text: "#ededef",
      border: "#2a2a35",
    },
  },
  {
    id: "warm-paper",
    name: "Warm Paper",
    mode: "light",
    description: "Archival cream paper with burnished amber ink",
    swatches: {
      bg: "#faf9f6",
      panel: "#f2f0eb",
      surface: "#ffffff",
      accent: "#a86c1c",
      text: "#18181b",
      border: "#e2dfd7",
    },
  },
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    mode: "dark",
    description: "Soothing pastel dark with soft mauve accents",
    swatches: {
      bg: "#1e1e2e",
      panel: "#181825",
      surface: "#313244",
      accent: "#cba6f7",
      text: "#cdd6f4",
      border: "#45475a",
    },
  },
  {
    id: "catppuccin-latte",
    name: "Catppuccin Latte",
    mode: "light",
    description: "Gentle daylight pastel with crisp violet accents",
    swatches: {
      bg: "#eff1f5",
      panel: "#e6e9ef",
      surface: "#ffffff",
      accent: "#8839ef",
      text: "#4c4f69",
      border: "#ccd0da",
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    mode: "dark",
    description: "Midnight indigo studio lit by luminous sky blue",
    swatches: {
      bg: "#1a1b26",
      panel: "#16161e",
      surface: "#24283b",
      accent: "#7aa2f7",
      text: "#c0caf5",
      border: "#2f3549",
    },
  },
  {
    id: "nord",
    name: "Nord",
    mode: "dark",
    description: "Arctic polar night surfaces with calm frost cyan",
    swatches: {
      bg: "#2e3440",
      panel: "#272c36",
      surface: "#3b4252",
      accent: "#88c0d0",
      text: "#eceff4",
      border: "#434c5e",
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    mode: "dark",
    description: "High-contrast slate night with vivid orchid purple",
    swatches: {
      bg: "#282a36",
      panel: "#21222c",
      surface: "#343746",
      accent: "#bd93f9",
      text: "#f8f8f2",
      border: "#44475a",
    },
  },
  {
    id: "rose-pine",
    name: "Rosé Pine",
    mode: "dark",
    description: "Soho twilight plum with muted rose and pine tones",
    swatches: {
      bg: "#201d31",
      panel: "#171525",
      surface: "#28243d",
      accent: "#ebbcba",
      text: "#e0def4",
      border: "#3a3654",
    },
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    mode: "dark",
    description: "Precision deep teal palette with warm gold focus",
    swatches: {
      bg: "#04303d",
      panel: "#002530",
      surface: "#093b49",
      accent: "#cb9924",
      text: "#eee8d5",
      border: "#194f5d",
    },
  },
  {
    id: "github-light",
    name: "GitHub Light",
    mode: "light",
    description: "Clean neutral white workspace with classic cobalt blue",
    swatches: {
      bg: "#fbfcfd",
      panel: "#f4f6f9",
      surface: "#ffffff",
      accent: "#0969da",
      text: "#1f2328",
      border: "#d0d7de",
    },
  },
]

export const THEME_BY_ID: Record<ThemeId, ThemeDefinition> = Object.fromEntries(
  THEME_DEFINITIONS.map(theme => [theme.id, theme])
) as Record<ThemeId, ThemeDefinition>

export const DARK_THEMES: readonly ThemeDefinition[] = THEME_DEFINITIONS.filter(theme => theme.mode === "dark")
export const LIGHT_THEMES: readonly ThemeDefinition[] = THEME_DEFINITIONS.filter(theme => theme.mode === "light")

export const PROSE_WIDTH_CSS: Record<ProseWidth, string> = {
  narrow: "64ch",
  comfortable: "72ch",
  wide: "88ch",
  full: "100%",
}

export const EDITOR_FONT_CSS: Record<EditorFontFamily, string> = {
  serif: "var(--font-serif)",
  sans: "var(--font-sans)",
  mono: "var(--font-mono)",
}

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
  theme: DEFAULT_THEME_ID,
  editor: {
    fontFamily: "serif",
    fontSize: 16,
    proseWidth: "comfortable",
    uiDensity: "comfortable",
    showSourceLineNumbers: true,
    autosaveEnabled: true,
    autosaveDelayMs: 1200,
    defaultView: "blueprint",
    defaultDiffLayout: "unified",
    autoCheckpointOnSave: false,
  },
  agent: {
    defaultModel: null,
    pinnedModels: [],
    disabledProviders: [],
    enabledSkillIds: [],
    customSystemInstructions: "",
    opencodeBinaryOverride: "",
    opencodeUrlOverride: "",
  },
}

/** Type guard verifying that an arbitrary string is a supported curated Loreloom ThemeId. */
export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && Object.hasOwn(THEME_BY_ID, value)
}

/** Returns metadata for a ThemeId, falling back safely to Obsidian. */
export function getThemeDefinition(themeId: ThemeId): ThemeDefinition {
  return THEME_BY_ID[themeId] ?? THEME_BY_ID[DEFAULT_THEME_ID]
}

/** Applies active theme, appearance mode, UI density, and editor CSS variables to `document.documentElement`. */
export function applyStudioSettingsToDocument(settings: StudioSettings): void {
  const root = document.documentElement
  const definition = getThemeDefinition(settings.theme)
  const clampedFontSize = Math.max(14, Math.min(20, Math.round(settings.editor.fontSize)))

  root.dataset.theme = definition.id
  root.dataset.mode = definition.mode
  root.dataset.density = settings.editor.uiDensity
  root.classList.toggle("dark", definition.mode === "dark")

  root.style.setProperty("--editor-font-family", EDITOR_FONT_CSS[settings.editor.fontFamily] ?? EDITOR_FONT_CSS.serif)
  root.style.setProperty("--editor-font-size", `${clampedFontSize}px`)
  root.style.setProperty(
    "--editor-prose-max-width",
    PROSE_WIDTH_CSS[settings.editor.proseWidth] ?? PROSE_WIDTH_CSS.comfortable
  )
}
