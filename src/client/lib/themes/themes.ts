import type { StudioSettings, ThemeId } from "@shared/domain-types"
import {
  clampEditorFontSize,
  DEFAULT_THEME_ID,
  EDITOR_FONT_CSS,
  EDITOR_MONO_FONT_CSS,
  isValidThemeId,
  normalizeUiScale,
  PROSE_WIDTH_CSS,
  THEME_VARS_CACHE_STORAGE_KEY,
  UI_FONT_CSS,
} from "@shared/settings-schema"
import { getDesktopBridge } from "@/lib/desktop-bridge"
import type { ShikiThemeId } from "@/lib/themes/shiki-palettes"
import { SHIKI_WORKBENCH_PALETTES } from "@/lib/themes/shiki-palettes"
import type { ResolvedThemeTokens, ShikiThemeMapOptions } from "@/lib/themes/shiki-theme-mapper"
import { mapShikiWorkbenchToTokens, REQUIRED_THEME_CSS_VARS } from "@/lib/themes/shiki-theme-mapper"

export type ThemeAppearanceMode = "dark" | "light"
export type ThemeSource = "editorial" | "shiki"

export interface ThemeSwatchPalette {
  rail: string
  titlebar: string
  panel: string
  tabs: string
  bg: string
  surface: string
  accent: string
  text: string
  border: string
}

export interface ThemeDefinition {
  id: ThemeId
  name: string
  mode: ThemeAppearanceMode
  source: ThemeSource
  description: string
  tokens: ResolvedThemeTokens
  swatches: ThemeSwatchPalette
}

export {
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_THEME_ID,
  EDITOR_FONT_CSS,
  EDITOR_MONO_FONT_CSS,
  LEGACY_THEME_STORAGE_KEY,
  PROSE_WIDTH_CSS,
  SETTINGS_CACHE_STORAGE_KEY,
  THEME_VARS_CACHE_STORAGE_KEY,
  UI_FONT_CSS,
} from "@shared/settings-schema"

/** Curated Editorial light signature palette (Loreloom Light: crisp linen paper with deep indigo ink, terracotta & sage). */
const LORELOOM_LIGHT_TOKENS: ResolvedThemeTokens = {
  "--chrome-rail": "#e6dfd4",
  "--chrome-titlebar": "#ede7dd",
  "--chrome-tabs": "#f0ebe2",
  "--panel": "#f2ede4",
  "--background": "#fbf9f5",
  "--surface": "#ffffff",
  "--surface-elevated": "#ffffff",
  "--surface-hover": "#ede7dc",
  "--foreground": "#1d2436",
  "--foreground-muted": "#556078",
  "--foreground-subtle": "#727d94",
  "--muted": "#eee9e0",
  "--muted-foreground": "#556078",
  "--border": "#dcd4c8",
  "--border-strong": "#c4baa9",
  "--primary": "#1d2436",
  "--primary-foreground": "#fbf9f5",
  "--secondary": "#ebe5da",
  "--secondary-foreground": "#1d2436",
  "--accent": "#e7e1d6",
  "--accent-foreground": "#1d2436",
  "--accent-warm": "#cf4e2b",
  "--accent-warm-fg": "#ffffff",
  "--accent-warm-soft": "rgba(207, 78, 43, 0.13)",
  "--destructive": "#c43e33",
  "--destructive-foreground": "#ffffff",
  "--ring": "#cf4e2b",
  "--status-ok": "#2f8f63",
  "--status-warn": "#c98512",
  "--status-error": "#c43e33",
  "--diff-add-bg": "rgba(47, 143, 99, 0.12)",
  "--diff-add-highlight": "rgba(47, 143, 99, 0.25)",
  "--diff-remove-bg": "rgba(196, 62, 51, 0.12)",
  "--diff-remove-highlight": "rgba(196, 62, 51, 0.25)",
  "--code-bg": "#f2ede4",
  "--syntax-string": "#2f7d57",
  "--syntax-keyword": "#b84323",
  "--syntax-function": "#2b5b9e",
  "--syntax-type": "#7a4a9e",
  "--syntax-comment": "#6c768c",
  "--syntax-invalid": "#c43e33",
  "--selection-bg": "rgba(207, 78, 43, 0.22)",
  "--scrollbar-thumb": "rgba(29, 36, 54, 0.20)",
  "--scrollbar-thumb-hover": "rgba(29, 36, 54, 0.38)",
  "--shadow-card": "0 1px 2px rgba(29, 36, 54, 0.06)",
  "--shadow-elevated": "0 6px 16px -4px rgba(29, 36, 54, 0.12), 0 1px 3px rgba(29, 36, 54, 0.06)",
}

