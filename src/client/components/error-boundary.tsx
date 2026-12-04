import { Component, useCallback, useEffect, useRef, useState } from "react"
import type { ErrorInfo, ReactNode } from "react"
import { AlertTriangle, Check, Copy, Download, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ArticleDocumentSession } from "@/lib/article-document-session"
import { copyCleanMarkdown, downloadMarkdownFile } from "@/lib/export-article"
import { cn } from "@/lib/utils"

export interface ErrorBoundaryProps {
  /** Human-readable name for the protected surface (e.g. "Draft Editor", "Blueprint", "Article Chat"). */
  name: string
  /** Visual framing: full-viewport app boundary vs inline pane recovery panel. */
  variant?: "app" | "pane"
  /** Optional key that clears a caught error automatically when it changes (e.g. active file path). */
  resetKey?: string | number | null
  /** Optional `ArticleDocumentSession` enabling one-click draft copy/download rescue when DraftEditor throws. */
  documentSession?: ArticleDocumentSession
  /** Invoked when the user clicks the reload/reset recovery button. */
  onReset?: () => void
  children: ReactNode
}

interface ErrorBoundaryFallbackProps {
  name: string
  variant: "app" | "pane"
  error: Error
  documentSession?: ArticleDocumentSession
  onReset: () => void
}

function ErrorBoundaryFallback({ name, variant, error, documentSession, onReset }: ErrorBoundaryFallbackProps) {
  const [copiedDraft, setCopiedDraft] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const copyResetTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current)
        copyResetTimerRef.current = null
      }
    },
    []
  )

  const handleCopyDraft = useCallback((): void => {
    const snap = documentSession?.getSnapshot()
    if (!snap) {
      return
    }
    void copyCleanMarkdown(snap.draftContent)
      .then(() => {
        setCopiedDraft(true)
        setCopyFailed(false)
        if (copyResetTimerRef.current !== null) {
          window.clearTimeout(copyResetTimerRef.current)
        }
        copyResetTimerRef.current = window.setTimeout(() => {
          copyResetTimerRef.current = null
          setCopiedDraft(false)
        }, 2000)
      })
      .catch(() => {
        setCopyFailed(true)
      })
  }, [documentSession])

  const handleDownloadDraft = useCallback((): void => {
    const snap = documentSession?.getSnapshot()
    if (!snap) {
      return
    }
    downloadMarkdownFile(snap.key?.filePath ?? "draft.md", snap.draftContent)
  }, [documentSession])

  const draftSnap = documentSession?.getSnapshot()
  const hasRescuableDraft = Boolean(draftSnap && (draftSnap.key !== null || draftSnap.draftContent.length > 0))
  const isAppVariant = variant === "app"

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-1 flex-col items-center justify-center bg-background p-6 text-foreground",
        isAppVariant && "h-screen w-screen"
      )}
    >
      <div className="w-full max-w-md rounded-lg border border-border-strong bg-surface p-5 shadow-md">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warn" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">{name} ran into an error</h2>
            <p className="mt-1 text-xs leading-relaxed text-foreground-subtle/75">
              {isAppVariant
                ? "The studio hit an unexpected error. Reload to recover."
                : "Other panes are unaffected. Reload this pane to recover."}
            </p>
          </div>
        </div>

        {error.message ? (
          <pre className="mt-3 max-h-24 overflow-auto rounded-md border border-border bg-panel/60 px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted-foreground">
            {error.message}
          </pre>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="default" size="sm" onClick={onReset}>
            <RotateCcw className="size-3.5" />
            <span>{isAppVariant ? "Reload studio" : "Reload pane"}</span>
          </Button>

          {hasRescuableDraft ? (
            <>
              <Button variant="secondary" size="sm" onClick={handleCopyDraft}>
                {copiedDraft ? <Check className="size-3.5 text-status-ok" /> : <Copy className="size-3.5" />}
                <span>{copiedDraft ? "Copied draft" : "Copy current draft"}</span>
              </Button>
              <Button variant="outline" size="sm" onClick={handleDownloadDraft}>
                <Download className="size-3.5" />
                <span>Download .md</span>
              </Button>
            </>
          ) : null}
        </div>

        {copyFailed ? (
          <p className="mt-2 text-[11px] text-status-error">Clipboard unavailable. Use Download .md instead.</p>
        ) : null}
      </div>
    </div>
  )
}

interface ErrorBoundaryCatcherProps {
  name: string
  variant: "app" | "pane"
  resetKey: string | number | null
  documentSession?: ArticleDocumentSession
  onReset: () => void
  children: ReactNode
}

interface ErrorBoundaryCatcherState {
  error: Error | null
  lastResetKey: string | number | null
}

class ErrorBoundaryCatcher extends Component<ErrorBoundaryCatcherProps, ErrorBoundaryCatcherState> {
  constructor(props: ErrorBoundaryCatcherProps) {
    super(props)
    this.state = {
      error: null,
      lastResetKey: props.resetKey,
    }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryCatcherState> {
    return { error }
  }

  static getDerivedStateFromProps(
    nextProps: ErrorBoundaryCatcherProps,
    prevState: ErrorBoundaryCatcherState
  ): Partial<ErrorBoundaryCatcherState> | null {
    if (nextProps.resetKey !== prevState.lastResetKey) {
      return {
        error: null,
        lastResetKey: nextProps.resetKey,
      }
    }
    return null
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error(`[Loreloom ErrorBoundary:${this.props.name}]`, error, errorInfo.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <ErrorBoundaryFallback
          name={this.props.name}
          variant={this.props.variant}
          error={this.state.error}
          documentSession={this.props.documentSession}
          onReset={this.props.onReset}
        />
      )
    }
    return this.props.children
  }
}

/**
 * React Error Boundary isolating runtime crashes in Loreloom's app shell and individual panes
 * with a quiet recovery panel and optional Markdown draft rescue actions.
 */
export function ErrorBoundary({
  name,
  variant = "pane",
  resetKey = null,
  documentSession,
  onReset,
  children,
}: ErrorBoundaryProps) {
  const [resetCount, setResetCount] = useState(0)

  const handleReset = useCallback((): void => {
    setResetCount(count => count + 1)
    onReset?.()
  }, [onReset])

  return (
    <ErrorBoundaryCatcher
      key={resetCount}
      name={name}
      variant={variant}
      resetKey={resetKey}
      documentSession={documentSession}
      onReset={handleReset}
    >
      {children}
    </ErrorBoundaryCatcher>
  )
}

/** Top-level application Error Boundary wrapping the entire Loreloom IDE shell. */
export function StudioErrorBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary name="Loreloom" variant="app">
      {children}
    </ErrorBoundary>
  )
}
