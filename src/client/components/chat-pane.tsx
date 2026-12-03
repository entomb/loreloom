import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  BookMarked,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FileText,
  GitBranch,
  Globe,
  Loader2,
  MessageSquare,
  PanelRightClose,
  RefreshCw,
  RotateCcw,
  SendHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react"
import type { AgentStatusResponse, ArticleSidecarResponse } from "@shared/api-contracts"
import type { AgentModelRef, ChatMessage, ChatTarget, ChatToolActivity, EditProposal } from "@shared/domain-types"
import { ModelPicker } from "@/components/model-picker"
import { resolveProposalTargetLabel } from "@/components/proposal-diff-review"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { copyTextToClipboard } from "@/lib/export-article"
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
  pinnedModels: readonly AgentModelRef[]
  disabledProviders?: readonly string[]
  sessionId: string | null
  messages: ChatMessage[]
  proposals: EditProposal[]
  isLoadingChat: boolean
  isBusy: boolean
  isSending: boolean
  isCancelling: boolean
  isResetting: boolean
  processingProposalId: string | null
  error: string | null
  target: ChatTarget
  composerFocusNonce?: number
  composerPrefill?: ComposerPrefillRequest | null
  onSelectModel: (model: AgentModelRef) => void
  onTogglePinModel: (model: AgentModelRef) => void
  onOpenAiSettings: () => void
  onResetSession: () => Promise<void>
  onOpenContextPanel?: () => void
  onOpenBlueprintView?: () => void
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

const COPY_FEEDBACK_MS = 1800

function encodeModelKey(model: AgentModelRef): string {
  return `${model.providerID}::${model.modelID}`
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

function extractInputField(inputSummary: string | undefined, keys: readonly string[]): string | null {
  if (!inputSummary) {
    return null
  }
  try {
    const parsed = JSON.parse(inputSummary) as Record<string, unknown>
    if (parsed && typeof parsed === "object") {
      for (const key of keys) {
        const value = parsed[key]
        if (typeof value === "string" && value.trim().length > 0) {
          return value.trim()
        }
      }
    }
  } catch {
    // Input summaries truncated at 240 chars are not valid JSON; extract string values with a targeted pattern.
    for (const key of keys) {
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
      const match = new RegExp(`"${escapedKey}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`).exec(inputSummary)
      if (match?.[1] && match[1].trim().length > 0) {
        return match[1].trim()
      }
    }
  }
  return null
}

function shortenPathForLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "")
  const segments = normalized.split("/").filter(Boolean)
  if (segments.length <= 2) {
    return normalized
  }
  return segments.slice(-2).join("/")
}

function truncateLabel(value: string, maxLength = 34): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value
}

function formatHumanToolLabel(tool: ChatToolActivity, nodeTitleById: ReadonlyMap<string, string>): string {
  const cleanName = tool.tool.replace(/^loreloom[_:-]/i, "").toLowerCase()

  if (cleanName === "read") {
    const filePath = extractInputField(tool.inputSummary, ["filePath", "path", "file"])
    return filePath ? `Read ${shortenPathForLabel(filePath)}` : "Read file"
  }

  if (cleanName === "propose_section_edit") {
    const nodeId = extractInputField(tool.inputSummary, ["nodeId"])
    const title = nodeId ? nodeTitleById.get(nodeId) : undefined
    return title ? `Propose edit · ${truncateLabel(title)}` : "Propose section edit"
  }

  if (cleanName === "propose_selection_edit") {
    return "Propose selection edit"
  }

  if (cleanName === "get_section") {
    const nodeId = extractInputField(tool.inputSummary, ["nodeId"])
    const title = nodeId ? nodeTitleById.get(nodeId) : undefined
    return title ? `Read section · ${truncateLabel(title)}` : "Read section"
  }

  if (cleanName === "get_blueprint") {
    return "Read blueprint"
  }

  if (cleanName === "update_blueprint") {
    return "Update blueprint"
  }

  if (cleanName === "websearch" || cleanName === "web_search") {
    const query = extractInputField(tool.inputSummary, ["query", "q"])
    return query ? `Search web · ${truncateLabel(query, 28)}` : "Search web"
  }

  if (cleanName === "webfetch") {
    const rawUrl = extractInputField(tool.inputSummary, ["url"])
    if (rawUrl) {
      try {
        const host = new URL(rawUrl).hostname.replace(/^www\./, "")
        return `Fetch · ${host}`
      } catch {
        return `Fetch · ${truncateLabel(rawUrl, 28)}`
      }
    }
    return "Fetch page"
  }

  if (cleanName === "grep" || cleanName === "glob") {
    const pattern = extractInputField(tool.inputSummary, ["pattern", "query"])
    return pattern ? `Search workspace · ${truncateLabel(pattern, 26)}` : "Search workspace"
  }

  return tool.title
}

