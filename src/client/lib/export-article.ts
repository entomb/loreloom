import { MarkdownManager } from "@tiptap/markdown"
import { generateHTML } from "@tiptap/react"
import { StarterKit } from "@tiptap/starter-kit"

const EXPORT_EXTENSIONS = [
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    underline: false,
  }),
]

let cachedMarkdownManager: MarkdownManager | null = null

function getMarkdownManager(): MarkdownManager {
  if (!cachedMarkdownManager) {
    cachedMarkdownManager = new MarkdownManager({
      extensions: EXPORT_EXTENSIONS,
      indentation: { style: "space", size: 2 },
    })
  }
  return cachedMarkdownManager
}

/** Copies plain text to the system clipboard with a textarea fallback for non-secure contexts. */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }

  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "true")
  textarea.style.position = "fixed"
  textarea.style.opacity = "0"
  textarea.style.pointerEvents = "none"
  document.body.appendChild(textarea)
  textarea.select()
  try {
    const copied = document.execCommand("copy")
    if (!copied) {
      throw new Error("Clipboard copy was rejected by the browser.")
    }
  } finally {
    document.body.removeChild(textarea)
  }
}

/** Copies clean Markdown prose directly to the clipboard. */
export async function copyCleanMarkdown(markdown: string): Promise<void> {
  await copyTextToClipboard(markdown)
}

/** Renders Markdown into clean semantic HTML using the same TipTap StarterKit schema as the Draft editor. */
export function renderMarkdownToHtml(markdown: string): string {
  const manager = getMarkdownManager()
  const parsed = manager.parse(markdown)
  return generateHTML(parsed, EXPORT_EXTENSIONS)
}

/** Copies rendered semantic HTML to the clipboard (both rich HTML and plain HTML text when supported). */
export async function copyArticleHtml(markdown: string): Promise<void> {
  const html = renderMarkdownToHtml(markdown)
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([html], { type: "text/plain" }),
      })
      await navigator.clipboard.write([item])
      return
    } catch {
      // Fall back to writing HTML markup as plain text when rich ClipboardItem is blocked.
    }
  }
  await copyTextToClipboard(html)
}

/** Triggers a browser download of the current Markdown article using its basename. */
export function downloadMarkdownFile(filePath: string, markdown: string): string {
  const slashIndex = filePath.lastIndexOf("/")
  const rawName = slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1)
  const fileName = rawName.toLowerCase().endsWith(".md") ? rawName : `${rawName || "article"}.md`

  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" })
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = objectUrl
  anchor.download = fileName
  anchor.style.display = "none"
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    document.body.removeChild(anchor)
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
  return fileName
}
