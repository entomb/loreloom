import { useCallback, useMemo, useState } from "react"
import type { KeyboardEvent } from "react"
import { Command, defaultFilter } from "cmdk"
import {
  BookOpen,
  Check,
  CircleQuestionMark,
  Clock,
  Code2,
  Columns2,
  Copy,
  Download,
  FileSearch,
  FileText,
  FolderOpen,
  GitBranch,
  History,
  Image as ImageIcon,
  Info,
  Keyboard,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Minus,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Sun,
  X,
} from "lucide-react"
import { isImageFilePath } from "@shared/domain-types"
import type { RecentWorkspace, ThemeId, UiScale, WorkspaceTreeNode } from "@shared/domain-types"
import {
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_THEME_ID,
  DEFAULT_UI_SCALE,
  MAX_UI_SCALE,
  MIN_UI_SCALE,
} from "@shared/settings-schema"
import type { SettingsSection } from "@/components/settings/settings-modal"
import type { WorkspaceTab } from "@/components/workspace/workspace-pane"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { ZEN_MODE_SHORTCUT_LABEL } from "@/hooks/use-studio-shortcuts"
import { abbreviateHomePath, getBasename, getDirname } from "@/lib/studio-format"
import { DARK_THEMES, getThemeDefinition, LIGHT_THEMES, THEME_DEFINITIONS } from "@/lib/themes/themes"
import { cn } from "@/lib/utils"

export type PaletteMode = "commands" | "files" | "themes"

export interface CommandPaletteProps {
  open: boolean
  mode: PaletteMode
  onOpenChange: (open: boolean) => void
  onModeChange: (mode: PaletteMode) => void
  activeTheme: ThemeId
  uiScale?: UiScale
  isExplorerCollapsed: boolean
  isChatCollapsed: boolean
  isHistoryOpen: boolean
  isWorkspaceInitialized?: boolean
  canInitializeWorkspace?: boolean
  isZenMode: boolean
  hasActiveFile: boolean
  activeFilePath: string | null
  openTabs: string[]
  recentFilePaths: string[]
  activeTab: WorkspaceTab
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
  homePath?: string
  onSelectTab: (tab: WorkspaceTab) => void
  onToggleExplorer: () => void
  onOpenSearch: () => void
  onToggleChat: () => void
  onToggleHistory: () => void
  onToggleZenMode: () => void
  onCloseActiveTab: () => void
  onExportMarkdown: () => void
  onExportHtml: () => void
  onDownloadMarkdown: () => void
  onSaveAs?: () => void
  onOpenSettings: (section?: SettingsSection) => void
  onCheckForUpdates: () => void
  onResetLayout: () => void
  onZoomIn?: () => void
  onZoomOut?: () => void
  onResetZoom?: () => void
  onSelectTheme: (themeId: ThemeId) => void
  onToggleThemeMode: () => void
  onOpenWorkspacePicker: () => void
  onOpenFile?: () => void
  onInitializeWorkspace?: () => void
  onOpenRecentWorkspace: (dirPath: string) => Promise<void>
  onSelectFile: (filePath: string) => Promise<void>
}

const ITEM_CLASS =
  "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm text-foreground outline-none transition-colors data-[selected=true]:bg-surface-hover data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-45"

const GROUP_CLASS =
  "mt-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"