function formatToolDuration(startedAt: string, completedAt?: string): string | null {
  if (!completedAt) {
    return null
  }
  const startMs = Date.parse(startedAt)
  const endMs = Date.parse(completedAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null
  }
  const diffMs = endMs - startMs
  if (diffMs < 1000) {
    return `${diffMs}ms`
  }
  return `${(diffMs / 1000).toFixed(1)}s`
}

function formatMessageTime(iso?: string): string | null {
  if (!iso) {
    return null
  }
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) {
    return null
  }
  try {
    return new Date(parsed).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
  } catch {
    return null
  }
}

function ToolKindIcon({ toolName }: { toolName: string }) {
  const lower = toolName.toLowerCase()
  if (lower.includes("web") || lower.includes("search")) {
    return <Globe className="size-3 shrink-0 text-muted-foreground" />
  }
  if (lower.includes("propose")) {
    return <FileDiff className="size-3 shrink-0 text-accent-warm" />
  }
  if (lower.includes("blueprint")) {
    return <GitBranch className="size-3 shrink-0 text-muted-foreground" />
  }
  if (lower.includes("read") || lower.includes("section")) {
    return <FileText className="size-3 shrink-0 text-muted-foreground" />
  }
  return <Wrench className="size-3 shrink-0 text-muted-foreground" />
}

