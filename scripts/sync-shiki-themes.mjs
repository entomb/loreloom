import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..")
const OUTPUT_PATH = path.join(REPO_ROOT, "src/client/lib/shiki-palettes.ts")

/**
 * Curated upstream `@shikijs/themes` identifiers extracted into Loreloom's lightweight
 * workbench palette module (never bundling full TextMate grammar scopes to the client).
 */
const CURATED_SHIKI_THEME_IDS = [
  // Dark themes
  "catppuccin-mocha",
  "catppuccin-macchiato",
  "catppuccin-frappe",
  "tokyo-night",
  "nord",
  "dracula",
  "rose-pine",
  "rose-pine-moon",
  "gruvbox-dark-medium",
  "one-dark-pro",
  "github-dark",
  "solarized-dark",
  "kanagawa-wave",
  "everforest-dark",
  "vesper",
  // Light themes
  "catppuccin-latte",
  "rose-pine-dawn",
  "github-light",
  "solarized-light",
  "gruvbox-light-medium",
  "everforest-light",
]

/** Exact VS Code workbench color keys extracted verbatim from each upstream theme. */
const WORKBENCH_COLOR_KEYS = [
  "titleBar.activeBackground",
  "activityBar.background",
  "sideBar.background",
  "editorGroupHeader.tabsBackground",
  "tab.inactiveBackground",
  "tab.activeBackground",
  "editor.background",
  "editorWidget.background",
  "dropdown.background",
  "panel.background",
  "statusBar.background",
  "textCodeBlock.background",
  "editor.foreground",
  "foreground",
  "descriptionForeground",
  "sideBar.foreground",
  "editorLineNumber.foreground",
  "input.placeholderForeground",
  "list.hoverBackground",
  "list.activeSelectionBackground",
  "list.inactiveSelectionBackground",
  "editor.selectionBackground",
  "panel.border",
  "sideBar.border",
  "editorWidget.border",
  "editorGroup.border",
  "input.border",
  "focusBorder",
  "button.background",
  "button.foreground",
  "textLink.foreground",
  "activityBarBadge.background",
  "badge.background",
  "statusBarItem.remoteBackground",
  "errorForeground",
  "editorError.foreground",
  "editorWarning.foreground",
  "gitDecoration.addedResourceForeground",
  "gitDecoration.modifiedResourceForeground",
  "gitDecoration.deletedResourceForeground",
  "diffEditor.insertedTextBackground",
  "diffEditor.insertedLineBackground",
  "diffEditor.removedTextBackground",
  "diffEditor.removedLineBackground",
  "terminal.ansiGreen",
  "terminal.ansiYellow",
  "terminal.ansiRed",
  "terminal.ansiBlue",
  "terminal.ansiMagenta",
  "terminal.ansiCyan",
  "scrollbarSlider.background",
  "scrollbarSlider.hoverBackground",
]

/** Representative TextMate scope groups sampled for themes that omit terminal ANSI tokens. */
const TOKEN_ACCENT_SCOPES = {
  string: ["string", "string.quoted"],
  keyword: ["keyword", "keyword.control", "storage.type"],
  function: ["entity.name.function", "support.function"],
  type: ["entity.name.type", "support.type", "entity.name.class"],
  comment: ["comment", "punctuation.definition.comment"],
  invalid: ["invalid", "invalid.illegal"],
}

function normalizeScopeList(scope) {
  if (typeof scope === "string") {
    return scope
      .split(",")
      .map(part => part.trim())
      .filter(Boolean)
  }
  if (Array.isArray(scope)) {
    return scope.filter(item => typeof item === "string").map(item => item.trim())
  }
  return []
}

function extractTokenAccents(tokenColors) {
  const result = {}
  if (!Array.isArray(tokenColors)) {
    return result
  }

  for (const [accentKey, targetScopes] of Object.entries(TOKEN_ACCENT_SCOPES)) {
    for (const rule of tokenColors) {
      const fg = rule?.settings?.foreground
      if (typeof fg !== "string" || !fg.startsWith("#")) {
        continue
      }
      const scopes = normalizeScopeList(rule.scope).filter(s => !s.includes(" "))
      const matched = targetScopes.some(target => scopes.some(s => s === target || s.startsWith(`${target}.`)))
      if (matched) {
        result[accentKey] = fg
        break
      }
    }
  }

  return result
}