function flattenMarkdownFiles(nodes: WorkspaceTreeNode[]): WorkspaceTreeNode[] {
  const files: WorkspaceTreeNode[] = []
  const visit = (list: WorkspaceTreeNode[]): void => {
    for (const node of list) {
      if (node.kind === "file") {
        files.push(node)
      } else if (node.children) {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return files
}

/** Mounted only when `CommandPalette` is open so tree flattening never runs while closed. */
function CommandPaletteBody({
  mode,
  onOpenChange,
  onModeChange,
  activeTheme,
  uiScale = DEFAULT_UI_SCALE,
  isExplorerCollapsed,
  isChatCollapsed,
  isHistoryOpen,
  isWorkspaceInitialized = true,
  canInitializeWorkspace = false,
  isZenMode,
  hasActiveFile,
  activeFilePath,
  openTabs,
  recentFilePaths,
  activeTab,
  tree,
  recents,
  homePath,
  onSelectTab,
  onToggleExplorer,
  onOpenSearch,
  onToggleChat,
  onToggleHistory,
  onToggleZenMode,
  onCloseActiveTab,
  onExportMarkdown,
  onExportHtml,
  onDownloadMarkdown,
  onSaveAs,
  onOpenSettings,
  onCheckForUpdates,
  onResetLayout,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onSelectTheme,
  onToggleThemeMode,
  onOpenWorkspacePicker,
  onOpenFile,
  onInitializeWorkspace,
  onOpenRecentWorkspace,
  onSelectFile,
}: Omit<CommandPaletteProps, "open">) {
  const files = useMemo(() => flattenMarkdownFiles(tree), [tree])
  const activeThemeDef = getThemeDefinition(activeTheme)

  const { recentFileEntries, otherFileEntries } = useMemo(() => {
    const fileByPath = new Map(files.map(file => [file.path, file]))
    const orderedRecentPaths: string[] = []
    const seen = new Set<string>()

    for (const path of [...recentFilePaths, ...openTabs]) {
      if (fileByPath.has(path) && !seen.has(path)) {
        seen.add(path)
        orderedRecentPaths.push(path)
      }
    }

    const recentEntries = orderedRecentPaths
      .map(path => fileByPath.get(path))
      .filter((entry): entry is WorkspaceTreeNode => Boolean(entry))
    const remainingEntries = files.filter(file => !seen.has(file.path))

    return {
      recentFileEntries: recentEntries,
      otherFileEntries: remainingEntries,
    }
  }, [files, openTabs, recentFilePaths])

  const openTabSet = useMemo(() => new Set(openTabs), [openTabs])
  const [inputValue, setInputValue] = useState("")
  const [prefixEnteredCommands, setPrefixEnteredCommands] = useState(false)

  const handleInputValueChange = useCallback(
    (nextValue: string): void => {
      if (mode === "files" && nextValue.startsWith(">")) {
        setPrefixEnteredCommands(true)
        onModeChange("commands")
      } else if (mode === "commands" && prefixEnteredCommands && !nextValue.startsWith(">")) {
        setPrefixEnteredCommands(false)
        onModeChange("files")
      }
      setInputValue(nextValue)
    },
    [mode, onModeChange, prefixEnteredCommands]
  )

  const handleSelectMode = useCallback(
    (nextMode: PaletteMode): void => {
      setPrefixEnteredCommands(false)
      if (nextMode !== "commands" && inputValue.startsWith(">")) {
        setInputValue(inputValue.slice(1).trimStart())
      }
      onModeChange(nextMode)
    },
    [inputValue, onModeChange]
  )

  const handleSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    // Allow native input text-selection/cursor navigation instead of cmdk jumping list focus on Home/End.
    if (
      event.key === "Home" ||
      event.key === "End" ||
      (event.shiftKey &&
        (event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "ArrowUp" ||
          event.key === "ArrowDown"))
    ) {
      event.stopPropagation()
    }
  }, [])

  const commandFilter = useCallback(
    (value: string, search: string, keywords?: string[]): number => {
      if (mode === "commands" && search.startsWith(">")) {
        const stripped = search.slice(1).trimStart()
        return stripped.length === 0 ? 1 : defaultFilter(value, stripped, keywords)
      }
      return defaultFilter(value, search, keywords)
    },
    [mode]
  )

  const runAndClose = (action: () => void): void => {
    action()
    onOpenChange(false)
  }

  return (
    <Command filter={commandFilter} className="flex flex-col bg-surface text-foreground">
      <div className="flex items-center gap-2 border-b border-border px-3">
        {mode === "files" ? (
          <FileSearch className="size-3.5 shrink-0 text-accent-warm" />
        ) : mode === "themes" ? (
          <Palette className="size-3.5 shrink-0 text-accent-warm" />
        ) : (
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <Command.Input
          autoFocus
          value={inputValue}
          onValueChange={handleInputValueChange}
          onKeyDown={handleSearchKeyDown}
          placeholder={
            mode === "files"
              ? "Open a file... (type > for commands)"
              : mode === "themes"
                ? "Search themes..."
                : "Type a command..."
          }
          className="h-10 w-full bg-transparent text-sm text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
        />

        {/* Quick Mode Switcher Pill */}
        <div
          role="tablist"
          aria-label="Palette mode"
          className="flex shrink-0 items-center gap-0.5 rounded border border-border bg-panel p-0.5 font-mono text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "files"}
            onClick={() => handleSelectMode("files")}
            className={cn(
              "rounded-xs px-1.5 py-0.5 transition-colors",
              mode === "files" ? "bg-surface text-foreground" : "text-muted-foreground hover:text-foreground"
            )}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "commands"}
            onClick={() => handleSelectMode("commands")}
            className={cn(
              "rounded-xs px-1.5 py-0.5 transition-colors",
              mode === "commands" ? "bg-surface text-foreground" : "text-muted-foreground hover:text-foreground"
            )}
          >
            Commands
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "themes"}
            onClick={() => handleSelectMode("themes")}
            className={cn(
              "rounded-xs px-1.5 py-0.5 transition-colors",
              mode === "themes" ? "bg-surface text-foreground" : "text-muted-foreground hover:text-foreground"
            )}
          >
            Themes
          </button>
        </div>

        <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
          ESC
        </kbd>
      </div>

      <Command.List className="max-h-80 overflow-y-auto p-1.5">
        <Command.Empty className="py-8 text-center text-sm text-foreground-subtle/65">
          {mode === "files"
            ? "No matching files."
            : mode === "themes"
              ? "No matching themes."
              : "No matching commands."}
        </Command.Empty>

        {mode === "files" ? (
          <>
            {recentFileEntries.length > 0 ? (
              <Command.Group heading="Recently Opened" className={GROUP_CLASS}>
                {recentFileEntries.map(file => {
                  const isActive = file.path === activeFilePath
                  const isOpen = openTabSet.has(file.path)
                  const parentDir = getDirname(file.path)
                  return (
                    <Command.Item
                      key={file.path}
                      value={`${file.name} ${file.path}`}
                      onSelect={() => runAndClose(() => void onSelectFile(file.path))}
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {isImageFilePath(file.path) ? (
                          <ImageIcon
                            className={cn("size-3.5 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground")}
                          />
                        ) : (
                          <FileText
                            className={cn("size-3.5 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground")}
                          />
                        )}
                        <span className={cn("truncate", isActive && "font-medium")}>{getBasename(file.path)}</span>
                        {parentDir ? (
                          <span className="truncate font-mono text-xs text-muted-foreground">{parentDir}</span>
                        ) : null}
                      </span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {isActive ? <span className="text-accent-warm">Active</span> : isOpen ? "Open" : "Recent"}
                      </span>
                    </Command.Item>
                  )
                })}
              </Command.Group>
            ) : null}

            {otherFileEntries.length > 0 ? (
              <Command.Group heading="Workspace Files" className={GROUP_CLASS}>
                {otherFileEntries.map(file => {
                  const parentDir = getDirname(file.path)
                  return (
                    <Command.Item
                      key={file.path}
                      value={`${file.name} ${file.path}`}
                      onSelect={() => runAndClose(() => void onSelectFile(file.path))}
                      className={ITEM_CLASS}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {isImageFilePath(file.path) ? (
                          <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{file.name}</span>
                      </span>
                      <span className="max-w-52 truncate font-mono text-xs text-muted-foreground">
                        {parentDir || file.path}
                      </span>
                    </Command.Item>
                  )
                })}
              </Command.Group>
            ) : null}
          </>
        ) : mode === "themes" ? (
          <>
            <Command.Group heading={`Dark Themes (${DARK_THEMES.length})`} className={GROUP_CLASS}>
              {DARK_THEMES.map(themeDef => {
                const isSelected = themeDef.id === activeTheme
                return (
                  <Command.Item
                    key={themeDef.id}
                    value={`${themeDef.name} ${themeDef.id} dark ${themeDef.source} ${themeDef.description}`}
                    onSelect={() => runAndClose(() => onSelectTheme(themeDef.id))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-3.5 w-10 shrink-0 overflow-hidden rounded-[3px] border"
                        style={{ borderColor: themeDef.swatches.border }}
                      >
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.rail }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.panel }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.bg }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.accent }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.text }} />
                      </span>
                      <span className={cn("truncate", isSelected && "font-medium")}>{themeDef.name}</span>
                      <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                        {themeDef.description}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-xs text-muted-foreground/80">
                        {themeDef.source === "editorial" ? "Editorial" : "VS Code"}
                      </span>
                      {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
                    </span>
                  </Command.Item>
                )
              })}
            </Command.Group>

            <Command.Group heading={`Light Themes (${LIGHT_THEMES.length})`} className={GROUP_CLASS}>
              {LIGHT_THEMES.map(themeDef => {
                const isSelected = themeDef.id === activeTheme
                return (
                  <Command.Item
                    key={themeDef.id}
                    value={`${themeDef.name} ${themeDef.id} light ${themeDef.source} ${themeDef.description}`}
                    onSelect={() => runAndClose(() => onSelectTheme(themeDef.id))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-3.5 w-10 shrink-0 overflow-hidden rounded-[3px] border"
                        style={{ borderColor: themeDef.swatches.border }}
                      >
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.rail }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.panel }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.bg }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.accent }} />
                        <span className="h-full flex-1" style={{ backgroundColor: themeDef.swatches.text }} />
                      </span>
                      <span className={cn("truncate", isSelected && "font-medium")}>{themeDef.name}</span>
                      <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                        {themeDef.description}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-xs text-muted-foreground/80">
                        {themeDef.source === "editorial" ? "Editorial" : "VS Code"}
                      </span>
                      {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
                    </span>
                  </Command.Item>
                )
              })}
            </Command.Group>
          </>
        ) : (
          <>
            <Command.Group
              heading="Workspace"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"
            >
              <Command.Item
                value="quick open file switcher go to file"
                onSelect={() => onModeChange("files")}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <FileSearch className="size-3.5 text-accent-warm" />
                  <span>Quick Open File...</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘P
                </kbd>
              </Command.Item>

              <Command.Item
                value="search workspace full text find in files"
                onSelect={() => runAndClose(onOpenSearch)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Search className="size-3.5 text-accent-warm" />
                  <span>Search in Workspace...</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⇧⌘F
                </kbd>
              </Command.Item>

              <Command.Item
                value="open local workspace folder file picker switch"
                onSelect={() => runAndClose(onOpenWorkspacePicker)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <FolderOpen className="size-3.5 text-accent-warm" />
                  <span>Open File or Folder…</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘O
                </kbd>
              </Command.Item>

              {onOpenFile ? (
                <Command.Item
                  value="open markdown file native dialog"
                  onSelect={() => runAndClose(onOpenFile)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <FileText className="size-3.5 text-accent-warm" />
                    <span>Open Markdown File…</span>
                  </span>
                </Command.Item>
              ) : null}

              {canInitializeWorkspace && onInitializeWorkspace ? (
                <Command.Item
                  value="initialize loreloom workspace enable blueprint history context"
                  onSelect={() => runAndClose(onInitializeWorkspace)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <Sparkles className="size-3.5 text-accent-warm" />
                    <span>Initialize Loreloom Workspace</span>
                  </span>
                </Command.Item>
              ) : null}

              {recents.slice(0, 4).map(recent => (
                <Command.Item
                  key={recent.path}
                  value={`recent workspace ${recent.name} ${recent.path}`}
                  onSelect={() => runAndClose(() => void onOpenRecentWorkspace(recent.path).catch(() => {}))}
                  className={ITEM_CLASS}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Clock className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">Switch to {recent.name}</span>
                  </span>
                  <span className="max-w-44 truncate font-mono text-xs text-muted-foreground">
                    {abbreviateHomePath(recent.path, homePath)}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            {files.length > 0 ? (
              <Command.Group heading="Files" className={GROUP_CLASS}>
                {files.slice(0, 16).map(file => (
                  <Command.Item
                    key={file.path}
                    value={`file open ${file.name} ${file.path}`}
                    onSelect={() => runAndClose(() => void onSelectFile(file.path))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {isImageFilePath(file.path) ? (
                        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{file.name}</span>
                    </span>
                    <span className="max-w-48 truncate font-mono text-xs text-muted-foreground">{file.path}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}

            <Command.Group heading="Export" className={GROUP_CLASS}>
              <Command.Item
                value="export copy clean markdown clipboard"
                disabled={!hasActiveFile}
                onSelect={() => runAndClose(onExportMarkdown)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Copy className="size-3.5 text-muted-foreground" />
                  <span>Copy Markdown</span>
                </span>
              </Command.Item>

              <Command.Item
                value="export copy html rendered clipboard"
                disabled={!hasActiveFile}
                onSelect={() => runAndClose(onExportHtml)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Code2 className="size-3.5 text-muted-foreground" />
                  <span>Copy HTML</span>
                </span>
              </Command.Item>

              {onSaveAs ? (
                <Command.Item
                  value="save as duplicate copy markdown file"
                  disabled={!hasActiveFile}
                  onSelect={() => runAndClose(onSaveAs)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <FileText className="size-3.5 text-accent-warm" />
                    <span>Save As…</span>
                  </span>
                </Command.Item>
              ) : null}

              <Command.Item
                value="export download markdown file .md"
                disabled={!hasActiveFile}
                onSelect={() => runAndClose(onDownloadMarkdown)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Download className="size-3.5 text-accent-warm" />
                  <span>Download .md</span>
                </span>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="Views" className={GROUP_CLASS}>
              {isWorkspaceInitialized ? (
                <>
                  <Command.Item
                    value="blueprint view outline tree"
                    onSelect={() => runAndClose(() => onSelectTab("blueprint"))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex items-center gap-2">
                      <GitBranch className="size-3.5 text-accent-warm" />
                      <span>Switch to Blueprint View</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      {activeTab === "blueprint" ? (
                        <span className="font-mono text-xs text-accent-warm">Active</span>
                      ) : null}
                      <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        ⌘1
                      </kbd>
                    </span>
                  </Command.Item>

                  <Command.Item
                    value="split view blueprint document draft side by side"
                    onSelect={() => runAndClose(() => onSelectTab("split"))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex items-center gap-2">
                      <Columns2 className="size-3.5 text-accent-warm" />
                      <span>Switch to Split View (Blueprint + Document)</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      {activeTab === "split" ? (
                        <span className="font-mono text-xs text-accent-warm">Active</span>
                      ) : null}
                      <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        ⌘2
                      </kbd>
                    </span>
                  </Command.Item>

                  <Command.Item
                    value="document draft view markdown editor"
                    onSelect={() => runAndClose(() => onSelectTab("draft"))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex items-center gap-2">
                      <FileText className="size-3.5 text-muted-foreground" />
                      <span>Switch to Document View</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      {activeTab === "draft" ? (
                        <span className="font-mono text-xs text-accent-warm">Active</span>
                      ) : null}
                      <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        ⌘3
                      </kbd>
                    </span>
                  </Command.Item>

                  <Command.Item
                    value="toggle article history timeline snapshots versions diff restore"
                    disabled={!hasActiveFile}
                    onSelect={() => runAndClose(onToggleHistory)}
                    className={ITEM_CLASS}
                  >
                    <span className="flex items-center gap-2">
                      <History className="size-3.5 text-accent-warm" />
                      <span>{isHistoryOpen ? "Close Article History" : "Toggle Article History"}</span>
                    </span>
                    <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                      ⌘H
                    </kbd>
                  </Command.Item>
                </>
              ) : null}

              <Command.Item
                value="close active tab editor file"
                disabled={!activeFilePath}
                onSelect={() => runAndClose(onCloseActiveTab)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <X className="size-3.5 text-muted-foreground" />
                  <span>Close Active Tab</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘W
                </kbd>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="Layout" className={GROUP_CLASS}>
              <Command.Item
                value="zen focus mode distraction free writing toggle"
                onSelect={() => runAndClose(onToggleZenMode)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  {isZenMode ? (
                    <Minimize2 className="size-3.5 text-accent-warm" />
                  ) : (
                    <Maximize2 className="size-3.5 text-accent-warm" />
                  )}
                  <span>{isZenMode ? "Exit Zen Focus Mode" : "Enter Zen Focus Mode"}</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  {ZEN_MODE_SHORTCUT_LABEL}
                </kbd>
              </Command.Item>

              <Command.Item
                value="toggle explorer sidebar left pane"
                onSelect={() => runAndClose(onToggleExplorer)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <PanelLeft className="size-3.5 text-muted-foreground" />
                  <span>{isExplorerCollapsed ? "Show Left Sidebar" : "Hide Left Sidebar"}</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘B
                </kbd>
              </Command.Item>

              <Command.Item
                value="toggle chat panel right pane"
                onSelect={() => runAndClose(onToggleChat)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <PanelRight className="size-3.5 text-muted-foreground" />
                  <span>{isChatCollapsed ? "Show Article Chat" : "Hide Article Chat"}</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘J
                </kbd>
              </Command.Item>

              <Command.Item
                value="reset pane layout sizes"
                onSelect={() => runAndClose(onResetLayout)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <LayoutGrid className="size-3.5 text-muted-foreground" />
                  <span>Reset 3-Pane Layout</span>
                </span>
              </Command.Item>

              {onZoomIn ? (
                <Command.Item
                  value="zoom in scale larger interface size"
                  disabled={uiScale >= MAX_UI_SCALE}
                  onSelect={() => runAndClose(onZoomIn)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <Plus className="size-3.5 text-muted-foreground" />
                    <span>Zoom In</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="font-mono text-xs text-muted-foreground">{uiScale}%</span>
                    <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                      ⌘+
                    </kbd>
                  </span>
                </Command.Item>
              ) : null}

              {onZoomOut ? (
                <Command.Item
                  value="zoom out scale smaller interface size"
                  disabled={uiScale <= MIN_UI_SCALE}
                  onSelect={() => runAndClose(onZoomOut)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <Minus className="size-3.5 text-muted-foreground" />
                    <span>Zoom Out</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="font-mono text-xs text-muted-foreground">{uiScale}%</span>
                    <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                      ⌘-
                    </kbd>
                  </span>
                </Command.Item>
              ) : null}

              {onResetZoom ? (
                <Command.Item
                  value="reset zoom scale 100 actual size default"
                  disabled={uiScale === DEFAULT_UI_SCALE}
                  onSelect={() => runAndClose(onResetZoom)}
                  className={ITEM_CLASS}
                >
                  <span className="flex items-center gap-2">
                    <RotateCcw className="size-3.5 text-muted-foreground" />
                    <span>Reset Zoom (100%)</span>
                  </span>
                  <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                    ⌘0
                  </kbd>
                </Command.Item>
              ) : null}
            </Command.Group>

            <Command.Group heading="Appearance & Settings" className={GROUP_CLASS}>
              <Command.Item
                value="switch theme color palette studio loreloom obsidian warm paper catppuccin mocha macchiato frappe latte tokyo night nord dracula rose pine moon dawn gruvbox one dark pro solarized github kanagawa everforest vesper shiki vscode"
                onSelect={() => onModeChange("themes")}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Palette className="size-3.5 text-accent-warm" />
                  <span>Switch Theme...</span>
                </span>
                <span className="font-mono text-xs text-muted-foreground">{activeThemeDef.name}</span>
              </Command.Item>

              <Command.Item
                value="toggle dark light theme appearance mode"
                onSelect={() => runAndClose(onToggleThemeMode)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  {activeThemeDef.mode === "dark" ? (
                    <Sun className="size-3.5 text-accent-warm" />
                  ) : (
                    <Moon className="size-3.5 text-accent-warm" />
                  )}
                  <span>
                    {activeThemeDef.mode === "dark"
                      ? `Switch to ${getThemeDefinition(DEFAULT_LIGHT_THEME_ID).name} (Light)`
                      : `Switch to ${getThemeDefinition(DEFAULT_THEME_ID).name} (Dark)`}
                  </span>
                </span>
                <span className="font-mono text-xs text-muted-foreground capitalize">{activeThemeDef.mode}</span>
              </Command.Item>

              <Command.Item
                value="open settings preferences theme studio"
                onSelect={() => runAndClose(() => onOpenSettings("appearance"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Settings className="size-3.5 text-muted-foreground" />
                  <span>Open Settings</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  ⌘,
                </kbd>
              </Command.Item>

              <Command.Item
                value="ai providers opencode mcp models settings configure"
                onSelect={() => runAndClose(() => onOpenSettings("ai"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Sparkles className="size-3.5 text-accent-warm" />
                  <span>AI &amp; OpenCode Provider Settings</span>
                </span>
              </Command.Item>

              <Command.Item
                value="agent writing skills skills.sh local discover install settings"
                onSelect={() => runAndClose(() => onOpenSettings("skills"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <BookOpen className="size-3.5 text-accent-warm" />
                  <span>Agent Writing Skills (skills.sh)</span>
                </span>
              </Command.Item>

              <Command.Item
                value="check for updates version release download github settings"
                onSelect={() => runAndClose(onCheckForUpdates)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Download className="size-3.5 text-accent-warm" />
                  <span>Check for Updates</span>
                </span>
              </Command.Item>

              <Command.Item
                value="keyboard shortcuts hotkeys keybindings reference"
                onSelect={() => runAndClose(() => onOpenSettings("shortcuts"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Keyboard className="size-3.5 text-muted-foreground" />
                  <span>Keyboard Shortcuts Reference</span>
                </span>
              </Command.Item>

              <Command.Item
                value="help docs guide how to wiki manual documentation support"
                onSelect={() => runAndClose(() => onOpenSettings("help"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <CircleQuestionMark className="size-3.5 text-muted-foreground" />
                  <span>Open Help</span>
                </span>
              </Command.Item>

              <Command.Item
                value="about loreloom version license github releases"
                onSelect={() => runAndClose(() => onOpenSettings("about"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Info className="size-3.5 text-muted-foreground" />
                  <span>About Loreloom</span>
                </span>
              </Command.Item>
            </Command.Group>
          </>
        )}
      </Command.List>
    </Command>
  )
}

/**
 * Keyboard-first Cmd/Ctrl+K Command Palette, Cmd/Ctrl+P Quick File Switcher,
 * and instant Theme Switcher. Mounts its body and tree-flattening memos only while `open === true`.
 */
export function CommandPalette(props: CommandPaletteProps) {
  const { open, mode, onOpenChange, ...bodyProps } = props
  const dialogTitle = mode === "files" ? "Quick open file" : mode === "themes" ? "Switch IDE theme" : "Command palette"

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="p-0" aria-label={dialogTitle}>
        <DialogTitle className="sr-only">{dialogTitle}</DialogTitle>
        <DialogDescription className="sr-only">
          {mode === "files"
            ? "Fuzzy search and switch between open tabs and workspace Markdown files."
            : mode === "themes"
              ? `Preview and switch between Loreloom's ${THEME_DEFINITIONS.length} curated dark and light IDE themes.`
              : "Search files, workspaces, export actions, navigation, layout, and appearance commands."}
        </DialogDescription>

        {open ? <CommandPaletteBody mode={mode} onOpenChange={onOpenChange} {...bodyProps} /> : null}
      </DialogContent>
    </Dialog>
  )
}