function ChatToolPill({ tool, nodeTitleById }: { tool: ChatToolActivity; nodeTitleById: ReadonlyMap<string, string> }) {
  const [expanded, setExpanded] = useState(false)
  const hasDetails = Boolean(tool.inputSummary || tool.outputSummary || tool.error)
  const label = formatHumanToolLabel(tool, nodeTitleById)
  const duration = formatToolDuration(tool.startedAt, tool.completedAt)

  const statusIcon =
    tool.status === "completed" ? (
      <CheckCircle2 className="size-3 shrink-0 text-status-ok" />
    ) : tool.status === "error" ? (
      <XCircle className="size-3 shrink-0 text-status-error" />
    ) : (
      <Loader2 className="size-3 shrink-0 animate-spin text-accent-warm" />
    )

  return (
    <div
      className={cn(
        "overflow-hidden rounded-md border bg-surface/80 text-[11px] transition-colors",
        tool.status === "error" ? "border-status-error/35" : "border-border"
      )}
    >
      <button
        type="button"
        onClick={() => hasDetails && setExpanded(open => !open)}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
        className={cn(
          "flex w-full items-center gap-1.5 px-2 py-1 text-left transition-colors",
          hasDetails ? "hover:bg-surface-hover" : "cursor-default"
        )}
      >
        {statusIcon}
        <ToolKindIcon toolName={tool.tool} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={label}>
          {label}
        </span>
        {duration ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{duration}</span> : null}
        {hasDetails ? (
          expanded ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
          )
        ) : null}
      </button>
      {expanded && hasDetails ? (
        <div className="space-y-1.5 border-t border-border/70 bg-background/45 px-2.5 py-2 font-mono text-[10px] text-muted-foreground">
          <div className="flex items-center justify-between gap-2 text-[9px] text-muted-foreground/85">
            <span className="truncate">{tool.tool}</span>
            <span className="shrink-0 uppercase">{tool.status}</span>
          </div>
          {tool.inputSummary ? (
            <div className="break-all">
              <span className="text-foreground/75">Input:</span> {tool.inputSummary}
            </div>
          ) : null}
          {tool.outputSummary ? (
            <div className="break-all">
              <span className="text-foreground/75">Output:</span> {tool.outputSummary}
            </div>
          ) : null}
          {tool.error ? (
            <div className="break-all text-status-error">
              <span>Error:</span> {tool.error}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ChatMessageRow({
  message,
  nodeTitleById,
  modelLabelByKey,
}: {
  message: ChatMessage
  nodeTitleById: ReadonlyMap<string, string>
  modelLabelByKey: ReadonlyMap<string, string>
}) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    },
    []
  )

  const handleCopyMarkdown = (): void => {
    if (!message.text) {
      return
    }
    void copyTextToClipboard(message.text)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopied(false)
        }, COPY_FEEDBACK_MS)
      })
      .catch(() => {})
  }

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

  const modelCaption = message.model
    ? (modelLabelByKey.get(encodeModelKey(message.model)) ?? message.model.modelID)
    : null
  const timeCaption = formatMessageTime(message.completedAt ?? message.createdAt)
  const showFooter = message.status !== "streaming" && Boolean(message.text || modelCaption || timeCaption)

  return (
    <div className="group/msg flex flex-col gap-2">
      {message.tools.length > 0 ? (
        <div className="flex flex-col gap-1">
          {message.tools.map(tool => (
            <ChatToolPill key={tool.callId} tool={tool} nodeTitleById={nodeTitleById} />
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

      {showFooter ? (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-[10px] text-muted-foreground/85 opacity-80 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
          <div className="flex min-w-0 items-center gap-1.5 font-mono">
            {modelCaption ? (
              <span className="truncate" title={modelCaption}>
                {modelCaption}
              </span>
            ) : null}
            {modelCaption && timeCaption ? <span className="opacity-50">·</span> : null}
            {timeCaption ? <span className="shrink-0">{timeCaption}</span> : null}
          </div>

          {message.text ? (
            <button
              type="button"
              onClick={handleCopyMarkdown}
              aria-label={copied ? "Copied markdown" : "Copy assistant markdown"}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors",
                copied
                  ? "bg-status-ok/12 text-status-ok"
                  : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              )}
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          ) : null}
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

/** Right IDE sidebar hosting the per-article OpenCode streaming chat, searchable model picker, context pills, tool cards, and proposal chips. */
export function ChatPane({
  activeFilePath,
  article,
  agentStatus,
  isLoadingStatus,
  selectedModel,
  pinnedModels,
  disabledProviders = [],
  sessionId,
  messages,
  proposals,
  isLoadingChat,
  isBusy,
  isSending,
  isCancelling,
  isResetting,
  processingProposalId,
  error,
  target,
  composerFocusNonce = 0,
  composerPrefill = null,
  onSelectModel,
  onTogglePinModel,
  onOpenAiSettings,
  onResetSession,
  onOpenContextPanel,
  onOpenBlueprintView,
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
  const [confirmResetForPath, setConfirmResetForPath] = useState<string | null>(null)
  const [expandedStrip, setExpandedStrip] = useState<{ path: string; section: "context" | "blueprint" } | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const lastPrefillNonceRef = useRef<number>(0)

  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  const nodeTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const node of article?.sidecar.nodes ?? []) {
      map.set(node.id, node.title || "Untitled section")
    }
    return map
  }, [article?.sidecar.nodes])

  const modelLabelByKey = useMemo(() => {
    const map = new Map<string, string>()
    for (const model of agentStatus?.models ?? []) {
      map.set(encodeModelKey(model), model.name)
    }
    return map
  }, [agentStatus?.models])

  const missingContextPaths = useMemo(
    () => (article?.contextResolutions ?? []).filter(entry => entry.kind === "missing").map(entry => entry.path),
    [article?.contextResolutions]
  )

  const blueprintStatusSummary = useMemo(() => {
    const counts = { synced: 0, empty: 0, stale: 0, unlinked: 0, draft: 0 }
    for (const node of article?.sidecar.nodes ?? []) {
      counts[node.status] += 1
    }
    return counts
  }, [article?.sidecar.nodes])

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

  const disabledProviderSet = useMemo(
    () => new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [disabledProviders]
  )

  const enabledModelCount = useMemo(
    () =>
      (agentStatus?.models ?? []).filter(model => !disabledProviderSet.has(model.providerID.trim().toLowerCase()))
        .length,
    [agentStatus?.models, disabledProviderSet]
  )

  const isRuntimeReady = agentStatus?.state === "ready"
  const allProvidersDisabled = Boolean(
    isRuntimeReady && (agentStatus?.models.length ?? 0) > 0 && enabledModelCount === 0
  )
  const canCompose = Boolean(activeFilePath && isRuntimeReady && !allProvidersDisabled)
  const canSubmit = Boolean(canCompose && draftInput.trim().length > 0 && !isBusy && !isSending)
  const canResetChat = Boolean(
    activeFilePath && !isBusy && !isSending && !isResetting && (messages.length > 0 || sessionId !== null)
  )
  const isConfirmingReset = Boolean(activeFilePath && confirmResetForPath === activeFilePath && messages.length > 0)
  const activeExpandedStrip = activeFilePath && expandedStrip?.path === activeFilePath ? expandedStrip.section : null

  useEffect(() => {
    if (!isConfirmingReset) {
      return
    }
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        setConfirmResetForPath(null)
      }
    }
    window.addEventListener("keydown", handleEscape)
    return () => {
      window.removeEventListener("keydown", handleEscape)
    }
  }, [isConfirmingReset])

  const handleRequestReset = (): void => {
    if (!activeFilePath || !canResetChat) {
      return
    }
    if (messages.length > 0) {
      setConfirmResetForPath(current => (current === activeFilePath ? null : activeFilePath))
      return
    }
    void onResetSession().catch(() => {})
  }

  const handleConfirmReset = async (): Promise<void> => {
    setConfirmResetForPath(null)
    try {
      await onResetSession()
    } catch {
      // Error surfaced in ChatPane error banner.
    }
  }

  const toggleStripSection = (section: "context" | "blueprint"): void => {
    if (!activeFilePath) {
      return
    }
    setExpandedStrip(current =>
      current && current.path === activeFilePath && current.section === section
        ? null
        : { path: activeFilePath, section }
    )
  }

  const handleSubmit = async (promptOverride?: string): Promise<void> => {
    const text = (promptOverride ?? draftInput).trim()
    if (!text || !canCompose || isBusy || isSending) {
      return
    }
    setConfirmResetForPath(null)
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
      ? allProvidersDisabled
        ? "OpenCode connected (all providers disabled)"
        : `OpenCode connected (${enabledModelCount} ${enabledModelCount === 1 ? "model" : "models"})`
      : isLoadingStatus || agentStatus?.state === "starting"
        ? "Connecting to OpenCode..."
        : (agentStatus?.reason ?? "OpenCode unavailable")

  const fileName = activeFilePath ? (activeFilePath.split("/").pop() ?? activeFilePath) : null
  const resolvedContextFiles = article?.resolvedContextFiles ?? []
  const contextCount = resolvedContextFiles.length
  const blueprintNodes = article?.sidecar.nodes ?? []
  const nodeCount = blueprintNodes.length

  return (
    <aside className="flex h-full flex-col bg-panel text-foreground">
      {/* Pane Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground/85 uppercase">
            Article Chat
          </span>
          <Tooltip content={statusTitle} side="bottom">
            <span className="flex items-center gap-1 rounded border border-border/60 bg-background/55 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", statusDotClass)} />
              <span>OpenCode</span>
            </span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-0.5 text-muted-foreground/75">
          <Tooltip
            content={
              isBusy
                ? "Wait for or stop the current turn before starting a new chat"
                : canResetChat
                  ? "New chat / reset session"
                  : "Session is already clean"
            }
            side="bottom"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New chat session"
              aria-pressed={isConfirmingReset}
              disabled={!canResetChat}
              onClick={handleRequestReset}
              className={cn(isConfirmingReset && "bg-accent-warm-soft text-accent-warm")}
            >
              {isResetting ? <Loader2 className="size-3 animate-spin" /> : <SquarePen className="size-3.5" />}
            </Button>
          </Tooltip>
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

      {/* Lightweight Inline New Chat Confirmation Bar */}
      {isConfirmingReset ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-accent-warm/30 bg-accent-warm-soft/75 px-3 py-1.5 text-[11px]">
          <span className="min-w-0 truncate text-foreground">Start a fresh session?</span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              className="h-5 px-1.5 text-[10px]"
              disabled={isResetting}
              onClick={() => setConfirmResetForPath(null)}
            >
              Cancel
            </Button>
            <Button
              variant="accent"
              size="xs"
              className="h-5 gap-1 px-2 text-[10px]"
              disabled={isResetting}
              onClick={() => void handleConfirmReset()}
            >
              <RotateCcw className="size-2.5" />
              <span>Reset</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Searchable Model & Provider Picker Bar */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-panel px-3 py-1.5">
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80">Model</span>
        <ModelPicker
          models={agentStatus?.models ?? []}
          selectedModel={selectedModel}
          pinnedModels={pinnedModels}
          disabledProviders={disabledProviders}
          isLoadingStatus={isLoadingStatus}
          isRuntimeReady={isRuntimeReady}
          disabled={isBusy}
          onSelectModel={onSelectModel}
          onTogglePinModel={onTogglePinModel}
          onOpenAiSettings={onOpenAiSettings}
        />
      </div>

      {/* Active Context Grounding Strip */}
      {activeFilePath ? (
        <div className="shrink-0 border-b border-border/60 bg-panel/75">
          <div className="flex items-center gap-1.5 overflow-x-auto px-3 py-1.5">
            <button
              type="button"
              onClick={() => toggleStripSection("context")}
              aria-expanded={activeExpandedStrip === "context"}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
                activeExpandedStrip === "context"
                  ? "border-accent-warm/45 bg-accent-warm-soft text-accent-warm"
                  : contextCount > 0
                    ? "border-border/60 bg-background/55 text-foreground/90 hover:border-border-strong hover:bg-surface-hover/65"
                    : "border-transparent bg-transparent text-muted-foreground/80 hover:border-border/60 hover:bg-surface-hover/50 hover:text-foreground"
              )}
            >
              <BookMarked className={cn("size-2.5 shrink-0", contextCount > 0 && "text-accent-warm")} />
              <span>
                {contextCount} context {contextCount === 1 ? "file" : "files"}
              </span>
              {missingContextPaths.length > 0 ? <AlertTriangle className="size-2.5 shrink-0 text-status-warn" /> : null}
              <ChevronDown
                className={cn(
                  "size-2.5 shrink-0 opacity-70 transition-transform",
                  activeExpandedStrip === "context" && "rotate-180"
                )}
              />
            </button>

            <button
              type="button"
              onClick={() => toggleStripSection("blueprint")}
              aria-expanded={activeExpandedStrip === "blueprint"}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
                activeExpandedStrip === "blueprint"
                  ? "border-accent-warm/45 bg-accent-warm-soft text-accent-warm"
                  : nodeCount > 0
                    ? "border-border/60 bg-background/55 text-foreground/90 hover:border-border-strong hover:bg-surface-hover/65"
                    : "border-transparent bg-transparent text-muted-foreground/80 hover:border-border/60 hover:bg-surface-hover/50 hover:text-foreground"
              )}
            >
              <GitBranch className={cn("size-2.5 shrink-0", nodeCount > 0 && "text-accent-warm")} />
              <span>
                {nodeCount} blueprint {nodeCount === 1 ? "section" : "sections"}
              </span>
              <ChevronDown
                className={cn(
                  "size-2.5 shrink-0 opacity-70 transition-transform",
                  activeExpandedStrip === "blueprint" && "rotate-180"
                )}
              />
            </button>
          </div>

          {activeExpandedStrip === "context" ? (
            <div className="border-t border-border/60 bg-background/55 px-3 py-2 text-[11px]">
              {resolvedContextFiles.length === 0 && missingContextPaths.length === 0 ? (
                <p className="text-muted-foreground">No context files attached to this article yet.</p>
              ) : (
                <ul className="max-h-28 space-y-1 overflow-y-auto">
                  {resolvedContextFiles.map(filePath => (
                    <li key={filePath} className="flex items-center gap-1.5 font-mono text-[10px] text-foreground/90">
                      <FileText className="size-3 shrink-0 text-muted-foreground" />
                      <span className="truncate" title={filePath}>
                        {filePath}
                      </span>
                    </li>
                  ))}
                  {missingContextPaths.map(missingPath => (
                    <li
                      key={`missing::${missingPath}`}
                      className="flex items-center gap-1.5 font-mono text-[10px] text-status-warn"
                    >
                      <AlertTriangle className="size-3 shrink-0" />
                      <span className="truncate line-through" title={`${missingPath} (missing)`}>
                        {missingPath}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {onOpenContextPanel ? (
                <button
                  type="button"
                  onClick={onOpenContextPanel}
                  className="mt-2 inline-flex items-center gap-1 text-[10px] font-medium text-accent-warm transition-opacity hover:opacity-80"
                >
                  <span>Open Context panel</span>
                  <ArrowUpRight className="size-3" />
                </button>
              ) : null}
            </div>
          ) : null}

          {activeExpandedStrip === "blueprint" ? (
            <div className="border-t border-border/60 bg-background/55 px-3 py-2 text-[11px]">
              {blueprintNodes.length === 0 ? (
                <p className="text-muted-foreground">No blueprint sections outlined for this article yet.</p>
              ) : (
                <>
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                    {blueprintStatusSummary.synced > 0 ? (
                      <span className="text-status-ok">{blueprintStatusSummary.synced} synced</span>
                    ) : null}
                    {blueprintStatusSummary.empty > 0 ? <span>{blueprintStatusSummary.empty} empty</span> : null}
                    {blueprintStatusSummary.stale > 0 ? (
                      <span className="text-accent-warm">{blueprintStatusSummary.stale} stale</span>
                    ) : null}
                    {blueprintStatusSummary.unlinked > 0 ? (
                      <span className="text-destructive">{blueprintStatusSummary.unlinked} unlinked</span>
                    ) : null}
                  </div>
                  <ul className="max-h-28 space-y-1 overflow-y-auto">
                    {blueprintNodes.slice(0, 8).map(node => (
                      <li key={node.id} className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="truncate text-foreground/90">{node.title || "Untitled section"}</span>
                        <span className="shrink-0 font-mono text-[9px] text-muted-foreground">{node.status}</span>
                      </li>
                    ))}
                    {blueprintNodes.length > 8 ? (
                      <li className="font-mono text-[10px] text-muted-foreground">
                        +{blueprintNodes.length - 8} more sections
                      </li>
                    ) : null}
                  </ul>
                </>
              )}
              {onOpenBlueprintView ? (
                <button
                  type="button"
                  onClick={onOpenBlueprintView}
                  className="mt-2 inline-flex items-center gap-1 text-[10px] font-medium text-accent-warm transition-opacity hover:opacity-80"
                >
                  <span>Open Blueprint view</span>
                  <ArrowUpRight className="size-3" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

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
              <ChatMessageRow
                key={message.id}
                message={message}
                nodeTitleById={nodeTitleById}
                modelLabelByKey={modelLabelByKey}
              />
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
      <div className="shrink-0 border-t border-border/60 p-3">
        <div className="elevation-card rounded-md border border-border/70 bg-surface p-2.5 transition-shadow focus-within:border-accent-warm/70 focus-within:shadow-sm">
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
                    : allProvidersDisabled
                      ? "All providers disabled — enable one in Settings..."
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
                  variant={canSubmit ? "default" : "ghost"}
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
