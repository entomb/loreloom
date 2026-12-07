import { useMemo, useState } from "react"
import { Search } from "lucide-react"
import { ZEN_MODE_SHORTCUT_LABEL } from "@/hooks/use-studio-shortcuts"

interface ShortcutItem {
  category: string
  action: string
  description: string
  keys: string[]
}

export const KEYBOARD_SHORTCUTS: readonly ShortcutItem[] = [
  {
    category: "Navigation & Files",
    action: "Command Palette",
    description: "Search commands, files, and themes",
    keys: ["⌘K"],
  },
  {
    category: "Navigation & Files",
    action: "Quick Open File",
    description: "Jump to any file or open tab",
    keys: ["⌘P"],
  },
  {
    category: "Navigation & Files",
    action: "Search in Workspace",
    description: "Search text across workspace files",
    keys: ["⇧⌘F"],
  },
  {
    category: "Navigation & Files",
    action: "Open File or Folder",
    description: "Open a Markdown file or switch local folder",
    keys: ["⌘O"],
  },
  {
    category: "Navigation & Files",
    action: "Open Settings",
    description: "Open themes, editor, and AI settings",
    keys: ["⌘,"],
  },
  {
    category: "Navigation & Files",
    action: "Close Active Tab",
    description: "Close the current tab",
    keys: ["⌘W"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Blueprint View",
    description: "Show section outline",
    keys: ["⌘1"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Split View",
    description: "Show outline and draft side by side",
    keys: ["⌘2"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Document View",
    description: "Show Markdown editor",
    keys: ["⌘3"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Left Sidebar",
    description: "Show or hide Explorer / Search",
    keys: ["⌘B"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Chat Panel",
    description: "Show or hide Chat",
    keys: ["⌘J"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Article History",
    description: "Open file history and diffs",
    keys: ["⌘H"],
  },
  {
    category: "Views & Layout",
    action: "Zen Focus Mode",
    description: "Hide sidebars for focus",
    keys: [ZEN_MODE_SHORTCUT_LABEL],
  },
  {
    category: "Views & Layout",
    action: "Zoom In",
    description: "Increase whole-app interface scale",
    keys: ["⌘+"],
  },
  {
    category: "Views & Layout",
    action: "Zoom Out",
    description: "Decrease whole-app interface scale",
    keys: ["⌘-"],
  },
  {
    category: "Views & Layout",
    action: "Reset Zoom",
    description: "Reset interface scale to 100%",
    keys: ["⌘0"],
  },
  {
    category: "Writing & AI",
    action: "Find in File",
    description: "Find text in the active document",
    keys: ["⌘F"],
  },
  {
    category: "Writing & AI",
    action: "Find & Replace",
    description: "Find and replace text in the active document",
    keys: ["⌥⌘F"],
  },
  {
    category: "Writing & AI",
    action: "Save Draft",
    description: "Save the current file to disk",
    keys: ["⌘S"],
  },
  {
    category: "Writing & AI",
    action: "Redo Edit",
    description: "Redo the last undone change in Draft",
    keys: ["⇧⌘Z"],
  },
  {
    category: "Writing & AI",
    action: "Ask AI About Selection",
    description: "Send selected text to Chat",
    keys: ["⇧⌘L"],
  },
  {
    category: "Writing & AI",
    action: "Send Chat Message",
    description: "Send message in Chat",
    keys: ["Enter"],
  },
  {
    category: "Writing & AI",
    action: "Newline in Chat",
    description: "Insert a line break in Chat",
    keys: ["⇧Enter"],
  },
]

/** Settings → Keyboard Shortcuts searchable reference table synced with runtime studio hotkeys. */
export function ShortcutsSettingsSection() {
  const [shortcutSearch, setShortcutSearch] = useState("")

  const filteredShortcuts = useMemo(() => {
    const needle = shortcutSearch.trim().toLowerCase()
    if (!needle) {
      return KEYBOARD_SHORTCUTS
    }
    return KEYBOARD_SHORTCUTS.filter(
      item =>
        item.action.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        item.category.toLowerCase().includes(needle) ||
        item.keys.some(key => key.toLowerCase().includes(needle))
    )
  }, [shortcutSearch])

  const shortcutsByCategory = useMemo(() => {
    const grouped = new Map<string, ShortcutItem[]>()
    for (const item of filteredShortcuts) {
      const list = grouped.get(item.category) ?? []
      list.push(item)
      grouped.set(item.category, list)
    }
    return [...grouped.entries()]
  }, [filteredShortcuts])

  return (
    <div className="space-y-4">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          type="text"
          value={shortcutSearch}
          onChange={event => setShortcutSearch(event.target.value)}
          placeholder="Filter shortcuts..."
          aria-label="Filter keyboard shortcuts"
          className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
        />
      </div>

      {shortcutsByCategory.length === 0 ? (
        <div className="py-10 text-center text-sm text-foreground-subtle/70">
          No shortcuts match &ldquo;{shortcutSearch}&rdquo;.
        </div>
      ) : (
        <div className="space-y-4">
          {shortcutsByCategory.map(([category, items]) => (
            <section key={category} className="space-y-1.5">
              <h3 className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {category}
              </h3>
              <div className="divide-y divide-border/60 rounded-md border border-border bg-panel/45">
                {items.map(item => (
                  <div
                    key={`${category}-${item.action}`}
                    className="flex items-center justify-between gap-3 px-3.5 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground">{item.action}</div>
                      <div className="text-xs text-foreground-subtle/75">{item.description}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.keys.map(key => (
                        <kbd
                          key={key}
                          className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-xs font-medium text-foreground shadow-2xs"
                        >
                          {key}
                        </kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      <p className="text-xs text-foreground-subtle/70">
        On Windows and Linux, use{" "}
        <kbd className="rounded border border-border bg-muted px-1 font-mono text-xs">Ctrl</kbd> in place of{" "}
        <kbd className="rounded border border-border bg-muted px-1 font-mono text-xs">⌘</kbd>.
      </p>
    </div>
  )
}
