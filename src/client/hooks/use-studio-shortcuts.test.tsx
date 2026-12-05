import { cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PaletteMode } from "@/components/shell/command-palette"
import { ShortcutsSettingsSection } from "@/components/settings/shortcuts-settings-section"
import type { WorkspaceTab } from "@/components/workspace/workspace-pane"
import { ZEN_MODE_SHORTCUT_LABEL, useStudioShortcuts } from "@/hooks/use-studio-shortcuts"
import type { UseStudioShortcutsOptions } from "@/hooks/use-studio-shortcuts"

function ShortcutHarness({
  options,
  renderDialog = false,
}: {
  options: UseStudioShortcutsOptions
  renderDialog?: boolean
}) {
  useStudioShortcuts(options)
  return (
    <div>
      <button type="button" data-testid="outside-button">
        Outside
      </button>
      <input type="text" aria-label="Text input" />
      <textarea aria-label="Source editor" />
      <div contentEditable suppressContentEditableWarning data-testid="rich-editor">
        Editable prose
      </div>
      {renderDialog ? (
        <div role="dialog" aria-label="Settings">
          Dialog body
        </div>
      ) : null}
    </div>
  )
}

function makeShortcutOptions(overrides: Partial<UseStudioShortcutsOptions> = {}): UseStudioShortcutsOptions {
  return {
    activeFilePath: "posts/guide.md",
    paletteOpen: false,
    paletteMode: "commands",
    settingsOpen: false,
    isAnyModalOpen: false,
    onOpenCommandPalette: vi.fn<(mode: PaletteMode) => void>(),
    onCloseCommandPalette: vi.fn<() => void>(),
    onToggleSettings: vi.fn<() => void>(),
    onOpenSearch: vi.fn<() => void>(),
    onToggleZenMode: vi.fn<() => void>(),
    onSelectTab: vi.fn<(tab: WorkspaceTab) => void>(),
    onCloseTab: vi.fn<(filePath: string) => void>(),
    onOpenWorkspacePicker: vi.fn<() => void>(),
    onToggleExplorer: vi.fn<() => void>(),
    onToggleChat: vi.fn<() => void>(),
    onToggleHistory: vi.fn<() => void>(),
    onZoomIn: vi.fn<() => void>(),
    onZoomOut: vi.fn<() => void>(),
    onResetZoom: vi.fn<() => void>(),
    ...overrides,
  }
}

