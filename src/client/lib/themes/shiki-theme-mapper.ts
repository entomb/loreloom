import type { ShikiThemeMode, ShikiTokenAccents } from "@/lib/themes/shiki-palettes"

/** Complete set of Loreloom CSS custom properties driven by the active theme. */
export type ThemeCssVarName =
  | "--chrome-rail"
  | "--chrome-titlebar"
  | "--chrome-tabs"
  | "--panel"
  | "--background"
  | "--surface"
  | "--surface-elevated"
  | "--surface-hover"
  | "--foreground"
  | "--foreground-muted"
  | "--foreground-subtle"
  | "--muted"
  | "--muted-foreground"
  | "--border"
  | "--border-strong"
  | "--primary"
  | "--primary-foreground"
  | "--secondary"
  | "--secondary-foreground"
  | "--accent"
  | "--accent-foreground"
  | "--accent-warm"
  | "--accent-warm-fg"
  | "--accent-warm-soft"
  | "--destructive"
  | "--destructive-foreground"
  | "--ring"
  | "--status-ok"
  | "--status-warn"
  | "--status-error"
  | "--diff-add-bg"
  | "--diff-add-highlight"
  | "--diff-remove-bg"
  | "--diff-remove-highlight"
  | "--code-bg"
  | "--syntax-string"
  | "--syntax-keyword"
  | "--syntax-function"
  | "--syntax-type"
  | "--syntax-comment"
  | "--syntax-invalid"
  | "--selection-bg"
  | "--scrollbar-thumb"
  | "--scrollbar-thumb-hover"
  | "--shadow-card"
  | "--shadow-elevated"

/** Complete resolved CSS custom property map for a Loreloom theme. */
export type ResolvedThemeTokens = Record<ThemeCssVarName, string>

/** Minimal upstream VS Code / Shiki theme shape accepted by the workbench mapper. */
export interface ShikiWorkbenchPaletteInput {
  id: string
  mode: ShikiThemeMode
  colors: Readonly<Record<string, string | undefined>>
  tokenAccents?: Readonly<ShikiTokenAccents>
}

/** Optional per-theme key hints when upstream workbench accent keys are neutral or secondary. */
export interface ShikiThemeMapOptions {
  /** Prioritized upstream `colors` keys checked before generic accent heuristics. */
  preferredAccentKeys?: readonly string[]
}

export interface RgbColor {
  r: number
  g: number
  b: number
  a: number
}

interface HslColor {
  h: number
  s: number
  l: number
}

/** Ordered list of every CSS custom property required on a valid Loreloom theme. */
export const REQUIRED_THEME_CSS_VARS: readonly ThemeCssVarName[] = [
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
  "--accent-warm-soft",
  "--destructive",
  "--destructive-foreground",
  "--ring",
  "--status-ok",
  "--status-warn",
  "--status-error",
  "--diff-add-bg",
  "--diff-add-highlight",
  "--diff-remove-bg",
  "--diff-remove-highlight",
  "--code-bg",
  "--syntax-string",
  "--syntax-keyword",
  "--syntax-function",
  "--syntax-type",
  "--syntax-comment",
  "--syntax-invalid",
  "--selection-bg",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
  "--shadow-card",
  "--shadow-elevated",
]

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value))
}

/** Parses 3-, 4-, 6-, or 8-digit hex color strings into RGBA components. */
export function parseHexColor(input: string | undefined): RgbColor | null {
  if (!input) {
    return null
  }
  const trimmed = input.trim()
  if (!trimmed.startsWith("#")) {
    return null
  }
  const hex = trimmed.slice(1)
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    return null
  }

  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex.slice(0, 1).repeat(2), 16)
    const g = Number.parseInt(hex.slice(1, 2).repeat(2), 16)
    const b = Number.parseInt(hex.slice(2, 3).repeat(2), 16)
    const a = hex.length === 4 ? Number.parseInt(hex.slice(3, 4).repeat(2), 16) / 255 : 1
    return { r, g, b, a }
  }

  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16)
    const g = Number.parseInt(hex.slice(2, 4), 16)
    const b = Number.parseInt(hex.slice(4, 6), 16)
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1
    return { r, g, b, a }
  }

  return null
}