/** Curated Editorial dark charcoal palette. */
const OBSIDIAN_TOKENS: ResolvedThemeTokens = {
  "--chrome-rail": "#09090c",
  "--chrome-titlebar": "#0d0d11",
  "--chrome-tabs": "#14141b",
  "--panel": "#111116",
  "--background": "#18181f",
  "--surface": "#21212a",
  "--surface-elevated": "#282833",
  "--surface-hover": "#292934",
  "--foreground": "#ededef",
  "--foreground-muted": "#8f8f9b",
  "--foreground-subtle": "#72727e",
  "--muted": "#1b1b23",
  "--muted-foreground": "#8f8f9b",
  "--border": "#2a2a35",
  "--border-strong": "#3c3c4b",
  "--primary": "#ededef",
  "--primary-foreground": "#111113",
  "--secondary": "#23232c",
  "--secondary-foreground": "#e4e4e7",
  "--accent": "#272731",
  "--accent-foreground": "#f4f4f5",
  "--accent-warm": "#d99b43",
  "--accent-warm-fg": "#111116",
  "--accent-warm-soft": "rgba(217, 155, 67, 0.14)",
  "--destructive": "#e05d52",
  "--destructive-foreground": "#ffffff",
  "--ring": "#d99b43",
  "--status-ok": "#48bb78",
  "--status-warn": "#ecc94b",
  "--status-error": "#f56565",
  "--diff-add-bg": "rgba(72, 187, 120, 0.13)",
  "--diff-add-highlight": "rgba(72, 187, 120, 0.28)",
  "--diff-remove-bg": "rgba(245, 101, 101, 0.13)",
  "--diff-remove-highlight": "rgba(245, 101, 101, 0.28)",
  "--code-bg": "#14141a",
  "--syntax-string": "#7ec99b",
  "--syntax-keyword": "#d99b43",
  "--syntax-function": "#7aa8e8",
  "--syntax-type": "#c79be8",
  "--syntax-comment": "#7c7c8a",
  "--syntax-invalid": "#f56565",
  "--selection-bg": "rgba(217, 155, 67, 0.26)",
  "--scrollbar-thumb": "rgba(141, 141, 150, 0.26)",
  "--scrollbar-thumb-hover": "rgba(141, 141, 150, 0.46)",
  "--shadow-card": "0 1px 2px rgba(0, 0, 0, 0.28)",
  "--shadow-elevated": "0 6px 16px -4px rgba(0, 0, 0, 0.5), 0 1px 3px rgba(0, 0, 0, 0.3)",
}