describe("useStudioShortcuts keyboard isolation", () => {
  afterEach(() => {
    cleanup()
  })

  it("never intercepts Cmd/Ctrl+Shift+Z so TipTap and textarea Redo stay intact", () => {
    const options = makeShortcutOptions()
    const { getByLabelText, getByTestId } = render(<ShortcutHarness options={options} />)

    const targets = [
      getByLabelText("Source editor"),
      getByLabelText("Text input"),
      getByTestId("rich-editor"),
      getByTestId("outside-button"),
    ]

    for (const target of targets) {
      const event = new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }

    expect(options.onToggleZenMode).not.toHaveBeenCalled()
  })

  it("toggles Zen Focus Mode on Shift+Cmd+Backslash outside inputs, but ignores it inside editable targets", () => {
    const options = makeShortcutOptions()
    const { getByLabelText, getByTestId } = render(<ShortcutHarness options={options} />)

    fireEvent.keyDown(getByLabelText("Source editor"), {
      key: "|",
      code: "Backslash",
      metaKey: true,
      shiftKey: true,
    })
    fireEvent.keyDown(getByTestId("rich-editor"), {
      key: "\\",
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
    })
    expect(options.onToggleZenMode).not.toHaveBeenCalled()

    fireEvent.keyDown(getByTestId("outside-button"), {
      key: "|",
      code: "Backslash",
      metaKey: true,
      shiftKey: true,
    })
    expect(options.onToggleZenMode).toHaveBeenCalledExactlyOnceWith()
  })

  it("blocks global view and tab shortcuts when isAnyModalOpen is true or a dialog is open in the DOM", () => {
    const modalFlagOptions = makeShortcutOptions({ isAnyModalOpen: true })
    const { getByTestId, rerender } = render(<ShortcutHarness options={modalFlagOptions} />)

    const outside = getByTestId("outside-button")
    fireEvent.keyDown(outside, { key: "1", metaKey: true })
    fireEvent.keyDown(outside, { key: "w", metaKey: true })
    fireEvent.keyDown(outside, { key: "h", metaKey: true })
    fireEvent.keyDown(outside, { key: "|", code: "Backslash", metaKey: true, shiftKey: true })

    expect(modalFlagOptions.onSelectTab).not.toHaveBeenCalled()
    expect(modalFlagOptions.onCloseTab).not.toHaveBeenCalled()
    expect(modalFlagOptions.onToggleHistory).not.toHaveBeenCalled()
    expect(modalFlagOptions.onToggleZenMode).not.toHaveBeenCalled()

    // Even when isAnyModalOpen is false, a mounted [role="dialog"] blocks global navigation shortcuts.
    const domDialogOptions = makeShortcutOptions({ isAnyModalOpen: false })
    rerender(<ShortcutHarness options={domDialogOptions} renderDialog />)

    fireEvent.keyDown(getByTestId("outside-button"), { key: "1", metaKey: true })
    fireEvent.keyDown(getByTestId("outside-button"), { key: "w", metaKey: true })
    expect(domDialogOptions.onSelectTab).not.toHaveBeenCalled()
    expect(domDialogOptions.onCloseTab).not.toHaveBeenCalled()

    // Once dialogs are closed, shortcuts fire normally outside inputs.
    rerender(<ShortcutHarness options={domDialogOptions} renderDialog={false} />)
    fireEvent.keyDown(getByTestId("outside-button"), { key: "1", metaKey: true })
    fireEvent.keyDown(getByTestId("outside-button"), { key: "w", metaKey: true })
    expect(domDialogOptions.onSelectTab).toHaveBeenCalledWith("blueprint")
    expect(domDialogOptions.onCloseTab).toHaveBeenCalledWith("posts/guide.md")
  })

  it("documents accurate Enter vs Shift+Enter chat keys and rebound Zen shortcut in ShortcutsSettingsSection", () => {
    const { getByText } = render(<ShortcutsSettingsSection />)

    const sendRow = getByText("Send Chat Message").parentElement?.parentElement
    const newlineRow = getByText("Newline in Chat").parentElement?.parentElement
    const zenRow = getByText("Zen Focus Mode").parentElement?.parentElement
    const redoRow = getByText("Redo Edit").parentElement?.parentElement

    expect(sendRow?.textContent).toContain("Enter")
    expect(sendRow?.textContent).not.toContain("⌘Enter")
    expect(newlineRow?.textContent).toContain("⇧Enter")
    expect(zenRow?.textContent).toContain(ZEN_MODE_SHORTCUT_LABEL)
    expect(redoRow?.textContent).toContain("⇧⌘Z")
    expect(getByText("Zoom In").parentElement?.parentElement?.textContent).toContain("⌘+")
    expect(getByText("Zoom Out").parentElement?.parentElement?.textContent).toContain("⌘-")
    expect(getByText("Reset Zoom").parentElement?.parentElement?.textContent).toContain("⌘0")
  })

  it("handles Cmd/Ctrl zoom in, zoom out, and reset zoom chords even inside editable inputs", () => {
    const options = makeShortcutOptions()
    const { getByLabelText, getByTestId } = render(<ShortcutHarness options={options} />)

    const editor = getByLabelText("Source editor")
    fireEvent.keyDown(editor, { key: "=", code: "Equal", metaKey: true })
    fireEvent.keyDown(editor, { key: "+", code: "Equal", ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(getByTestId("rich-editor"), { key: "-", code: "Minus", metaKey: true })
    fireEvent.keyDown(editor, { key: "0", code: "Digit0", metaKey: true })

    expect(options.onZoomIn).toHaveBeenCalledTimes(2)
    expect(options.onZoomOut).toHaveBeenCalledExactlyOnceWith()
    expect(options.onResetZoom).toHaveBeenCalledExactlyOnceWith()
  })
})