function toHexPair(channel: number): string {
  return clampByte(channel).toString(16).padStart(2, "0")
}

/** Formats RGB channels into a normalized lowercase `#rrggbb` hex color. */
export function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexPair(r)}${toHexPair(g)}${toHexPair(b)}`
}

function rgbToHsl(r: number, g: number, b: number): HslColor {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const delta = max - min
  const l = (max + min) / 2

  if (delta === 0) {
    return { h: 0, s: 0, l }
  }

  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min)
  let h = 0
  if (max === rn) {
    h = (gn - bn) / delta + (gn < bn ? 6 : 0)
  } else if (max === gn) {
    h = (bn - rn) / delta + 2
  } else {
    h = (rn - gn) / delta + 4
  }
  return { h: h / 6, s, l }
}

function hueToRgbChannel(p: number, q: number, tInput: number): number {
  let t = tInput
  if (t < 0) t += 1
  if (t > 1) t -= 1
  if (t < 1 / 6) return p + (q - p) * 6 * t
  if (t < 1 / 2) return q
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
  return p
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  if (s === 0) {
    const gray = clampByte(l * 255)
    return { r: gray, g: gray, b: gray }
  }

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return {
    r: clampByte(hueToRgbChannel(p, q, h + 1 / 3) * 255),
    g: clampByte(hueToRgbChannel(p, q, h) * 255),
    b: clampByte(hueToRgbChannel(p, q, h - 1 / 3) * 255),
  }
}

function linearizeChannel(channel: number): number {
  const srgb = channel / 255
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
}

/** Computes WCAG 2.1 relative luminance (0..1) for an opaque hex color. */
export function relativeLuminance(hex: string): number {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return 0
  }
  return 0.2126 * linearizeChannel(parsed.r) + 0.7152 * linearizeChannel(parsed.g) + 0.0722 * linearizeChannel(parsed.b)
}

/** Computes WCAG 2.1 contrast ratio (1..21) between two opaque hex colors. */
export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA)
  const lumB = relativeLuminance(hexB)
  const lighter = Math.max(lumA, lumB)
  const darker = Math.min(lumA, lumB)
  return (lighter + 0.05) / (darker + 0.05)
}

/** Linearly mixes two opaque hex colors by `weightB` (0..1). */
export function mixHex(hexA: string, hexB: string, weightB: number): string {
  const a = parseHexColor(hexA)
  const b = parseHexColor(hexB)
  if (!a || !b) {
    return hexA
  }
  const w = clampUnit(weightB)
  return rgbToHex(a.r + (b.r - a.r) * w, a.g + (b.g - a.g) * w, a.b + (b.b - a.b) * w)
}

/** Shifts HSL lightness of an opaque hex color by `delta` (-1..1), preserving hue and saturation. */
export function adjustLightness(hex: string, delta: number): string {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return hex
  }
  const hsl = rgbToHsl(parsed.r, parsed.g, parsed.b)
  const nextL = clampUnit(hsl.l + delta)
  const rgb = hslToRgb(hsl.h, hsl.s, nextL)
  return rgbToHex(rgb.r, rgb.g, rgb.b)
}

/** Composites an RGBA hex string over an opaque background hex into a solid `#rrggbb`. */
export function compositeOver(fgHex: string, bgHex: string): string | null {
  const fg = parseHexColor(fgHex)
  const bg = parseHexColor(bgHex)
  if (!fg || !bg) {
    return null
  }
  const alpha = clampUnit(fg.a)
  return rgbToHex(
    fg.r * alpha + bg.r * (1 - alpha),
    fg.g * alpha + bg.g * (1 - alpha),
    fg.b * alpha + bg.b * (1 - alpha)
  )
}

