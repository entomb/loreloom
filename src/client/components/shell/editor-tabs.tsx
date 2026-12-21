import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { ChevronDown, Copy, FileText, Image as ImageIcon, MoreHorizontal, Paperclip, X } from "lucide-react"
import { isImageFilePath } from "@shared/domain-types"
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import { getBasename } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

const CONTEXT_MENU_MIN_OFFSET_PX = 8
const CONTEXT_MENU_WIDTH_PX = 220
const CONTEXT_MENU_HEIGHT_PX = 220

export interface EditorTabsProps {
  openTabs: string[]
  activeFilePath: string | null
  dirtyFilePath: string | null
  pendingProposalsByPath: Record<string, number>
  attachedContextPaths: string[]
  onSelectTab: (filePath: string) => void
  onCloseTab: (filePath: string) => void
  onCloseOtherTabs: (keepPath: string) => void
  onCloseAllTabs: () => void
  onCopyRelativePath: (filePath: string) => void
  onAttachAsContext?: (filePath: string) => void
}

function getParentLabel(filePath: string, collidingPaths: readonly string[]): string {
  const segments = filePath.split("/")
  if (segments.length <= 1) {
    return ""
  }
  const parentSegments = segments.slice(0, -1)
  for (let depth = 1; depth <= parentSegments.length; depth += 1) {
    const candidate = parentSegments.slice(-depth).join("/")
    const isUnique = collidingPaths.every(other => {
      if (other === filePath) {
        return true
      }
      const otherParents = other.split("/").slice(0, -1)
      return otherParents.slice(-depth).join("/") !== candidate
    })
    if (isUnique) {
      return candidate
    }
  }
  return parentSegments.join("/")
}

/**
 * Horizontal IDE multi-file tab strip with basename disambiguation, dirty indicator,
 * pending-diff badges, WAI-ARIA roving tabindex keyboard navigation, and accessible tab context menu.
 */