/** Curated Editorial light signature palette. */
const WARM_PAPER_TOKENS: ResolvedThemeTokens = {
  "--chrome-rail": "#e7e4dc",
  "--chrome-titlebar": "#ece9e2",
  "--chrome-tabs": "#eeece5",
  "--panel": "#f2f0ea",
  "--background": "#faf9f6",
  "--surface": "#ffffff",
  "--surface-elevated": "#ffffff",
  "--surface-hover": "#ebe8e0",
  "--foreground": "#18181b",
  "--foreground-muted": "#666560",
  "--foreground-subtle": "#7c7b75",
  "--muted": "#eceae4",
  "--muted-foreground": "#666560",
  "--border": "#e2dfd7",
  "--border-strong": "#d0ccc0",
  "--primary": "#18181b",
  "--primary-foreground": "#faf9f6",
  "--secondary": "#eae7df",
  "--secondary-foreground": "#27272a",
  "--accent": "#e8e4da",
  "--accent-foreground": "#18181b",
  "--accent-warm": "#a86c1c",
  "--accent-warm-fg": "#ffffff",
  "--accent-warm-soft": "rgba(168, 108, 28, 0.12)",
  "--destructive": "#c43d34",
  "--destructive-foreground": "#ffffff",
  "--ring": "#a86c1c",
  "--status-ok": "#2f855a",
  "--status-warn": "#b7791f",
  "--status-error": "#c53030",
  "--diff-add-bg": "rgba(47, 133, 90, 0.11)",
  "--diff-add-highlight": "rgba(47, 133, 90, 0.24)",
  "--diff-remove-bg": "rgba(197, 48, 48, 0.1)",
  "--diff-remove-highlight": "rgba(197, 48, 48, 0.22)",
  "--code-bg": "#f0ede5",
  "--syntax-string": "#2f7a53",
  "--syntax-keyword": "#a85d1a",
  "--syntax-function": "#2b5c8f",
  "--syntax-type": "#7d4b8e",
  "--syntax-comment": "#73716b",
  "--syntax-invalid": "#c53030",
  "--selection-bg": "rgba(168, 108, 28, 0.22)",
  "--scrollbar-thumb": "rgba(102, 101, 96, 0.28)",
  "--scrollbar-thumb-hover": "rgba(102, 101, 96, 0.48)",
  "--shadow-card": "0 1px 2px rgba(24, 24, 27, 0.045)",
  "--shadow-elevated": "0 4px 12px -2px rgba(24, 24, 27, 0.09), 0 1px 2px rgba(24, 24, 27, 0.05)",
}

function buildSwatchesFromTokens(tokens: ResolvedThemeTokens): ThemeSwatchPalette {
  return {
    rail: tokens["--chrome-rail"],
    titlebar: tokens["--chrome-titlebar"],
    panel: tokens["--panel"],
    tabs: tokens["--chrome-tabs"],
    bg: tokens["--background"],
    surface: tokens["--surface"],
    accent: tokens["--accent-warm"],
    text: tokens["--foreground"],
    border: tokens["--border"],
  }
}

interface ShikiThemeCatalogSpec {
  id: ShikiThemeId
  name: string
  description: string
  mapOptions?: ShikiThemeMapOptions
}