/** Converts an opaque hex color into an `rgba(r, g, b, alpha)` CSS string. */
export function hexToRgba(hex: string, alpha: number): string {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return `rgba(128, 128, 128, ${alpha})`
  }
  const roundedAlpha = Math.round(clampUnit(alpha) * 1000) / 1000
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${roundedAlpha})`
}

function getSaturation(hex: string): number {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return 0
  }
  return rgbToHsl(parsed.r, parsed.g, parsed.b).s
}

function rgbDistance(hexA: string, hexB: string): number {
  const a = parseHexColor(hexA)
  const b = parseHexColor(hexB)
  if (!a || !b) {
    return 0
  }
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b)
}

function isVisuallyDistinct(hexA: string, hexB: string, minDistance = 6): boolean {
  return rgbDistance(hexA, hexB) >= minDistance
}

/** Extracts an opaque `#rrggbb` hex only when the raw upstream token has high alpha. */
function pickOpaqueHex(raw: string | undefined, minAlpha = 0.85): string | null {
  const parsed = parseHexColor(raw)
  if (!parsed || parsed.a < minAlpha) {
    return null
  }
  return rgbToHex(parsed.r, parsed.g, parsed.b)
}

/** Strips alpha from a non-transparent hex color (e.g. diff highlight tints) to get its base pigment. */
function pickPigmentHex(raw: string | undefined, minAlpha = 0.08): string | null {
  const parsed = parseHexColor(raw)
  if (!parsed || parsed.a < minAlpha) {
    return null
  }
  return rgbToHex(parsed.r, parsed.g, parsed.b)
}

/** Chooses whichever candidate foreground achieves higher WCAG contrast against `bgHex`. */
export function pickReadableForeground(bgHex: string, darkCandidate: string, lightCandidate: string): string {
  const darkRatio = contrastRatio(bgHex, darkCandidate)
  const lightRatio = contrastRatio(bgHex, lightCandidate)
  return lightRatio >= darkRatio ? lightCandidate : darkCandidate
}

interface ContrastTarget {
  backgroundHex: string
  mode: ShikiThemeMode
  minRatio: number
}

/** Gently nudges lightness toward readable contrast ONLY when a color falls below `minRatio`. */
function ensureContrastAgainst(colorHex: string, target: ContrastTarget): string {
  const { backgroundHex, mode, minRatio } = target
  if (contrastRatio(colorHex, backgroundHex) >= minRatio) {
    return colorHex
  }
  const parsed = parseHexColor(colorHex)
  if (!parsed) {
    return colorHex
  }
  const hsl = rgbToHsl(parsed.r, parsed.g, parsed.b)
  const step = mode === "dark" ? 0.03 : -0.03
  let currentL = hsl.l
  let candidate = colorHex

  for (let i = 0; i < 20; i += 1) {
    currentL = clampUnit(currentL + step)
    const rgb = hslToRgb(hsl.h, hsl.s, currentL)
    candidate = rgbToHex(rgb.r, rgb.g, rgb.b)
    if (contrastRatio(candidate, backgroundHex) >= minRatio) {
      return candidate
    }
  }
  return candidate
}

function getLightness(hex: string): number {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return 0.5
  }
  return rgbToHsl(parsed.r, parsed.g, parsed.b).l
}

function pickDarkest(...hexes: string[]): string {
  let darkest = hexes[0] ?? "#111116"
  let minLum = relativeLuminance(darkest)
  for (let i = 1; i < hexes.length; i += 1) {
    const candidate = hexes[i]
    if (!candidate) {
      continue
    }
    const lum = relativeLuminance(candidate)
    if (lum < minLum) {
      minLum = lum
      darkest = candidate
    }
  }
  return darkest
}

function isReddishHue(hex: string): boolean {
  const parsed = parseHexColor(hex)
  if (!parsed) {
    return false
  }
  const hsl = rgbToHsl(parsed.r, parsed.g, parsed.b)
  if (hsl.s < 0.3 || hsl.l > 0.82) {
    return false
  }
  const deg = hsl.h * 360
  return deg <= 30 || deg >= 325
}

