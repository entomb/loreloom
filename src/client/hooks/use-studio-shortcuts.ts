import { useEffect, useRef } from "react"
import type { PaletteMode } from "@/components/shell/command-palette"
import type { WorkspaceTab } from "@/components/workspace/workspace-pane"

/** Display label for the rebound Zen Focus Mode shortcut (non-colliding with Redo `⇧⌘Z`). */
export const ZEN_MODE_SHORTCUT_LABEL = "⇧⌘\\"

export interface UseStudioShortcutsOptions {
  activeFilePath: string | null
  paletteOpen: boolean
  paletteMode: PaletteMode
  settingsOpen: boolean
  /** True whenever any modal dialog or slide-over drawer is open (settings, palette, picker, history, confirm). */
  isAnyModalOpen: boolean
  onOpenCommandPalette: (mode: PaletteMode) => void
  onCloseCommandPalette: () => void
  onToggleSettings: () => void
  onOpenSearch: () => void
  onToggleZenMode: () => void
  onSelectTab: (tab: WorkspaceTab) => void
  onCloseTab: (filePath: string) => void
  onOpenWorkspacePicker: () => void
  onToggleExplorer: () => void
  onToggleChat: () => void
  onToggleHistory: () => void
  onZoomIn?: () => void
  onZoomOut?: () => void
  onResetZoom?: () => void
}

/** Returns true when `target` is a text input, textarea, select, or contenteditable surface. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  const tagName = target.tagName
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true
  }
  const contentEditableAttr = target.getAttribute("contenteditable")
  if (target.isContentEditable || contentEditableAttr === "" || contentEditableAttr === "true") {
    return true
  }
  return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'))
}

function isZenModeChord(event: KeyboardEvent): boolean {
  if (!event.shiftKey) {
    return false
  }
  // US keyboards emit `|` when Shift+\ is pressed, while synthetic tests may emit `\` or code `Backslash`.
  return event.code === "Backslash" || event.key === "\\" || event.key === "|"
}

function isZoomInChord(event: KeyboardEvent): boolean {
  return event.key === "+" || event.key === "=" || event.code === "Equal" || event.code === "NumpadAdd"
}

function isZoomOutChord(event: KeyboardEvent): boolean {
  return event.key === "-" || event.key === "_" || event.code === "Minus" || event.code === "NumpadSubtract"
}

function isResetZoomChord(event: KeyboardEvent): boolean {
  return !event.shiftKey && (event.key === "0" || event.code === "Digit0" || event.code === "Numpad0")
}

function isDomDialogOpen(): boolean {
  if (typeof document === "undefined") {
    return false
  }
  return document.querySelector('[role="dialog"]') !== null
}

/**
 * Registers Loreloom's global studio keyboard shortcuts on `window` once via a ref-backed handler.
 *
 * - Leaves `⇧⌘Z` untouched so Milkdown/ProseMirror and CodeMirror Source Redo always receive it cleanly.
 * - Rebinds Zen Focus Mode to `⇧⌘\`.
 * - Suppresses studio navigation shortcuts (`⌘1/2/3`, `⌘W`, `⌘H`, `⌘J`, `⌘O`, `⌘B`, `⇧⌘\`, `⇧⌘F`)
 *   whenever a modal dialog is open, `event.defaultPrevented` is true, or focus is inside an editable input.
 */
export function useStudioShortcuts(options: UseStudioShortcutsOptions): void {
  const optionsRef = useRef(options)

  useEffect(() => {
    optionsRef.current = options
  }, [options])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) {
        return
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return
      }

      const opts = optionsRef.current
      const key = event.key.toLowerCase()

      // Zoom chords work globally (including inside editors and dialogs) so browser/Electron zoom stays in sync.
      if (isZoomInChord(event) && opts.onZoomIn) {
        event.preventDefault()
        opts.onZoomIn()
        return
      }
      if (isZoomOutChord(event) && opts.onZoomOut) {
        event.preventDefault()
        opts.onZoomOut()
        return
      }
      if (isResetZoomChord(event) && opts.onResetZoom) {
        event.preventDefault()
        opts.onResetZoom()
        return
      }

      const hasOpenDialog = opts.isAnyModalOpen || isDomDialogOpen()
      const hasOtherModalBesidesPalette = hasOpenDialog && !opts.paletteOpen
      const hasOtherModalBesidesSettings = hasOpenDialog && !opts.settingsOpen

      if (key === "k" && !event.shiftKey) {
        if (hasOtherModalBesidesPalette) {
          return
        }
        event.preventDefault()
        if (opts.paletteOpen && opts.paletteMode === "commands") {
          opts.onCloseCommandPalette()
        } else {
          opts.onOpenCommandPalette("commands")
        }
        return
      }

      if (key === "p" && !event.shiftKey) {
        if (hasOtherModalBesidesPalette) {
          return
        }
        event.preventDefault()
        if (opts.paletteOpen && opts.paletteMode === "files") {
          opts.onCloseCommandPalette()
        } else {
          opts.onOpenCommandPalette("files")
        }
        return
      }

      if (key === "," && !event.shiftKey) {
        if (hasOtherModalBesidesSettings) {
          return
        }
        event.preventDefault()
        opts.onToggleSettings()
        return
      }

      // Never intercept studio navigation or layout chords while any modal dialog is open.
      if (hasOpenDialog) {
        return
      }

      if (key === "f" && event.shiftKey) {
        event.preventDefault()
        opts.onOpenSearch()
        return
      }

      // Guard editable inputs consistently for navigation, view switching, and sidebar/focus chords.
      if (isEditableTarget(event.target)) {
        return
      }

      if (isZenModeChord(event)) {
        event.preventDefault()
        opts.onToggleZenMode()
        return
      }

      if ((key === "1" || key === "2" || key === "3") && !event.shiftKey) {
        event.preventDefault()
        if (key === "1") {
          opts.onSelectTab("blueprint")
        } else if (key === "2") {
          opts.onSelectTab("split")
        } else {
          opts.onSelectTab("draft")
        }
        return
      }

      if (key === "w" && !event.shiftKey && opts.activeFilePath) {
        event.preventDefault()
        opts.onCloseTab(opts.activeFilePath)
        return
      }

      if (key === "o" && !event.shiftKey) {
        event.preventDefault()
        opts.onOpenWorkspacePicker()
        return
      }

      if (key === "b" && !event.shiftKey) {
        event.preventDefault()
        opts.onToggleExplorer()
        return
      }

      if (key === "j" && !event.shiftKey) {
        event.preventDefault()
        opts.onToggleChat()
        return
      }

      if (key === "h" && !event.shiftKey && opts.activeFilePath) {
        event.preventDefault()
        opts.onToggleHistory()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [])
}