const SHIKI_THEME_SPECS: readonly ShikiThemeCatalogSpec[] = [
  // Dark upstream VS Code themes
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    description: "Soothing pastel dark with soft mauve highlights",
  },
  {
    id: "catppuccin-macchiato",
    name: "Catppuccin Macchiato",
    description: "Rich espresso pastel dark with lavender focus",
  },
  {
    id: "catppuccin-frappe",
    name: "Catppuccin Frappé",
    description: "Subdued twilight blue-gray with soft lilac accents",
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    description: "Midnight indigo canvas lit by luminous sky blue",
    mapOptions: { preferredAccentKeys: ["terminal.ansiBlue", "activityBarBadge.background", "textLink.foreground"] },
  },
  {
    id: "nord",
    name: "Nord",
    description: "Arctic polar night surfaces with calm frost cyan",
  },
  {
    id: "dracula",
    name: "Dracula",
    description: "High-contrast slate night with vivid orchid purple",
    mapOptions: { preferredAccentKeys: ["terminal.ansiBlue", "activityBarBadge.background", "terminal.ansiMagenta"] },
  },
  {
    id: "rose-pine",
    name: "Rosé Pine",
    description: "Soho twilight plum with muted rose and pine tones",
  },
  {
    id: "rose-pine-moon",
    name: "Rosé Pine Moon",
    description: "Soft dusk indigo with warm rose-gold accents",
  },
  {
    id: "gruvbox-dark-medium",
    name: "Gruvbox Dark",
    description: "Retro warm charcoal with earthy ochre and sage",
    mapOptions: { preferredAccentKeys: ["terminal.ansiYellow", "textLink.foreground", "terminal.ansiCyan"] },
  },
  {
    id: "one-dark-pro",
    name: "One Dark Pro",
    description: "Iconic Atom charcoal studio with crisp sky blue",
    mapOptions: { preferredAccentKeys: ["textLink.foreground", "terminal.ansiBlue", "activityBarBadge.background"] },
  },
  {
    id: "github-dark",
    name: "GitHub Dark",
    description: "Balanced dark graphite workspace with cobalt links",
    mapOptions: { preferredAccentKeys: ["textLink.foreground", "activityBarBadge.background", "terminal.ansiBlue"] },
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    description: "Precision deep teal palette with balanced cyan focus",
    mapOptions: { preferredAccentKeys: ["terminal.ansiCyan", "terminal.ansiYellow", "terminal.ansiBlue"] },
  },
  {
    id: "kanagawa-wave",
    name: "Kanagawa Wave",
    description: "Ink-wash sumi charcoal inspired by Hokusai woodblocks",
    mapOptions: { preferredAccentKeys: ["terminal.ansiBlue", "terminal.ansiYellow", "textLink.foreground"] },
  },
  {
    id: "everforest-dark",
    name: "Everforest Dark",
    description: "Comfortable mossy slate designed for long sessions",
  },
  {
    id: "vesper",
    name: "Vesper",
    description: "Minimalist obsidian black with warm peppermint & peach",
  },
  // Light upstream VS Code themes
  {
    id: "catppuccin-latte",
    name: "Catppuccin Latte",
    description: "Gentle daylight pastel with crisp violet accents",
  },
  {
    id: "rose-pine-dawn",
    name: "Rosé Pine Dawn",
    description: "Warm morning parchment with dusty rose highlights",
  },
  {
    id: "github-light",
    name: "GitHub Light",
    description: "Clean neutral white workspace with classic cobalt blue",
    mapOptions: { preferredAccentKeys: ["textLink.foreground", "activityBarBadge.background", "focusBorder"] },
  },
  {
    id: "solarized-light",
    name: "Solarized Light",
    description: "Precision warm cream base with archival gold accents",
    mapOptions: { preferredAccentKeys: ["activityBarBadge.background", "terminal.ansiBlue", "terminal.ansiCyan"] },
  },
  {
    id: "gruvbox-light-medium",
    name: "Gruvbox Light",
    description: "Warm vintage cream canvas with deep aqua contrast",
    mapOptions: { preferredAccentKeys: ["textLink.foreground", "terminal.ansiYellow", "activityBarBadge.background"] },
  },
  {
    id: "everforest-light",
    name: "Everforest Light",
    description: "Soft botanical ivory with forest olive highlights",
  },
]

function buildShikiThemeDefinition(spec: ShikiThemeCatalogSpec): ThemeDefinition {
  const palette = SHIKI_WORKBENCH_PALETTES[spec.id]
  const tokens = mapShikiWorkbenchToTokens(palette, spec.mapOptions)
  return {
    id: spec.id,
    name: spec.name,
    mode: palette.mode,
    source: "shiki",
    description: spec.description,
    tokens,
    swatches: buildSwatchesFromTokens(tokens),
  }
}

export const THEME_DEFINITIONS: readonly ThemeDefinition[] = [
  {
    id: "loreloom-light",
    name: "Loreloom Light",
    mode: "light",
    source: "editorial",
    description: "Warm woven linen with slate-indigo ink, terracotta & sage",
    tokens: LORELOOM_LIGHT_TOKENS,
    swatches: buildSwatchesFromTokens(LORELOOM_LIGHT_TOKENS),
  },
  {
    id: "obsidian",
    name: "Obsidian",
    mode: "dark",
    source: "editorial",
    description: "Warm editorial charcoal with antique gold highlights",
    tokens: OBSIDIAN_TOKENS,
    swatches: buildSwatchesFromTokens(OBSIDIAN_TOKENS),
  },
  {
    id: "warm-paper",
    name: "Warm Paper",
    mode: "light",
    source: "editorial",
    description: "Archival cream paper with burnished amber ink",
    tokens: WARM_PAPER_TOKENS,
    swatches: buildSwatchesFromTokens(WARM_PAPER_TOKENS),
  },
  ...SHIKI_THEME_SPECS.map(buildShikiThemeDefinition),
]