function resolveAccentColor(
  palette: ShikiWorkbenchPaletteInput,
  background: string,
  options?: ShikiThemeMapOptions
): string {
  const colors = palette.colors
  const tokenAccents = palette.tokenAccents ?? {}
  const defaultKeys = [
    "activityBarBadge.background",
    "focusBorder",
    "button.background",
    "textLink.foreground",
    "terminal.ansiBlue",
    "terminal.ansiCyan",
    "terminal.ansiMagenta",
    "terminal.ansiYellow",
  ]
  const orderedKeys = [...(options?.preferredAccentKeys ?? []), ...defaultKeys]

  // Pass 1: exact opaque upstream chromatic accent with strong legibility on background.
  for (const key of orderedKeys) {
    const hex = pickOpaqueHex(colors[key], 0.85)
    if (!hex) {
      continue
    }
    if (getSaturation(hex) >= 0.2 && contrastRatio(hex, background) >= 3.2) {
      return hex
    }
  }

  // Pass 2: allow slightly softer contrast (>= 2.5) or token accents before nudging contrast.
  const fallbackCandidates = [
    ...orderedKeys.map(key => pickPigmentHex(colors[key], 0.45)),
    pickOpaqueHex(tokenAccents.function, 0.8),
    pickOpaqueHex(tokenAccents.keyword, 0.8),
    pickOpaqueHex(tokenAccents.type, 0.8),
  ]

  for (const hex of fallbackCandidates) {
    if (!hex || getSaturation(hex) < 0.2) {
      continue
    }
    return ensureContrastAgainst(hex, { backgroundHex: background, mode: palette.mode, minRatio: 3.3 })
  }

  return palette.mode === "dark" ? "#d99b43" : "#a86c1c"
}

interface SemanticColorQuery {
  candidates: ReadonlyArray<string | null>
  background: string
  mode: ShikiThemeMode
  fallback: string
  filter?: (hex: string) => boolean
}

function resolveSemanticColor(query: SemanticColorQuery): string {
  const { candidates, background, mode, fallback, filter } = query
  const usable = candidates.filter((hex): hex is string => {
    if (!hex) {
      return false
    }
    if (getSaturation(hex) < 0.14 || getLightness(hex) > 0.9) {
      return false
    }
    return filter ? filter(hex) : true
  })

  for (const hex of usable) {
    if (contrastRatio(hex, background) >= 3.3) {
      return hex
    }
    // Preserve the primary upstream semantic hue with a gentle contrast lift when it is close.
    if (contrastRatio(hex, background) >= 2.4) {
      return ensureContrastAgainst(hex, { backgroundHex: background, mode, minRatio: 3.5 })
    }
  }

  const first = usable[0]
  return first ? ensureContrastAgainst(first, { backgroundHex: background, mode, minRatio: 3.5 }) : fallback
}

function resolveChromeTabs(rawTabs: string | null, panel: string, background: string): string {
  if (rawTabs && isVisuallyDistinct(rawTabs, background)) {
    return rawTabs
  }
  const midTabs = mixHex(panel, background, 0.42)
  return isVisuallyDistinct(midTabs, background, 5) ? midTabs : panel
}