function formatRecord(record, indent) {
  const entries = Object.entries(record)
  if (entries.length === 0) {
    return "{}"
  }
  const pad = " ".repeat(indent)
  const closingPad = " ".repeat(indent - 2)
  const lines = entries.map(([key, value]) => {
    const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
    return `${pad}${safeKey}: ${JSON.stringify(value)},`
  })
  return `{\n${lines.join("\n")}\n${closingPad}}`
}

async function main() {
  const shikiPkgPath = path.join(REPO_ROOT, "node_modules/@shikijs/themes/package.json")
  const shikiPkg = JSON.parse(await fs.readFile(shikiPkgPath, "utf8"))

  const palettes = []
  for (const id of CURATED_SHIKI_THEME_IDS) {
    const mod = await import(`@shikijs/themes/${id}`)
    const theme = mod.default
    if (!theme || typeof theme !== "object") {
      throw new Error(`Unexpected module shape for @shikijs/themes/${id}`)
    }

    const rawColors = theme.colors ?? {}
    const colors = {}
    for (const key of WORKBENCH_COLOR_KEYS) {
      const value = rawColors[key]
      if (typeof value === "string" && value.trim().length > 0) {
        colors[key] = value.trim()
      }
    }

    const tokenAccents = extractTokenAccents(theme.tokenColors)
    const mode = theme.type === "light" ? "light" : "dark"
    const upstreamName =
      typeof theme.displayName === "string" && theme.displayName.trim().length > 0
        ? theme.displayName.trim()
        : typeof theme.name === "string"
          ? theme.name.trim()
          : id

    palettes.push({ id, upstreamName, mode, colors, tokenAccents })
  }

  const unionLines = CURATED_SHIKI_THEME_IDS.map(id => `  | ${JSON.stringify(id)}`).join("\n")
  const entryBlocks = palettes
    .map(entry => {
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(entry.id) ? entry.id : JSON.stringify(entry.id)
      return [
        `  ${key}: {`,
        `    id: ${JSON.stringify(entry.id)},`,
        `    upstreamName: ${JSON.stringify(entry.upstreamName)},`,
        `    mode: ${JSON.stringify(entry.mode)},`,
        `    colors: ${formatRecord(entry.colors, 6)},`,
        `    tokenAccents: ${formatRecord(entry.tokenAccents, 6)},`,
        `  },`,
      ].join("\n")
    })
    .join("\n")

  const source = [
    `// Extracted from @shikijs/themes v${shikiPkg.version} by scripts/sync-shiki-themes.mjs.`,
    `// Contains ONLY upstream VS Code workbench colors and representative syntax accents.`,
    ``,
    `export type ShikiThemeId =`,
    unionLines,
    ``,
    `export type ShikiThemeMode = "dark" | "light"`,
    ``,
    `export interface ShikiTokenAccents {`,
    `  string?: string`,
    `  keyword?: string`,
    `  function?: string`,
    `  type?: string`,
    `  comment?: string`,
    `  invalid?: string`,
    `}`,
    ``,
    `export interface ShikiWorkbenchPalette {`,
    `  id: ShikiThemeId`,
    `  upstreamName: string`,
    `  mode: ShikiThemeMode`,
    `  colors: Readonly<Record<string, string>>`,
    `  tokenAccents: Readonly<ShikiTokenAccents>`,
    `}`,
    ``,
    `/** Verbatim upstream VS Code workbench color subsets from @shikijs/themes. */`,
    `export const SHIKI_WORKBENCH_PALETTES: Readonly<Record<ShikiThemeId, ShikiWorkbenchPalette>> = {`,
    entryBlocks,
    `}`,
    ``,
  ].join("\n")

  await fs.writeFile(OUTPUT_PATH, source, "utf8")
  console.info(
    `Synced ${palettes.length} @shikijs/themes v${shikiPkg.version} workbench palettes -> ${path.relative(REPO_ROOT, OUTPUT_PATH)}`
  )
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
