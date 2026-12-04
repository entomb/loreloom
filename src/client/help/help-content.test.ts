import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { findHelpArticle, helpArticles, helpWiki, searchHelp } from "@shared/help"
import { isHelpArticleId, isHelpIdSegment, isHelpWikiLink, resolveHelpLink } from "@shared/help-links"
import { KEYBOARD_SHORTCUTS } from "@/components/settings/shortcuts-settings-section"
import { CHAT_COMMANDS } from "@/lib/chat-commands"

const HELP_DIR = path.dirname(fileURLToPath(import.meta.url))
const MAX_SUMMARY_LENGTH = 180
const EXTERNAL_LINK_RE = /^(?:https?:|mailto:)/i

interface ManifestEntry {
  id: string
  title: string
  summary: string
  keywords?: string
}

interface ManifestSection {
  id: string
  title: string
  articles: ManifestEntry[]
}

function readManifest(): { sections: ManifestSection[] } {
  return JSON.parse(fs.readFileSync(path.join(HELP_DIR, "index.json"), "utf8")) as {
    sections: ManifestSection[]
  }
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split("\n")
  let inFence = false
  const kept: string[] = []
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) {
      kept.push(line)
    }
  }
  return kept.join("\n")
}

function extractMarkdownLinks(markdown: string): string[] {
  const withoutFences = stripFencedCodeBlocks(markdown).replace(/`[^`]*`/g, "")
  const links: string[] = []
  for (const match of withoutFences.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (match[1]) {
      links.push(match[1])
    }
  }
  return links
}

function listDiskMarkdownFiles(rootDir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) {
      continue
    }
    const fullPath = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(fullPath)) {
        if (child.endsWith(".md")) {
          files.push(`${entry.name}/${child.slice(0, -3)}`)
        }
      }
    } else if (entry.name.endsWith(".md")) {
      files.push(entry.name)
    }
  }
  return files
}

/** Parses pipe tables into trimmed cells, dropping header separators. */
function parseTableRows(markdown: string): string[][] {
  return markdown
    .split("\n")
    .filter(line => line.trim().startsWith("|"))
    .map(line =>
      line
        .trim()
        .slice(1, -1)
        .split("|")
        .map(cell => cell.trim())
    )
    .filter(cells => !cells.every(cell => /^:?-{3,}:?$/.test(cell)))
}

/** Extracts the inline-code spans of a table cell, e.g. `` `⇧⌘F` `` -> ["⇧⌘F"]. */
function codeSpans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]!)
}

function stripCodeSpan(cell: string): string {
  return cell.replace(/^`([^`]+)`$/, "$1")
}

describe("bundled help wiki content integrity", () => {
  it("matches index.json, disk files, and compiled docs.gen.ts with unique kebab-case ids and no orphans", () => {
    const manifest = readManifest()
    const seenSections = new Set<string>()
    const manifestIds: string[] = []
    const invalidIds: string[] = []

    expect(manifest.sections.length).toBeGreaterThan(0)
    for (const section of manifest.sections) {
      if (!isHelpIdSegment(section.id)) {
        invalidIds.push(section.id)
      }
      expect(seenSections.has(section.id)).toBe(false)
      seenSections.add(section.id)
      expect(section.title.trim().length).toBeGreaterThan(0)
      expect(section.articles.length).toBeGreaterThan(0)

      for (const article of section.articles) {
        if (!isHelpIdSegment(article.id)) {
          invalidIds.push(`${section.id}/${article.id}`)
        }
        const fullId = `${section.id}/${article.id}`
        expect(manifestIds).not.toContain(fullId)
        manifestIds.push(fullId)

        // Ensure compiled output is not stale relative to disk edits.
        const diskBody = fs
          .readFileSync(path.join(HELP_DIR, section.id, `${article.id}.md`), "utf8")
          .replaceAll("\r\n", "\n")
          .trim()
        const compiled = findHelpArticle(fullId)
        expect(compiled?.title).toBe(article.title)
        expect(compiled?.summary).toBe(article.summary)
        expect(compiled?.keywords).toBe(article.keywords)
        expect(compiled?.markdown).toBe(diskBody)
      }
    }

    expect(invalidIds).toEqual([])
    expect(helpArticles.map(article => article.id)).toEqual(manifestIds)
    expect(listDiskMarkdownFiles(HELP_DIR).toSorted()).toEqual(manifestIds.toSorted())
  })

  it("enforces short plain-text metadata, non-empty bodies, no H1 headings, and valid links", () => {
    const articleIds = new Set(helpArticles.map(article => article.id))
    const brokenLinks: string[] = []

    for (const article of helpArticles) {
      expect(article.title.trim().length).toBeGreaterThan(0)
      expect(article.title).not.toContain("\n")
      expect(article.summary.trim().length).toBeGreaterThan(0)
      expect(article.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH)
      expect(article.summary).not.toContain("\n")
      expect(article.summary).not.toContain("`")
      expect(article.markdown.trim().length).toBeGreaterThan(0)

      const prose = stripFencedCodeBlocks(article.markdown)
      expect(prose).not.toMatch(/^#[ \t]+/m)

      for (const href of extractMarkdownLinks(article.markdown)) {
        if (isHelpWikiLink(href)) {
          const targetId = resolveHelpLink(article.id, href)
          if (!targetId || !articleIds.has(targetId)) {
            brokenLinks.push(`${article.id} -> ${href}`)
          }
        } else if (!EXTERNAL_LINK_RE.test(href)) {
          brokenLinks.push(`${article.id} -> ${href} (unsupported link scheme)`)
        }
      }
    }

    expect(brokenLinks).toEqual([])
  })

  it("documents every keyboard shortcut and chat command in sync with runtime registries", () => {
    const shortcutsArticle = findHelpArticle("getting-started/keyboard-shortcuts")
    expect(shortcutsArticle).toBeDefined()
    const shortcutRows = parseTableRows(shortcutsArticle!.markdown)
    const rowsByAction = new Map(shortcutRows.map(cells => [cells[0]!, cells]))

    for (const shortcut of KEYBOARD_SHORTCUTS) {
      const row = rowsByAction.get(shortcut.action)
      expect(row).toBeDefined()
      expect(codeSpans(row![1]!)).toEqual(shortcut.keys)
    }
    const registryActions = new Set(KEYBOARD_SHORTCUTS.map(shortcut => shortcut.action))
    const documentedActions = shortcutRows.map(cells => cells[0]!).filter(action => action !== "Action")
    expect(documentedActions.filter(action => !registryActions.has(action))).toEqual([])

    const commandsArticle = findHelpArticle("ai-chat/chat-commands")
    expect(commandsArticle).toBeDefined()
    const commandRows = parseTableRows(commandsArticle!.markdown)
    const rowsByCommand = new Map<string, string[]>()
    for (const cells of commandRows) {
      const command = stripCodeSpan(cells[0] ?? "")
      if (command.startsWith("/")) {
        rowsByCommand.set(command, cells)
      }
    }

    for (const command of CHAT_COMMANDS) {
      const row = rowsByCommand.get(command.slash)
      expect(row).toBeDefined()
      expect(row![1]).toBe(command.description)
    }
    const registrySlashes = new Set<string>(CHAT_COMMANDS.map(command => command.slash))
    expect([...rowsByCommand.keys()].filter(command => !registrySlashes.has(command))).toEqual([])
  })

  it("answers case-insensitive queries and strips capitalized stopwords with searchHelp", () => {
    expect(helpWiki.sections.length).toBeGreaterThan(0)
    expect(searchHelp("opencode not found", 1)[0]?.id).toBe("ai-chat/set-up-ai")
    expect(searchHelp("how do I accept or reject a diff?", 1)[0]?.id).toBe("ai-chat/review-proposals")
    expect(searchHelp("zen focus mode shortcut", 1)[0]?.id).toBe("getting-started/keyboard-shortcuts")
    expect(searchHelp("/tighten", 1)[0]?.id).toBe("ai-chat/chat-commands")

    // Case-insensitive matching across capitalized product terms and acronyms.
    expect(searchHelp("zen", 1)[0]?.id).toBe("getting-started/keyboard-shortcuts")
    expect(searchHelp("ctrl", 1)[0]?.id).toBe("getting-started/keyboard-shortcuts")
    expect(searchHelp("wsl", 1)[0]?.id).toBe("settings-and-data/windows-and-wsl")
    expect(searchHelp("ai", 1)[0]?.id).toBe("ai-chat/set-up-ai")
    expect(searchHelp("BLUEPRINT", 1)[0]?.id).toBe("blueprint/blueprint-basics")
    expect(searchHelp("restore an old version", 1)[0]?.id).toBe("history/article-history")
    expect(searchHelp("file changed on disk conflict", 1)[0]?.id).toBe("writing/file-conflicts")
    expect(searchHelp("install skill from skills.sh", 1)[0]?.id).toBe("ai-chat/skills")
    expect(searchHelp("where does loreloom store data", 1)[0]?.id).toBe("settings-and-data/data-and-privacy")
    expect(searchHelp("diff review side drawer bottom modal", 1)[0]?.id).toBe("settings-and-data/editor-workflow")
    expect(searchHelp("change markdown font editor width", 1)[0]?.id).toBe("settings-and-data/appearance")
    expect(searchHelp("interface zoom scale", 1)[0]?.id).toBe("settings-and-data/appearance")

    // Capitalized stopwords are stripped just like lowercase ones.
    expect(searchHelp("How do I")).toEqual([])
    expect(searchHelp("", 2)).toHaveLength(2)
  })

  it("validates wiki links strictly and rejects obfuscated schemes and root escapes", () => {
    const jsScheme = "javascript"
    expect(["ai-chat/set-up-ai", "ai-chat"].filter(isHelpArticleId)).toEqual(["ai-chat/set-up-ai"])

    const validLinks = ["../ai-chat/set-up-ai.md", "keyboard-shortcuts.md#navigation", "Keyboard-Shortcuts.MD"]
    expect(validLinks.filter(isHelpWikiLink)).toEqual(validLinks)

    const blockedLinks = [
      ` ${jsScheme}:alert(1).md`,
      `\t${jsScheme}:alert(1).md`,
      `java\tscript:alert(1).md`,
      `${jsScheme}:alert(1).md`,
      "https://example.com/guide.md",
      "/abs/path.md",
      "../ai-chat/set-up-ai.md?foo=1",
      String.raw`..\ai-chat\set-up-ai.md`,
    ]
    expect(blockedLinks.filter(isHelpWikiLink)).toEqual([])

    expect(resolveHelpLink("getting-started/welcome", "../ai-chat/set-up-ai.md#install")).toBe("ai-chat/set-up-ai")
    expect(resolveHelpLink("getting-started/welcome", "../AI-Chat/Set-Up-AI.md")).toBe("ai-chat/set-up-ai")
    expect(resolveHelpLink("getting-started/welcome", "keyboard-shortcuts.md")).toBe(
      "getting-started/keyboard-shortcuts"
    )
    expect(resolveHelpLink("getting-started/welcome", "../../etc/passwd.md")).toBeNull()
  })
})
