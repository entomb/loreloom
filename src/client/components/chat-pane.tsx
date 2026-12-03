import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  Globe,
  Loader2,
  MessageSquare,
  PanelRightClose,
  RefreshCw,
  SendHorizontal,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react"
import type { AgentStatusResponse, ArticleSidecarResponse } from "@shared/api-contracts"
import type {
  AgentModelOption,
  AgentModelRef,
  ChatMessage,
  ChatTarget,
  ChatToolActivity,
  EditProposal,
} from "@shared/domain-types"
import { resolveProposalTargetLabel } from "@/components/proposal-diff-review"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export interface ComposerPrefillRequest {
  text: string
  nonce: number
}

export interface ChatPaneProps {
  activeFilePath: string | null
  article: ArticleSidecarResponse | null
  agentStatus: AgentStatusResponse | null
  isLoadingStatus: boolean
  selectedModel: AgentModelRef | null
  messages: ChatMessage[]
  proposals: EditProposal[]
  isLoadingChat: boolean
  isBusy: boolean
  isSending: boolean
  isCancelling: boolean
  processingProposalId: string | null
  error: string | null
  target: ChatTarget
  composerFocusNonce?: number
  composerPrefill?: ComposerPrefillRequest | null
  onSelectModel: (model: AgentModelRef) => void
  onResetTarget: () => void
  onRefreshStatus: () => Promise<void>
  onSendMessage: (message: string) => Promise<void>
  onCancelTurn: () => Promise<void>
  onReviewProposal: (proposalId: string) => void
  onAcceptProposal: (proposalId: string) => Promise<void>
  onRejectProposal: (proposalId: string) => Promise<void>
  onClearError: () => void
  onCollapse: () => void
}

const QUICK_PROMPTS = [
  {
    label: "Outline from context",
    prompt: "Read the attached context files and propose a clear Blueprint outline for this article.",
  },
  {
    label: "Review structure & gaps",
    prompt: "Review the current Blueprint and draft sections, and point out missing arguments or weak transitions.",
  },
  {
    label: "Tighten opening",
    prompt: "Read the opening section and propose a tighter, sharper rewrite using propose_section_edit.",
  },
]

function encodeModelKey(model: AgentModelRef): string {
  return `${model.providerID}::${model.modelID}`
}

function decodeModelKey(value: string): AgentModelRef | null {
  const separatorIndex = value.indexOf("::")
  if (separatorIndex === -1) {
    return null
  }
  const providerID = value.slice(0, separatorIndex)
  const modelID = value.slice(separatorIndex + 2)
  if (!providerID || !modelID) {
    return null
  }
  return { providerID, modelID }
}

function formatTargetChipLabel(target: ChatTarget): string {
  switch (target.kind) {
    case "article": {
      return "Target: Article"
    }
    case "node": {
      return `Node: ${target.title}`
    }
    case "branch": {
      return `Branch: ${target.title}`
    }
    case "selection": {
      const preview = (target.preview ?? target.text).trim().replace(/\s+/g, " ")
      return `Selection: "${preview.length > 26 ? `${preview.slice(0, 25)}…` : preview}"`
    }
  }
}

function ToolKindIcon({ toolName }: { toolName: string }) {
  const lower = toolName.toLowerCase()
  if (lower.includes("web") || lower.includes("search")) {
    return <Globe className="size-3 shrink-0 text-muted-foreground" />
  }
  if (lower.includes("propose")) {
    return <FileDiff className="size-3 shrink-0 text-muted-foreground" />
  }
  if (lower.includes("read") || lower.includes("section") || lower.includes("blueprint")) {
    return <FileText className="size-3 shrink-0 text-muted-foreground" />
  }
  return <Wrench className="size-3 shrink-0 text-muted-foreground" />
}