export const THEME_BY_ID: Record<ThemeId, ThemeDefinition> = Object.fromEntries(
  THEME_DEFINITIONS.map(theme => [theme.id, theme])
) as Record<ThemeId, ThemeDefinition>

export const DARK_THEMES: readonly ThemeDefinition[] = THEME_DEFINITIONS.filter(theme => theme.mode === "dark")
export const LIGHT_THEMES: readonly ThemeDefinition[] = THEME_DEFINITIONS.filter(theme => theme.mode === "light")

/** Type guard verifying that an arbitrary string is a supported curated Loreloom ThemeId. */
export function isThemeId(value: unknown): value is ThemeId {
  return isValidThemeId(value)
}

/** Returns metadata and resolved CSS tokens for a ThemeId, falling back safely to Nord. */
export function getThemeDefinition(themeId: ThemeId): ThemeDefinition {
  return THEME_BY_ID[themeId] ?? THEME_BY_ID[DEFAULT_THEME_ID]
}

/** Caches resolved CSS custom properties in localStorage so `index.html` paints zero-flash on reload. */
export function writeThemeVarsCache(definition: ThemeDefinition): void {
  try {
    window.localStorage.setItem(
      THEME_VARS_CACHE_STORAGE_KEY,
      JSON.stringify({
        theme: definition.id,
        mode: definition.mode,
        vars: definition.tokens,
      })
    )
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

/** Applies a theme's resolved CSS custom properties and dark/light mode attributes onto `document.documentElement`. */
export function applyStudioTheme(themeId: ThemeId, root: HTMLElement = document.documentElement): ThemeDefinition {
  const definition = getThemeDefinition(themeId)

  root.dataset.theme = definition.id
  root.dataset.mode = definition.mode
  root.classList.toggle("dark", definition.mode === "dark")
  root.style.colorScheme = definition.mode

  for (const cssVar of REQUIRED_THEME_CSS_VARS) {
    root.style.setProperty(cssVar, definition.tokens[cssVar])
  }

  if (typeof window !== "undefined") {
    writeThemeVarsCache(definition)
  }

  return definition
}

/** Applies active theme, appearance mode, whole-app zoom/scale, UI font, and editor CSS variables to `document.documentElement`. */
export function applyStudioSettingsToDocument(settings: StudioSettings): void {
  const root = document.documentElement
  const clampedFontSize = clampEditorFontSize(settings.editor.fontSize)
  const monoFontSizePx = Math.max(12, clampedFontSize - 2)
  const uiScale = normalizeUiScale(settings.editor.uiScale)

  applyStudioTheme(settings.theme, root)

  root.style.setProperty("--ui-font-family", UI_FONT_CSS[settings.editor.uiFontFamily] ?? UI_FONT_CSS.inter)
  root.style.setProperty("--editor-font-family", EDITOR_FONT_CSS[settings.editor.fontFamily] ?? EDITOR_FONT_CSS.serif)
  root.style.setProperty(
    "--editor-mono-font-family",
    EDITOR_MONO_FONT_CSS[settings.editor.monoFontFamily] ?? EDITOR_MONO_FONT_CSS.jetbrains
  )
  root.style.setProperty("--editor-font-size", `${clampedFontSize / 16}rem`)
  root.style.setProperty("--editor-mono-font-size", `${monoFontSizePx / 16}rem`)
  root.style.setProperty(
    "--editor-prose-max-width",
    PROSE_WIDTH_CSS[settings.editor.proseWidth] ?? PROSE_WIDTH_CSS.comfortable
  )

  const desktopBridge = getDesktopBridge()
  if (desktopBridge) {
    // Electron handles zoom natively via Chromium webContents so root CSS scale stays at 1.
    root.style.setProperty("--ui-scale", "1")
    void desktopBridge.setZoomFactor(uiScale / 100).catch(() => {})
  } else {
    root.style.setProperty("--ui-scale", String(uiScale / 100))
  }
}