function resolveSurfaceColor(palette: ShikiWorkbenchPaletteInput, background: string): string {
  const { mode, colors } = palette
  const isDark = mode === "dark"
  const bgLum = relativeLuminance(background)
  const elevatedCandidates = [
    pickOpaqueHex(colors["dropdown.background"], 0.9),
    pickOpaqueHex(colors["editorWidget.background"], 0.9),
    pickOpaqueHex(colors["panel.background"], 0.9),
    pickOpaqueHex(colors["statusBar.background"], 0.9),
  ]

  if (isDark) {
    const upstreamElevated = elevatedCandidates.find(
      candidate =>
        candidate !== null && relativeLuminance(candidate) > bgLum && isVisuallyDistinct(candidate, background, 10)
    )
    if (upstreamElevated) {
      return upstreamElevated
    }
    const selectionLift = [
      pickOpaqueHex(colors["list.activeSelectionBackground"], 0.9),
      pickOpaqueHex(colors["list.inactiveSelectionBackground"], 0.9),
    ].find(
      candidate =>
        candidate !== null &&
        getSaturation(candidate) < 0.35 &&
        relativeLuminance(candidate) > bgLum &&
        isVisuallyDistinct(candidate, background, 10)
    )
    const lifted = selectionLift ? mixHex(background, selectionLift, 0.65) : adjustLightness(background, 0.048)
    return isVisuallyDistinct(lifted, background, 12) ? lifted : adjustLightness(background, 0.05)
  }

  const upstreamLightSurface = elevatedCandidates.find(
    candidate =>
      candidate !== null && relativeLuminance(candidate) > bgLum && isVisuallyDistinct(candidate, background, 4)
  )
  if (upstreamLightSurface) {
    return upstreamLightSurface
  }
  return bgLum >= 0.95 ? "#ffffff" : mixHex(background, "#ffffff", 0.78)
}

/**
 * Pure mapper converting an upstream VS Code / `@shikijs/themes` workbench palette into
 * Loreloom's complete CSS custom property set.
 *
 * Preserves authentic upstream colors verbatim wherever defined and distinct, applying subtle
 * luminance separation only when an upstream theme omits or flattens chrome zones, and
 * guaranteeing readable WCAG contrast on primary buttons, badges, muted labels, and accents.
 */
