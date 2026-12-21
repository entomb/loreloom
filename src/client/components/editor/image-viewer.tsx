import { useCallback, useEffect, useRef, useState } from "react"
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from "react"
import { ImageOff, Minus, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

const MIN_ZOOM_PERCENT = 10
const MAX_ZOOM_PERCENT = 800
const DEFAULT_ZOOM_PERCENT = 100
const ZOOM_BUTTON_STEP = 10
const WHEEL_ZOOM_STEP_FACTOR = 1.1
const AUTO_FIT_PADDING_PX = 32

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM_PERCENT, Math.min(MAX_ZOOM_PERCENT, Math.round(value)))
}

interface PanOffset {
  x: number
  y: number
}

interface DragOrigin {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
}

export interface ImageViewerProps {
  /** Local workspace asset URL served by `/api/workspace/asset`. */
  src: string
  /** Accessible alternative text (typically the image basename). */
  alt: string
  /** Workspace-relative POSIX path shown in load-error messages. */
  filePath: string
}

/**
 * Simple pan-and-zoom raster image viewer over a faded theme-aware checkerboard backdrop.
 */
export function ImageViewer({ src, alt, filePath }: ImageViewerProps) {
  const [zoom, setZoom] = useState(DEFAULT_ZOOM_PERCENT)
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null)
  const [hasError, setHasError] = useState(false)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const dragOriginRef = useRef<DragOrigin | null>(null)
  const hasAutoFitRef = useRef(false)

  const resetView = useCallback((): void => {
    setZoom(DEFAULT_ZOOM_PERCENT)
    setPan({ x: 0, y: 0 })
  }, [])

  const handleZoomOut = useCallback((): void => {
    setZoom(current => clampZoom(current - ZOOM_BUTTON_STEP))
  }, [])

  const handleZoomIn = useCallback((): void => {
    setZoom(current => clampZoom(current + ZOOM_BUTTON_STEP))
  }, [])

  // Non-passive wheel listener lets scrolling zoom the image without bubbling scroll warnings.
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || hasError) {
      return
    }
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const factor = event.deltaY < 0 ? WHEEL_ZOOM_STEP_FACTOR : 1 / WHEEL_ZOOM_STEP_FACTOR
      setZoom(current => clampZoom(current * factor))
    }
    viewport.addEventListener("wheel", handleWheel, { passive: false })
    return () => {
      viewport.removeEventListener("wheel", handleWheel)
    }
  }, [hasError])

  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>): void => {
    const img = event.currentTarget
    const width = img.naturalWidth
    const height = img.naturalHeight
    setHasError(false)
    if (width > 0 && height > 0) {
      setDimensions({ width, height })
    }

    if (hasAutoFitRef.current) {
      return
    }
    hasAutoFitRef.current = true

    const viewport = viewportRef.current
    if (!viewport || width <= 0 || height <= 0) {
      return
    }
    const availableWidth = viewport.clientWidth - AUTO_FIT_PADDING_PX
    const availableHeight = viewport.clientHeight - AUTO_FIT_PADDING_PX
    if (availableWidth <= 0 || availableHeight <= 0) {
      return
    }
    if (width > availableWidth || height > availableHeight) {
      const fitScale = Math.min(availableWidth / width, availableHeight / height)
      setZoom(clampZoom(Math.min(DEFAULT_ZOOM_PERCENT, fitScale * 100)))
    }
  }

  const handleImageError = (): void => {
    setHasError(true)
    setDimensions(null)
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (hasError || event.button !== 0) {
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    }
    setIsDragging(true)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const origin = dragOriginRef.current
    if (!origin || origin.pointerId !== event.pointerId) {
      return
    }
    setPan({
      x: origin.originX + (event.clientX - origin.startX),
      y: origin.originY + (event.clientY - origin.startY),
    })
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const origin = dragOriginRef.current
    if (!origin || origin.pointerId !== event.pointerId) {
      return
    }
    dragOriginRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setIsDragging(false)
  }

  const isDefaultView = zoom === DEFAULT_ZOOM_PERCENT && pan.x === 0 && pan.y === 0

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
      {/* Compact zoom toolbar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-panel/45 px-3 select-none">
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground tabular-nums">
          {dimensions ? `${dimensions.width} × ${dimensions.height}` : alt}
        </span>

        <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label="Image zoom controls">
          <Tooltip content="Zoom out" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Zoom out image"
              disabled={hasError || zoom <= MIN_ZOOM_PERCENT}
              onClick={handleZoomOut}
            >
              <Minus className="size-3.5" />
            </Button>
          </Tooltip>

          <input
            type="range"
            min={MIN_ZOOM_PERCENT}
            max={MAX_ZOOM_PERCENT}
            step={1}
            value={zoom}
            disabled={hasError}
            aria-label="Image zoom"
            onChange={event => setZoom(clampZoom(Number(event.target.value)))}
            className="h-1 w-28 cursor-pointer accent-accent-warm disabled:cursor-not-allowed disabled:opacity-40 sm:w-36"
          />

          <Tooltip content="Zoom in" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Zoom in image"
              disabled={hasError || zoom >= MAX_ZOOM_PERCENT}
              onClick={handleZoomIn}
            >
              <Plus className="size-3.5" />
            </Button>
          </Tooltip>

          <span
            aria-live="polite"
            className="min-w-[4.5ch] text-right font-mono text-xs text-muted-foreground tabular-nums"
          >
            {zoom}%
          </span>

          <Tooltip content="Reset to 100% and center" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={hasError || isDefaultView}
              onClick={resetView}
              className={cn("h-6 px-2 font-mono text-xs", !isDefaultView && "text-accent-warm")}
            >
              100%
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Pannable checkerboard viewport */}
      <div
        ref={viewportRef}
        data-testid="image-viewport"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => {
          if (!hasError) {
            resetView()
          }
        }}
        className={cn(
          "loreloom-image-checkerboard relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden select-none",
          !hasError && (isDragging ? "cursor-grabbing" : "cursor-grab")
        )}
      >
        {hasError ? (
          <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
            <ImageOff className="size-6 text-foreground-subtle/60" />
            <p className="text-sm font-medium text-foreground-muted">Unable to load image</p>
            <p className="max-w-md truncate font-mono text-xs text-foreground-subtle/60">{filePath}</p>
          </div>
        ) : (
          <img
            src={src}
            alt={alt}
            draggable={false}
            referrerPolicy="no-referrer"
            onLoad={handleImageLoad}
            onError={handleImageError}
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom / 100})`,
              transformOrigin: "center center",
            }}
            className="max-h-none max-w-none select-none"
          />
        )}
      </div>
    </div>
  )
}
