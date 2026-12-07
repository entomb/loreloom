import { formatSectionHeadingLabel } from "@shared/domain-types"

export interface BlueprintDragGhostParams {
  headingLevel: number
  title: string
  descendantCount: number
  cardWidth: number
}

/**
 * Builds an off-screen full-card drag ghost styled with active theme CSS custom properties
 * so dragging a handle previews a section card rectangle instead of a tiny grip icon.
 */
export function createBlueprintDragGhost(params: BlueprintDragGhostParams): HTMLDivElement {
  const { headingLevel, title, descendantCount, cardWidth } = params
  const ghost = document.createElement("div")
  const clampedWidth = Math.max(220, Math.min(Math.round(cardWidth), 420))

  ghost.style.position = "fixed"
  ghost.style.top = "-1000px"
  ghost.style.left = "-1000px"
  ghost.style.width = `${clampedWidth}px`
  ghost.style.pointerEvents = "none"
  ghost.style.zIndex = "9999"
  ghost.style.display = "flex"
  ghost.style.alignItems = "center"
  ghost.style.gap = "8px"
  ghost.style.padding = "10px 12px"
  ghost.style.borderRadius = "8px"
  ghost.style.border = "1.5px solid var(--accent-warm)"
  ghost.style.backgroundColor = "var(--surface)"
  ghost.style.color = "var(--foreground)"
  ghost.style.boxShadow = "var(--shadow-elevated)"
  ghost.style.fontFamily = "var(--font-sans)"

  const levelBadge = document.createElement("span")
  levelBadge.textContent = formatSectionHeadingLabel(headingLevel)
  levelBadge.style.flexShrink = "0"
  levelBadge.style.padding = "2px 6px"
  levelBadge.style.borderRadius = "4px"
  levelBadge.style.border = "1px solid var(--border-strong)"
  levelBadge.style.backgroundColor = "var(--muted)"
  levelBadge.style.color = "var(--muted-foreground)"
  levelBadge.style.fontFamily = "var(--font-mono)"
  levelBadge.style.fontSize = "0.6875rem"
  levelBadge.style.fontWeight = "600"
  ghost.append(levelBadge)

  const titleEl = document.createElement("span")
  titleEl.textContent = title.trim() || "Untitled section"
  titleEl.style.flex = "1"
  titleEl.style.minWidth = "0"
  titleEl.style.overflow = "hidden"
  titleEl.style.textOverflow = "ellipsis"
  titleEl.style.whiteSpace = "nowrap"
  titleEl.style.fontSize = "0.875rem"
  titleEl.style.fontWeight = "500"
  ghost.append(titleEl)

  if (descendantCount > 0) {
    const nestedPill = document.createElement("span")
    nestedPill.textContent = `+${descendantCount} nested`
    nestedPill.style.flexShrink = "0"
    nestedPill.style.padding = "2px 6px"
    nestedPill.style.borderRadius = "9999px"
    nestedPill.style.backgroundColor = "var(--accent-warm-soft)"
    nestedPill.style.color = "var(--accent-warm)"
    nestedPill.style.fontFamily = "var(--font-mono)"
    nestedPill.style.fontSize = "0.6875rem"
    nestedPill.style.fontWeight = "600"
    ghost.append(nestedPill)
  }

  return ghost
}
