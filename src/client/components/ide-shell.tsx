import { useCallback, useEffect, useState } from "react"
import { Command as CommandIcon, Moon, PanelLeft, PanelRight, Sun } from "lucide-react"
import { Group, Panel, Separator, useGroupRef, usePanelRef } from "react-resizable-panels"
import { ChatPane } from "@/components/chat-pane"
import { CommandPalette } from "@/components/command-palette"
import { ExplorerPane } from "@/components/explorer-pane"
import { WorkspacePane } from "@/components/workspace-pane"
import type { WorkspaceTab } from "@/components/workspace-pane"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip"
import { useServerStatus } from "@/hooks/use-server-status"
import { useTheme } from "@/hooks/use-theme"
import { cn } from "@/lib/utils"

const DEFAULT_LAYOUT = {
  explorer: 20,
  workspace: 55,
  chat: 25,
}

/** Top-level 3-pane IDE studio frame with collapsible sidebars, theme switcher, and shortcuts. */
export function IdeShell() {
  const { theme, toggleTheme } = useTheme()
  const { connection, health } = useServerStatus()

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("blueprint")
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [isExplorerCollapsed, setIsExplorerCollapsed] = useState(false)
  const [isChatCollapsed, setIsChatCollapsed] = useState(false)

  const groupRef = useGroupRef()
  const explorerPanelRef = usePanelRef()
  const chatPanelRef = usePanelRef()

  const toggleExplorer = useCallback(() => {
    const panel = explorerPanelRef.current
    if (!panel) {
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [explorerPanelRef])

  const toggleChat = useCallback(() => {
    const panel = chatPanelRef.current
    if (!panel) {
      return
    }
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [chatPanelRef])

  const resetLayout = useCallback(() => {
    groupRef.current?.setLayout(DEFAULT_LAYOUT)
  }, [groupRef])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return
      }

      const key = event.key.toLowerCase()
      if (key === "k") {
        event.preventDefault()
        setPaletteOpen(open => !open)
        return
      }

      if (key === "b") {
        event.preventDefault()
        toggleExplorer()
        return
      }

      if (key === "j") {
        event.preventDefault()
        toggleChat()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [toggleChat, toggleExplorer])

  const connectionDotClass =
    connection === "connected" ? "bg-status-ok" : connection === "connecting" ? "bg-status-warn" : "bg-status-error"

  const connectionLabel =
    connection === "connected"
      ? "Local studio connected"
      : connection === "connecting"
        ? "Connecting..."
        : "Reconnecting..."

  return (
    <TooltipProvider delay={300}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
        {/* Top IDE Titlebar */}
        <header className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-panel px-3 select-none">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="flex size-5 items-center justify-center rounded-[5px] border border-accent-warm/40 bg-accent-warm-soft font-serif text-xs font-semibold text-accent-warm"
              >
                L
              </span>
              <span className="text-xs font-semibold tracking-tight text-foreground">Loreloom</span>
            </div>
            <span className="text-border-strong">/</span>
            <span className="truncate font-mono text-[11px] text-muted-foreground">no-workspace</span>
          </div>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="hidden h-7 w-72 items-center justify-between rounded-md border border-border bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:flex"
          >
            <span className="flex items-center gap-1.5">
              <CommandIcon className="size-3" />
              <span>Command palette...</span>
            </span>
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>
          </button>

          <div className="flex items-center gap-1">
            <Tooltip content={isExplorerCollapsed ? "Show Explorer (⌘B)" : "Hide Explorer (⌘B)"}>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Toggle Explorer sidebar"
                aria-pressed={!isExplorerCollapsed}
                onClick={toggleExplorer}
                className={cn(!isExplorerCollapsed && "bg-surface-hover/70 text-foreground")}
              >
                <PanelLeft className="size-3.5" />
              </Button>
            </Tooltip>

            <Tooltip content={isChatCollapsed ? "Show Chat (⌘J)" : "Hide Chat (⌘J)"}>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Toggle Chat panel"
                aria-pressed={!isChatCollapsed}
                onClick={toggleChat}
                className={cn(!isChatCollapsed && "bg-surface-hover/70 text-foreground")}
              >
                <PanelRight className="size-3.5" />
              </Button>
            </Tooltip>

            <Tooltip content={theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"}>
              <Button variant="ghost" size="icon" aria-label="Toggle color theme" onClick={toggleTheme}>
                {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
              </Button>
            </Tooltip>
          </div>
        </header>

        {/* Main 3-Pane Resizable IDE Workspace */}
        <div className="min-h-0 flex-1 overflow-hidden">
          <Group id="loreloom-ide-group" orientation="horizontal" groupRef={groupRef} className="h-full w-full">
            <Panel
              id="explorer"
              panelRef={explorerPanelRef}
              defaultSize="20%"
              minSize="14%"
              maxSize="34%"
              collapsible
              collapsedSize="0%"
              onResize={size => {
                setIsExplorerCollapsed(size.asPercentage <= 0.1)
              }}
            >
              <ExplorerPane onCollapse={toggleExplorer} onOpenCommandPalette={() => setPaletteOpen(true)} />
            </Panel>

            <Separator className="ide-resize-handle" aria-label="Resize Explorer sidebar" />

            <Panel id="workspace" defaultSize="55%" minSize="35%">
              <WorkspacePane activeTab={activeTab} onTabChange={setActiveTab} />
            </Panel>

            <Separator className="ide-resize-handle" aria-label="Resize Chat panel" />

            <Panel
              id="chat"
              panelRef={chatPanelRef}
              defaultSize="25%"
              minSize="18%"
              maxSize="42%"
              collapsible
              collapsedSize="0%"
              onResize={size => {
                setIsChatCollapsed(size.asPercentage <= 0.1)
              }}
            >
              <ChatPane onCollapse={toggleChat} />
            </Panel>
          </Group>
        </div>

        {/* Bottom Status Bar */}
        <footer className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-panel px-3 font-mono text-[10px] text-muted-foreground select-none">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", connectionDotClass)} />
              <span>{connectionLabel}</span>
            </span>
            <span className="hidden text-border-strong sm:inline">|</span>
            <span className="hidden sm:inline">127.0.0.1</span>
            {health ? <span className="hidden sm:inline">v{health.version}</span> : null}
          </div>

          <div className="flex items-center gap-3">
            <span className="capitalize">{activeTab}</span>
            <span className="text-border-strong">|</span>
            <span className="capitalize">{theme}</span>
            <span className="hidden text-border-strong sm:inline">|</span>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden transition-colors hover:text-foreground sm:inline"
            >
              ⌘K Palette
            </button>
          </div>
        </footer>

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          theme={theme}
          isExplorerCollapsed={isExplorerCollapsed}
          isChatCollapsed={isChatCollapsed}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          onToggleExplorer={toggleExplorer}
          onToggleChat={toggleChat}
          onResetLayout={resetLayout}
          onToggleTheme={toggleTheme}
        />
      </div>
    </TooltipProvider>
  )
}