export function EditorTabs({
  openTabs,
  activeFilePath,
  dirtyFilePath,
  pendingProposalsByPath,
  attachedContextPaths,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onCopyRelativePath,
  onAttachAsContext,
}: EditorTabsProps) {
  const [contextMenuState, setContextMenuState] = useState<{ path: string; x: number; y: number } | null>(null)
  const [rovingTabPath, setRovingTabPath] = useState<string | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const contextMenuRef = useRef<HTMLDivElement | null>(null)

  const focusableTabPath =
    rovingTabPath && openTabs.includes(rovingTabPath)
      ? rovingTabPath
      : activeFilePath && openTabs.includes(activeFilePath)
        ? activeFilePath
        : (openTabs[0] ?? null)

  // Focus the first enabled menuitem when the right-click context menu opens.
  useEffect(() => {
    if (!contextMenuState) {
      return
    }
    const menuEl = contextMenuRef.current
    const firstItem = menuEl?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
    firstItem?.focus()

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault()
        setContextMenuState(null)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [contextMenuState])

  const disambiguators = useMemo(() => {
    const byBasename = new Map<string, string[]>()
    for (const tabPath of openTabs) {
      const base = getBasename(tabPath)
      const list = byBasename.get(base)
      if (list) {
        list.push(tabPath)
      } else {
        byBasename.set(base, [tabPath])
      }
    }

    const result = new Map<string, string>()
    for (const group of byBasename.values()) {
      if (group.length < 2) {
        continue
      }
      for (const tabPath of group) {
        result.set(tabPath, getParentLabel(tabPath, group))
      }
    }
    return result
  }, [openTabs])

  if (openTabs.length === 0) {
    return null
  }

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    const count = openTabs.length
    if (count === 0) {
      return
    }
    let nextIndex: number | null = null
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % count
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + count) % count
    } else if (event.key === "Home") {
      nextIndex = 0
    } else if (event.key === "End") {
      nextIndex = count - 1
    }

    if (nextIndex === null) {
      return
    }
    event.preventDefault()
    const nextPath = openTabs[nextIndex]
    if (nextPath) {
      setRovingTabPath(nextPath)
    }
    tabRefs.current[nextIndex]?.focus()
  }

  const handleContextMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const menuEl = contextMenuRef.current
    if (!menuEl) {
      return
    }
    const items = [...menuEl.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')]
    if (items.length === 0) {
      return
    }
    const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === "ArrowDown") {
      event.preventDefault()
      items[(activeIdx + 1) % items.length]?.focus()
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      items[(activeIdx - 1 + items.length) % items.length]?.focus()
    } else if (event.key === "Home") {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === "End") {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  const contextMenuPath = contextMenuState?.path ?? null
  const clampedMenuLeft = contextMenuState
    ? Math.max(CONTEXT_MENU_MIN_OFFSET_PX, Math.min(contextMenuState.x, window.innerWidth - CONTEXT_MENU_WIDTH_PX))
    : CONTEXT_MENU_MIN_OFFSET_PX
  const clampedMenuTop = contextMenuState
    ? Math.max(CONTEXT_MENU_MIN_OFFSET_PX, Math.min(contextMenuState.y, window.innerHeight - CONTEXT_MENU_HEIGHT_PX))
    : CONTEXT_MENU_MIN_OFFSET_PX

  const canAttachContextFor = (tabPath: string): boolean =>
    Boolean(onAttachAsContext && activeFilePath && tabPath !== activeFilePath && !isImageFilePath(tabPath))
  const isAlreadyAttached = (tabPath: string): boolean => attachedContextPaths.includes(tabPath)

  return (
    <div className="relative flex h-9 shrink-0 items-stretch border-b border-border/60 bg-chrome-tabs select-none">
      {/* Scrollable Tab Strip */}
      <div
        role="tablist"
        aria-label="Open files"
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {openTabs.map((tabPath, index) => {
          const isActive = tabPath === activeFilePath
          const isFocusable = tabPath === focusableTabPath
          const isDirty = tabPath === dirtyFilePath
          const pendingCount = pendingProposalsByPath[tabPath] ?? 0
          const fileName = getBasename(tabPath)
          const parentHint = disambiguators.get(tabPath) ?? ""

          return (
            <div
              key={tabPath}
              onMouseDown={event => {
                if (event.button === 1) {
                  event.preventDefault()
                }
              }}
              onAuxClick={event => {
                if (event.button === 1) {
                  event.preventDefault()
                  onCloseTab(tabPath)
                }
              }}
              onContextMenu={event => {
                event.preventDefault()
                setContextMenuState({ path: tabPath, x: event.clientX, y: event.clientY })
              }}
              className={cn(
                "group relative flex max-w-56 shrink-0 items-center border-r border-border/55 transition-colors",
                isActive
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "bg-chrome-tabs font-normal text-muted-foreground/80 hover:bg-surface-hover/55 hover:text-foreground"
              )}
            >
              {isActive ? (
                <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] bg-accent-warm" />
              ) : null}

              <button
                ref={el => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isFocusable ? 0 : -1}
                title={tabPath}
                onFocus={() => setRovingTabPath(tabPath)}
                onKeyDown={event => handleTabKeyDown(event, index)}
                onClick={() => {
                  setRovingTabPath(tabPath)
                  onSelectTab(tabPath)
                }}
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 py-0 pr-1 pl-2.5 text-left text-sm outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {isImageFilePath(tabPath) ? (
                  <ImageIcon
                    className={cn("size-3.5 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground/75")}
                  />
                ) : (
                  <FileText
                    className={cn("size-3.5 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground/75")}
                  />
                )}

                <span className="truncate font-medium">{fileName}</span>

                {parentHint ? (
                  <span className="max-w-20 truncate font-mono text-xs text-muted-foreground/75">{parentHint}</span>
                ) : null}

                {pendingCount > 0 ? (
                  <Tooltip
                    content={`${pendingCount} pending AI ${pendingCount === 1 ? "diff" : "diffs"}`}
                    side="bottom"
                  >
                    <span
                      aria-label={`${pendingCount} pending AI ${pendingCount === 1 ? "diff" : "diffs"}`}
                      className="size-2 shrink-0 rounded-full bg-status-warn"
                    />
                  </Tooltip>
                ) : null}
              </button>

              <button
                type="button"
                aria-label={`Close ${fileName}`}
                onClick={() => onCloseTab(tabPath)}
                className={cn(
                  "mr-1.5 flex size-4 shrink-0 items-center justify-center rounded-sm transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring",
                  isDirty
                    ? "text-accent-warm"
                    : isActive
                      ? "text-muted-foreground opacity-80 hover:opacity-100"
                      : "text-muted-foreground opacity-0 group-hover:opacity-100"
                )}
              >
                {isDirty ? (
                  <>
                    <span
                      aria-label="Unsaved changes"
                      className="size-1.5 rounded-full bg-accent-warm group-hover:hidden"
                    />
                    <X className="hidden size-3 group-hover:block" />
                  </>
                ) : (
                  <X className="size-3" />
                )}
              </button>
            </div>
          )
        })}
      </div>

      {/* Right-Edge Overflow Switcher & Tab Actions Menu */}
      <div className="flex shrink-0 items-center border-l border-border/60 bg-chrome-tabs px-1">
        <Menu>
          <Tooltip content="Open Tabs & Tab Actions" side="bottom">
            <MenuTrigger
              aria-label="Tab actions and open tabs"
              className="flex h-7 items-center gap-1 rounded-sm px-1.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            >
              {openTabs.length > 1 ? (
                <>
                  <span className="font-mono text-xs tabular-nums">{openTabs.length}</span>
                  <ChevronDown className="size-3" />
                </>
              ) : (
                <MoreHorizontal className="size-3.5" />
              )}
            </MenuTrigger>
          </Tooltip>

          <MenuContent align="end" className="w-60">
            {openTabs.length > 1 ? (
              <>
                <MenuGroup>
                  <MenuGroupLabel>Open Tabs ({openTabs.length})</MenuGroupLabel>
                  {openTabs.map(tabPath => {
                    const isActive = tabPath === activeFilePath
                    const isDirty = tabPath === dirtyFilePath
                    return (
                      <MenuItem key={tabPath} onClick={() => onSelectTab(tabPath)}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          {isImageFilePath(tabPath) ? (
                            <ImageIcon
                              className={cn("size-3 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground")}
                            />
                          ) : (
                            <FileText
                              className={cn("size-3 shrink-0", isActive ? "text-accent-warm" : "text-muted-foreground")}
                            />
                          )}
                          <span className={cn("truncate", isActive && "font-medium")}>{getBasename(tabPath)}</span>
                          {isDirty ? <span className="size-1.5 shrink-0 rounded-full bg-accent-warm" /> : null}
                        </span>
                        <span className="max-w-20 truncate font-mono text-xs text-muted-foreground">
                          {tabPath.includes("/") ? tabPath.slice(0, tabPath.lastIndexOf("/")) : ""}
                        </span>
                      </MenuItem>
                    )
                  })}
                </MenuGroup>
                <MenuSeparator />
              </>
            ) : null}

            {activeFilePath ? (
              <>
                <MenuItem onClick={() => onCopyRelativePath(activeFilePath)}>
                  <span className="flex items-center gap-2">
                    <Copy className="size-3.5 text-muted-foreground" />
                    <span>Copy Relative Path</span>
                  </span>
                </MenuItem>
                <MenuItem disabled={openTabs.length <= 1} onClick={() => onCloseOtherTabs(activeFilePath)}>
                  <span>Close Others</span>
                </MenuItem>
              </>
            ) : null}

            {openTabs.some(tab => canAttachContextFor(tab)) ? (
              <>
                <MenuSeparator />
                <MenuGroup>
                  <MenuGroupLabel>Attach Tab as Context</MenuGroupLabel>
                  {openTabs
                    .filter(tab => canAttachContextFor(tab))
                    .map(tabPath => {
                      const attached = isAlreadyAttached(tabPath)
                      return (
                        <MenuItem
                          key={`attach-${tabPath}`}
                          disabled={attached}
                          onClick={() => onAttachAsContext?.(tabPath)}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Paperclip className="size-3 shrink-0 text-accent-warm" />
                            <span className="truncate">{getBasename(tabPath)}</span>
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {attached ? "Attached" : "Attach"}
                          </span>
                        </MenuItem>
                      )
                    })}
                </MenuGroup>
              </>
            ) : null}

            <MenuSeparator />
            <MenuItem onClick={onCloseAllTabs} className="text-destructive">
              <span>Close All Tabs</span>
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>

      {/* Right-Click Context Menu with Clamped Coordinates and Keyboard Navigation */}
      {contextMenuState && contextMenuPath ? (
        <>
          <div
            aria-hidden="true"
            className="fixed inset-0 z-40"
            onClick={() => setContextMenuState(null)}
            onContextMenu={event => {
              event.preventDefault()
              setContextMenuState(null)
            }}
          />
          <div
            ref={contextMenuRef}
            role="menu"
            aria-label={`Actions for ${getBasename(contextMenuPath)}`}
            onKeyDown={handleContextMenuKeyDown}
            style={{
              left: `${clampedMenuLeft}px`,
              top: `${clampedMenuTop}px`,
            }}
            className="fixed z-50 w-52 overflow-hidden rounded-md border border-border-strong bg-surface p-1 text-foreground shadow-xl"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextMenuState(null)
                onCloseTab(contextMenuPath)
              }}
              className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-hover focus-visible:bg-surface-hover"
            >
              <span>Close</span>
              <kbd className="font-mono text-xs text-muted-foreground">⌘W</kbd>
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={openTabs.length <= 1}
              onClick={() => {
                setContextMenuState(null)
                onCloseOtherTabs(contextMenuPath)
              }}
              className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-hover focus-visible:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
            >
              Close Others
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextMenuState(null)
                onCloseAllTabs()
              }}
              className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-hover focus-visible:bg-surface-hover"
            >
              Close All
            </button>

            <div className="my-1 h-px bg-border" />

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextMenuState(null)
                onCopyRelativePath(contextMenuPath)
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-hover focus-visible:bg-surface-hover"
            >
              <Copy className="size-3.5 text-muted-foreground" />
              <span>Copy Relative Path</span>
            </button>

            {canAttachContextFor(contextMenuPath) ? (
              <button
                type="button"
                role="menuitem"
                disabled={isAlreadyAttached(contextMenuPath)}
                onClick={() => {
                  setContextMenuState(null)
                  onAttachAsContext?.(contextMenuPath)
                }}
                className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-hover focus-visible:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
              >
                <span className="flex items-center gap-2">
                  <Paperclip className="size-3.5 text-accent-warm" />
                  <span>Attach as Context</span>
                </span>
                {isAlreadyAttached(contextMenuPath) ? (
                  <span className="font-mono text-xs text-muted-foreground">Added</span>
                ) : null}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
