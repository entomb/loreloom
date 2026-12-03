import { useMemo } from "react"
import { Command } from "cmdk"
import {
  Clock,
  Columns2,
  FileText,
  FolderOpen,
  GitBranch,
  History,
  LayoutGrid,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  Sun,
} from "lucide-react"
import type { RecentWorkspace, WorkspaceTreeNode } from "@shared/domain-types"
import type { WorkspaceTab } from "@/components/workspace-pane"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { ThemeMode } from "@/hooks/use-theme"

export interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  theme: ThemeMode
  isExplorerCollapsed: boolean
  isChatCollapsed: boolean
  isHistoryOpen: boolean
  hasActiveFile: boolean
  activeTab: WorkspaceTab
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
  onSelectTab: (tab: WorkspaceTab) => void
  onToggleExplorer: () => void
  onToggleChat: () => void
  onToggleHistory: () => void
  onResetLayout: () => void
  onToggleTheme: () => void
  onOpenWorkspacePicker: () => void
  onOpenRecentWorkspace: (dirPath: string) => Promise<void>
  onSelectFile: (filePath: string) => Promise<void>
}

const ITEM_CLASS =
  "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs text-foreground outline-none transition-colors data-[selected=true]:bg-surface-hover data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-45"

const GROUP_CLASS =
  "mt-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"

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

/** Keyboard-first Cmd/Ctrl+K command palette powered by cmdk inside a Base UI Dialog. */
export function CommandPalette({
  open,
  onOpenChange,
  theme,
  isExplorerCollapsed,
  isChatCollapsed,
  isHistoryOpen,
  hasActiveFile,
  activeTab,
  tree,
  recents,
  onSelectTab,
  onToggleExplorer,
  onToggleChat,
  onToggleHistory,
  onResetLayout,
  onToggleTheme,
  onOpenWorkspacePicker,
  onOpenRecentWorkspace,
  onSelectFile,
}: CommandPaletteProps) {
  const files = useMemo(() => flattenMarkdownFiles(tree), [tree])

  const runAndClose = (action: () => void): void => {
    action()
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="p-0" aria-label="Command palette">
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search files, workspaces, navigation, layout, and appearance commands.
        </DialogDescription>

        <Command className="flex flex-col bg-surface text-foreground">
          <div className="flex items-center gap-2 border-b border-border px-3">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <Command.Input
              autoFocus
              placeholder="Type a command, file name, or workspace..."
              className="h-10 w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              ESC
            </kbd>
          </div>

          <Command.List className="max-h-80 overflow-y-auto p-1.5">
            <Command.Empty className="py-8 text-center text-xs text-muted-foreground">
              No matching commands.
            </Command.Empty>

            <Command.Group
              heading="Workspace"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"
            >
              <Command.Item
                value="open local workspace folder picker switch"
                onSelect={() => runAndClose(onOpenWorkspacePicker)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <FolderOpen className="size-3.5 text-accent-warm" />
                  <span>Open Workspace Folder...</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  ⌘O
                </kbd>
              </Command.Item>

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
                  <span className="max-w-44 truncate font-mono text-[10px] text-muted-foreground">{recent.path}</span>
                </Command.Item>
              ))}
            </Command.Group>

            {files.length > 0 ? (
              <Command.Group heading="Files" className={GROUP_CLASS}>
                {files.slice(0, 20).map(file => (
                  <Command.Item
                    key={file.path}
                    value={`file open ${file.name} ${file.path}`}
                    onSelect={() => runAndClose(() => void onSelectFile(file.path))}
                    className={ITEM_CLASS}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{file.name}</span>
                    </span>
                    <span className="max-w-48 truncate font-mono text-[10px] text-muted-foreground">{file.path}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}

            <Command.Group heading="Views" className={GROUP_CLASS}>
              <Command.Item
                value="blueprint view outline tree"
                onSelect={() => runAndClose(() => onSelectTab("blueprint"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <GitBranch className="size-3.5 text-accent-warm" />
                  <span>Switch to Blueprint View</span>
                </span>
                {activeTab === "blueprint" ? (
                  <span className="font-mono text-[10px] text-accent-warm">Active</span>
                ) : null}
              </Command.Item>

              <Command.Item
                value="split view blueprint draft side by side"
                onSelect={() => runAndClose(() => onSelectTab("split"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <Columns2 className="size-3.5 text-accent-warm" />
                  <span>Switch to Split View (Blueprint + Draft)</span>
                </span>
                {activeTab === "split" ? <span className="font-mono text-[10px] text-accent-warm">Active</span> : null}
              </Command.Item>

              <Command.Item
                value="draft view markdown editor"
                onSelect={() => runAndClose(() => onSelectTab("draft"))}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <FileText className="size-3.5 text-muted-foreground" />
                  <span>Switch to Draft View</span>
                </span>
                {activeTab === "draft" ? <span className="font-mono text-[10px] text-accent-warm">Active</span> : null}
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
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  ⌘H
                </kbd>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="Layout" className={GROUP_CLASS}>
              <Command.Item
                value="toggle explorer sidebar left pane"
                onSelect={() => runAndClose(onToggleExplorer)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  <PanelLeft className="size-3.5 text-muted-foreground" />
                  <span>{isExplorerCollapsed ? "Show Explorer Sidebar" : "Hide Explorer Sidebar"}</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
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
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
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
            </Command.Group>

            <Command.Group heading="Appearance" className={GROUP_CLASS}>
              <Command.Item
                value="toggle dark light theme appearance"
                onSelect={() => runAndClose(onToggleTheme)}
                className={ITEM_CLASS}
              >
                <span className="flex items-center gap-2">
                  {theme === "dark" ? (
                    <Sun className="size-3.5 text-accent-warm" />
                  ) : (
                    <Moon className="size-3.5 text-accent-warm" />
                  )}
                  <span>{theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"}</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground capitalize">{theme}</span>
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