export function mapShikiWorkbenchToTokens(
  palette: ShikiWorkbenchPaletteInput,
  options?: ShikiThemeMapOptions
): ResolvedThemeTokens {
  const { mode, colors } = palette
  const tokenAccents = palette.tokenAccents ?? {}
  const isDark = mode === "dark"

  // 1. Canonical editor canvas & foreground text (exact upstream values when present).
  const background = pickOpaqueHex(colors["editor.background"], 0.9) ?? (isDark ? "#1e1e2e" : "#faf9f6")
  const rawForeground =
    pickOpaqueHex(colors["editor.foreground"], 0.9) ??
    pickOpaqueHex(colors.foreground, 0.9) ??
    (isDark ? "#ededef" : "#18181b")
  const foreground = ensureContrastAgainst(rawForeground, { backgroundHex: background, mode, minRatio: 4.2 })

  // 2. Five-zone architectural surface hierarchy (Rail, Titlebar, Panel, Tabs, Canvas).
  // On light themes, mix gently toward foreground instead of raw HSL darkening to avoid oversaturating warm creams.
  const rawSideBar = pickOpaqueHex(colors["sideBar.background"], 0.9)
  const panel =
    rawSideBar && isVisuallyDistinct(rawSideBar, background)
      ? rawSideBar
      : isDark
        ? adjustLightness(background, -0.026)
        : mixHex(background, foreground, 0.055)

  const rawActivityBar = pickOpaqueHex(colors["activityBar.background"], 0.9)
  const chromeRail =
    rawActivityBar && isVisuallyDistinct(rawActivityBar, background) && isVisuallyDistinct(rawActivityBar, panel)
      ? rawActivityBar
      : isDark
        ? adjustLightness(panel, -0.022)
        : mixHex(panel, foreground, 0.055)

  const rawTitleBar = pickOpaqueHex(colors["titleBar.activeBackground"], 0.9)
  const chromeTitlebar =
    rawTitleBar && isVisuallyDistinct(rawTitleBar, background) ? rawTitleBar : mixHex(chromeRail, panel, 0.45)

  const rawTabs =
    pickOpaqueHex(colors["editorGroupHeader.tabsBackground"], 0.9) ??
    pickOpaqueHex(colors["tab.inactiveBackground"], 0.9)
  const chromeTabs = resolveChromeTabs(rawTabs, panel, background)

  // 3. Elevated surfaces (cards, popovers, dialogs, hover rows).
  const surface = resolveSurfaceColor(palette, background)
  const surfaceElevated = isDark ? adjustLightness(surface, 0.036) : "#ffffff"

  const rawHover = colors["list.hoverBackground"]
  const compositedHover =
    rawHover && (parseHexColor(rawHover)?.a ?? 0) >= 0.25 ? compositeOver(rawHover, background) : null
  const surfaceHover =
    compositedHover && getSaturation(compositedHover) < 0.4 && isVisuallyDistinct(compositedHover, background, 6)
      ? compositedHover
      : isDark
        ? adjustLightness(surface, 0.038)
        : mixHex(panel, foreground, 0.06)

  // 4. Muted surfaces & readable secondary/subtle text.
  const muted = isDark ? mixHex(background, surface, 0.45) : mixHex(panel, background, 0.35)

  const descFg = pickOpaqueHex(colors.descriptionForeground, 0.85)
  const lineNumFg = colors["editorLineNumber.foreground"]
    ? (parseHexColor(colors["editorLineNumber.foreground"])?.a ?? 0) >= 0.3
      ? compositeOver(colors["editorLineNumber.foreground"] as string, background)
      : null
    : null
  const commentFg = tokenAccents.comment
    ? (parseHexColor(tokenAccents.comment)?.a ?? 0) >= 0.4
      ? compositeOver(tokenAccents.comment, background)
      : null
    : null

  const rawMutedFg =
    [descFg, lineNumFg, commentFg].find(
      candidate =>
        candidate !== null &&
        isVisuallyDistinct(candidate, foreground, 16) &&
        contrastRatio(candidate, background) >= 3.8
    ) ?? mixHex(foreground, background, 0.36)
  const mutedForeground = ensureContrastAgainst(rawMutedFg, { backgroundHex: background, mode, minRatio: 4 })
  const foregroundSubtle = ensureContrastAgainst(mixHex(mutedForeground, background, 0.22), {
    backgroundHex: background,
    mode,
    minRatio: 3,
  })

  // 5. Harmonized borders (avoiding transparent or high-saturation neon panel borders).
  const borderCandidates = [
    pickOpaqueHex(colors["sideBar.border"], 0.85),
    pickOpaqueHex(colors["editorWidget.border"], 0.85),
    pickOpaqueHex(colors["panel.border"], 0.85),
    pickOpaqueHex(colors["editorGroup.border"], 0.85),
  ]
  const upstreamBorder = borderCandidates.find(candidate => {
    if (!candidate) {
      return false
    }
    const ratio = contrastRatio(candidate, background)
    return getSaturation(candidate) < 0.35 && ratio >= 1.14 && ratio <= 2.1
  })
  const border = upstreamBorder ?? mixHex(background, foreground, isDark ? 0.13 : 0.14)
  const borderStrong = mixHex(border, foreground, isDark ? 0.18 : 0.2)

  // 6. Primary / Secondary / Accent controls.
  const darkInk = isDark ? pickDarkest(chromeRail, panel, background) : "#18181b"
  const primary = foreground
  const primaryForeground = pickReadableForeground(primary, darkInk, "#ffffff")
  const secondary = isDark ? mixHex(surface, surfaceElevated, 0.35) : panel
  const secondaryForeground = ensureContrastAgainst(foreground, { backgroundHex: secondary, mode, minRatio: 4.5 })
  const accent = surfaceHover
  const accentForeground = ensureContrastAgainst(foreground, { backgroundHex: accent, mode, minRatio: 4.5 })

  // 7. Signature chromatic accent & readable contrast foreground.
  const accentWarm = resolveAccentColor(palette, background, options)
  const accentWarmFg = pickReadableForeground(accentWarm, darkInk, "#ffffff")
  const accentWarmSoft = hexToRgba(accentWarm, isDark ? 0.15 : 0.12)

  // 8. Semantic status & diff colors derived from authentic upstream ANSI/Git/Diff tokens.
  const statusOk = resolveSemanticColor({
    candidates: [
      pickOpaqueHex(colors["terminal.ansiGreen"], 0.85),
      pickOpaqueHex(colors["gitDecoration.addedResourceForeground"], 0.75),
      pickOpaqueHex(tokenAccents.string, 0.85),
      pickPigmentHex(colors["diffEditor.insertedTextBackground"], 0.08),
    ],
    background,
    mode,
    fallback: isDark ? "#48bb78" : "#2f855a",
  })

  const statusWarn = resolveSemanticColor({
    candidates: [
      pickOpaqueHex(colors["terminal.ansiYellow"], 0.85),
      pickOpaqueHex(colors["editorWarning.foreground"], 0.85),
      pickOpaqueHex(colors["gitDecoration.modifiedResourceForeground"], 0.75),
      pickOpaqueHex(tokenAccents.type, 0.85),
    ],
    background,
    mode,
    fallback: isDark ? "#ecc94b" : "#b7791f",
  })

  const statusError = resolveSemanticColor({
    candidates: [
      pickOpaqueHex(colors["editorError.foreground"], 0.85),
      pickOpaqueHex(colors["terminal.ansiRed"], 0.85),
      pickOpaqueHex(colors.errorForeground, 0.85),
      pickOpaqueHex(tokenAccents.invalid, 0.85),
    ],
    background,
    mode,
    fallback: isDark ? "#f56565" : "#c53030",
    filter: isReddishHue,
  })

  const destructive = statusError
  const destructiveForeground = pickReadableForeground(destructive, darkInk, "#ffffff")

  const diffAddPigment =
    pickPigmentHex(colors["diffEditor.insertedTextBackground"], 0.08) ??
    pickPigmentHex(colors["diffEditor.insertedLineBackground"], 0.08) ??
    statusOk
  const diffRemovePigment =
    pickPigmentHex(colors["diffEditor.removedTextBackground"], 0.08) ??
    pickPigmentHex(colors["diffEditor.removedLineBackground"], 0.08) ??
    statusError

  const rawCodeBg = pickOpaqueHex(colors["textCodeBlock.background"], 0.9)
  const codeBg = rawCodeBg && isVisuallyDistinct(rawCodeBg, background, 5) ? rawCodeBg : panel

  // 9. Syntax highlight accents mapped from upstream `tokenAccents` with ANSI/semantic fallbacks and contrast floor.
  const pickSyntaxHex = (raw: string | undefined, allowTranslucent = false): string | null => {
    const opaque = pickOpaqueHex(raw, 0.85)
    if (opaque) {
      return opaque
    }
    if (allowTranslucent && raw && (parseHexColor(raw)?.a ?? 0) >= 0.4) {
      return compositeOver(raw, background)
    }
    return null
  }
  const resolveSyntaxToken = (candidates: ReadonlyArray<string | null>, fallback: string, minRatio = 3.2): string => {
    const chosen = candidates.find((hex): hex is string => hex !== null) ?? fallback
    return ensureContrastAgainst(chosen, { backgroundHex: background, mode, minRatio })
  }

  const syntaxString = resolveSyntaxToken(
    [pickSyntaxHex(tokenAccents.string), pickOpaqueHex(colors["terminal.ansiGreen"], 0.85), statusOk],
    isDark ? "#98c379" : "#2f855a"
  )
  const syntaxKeyword = resolveSyntaxToken(
    [pickSyntaxHex(tokenAccents.keyword), pickOpaqueHex(colors["terminal.ansiMagenta"], 0.85), accentWarm],
    isDark ? "#c678dd" : "#a626a4"
  )
  const syntaxFunction = resolveSyntaxToken(
    [
      pickSyntaxHex(tokenAccents.function),
      pickOpaqueHex(colors["textLink.foreground"], 0.85),
      pickOpaqueHex(colors["terminal.ansiBlue"], 0.85),
      accentWarm,
    ],
    isDark ? "#61afef" : "#4078f2"
  )
  const syntaxType = resolveSyntaxToken(
    [
      pickSyntaxHex(tokenAccents.type),
      pickOpaqueHex(colors["terminal.ansiCyan"], 0.85),
      pickOpaqueHex(colors["terminal.ansiYellow"], 0.85),
      statusWarn,
    ],
    isDark ? "#e5c07b" : "#c18401"
  )
  const syntaxComment = resolveSyntaxToken(
    [pickSyntaxHex(tokenAccents.comment, true), commentFg, mutedForeground],
    foregroundSubtle,
    3
  )
  const rawInvalidToken = pickSyntaxHex(tokenAccents.invalid)
  const syntaxInvalid = resolveSyntaxToken(
    [
      // Skip achromatic upstream `invalid` overrides (e.g., white text on a red background badge) in favor of error ink.
      rawInvalidToken && getSaturation(rawInvalidToken) >= 0.15 ? rawInvalidToken : null,
      statusError,
    ],
    statusError
  )

  const shadowBase = isDark ? "#000000" : foreground
  const shadowCard = isDark ? `0 1px 2px ${hexToRgba(shadowBase, 0.3)}` : `0 1px 2px ${hexToRgba(shadowBase, 0.05)}`
  const shadowElevated = isDark
    ? `0 6px 16px -4px ${hexToRgba(shadowBase, 0.5)}, 0 1px 3px ${hexToRgba(shadowBase, 0.3)}`
    : `0 4px 12px -2px ${hexToRgba(shadowBase, 0.1)}, 0 1px 2px ${hexToRgba(shadowBase, 0.05)}`

  return {
    "--chrome-rail": chromeRail,
    "--chrome-titlebar": chromeTitlebar,
    "--chrome-tabs": chromeTabs,
    "--panel": panel,
    "--background": background,
    "--surface": surface,
    "--surface-elevated": surfaceElevated,
    "--surface-hover": surfaceHover,
    "--foreground": foreground,
    "--foreground-muted": mutedForeground,
    "--foreground-subtle": foregroundSubtle,
    "--muted": muted,
    "--muted-foreground": mutedForeground,
    "--border": border,
    "--border-strong": borderStrong,
    "--primary": primary,
    "--primary-foreground": primaryForeground,
    "--secondary": secondary,
    "--secondary-foreground": secondaryForeground,
    "--accent": accent,
    "--accent-foreground": accentForeground,
    "--accent-warm": accentWarm,
    "--accent-warm-fg": accentWarmFg,
    "--accent-warm-soft": accentWarmSoft,
    "--destructive": destructive,
    "--destructive-foreground": destructiveForeground,
    "--ring": accentWarm,
    "--status-ok": statusOk,
    "--status-warn": statusWarn,
    "--status-error": statusError,
    "--diff-add-bg": hexToRgba(diffAddPigment, isDark ? 0.13 : 0.11),
    "--diff-add-highlight": hexToRgba(diffAddPigment, isDark ? 0.27 : 0.24),
    "--diff-remove-bg": hexToRgba(diffRemovePigment, isDark ? 0.14 : 0.1),
    "--diff-remove-highlight": hexToRgba(diffRemovePigment, isDark ? 0.28 : 0.22),
    "--code-bg": codeBg,
    "--syntax-string": syntaxString,
    "--syntax-keyword": syntaxKeyword,
    "--syntax-function": syntaxFunction,
    "--syntax-type": syntaxType,
    "--syntax-comment": syntaxComment,
    "--syntax-invalid": syntaxInvalid,
    "--selection-bg": hexToRgba(accentWarm, isDark ? 0.26 : 0.2),
    "--scrollbar-thumb": hexToRgba(mutedForeground, 0.28),
    "--scrollbar-thumb-hover": hexToRgba(mutedForeground, 0.48),
    "--shadow-card": shadowCard,
    "--shadow-elevated": shadowElevated,
  }
}