function ChatToolPill({ tool }: { tool: ChatToolActivity }) {
  const [expanded, setExpanded] = useState(false)
  const hasDetails = Boolean(tool.inputSummary || tool.outputSummary || tool.error)

  const statusIcon =
    tool.status === "completed" ? (
      <CheckCircle2 className="size-3 shrink-0 text-status-ok" />
    ) : tool.status === "error" ? (
      <XCircle className="size-3 shrink-0 text-status-error" />
    ) : (
      <Loader2 className="size-3 shrink-0 animate-spin text-accent-warm" />
    )

  return (
    <div className="rounded-md border border-border bg-surface/80 text-[11px]">
      <button
        type="button"
        onClick={() => hasDetails && setExpanded(open => !open)}
        disabled={!hasDetails}
        className={cn(
          "flex w-full items-center gap-1.5 px-2 py-1 text-left transition-colors",
          hasDetails ? "hover:bg-surface-hover" : "cursor-default"
        )}
      >
        {statusIcon}
        <ToolKindIcon toolName={tool.tool} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{tool.title}</span>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{tool.tool}</span>
        {hasDetails ? (
          expanded ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
          )
        ) : null}
      </button>
      {expanded && hasDetails ? (
        <div className="space-y-1 border-t border-border/70 px-2 py-1.5 font-mono text-[10px] text-muted-foreground">
          {tool.inputSummary ? (
            <div className="break-all">
              <span className="text-foreground/75">in:</span> {tool.inputSummary}
            </div>
          ) : null}
          {tool.outputSummary ? (
            <div className="break-all">
              <span className="text-foreground/75">out:</span> {tool.outputSummary}
            </div>
          ) : null}
          {tool.error ? (
            <div className="break-all text-status-error">
              <span>err:</span> {tool.error}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ChatMessageRow({ message }: { message: ChatMessage }) {
  if (message.role === "user") {
    return (
      <div className="flex flex-col items-end gap-1">
        {message.target && message.target.kind !== "article" ? (
          <Badge variant="outline" className="font-mono text-[9px]">
            {formatTargetChipLabel(message.target)}
          </Badge>
        ) : null}
        <div className="max-w-[92%] rounded-lg border border-border bg-surface px-3 py-2 text-xs leading-relaxed text-foreground shadow-2xs">
          <p className="whitespace-pre-wrap break-words">{message.text}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {message.tools.length > 0 ? (
        <div className="flex flex-col gap-1">
          {message.tools.map(tool => (
            <ChatToolPill key={tool.callId} tool={tool} />
          ))}
        </div>
      ) : null}

      {message.text ? (
        <div className="loreloom-chat-md text-xs leading-relaxed text-foreground">
          <Markdown remarkPlugins={[remarkGfm]}>{message.text}</Markdown>
        </div>
      ) : message.status === "streaming" ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin text-accent-warm" />
          <span>Thinking...</span>
        </div>
      ) : null}

      {message.status === "cancelled" ? (
        <div className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
          <Square className="size-2.5" />
          <span>Stopped</span>
        </div>
      ) : null}

      {message.status === "error" && message.error ? (
        <div className="flex items-start gap-1.5 rounded-md border border-status-error/40 bg-status-error/10 px-2.5 py-1.5 text-[11px] text-status-error">
          <AlertCircle className="mt-0.5 size-3 shrink-0" />
          <span className="break-words">{message.error}</span>
        </div>
      ) : null}
    </div>
  )
}

function AgentSetupCard({
  status,
  isLoading,
  onRetry,
}: {
  status: AgentStatusResponse
  isLoading: boolean
  onRetry: () => void
}) {
  return (
    <div className="m-3 rounded-lg border border-border bg-surface p-3.5 text-xs">
      <div className="flex items-center gap-2 text-foreground">
        <Terminal className="size-3.5 shrink-0 text-accent-warm" />
        <span className="font-medium">OpenCode setup required</span>
      </div>
      {status.reason ? <p className="mt-1.5 leading-relaxed text-muted-foreground">{status.reason}</p> : null}
      <div className="mt-2.5 space-y-1.5 rounded-md border border-border bg-background/70 p-2 font-mono text-[10px] text-foreground">
        <div>curl -fsSL https://opencode.ai/install | bash</div>
        <div>opencode auth login</div>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
        Or set <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">OPENCODE_URL</code> before starting
        Loreloom to attach to an existing server.
      </p>
      <Button variant="secondary" size="sm" className="mt-3 w-full gap-1.5" disabled={isLoading} onClick={onRetry}>
        <RefreshCw className={cn("size-3", isLoading && "animate-spin")} />
        Retry OpenCode connection
      </Button>
    </div>
  )
}

/** Right IDE sidebar hosting the per-article OpenCode streaming chat, model picker, tool pills, and proposal chips. */
export function ChatPane({
  activeFilePath,
  article,
  agentStatus,
  isLoadingStatus,
  selectedModel,
  messages,
  proposals,
  isLoadingChat,
  isBusy,
  isSending,
  isCancelling,
  processingProposalId,
  error,
  target,
  composerFocusNonce = 0,
  composerPrefill = null,
  onSelectModel,
  onResetTarget,
  onRefreshStatus,
  onSendMessage,
  onCancelTurn,
  onReviewProposal,
  onAcceptProposal,
  onRejectProposal,
  onClearError,
  onCollapse,
}: ChatPaneProps) {
  const [draftInput, setDraftInput] = useState("")
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const lastPrefillNonceRef = useRef<number>(0)

  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  useEffect(() => {
    if (!composerPrefill || composerPrefill.nonce === lastPrefillNonceRef.current) {
      return
    }
    lastPrefillNonceRef.current = composerPrefill.nonce
    setDraftInput(composerPrefill.text)
    const frame = window.requestAnimationFrame(() => {
      const el = composerRef.current
      if (el) {
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
      }
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [composerPrefill])

  useEffect(() => {
    if (composerFocusNonce === 0) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      composerRef.current?.focus()
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [composerFocusNonce])

  const groupedModels = useMemo(() => {
    const groups = new Map<string, { providerName: string; items: AgentModelOption[] }>()
    for (const model of agentStatus?.models ?? []) {
      const existing = groups.get(model.providerID)
      if (existing) {
        existing.items.push(model)
      } else {
        groups.set(model.providerID, { providerName: model.providerName, items: [model] })
      }
    }
    return [...groups.entries()]
  }, [agentStatus?.models])

  const lastMessageText = messages[messages.length - 1]?.text ?? ""
  const lastToolCount = messages[messages.length - 1]?.tools.length ?? 0

  const scrollSignature = `${messages.length}:${lastMessageText.length}:${lastToolCount}:${pendingProposals.length}`

  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container || !scrollSignature) {
      return
    }
    container.scrollTop = container.scrollHeight
  }, [scrollSignature])

  const isRuntimeReady = agentStatus?.state === "ready"
  const canCompose = Boolean(activeFilePath && isRuntimeReady)
  const canSubmit = Boolean(canCompose && draftInput.trim().length > 0 && !isBusy && !isSending)

  const handleSubmit = async (promptOverride?: string): Promise<void> => {
    const text = (promptOverride ?? draftInput).trim()
    if (!text || !canCompose || isBusy || isSending) {
      return
    }
    if (!promptOverride) {
      setDraftInput("")
    }
    try {
      await onSendMessage(text)
    } catch {
      // Restore draft if submission failed so the writer doesn't lose text.
      if (!promptOverride) {
        setDraftInput(text)
      }
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault()
      void handleSubmit()
    }
  }

  const statusDotClass =
    agentStatus?.state === "ready"
      ? "bg-status-ok"
      : isLoadingStatus || agentStatus?.state === "starting"
        ? "bg-status-warn"
        : "bg-status-error"

  const statusTitle =
    agentStatus?.state === "ready"
      ? `OpenCode connected (${agentStatus.models.length} models)`
      : isLoadingStatus || agentStatus?.state === "starting"
        ? "Connecting to OpenCode..."
        : (agentStatus?.reason ?? "OpenCode unavailable")

  const fileName = activeFilePath ? (activeFilePath.split("/").pop() ?? activeFilePath) : null
  const contextCount = article?.resolvedContextFiles.length ?? 0
  const nodeCount = article?.sidecar.nodes.length ?? 0

  return (
    <aside className="flex h-full flex-col bg-panel text-foreground">
      {/* Pane Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
            Article Chat
          </span>
          <Tooltip content={statusTitle} side="bottom">
            <span className="flex items-center gap-1 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", statusDotClass)} />
              <span>OpenCode</span>
            </span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-0.5">
          <Tooltip content="Refresh OpenCode status & models" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh OpenCode status"
              disabled={isLoadingStatus}
              onClick={() => void onRefreshStatus()}
            >
              <RefreshCw className={cn("size-3", isLoadingStatus && "animate-spin")} />
            </Button>
          </Tooltip>
          <Tooltip content="Hide Chat (⌘J)" side="left">
            <Button variant="ghost" size="icon-sm" aria-label="Hide Chat panel" onClick={onCollapse}>
              <PanelRightClose className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Model Selector Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-panel px-3 py-1.5">
        <label htmlFor="loreloom-model-select" className="shrink-0 font-mono text-[10px] text-muted-foreground">
          Model
        </label>
        <select
          id="loreloom-model-select"
          aria-label="Select OpenCode model"
          disabled={!isRuntimeReady || groupedModels.length === 0 || isBusy}
          value={selectedModel ? encodeModelKey(selectedModel) : ""}
          onChange={event => {
            const decoded = decodeModelKey(event.target.value)
            if (decoded) {
              onSelectModel(decoded)
            }
          }}
          className="h-6 min-w-0 flex-1 truncate rounded border border-border bg-surface px-2 font-mono text-[11px] text-foreground focus:border-accent-warm focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        >
          {groupedModels.length === 0 ? (
            <option value="">{isLoadingStatus ? "Loading models..." : "No models available"}</option>
          ) : (
            groupedModels.map(([providerId, group]) => (
              <optgroup key={providerId} label={group.providerName}>
                {group.items.map(model => (
                  <option key={encodeModelKey(model)} value={encodeModelKey(model)}>
                    {model.name}
                    {model.free ? " (free)" : ""}
                    {model.recommended ? " ★" : ""}
                  </option>
                ))}
              </optgroup>
            ))
          )}
        </select>
      </div>

      {/* Scrollable Thread / Empty / Setup Area */}
      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto">
        {agentStatus && (agentStatus.state === "unavailable" || agentStatus.state === "error") ? (
          <AgentSetupCard status={agentStatus} isLoading={isLoadingStatus} onRetry={() => void onRefreshStatus()} />
        ) : !activeFilePath ? (
          <div className="flex h-full flex-col items-center justify-center px-5 py-8 text-center">
            <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-border bg-surface text-accent-warm">
              <MessageSquare className="size-4" />
            </div>
            <h2 className="text-xs font-medium text-foreground">Per-article agent session</h2>
            <p className="mt-1.5 max-w-[26ch] text-xs leading-relaxed text-muted-foreground">
              Open a Markdown article from the Explorer to start a persistent OpenCode writing thread.
            </p>
          </div>
        ) : isLoadingChat ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-accent-warm" />
            <span>Loading thread...</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-col gap-4 px-4 py-6">
            <div className="flex flex-col items-center text-center">
              <div className="mb-2.5 flex size-8 items-center justify-center rounded-lg border border-border bg-surface text-accent-warm">
                <Sparkles className="size-4" />
              </div>
              <h2 className="text-xs font-medium text-foreground">{fileName}</h2>
              <p className="mt-1 max-w-[28ch] text-[11px] leading-relaxed text-muted-foreground">
                Grounded in {contextCount} context {contextCount === 1 ? "file" : "files"} and {nodeCount} blueprint{" "}
                {nodeCount === 1 ? "section" : "sections"}. Edits arrive as reviewable proposals.
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">Quick starts</span>
              {QUICK_PROMPTS.map(item => (
                <button
                  key={item.label}
                  type="button"
                  disabled={!canCompose || isBusy}
                  onClick={() => void handleSubmit(item.prompt)}
                  className="rounded-md border border-border bg-surface px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:border-border-strong hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="font-medium">{item.label}</div>
                  <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{item.prompt}</div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4 px-3 py-3.5">
            {messages.map(message => (
              <ChatMessageRow key={message.id} message={message} />
            ))}
          </div>
        )}
      </div>

      {/* Pending Proposals Interactive Review Strip */}
      {pendingProposals.length > 0 ? (
        <div className="shrink-0 border-t border-accent-warm/30 bg-surface/90 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <FileDiff className="size-3.5 shrink-0 text-accent-warm" />
              <span className="truncate text-[11px] font-medium text-foreground">
                {pendingProposals.length} pending {pendingProposals.length === 1 ? "edit proposal" : "edit proposals"}
              </span>
            </div>
            <Button
              variant="ghost"
              size="xs"
              className="h-5 px-1.5 text-[10px] text-accent-warm"
              onClick={() => {
                const latest = pendingProposals[pendingProposals.length - 1]
                if (latest) {
                  onReviewProposal(latest.id)
                }
              }}
            >
              Review diff
            </Button>
          </div>
          <div className="mt-1.5 flex max-h-32 flex-col gap-1 overflow-y-auto">
            {pendingProposals.map(proposal => {
              const targetLabel = resolveProposalTargetLabel(proposal, article)
              const isProcessing = processingProposalId === proposal.id
              const isAnyProcessing = processingProposalId !== null
              return (
                <div
                  key={proposal.id}
                  className="flex items-center gap-1 rounded border border-accent-warm/30 bg-accent-warm-soft/75 px-1.5 py-1 text-[10px]"
                >
                  <button
                    type="button"
                    onClick={() => onReviewProposal(proposal.id)}
                    title={`${targetLabel} — ${proposal.rationale}`}
                    className="flex min-w-0 flex-1 flex-col text-left transition-opacity hover:opacity-85"
                  >
                    <span className="flex items-center gap-1">
                      <span className="shrink-0 font-mono text-[9px] font-semibold uppercase text-accent-warm">
                        {proposal.kind}
                      </span>
                      <span className="truncate font-medium text-foreground">{targetLabel}</span>
                    </span>
                    {proposal.rationale ? (
                      <span className="truncate text-[10px] text-muted-foreground">{proposal.rationale}</span>
                    ) : null}
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Tooltip content="Inspect full diff" side="top">
                      <button
                        type="button"
                        aria-label={`Review diff for ${targetLabel}`}
                        onClick={() => onReviewProposal(proposal.id)}
                        className="rounded p-1 text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
                      >
                        <FileDiff className="size-3" />
                      </button>
                    </Tooltip>
                    <Tooltip content="Accept edit" side="top">
                      <button
                        type="button"
                        disabled={isAnyProcessing}
                        aria-label={`Accept proposal for ${targetLabel}`}
                        onClick={() => void onAcceptProposal(proposal.id)}
                        className="rounded p-1 text-status-ok transition-colors hover:bg-status-ok/15 disabled:pointer-events-none disabled:opacity-45"
                      >
                        {isProcessing ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                      </button>
                    </Tooltip>
                    <Tooltip content="Reject edit" side="top">
                      <button
                        type="button"
                        disabled={isAnyProcessing}
                        aria-label={`Reject proposal for ${targetLabel}`}
                        onClick={() => void onRejectProposal(proposal.id)}
                        className="rounded p-1 text-status-error transition-colors hover:bg-status-error/15 disabled:pointer-events-none disabled:opacity-45"
                      >
                        <X className="size-3" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* Error Banner */}
      {error ? (
        <div className="flex shrink-0 items-start justify-between gap-2 border-t border-status-error/30 bg-status-error/10 px-3 py-2 text-[11px] text-status-error">
          <div className="flex min-w-0 items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss chat error"
            onClick={onClearError}
            className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {/* Composer */}
      <div className="shrink-0 border-t border-border p-3">
        <div className="rounded-md border border-border bg-surface p-2.5 focus-within:border-accent-warm/70">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <Badge variant="warm" className="max-w-full gap-1 truncate font-mono text-[10px]">
                <Sparkles className="size-2.5 shrink-0" />
                <span className="truncate">{formatTargetChipLabel(target)}</span>
              </Badge>
              {target.kind !== "article" ? (
                <button
                  type="button"
                  aria-label="Reset target to whole article"
                  onClick={onResetTarget}
                  className="rounded p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">⌘↵</span>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              ref={composerRef}
              rows={2}
              value={draftInput}
              disabled={!canCompose}
              onChange={event => setDraftInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                !activeFilePath
                  ? "Open an article to start drafting with AI..."
                  : !isRuntimeReady
                    ? "Connect OpenCode to start chatting..."
                    : "Ask to outline, research, or propose an edit..."
              }
              aria-label="Article chat prompt"
              className="max-h-32 min-h-[2.75rem] w-full resize-y bg-transparent text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
            />
            {isBusy ? (
              <Tooltip content="Stop current turn" side="top">
                <Button
                  variant="destructive"
                  size="icon-sm"
                  disabled={isCancelling}
                  aria-label="Stop generation"
                  onClick={() => void onCancelTurn()}
                >
                  <Square className="size-3 fill-current" />
                </Button>
              </Tooltip>
            ) : (
              <Tooltip content="Send message (⌘↵)" side="top">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  disabled={!canSubmit}
                  aria-label="Send message"
                  onClick={() => void handleSubmit()}
                >
                  {isSending ? <Loader2 className="size-3.5 animate-spin" /> : <SendHorizontal className="size-3.5" />}
                </Button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </aside>
  )
}
