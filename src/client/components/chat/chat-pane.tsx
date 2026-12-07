import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleQuestionMark,
  Copy,
  Eraser,
  FileDiff,
  FileText,
  GitBranch,
  Globe,
  History,
  Layers,
  ListTree,
  Loader2,
  MessageSquare,
  PanelRightClose,
  RefreshCw,
  ScanSearch,
  Scissors,
  SendHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Trash2,
  Wand2,
  Wrench,
  X,
  XCircle,
} from "lucide-react"
import type { AgentStatusResponse, ArticleSidecarResponse } from "@shared/api-contracts"
import type {
  AgentModelRef,
  ChatMessage,
  ChatSessionSummary,
  ChatTarget,
  ChatToolActivity,
  ChatUserAction,
  DiscoveredSkill,
  EditProposal,
  SectionGutterItem,
} from "@shared/domain-types"
import { ChatComposer } from "@/components/chat/chat-composer"
import type {
  ChatComposerHandle,
  ChatComposerSubmission,
  ComposerPrefillRequest,
} from "@/components/chat/chat-composer"
import { ModelPicker } from "@/components/chat/model-picker"
import { resolveProposalTargetLabel } from "@/components/editor/proposal-diff-review"
import { SafeMarkdown } from "@/components/chat/safe-markdown"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import {
  useAgentRuntime,
  useArticleBlueprint,
  useArticleProposals,
  useStreamingChat,
} from "@/context/article-session-context"
import { useStudioSettings } from "@/context/studio-settings-context"
import { useWorkspaceContext } from "@/context/workspace-context"
import type { SendChatMessageOptions } from "@/hooks/use-agent-chat"
import { copyTextToClipboard } from "@/lib/export-article"
import { encodeModelKey, getBasename } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

export interface ChatPaneViewProps {
  activeFilePath: string | null
  article: ArticleSidecarResponse | null
  workspaceInitialized?: boolean
  agentStatus: AgentStatusResponse | null
  isLoadingStatus: boolean
  selectedModel: AgentModelRef | null
  pinnedModels: readonly AgentModelRef[]
  recentModels?: readonly AgentModelRef[]
  disabledProviders?: readonly string[]
  skills?: readonly DiscoveredSkill[]
  sessionId: string | null
  sessions?: readonly ChatSessionSummary[]
  messages: ChatMessage[]
  proposals: EditProposal[]
  isLoadingChat: boolean
  isBusy: boolean
  isSending: boolean
  isCancelling: boolean
  isResetting: boolean
  isSwitchingSession?: boolean
  processingProposalId: string | null
  error: string | null
  target: ChatTarget
  composerFocusNonce?: number
  composerPrefill?: ComposerPrefillRequest | null
  onSelectModel: (model: AgentModelRef) => void
  onTogglePinModel: (model: AgentModelRef) => void
  onOpenAiSettings: () => void
  onOpenHelp: (articleId?: string) => void
  onResetSession: () => Promise<void>
  onSelectSession?: (sessionId: string) => Promise<void>
  onDeleteSession?: (sessionId: string) => Promise<void>
  onResetTarget: () => void
  onRefreshStatus: () => Promise<void>
  onSendMessage: (message: string, options?: SendChatMessageOptions) => Promise<void>
  onCancelTurn: () => Promise<void>
  onReviewProposal: (proposalId: string) => void
  onAcceptProposal: (proposalId: string) => Promise<void>
  onRejectProposal: (proposalId: string) => Promise<void>
  onClearError: () => void
  onCollapse: () => void
}

export interface ChatPaneProps {
  onOpenAiSettings: () => void
  onOpenHelp: (articleId?: string) => void
  onCollapse: () => void
}

/** Help article opened by the OpenCode setup card's guide link. */
const SETUP_GUIDE_ARTICLE_ID = "ai-chat/set-up-ai"

const QUICK_PROMPTS = [
  {
    label: "Outline from context",
    prompt: "Read the attached context files and propose a clear Blueprint outline for this article.",
  },
  {
    label: "Find gaps in draft",
    prompt: "Review the current Blueprint and draft sections, and point out missing arguments or weak transitions.",
  },
  {
    label: "Tighten the opening",
    prompt: "Read the opening section and propose a tighter, sharper rewrite using propose_section_edit.",
  },
]

const PLAIN_MARKDOWN_QUICK_PROMPTS = [
  {
    label: "Tighten the opening",
    prompt: "Read this file and propose a tighter, sharper opening using propose_selection_edit.",
  },
  {
    label: "Find gaps & unclear spots",
    prompt: "Read this file and point out unclear passages, missing context, or weak structure.",
  },
  {
    label: "Strip filler & AI tells",
    prompt: "Read this file and propose targeted cleanup edits using propose_selection_edit.",
  },
]

const COPY_FEEDBACK_MS = 1800
const STICKY_SCROLL_THRESHOLD_PX = 48
const LONG_THREAD_USER_TURNS = 20
const LONG_THREAD_ESTIMATED_TOKENS = 120_000
const HIGH_CONTEXT_PERCENT = 75
const MIN_DISPLAYED_CONTEXT_TOKENS = 1_000

interface ChatContextSummary {
  tokens: number
  limit: number | null
  percent: number | null
  isEstimated: boolean
  isHigh: boolean
  userTurnCount: number
}

function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`
  }
  if (tokens >= 10_000) {
    return `${Math.round(tokens / 1_000)}k`
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return String(tokens)
}

function computeChatContextSummary(messages: readonly ChatMessage[], contextLimit: number | null): ChatContextSummary {
  let userTurnCount = 0
  let latestReportedTokens: number | null = null
  let totalChars = 0

  for (const msg of messages) {
    if (msg.role === "user") {
      userTurnCount += 1
    }
    totalChars += msg.text.length
    for (const tool of msg.tools) {
      totalChars += (tool.inputSummary?.length ?? 0) + (tool.outputSummary?.length ?? 0)
    }
    if (msg.role === "assistant" && msg.tokenUsage) {
      const promptTokens =
        msg.tokenUsage.input +
        (msg.tokenUsage.cacheRead ?? 0) +
        (msg.tokenUsage.cacheWrite ?? 0) +
        msg.tokenUsage.output
      if (promptTokens > 0) {
        latestReportedTokens = promptTokens
      }
    }
  }

  const isEstimated = latestReportedTokens === null
  const tokens = latestReportedTokens ?? Math.round(totalChars / 4)
  const limit = contextLimit && contextLimit > 0 ? contextLimit : null
  const percent = limit ? Math.min(100, Math.round((tokens / limit) * 100)) : null
  const isHigh =
    (percent !== null && percent >= HIGH_CONTEXT_PERCENT) ||
    tokens >= LONG_THREAD_ESTIMATED_TOKENS ||
    userTurnCount >= LONG_THREAD_USER_TURNS

  return { tokens, limit, percent, isEstimated, isHigh, userTurnCount }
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

  if (cleanName === "search_help") {
    const query = extractInputField(tool.inputSummary, ["query", "q"])
    return query ? `Search help · ${truncateLabel(query, 28)}` : "Search help"
  }

  if (cleanName === "read_help") {
    const articleId = extractInputField(tool.inputSummary, ["articleId"])
    return articleId ? `Read help · ${truncateLabel(articleId)}` : "Read help"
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
  // Help tools must be classified before the generic `search` rule, which would draw a globe.
  if (lower.includes("help")) {
    return <CircleQuestionMark className="size-3 shrink-0 text-muted-foreground" />
  }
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

function ChatToolPillInner({
  tool,
  nodeTitleById,
}: {
  tool: ChatToolActivity
  nodeTitleById: ReadonlyMap<string, string>
}) {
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
        "overflow-hidden rounded-md border bg-surface/80 text-xs transition-colors",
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
        {duration ? <span className="shrink-0 font-mono text-xs text-muted-foreground">{duration}</span> : null}
        {hasDetails ? (
          expanded ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
          )
        ) : null}
      </button>
      {expanded && hasDetails ? (
        <div className="space-y-1.5 border-t border-border/70 bg-background/45 px-2.5 py-2 font-mono text-xs text-muted-foreground">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground/85">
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

const ChatToolPill = memo(ChatToolPillInner)

function UserActionKindIcon({ kind }: { kind: ChatUserAction["kind"] }) {
  switch (kind) {
    case "generate-branch": {
      return <Layers className="size-3 shrink-0 text-accent-warm" />
    }
    case "smooth-transitions": {
      return <Wand2 className="size-3 shrink-0 text-accent-warm" />
    }
    case "revise-proposal": {
      return <FileDiff className="size-3 shrink-0 text-accent-warm" />
    }
    case "de-slop": {
      return <Eraser className="size-3 shrink-0 text-accent-warm" />
    }
    case "analyze": {
      return <ScanSearch className="size-3 shrink-0 text-accent-warm" />
    }
    case "outline": {
      return <ListTree className="size-3 shrink-0 text-accent-warm" />
    }
    case "tighten": {
      return <Scissors className="size-3 shrink-0 text-accent-warm" />
    }
    case "help": {
      return <CircleQuestionMark className="size-3 shrink-0 text-accent-warm" />
    }
    default: {
      return <Sparkles className="size-3 shrink-0 text-accent-warm" />
    }
  }
}

function ChatUserActionPillInner({ action, promptText }: { action: ChatUserAction; promptText: string }) {
  const [expanded, setExpanded] = useState(false)
  const hasPrompt = promptText.trim().length > 0

  return (
    <div className="w-full overflow-hidden rounded-md border border-accent-warm/30 bg-accent-warm-soft/55 text-xs shadow-2xs transition-colors">
      <button
        type="button"
        onClick={() => hasPrompt && setExpanded(open => !open)}
        disabled={!hasPrompt}
        aria-expanded={hasPrompt ? expanded : undefined}
        aria-label={expanded ? `Hide prompt for ${action.label}` : `Show prompt for ${action.label}`}
        className={cn(
          "flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors",
          hasPrompt ? "hover:bg-accent-warm-soft/90" : "cursor-default"
        )}
      >
        <UserActionKindIcon kind={action.kind} />
        <span className="shrink-0 font-medium text-foreground">{action.label}</span>
        {action.subject ? (
          <>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">
              ·
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={action.subject}>
              {action.subject}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {hasPrompt ? (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground/80">
            <span className="hidden @[260px]:inline">{expanded ? "Hide" : "Prompt"}</span>
            {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          </span>
        ) : null}
      </button>
      {expanded && hasPrompt ? (
        <div className="border-t border-accent-warm/20 bg-background/55 px-2.5 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
          {promptText}
        </div>
      ) : null}
    </div>
  )
}

const ChatUserActionPill = memo(ChatUserActionPillInner)

export interface ChatMessageRowProps {
  message: ChatMessage
  nodeTitleById: ReadonlyMap<string, string>
  modelLabelByKey: ReadonlyMap<string, string>
  /** Optional render observer used in tests to verify historical rows skip re-renders during streaming. */
  onRender?: (messageId: string) => void
}

function ChatMessageRowInner({ message, nodeTitleById, modelLabelByKey, onRender }: ChatMessageRowProps) {
  onRender?.(message.id)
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
    if (message.action) {
      return <ChatUserActionPill action={message.action} promptText={message.text} />
    }
    return (
      <div className="flex flex-col items-end gap-1">
        {message.target && message.target.kind !== "article" ? (
          <Badge variant="outline" className="font-mono text-xs">
            {formatTargetChipLabel(message.target)}
          </Badge>
        ) : null}
        <div className="max-w-[92%] rounded-lg border border-accent-warm/35 bg-accent-warm-soft px-3 py-2 text-sm leading-relaxed text-foreground shadow-2xs">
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
        <div className="loreloom-chat-md text-sm leading-relaxed text-foreground">
          <SafeMarkdown>{message.text}</SafeMarkdown>
        </div>
      ) : message.status === "streaming" ? (
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Loader2 className="size-3 animate-spin text-accent-warm" />
          <span>Thinking...</span>
        </div>
      ) : null}

      {message.status === "cancelled" ? (
        <div className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
          <Square className="size-2.5" />
          <span>Stopped</span>
        </div>
      ) : null}

      {message.status === "error" && message.error ? (
        <div className="flex items-start gap-1.5 rounded-md border border-status-error/40 bg-status-error/10 px-2.5 py-1.5 text-xs text-status-error">
          <AlertCircle className="mt-0.5 size-3 shrink-0" />
          <span className="break-words">{message.error}</span>
        </div>
      ) : null}

      {showFooter ? (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground/85 opacity-80 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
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
            <Tooltip content={copied ? "Copied" : "Copy markdown"} side="top">
              <button
                type="button"
                onClick={handleCopyMarkdown}
                aria-label={copied ? "Copied markdown" : "Copy assistant markdown"}
                className={cn(
                  "inline-flex size-6 shrink-0 items-center justify-center rounded transition-colors",
                  copied
                    ? "bg-status-ok/12 text-status-ok"
                    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                )}
              >
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              </button>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Memoized chat message row so streaming tokens re-render and re-parse Markdown only for the active trailing message. */
export const ChatMessageRow = memo(ChatMessageRowInner)

function getFallbackOpencodeSetupCommands(): string[] {
  const isWindows =
    typeof navigator !== "undefined" && /win/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`)
  return [
    isWindows ? "npm install -g @opencode/cli" : "curl -fsSL https://opencode.ai/install | bash",
    "opencode auth login",
  ]
}

function AgentSetupCard({
  status,
  isLoading,
  onRetry,
  onOpenHelp,
}: {
  status: AgentStatusResponse
  isLoading: boolean
  onRetry: () => void
  onOpenHelp: () => void
}) {
  const setupCommands =
    status.setupCommands && status.setupCommands.length > 0 ? status.setupCommands : getFallbackOpencodeSetupCommands()

  return (
    <div className="m-3 rounded-lg border border-border bg-surface p-3.5 text-sm">
      <div className="flex items-center gap-2 text-foreground">
        <Terminal className="size-3.5 shrink-0 text-accent-warm" />
        <span className="font-medium">OpenCode setup required</span>
      </div>
      {status.reason ? <p className="mt-1.5 leading-relaxed text-muted-foreground">{status.reason}</p> : null}
      <div className="mt-2.5 space-y-1.5 rounded-md border border-border bg-background/70 p-2 font-mono text-xs text-foreground">
        {setupCommands.map(command => (
          <div key={command}>{command}</div>
        ))}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground-subtle/75">
        Or set{" "}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground-muted">OPENCODE_URL</code>{" "}
        before starting Loreloom.
      </p>
      <Button variant="secondary" size="sm" className="mt-3 w-full gap-1.5" disabled={isLoading} onClick={onRetry}>
        <RefreshCw className={cn("size-3", isLoading && "animate-spin")} />
        Retry OpenCode connection
      </Button>
      {/* The composer is disabled until the runtime is ready, so `/help` cannot be typed here. */}
      <button
        type="button"
        onClick={onOpenHelp}
        className="mx-auto mt-2.5 inline-flex items-center gap-1.5 rounded text-xs text-foreground-subtle/75 transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
      >
        <CircleQuestionMark className="size-3.5" />
        <span>Read the setup guide</span>
      </button>
    </div>
  )
}

function formatRelativeSessionTime(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp)
  if (Number.isNaN(parsed.getTime())) {
    return ""
  }
  const diffSeconds = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 1_000))
  if (diffSeconds < 60) {
    return "Just now"
  }
  const diffMinutes = Math.floor(diffSeconds / 60)
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`
  }
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) {
    return `${diffHours}h ago`
  }
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays === 1) {
    return "Yesterday"
  }
  if (diffDays < 7) {
    return `${diffDays}d ago`
  }
  return parsed.toLocaleDateString([], { month: "short", day: "numeric" })
}

/** Presentational chat pane view with sticky-scroll tracking, memoized message rows, proposal chips, and TipTap composer. */
export function ChatPaneView({
  activeFilePath,
  article,
  workspaceInitialized = true,
  agentStatus,
  isLoadingStatus,
  selectedModel,
  pinnedModels,
  recentModels = [],
  disabledProviders = [],
  skills = [],
  sessionId,
  sessions = [],
  messages,
  proposals,
  isLoadingChat,
  isBusy,
  isSending,
  isCancelling,
  isResetting,
  isSwitchingSession = false,
  processingProposalId,
  error,
  target,
  composerFocusNonce = 0,
  composerPrefill = null,
  onSelectModel,
  onTogglePinModel,
  onOpenAiSettings,
  onOpenHelp,
  onResetSession,
  onSelectSession,
  onDeleteSession,
  onResetTarget,
  onRefreshStatus,
  onSendMessage,
  onCancelTurn,
  onReviewProposal,
  onAcceptProposal,
  onRejectProposal,
  onClearError,
  onCollapse,
}: ChatPaneViewProps) {
  const [hasComposerContent, setHasComposerContent] = useState(false)
  const [sessionChooserForPath, setSessionChooserForPath] = useState<string | null>(null)
  const [dismissedContextNudgeKey, setDismissedContextNudgeKey] = useState<string | null>(null)
  const [scrolledUpFilePath, setScrolledUpFilePath] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const lastAutoScrollFileRef = useRef<string | null>(activeFilePath)
  const composerRef = useRef<ChatComposerHandle | null>(null)
  const showJumpToBottom = Boolean(activeFilePath && scrolledUpFilePath === activeFilePath)

  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  const composerSections = useMemo((): SectionGutterItem[] => {
    if (!article) {
      return []
    }
    if (article.sectionGutter.length > 0) {
      return article.sectionGutter
    }
    return article.sidecar.nodes.map((node, index) => ({
      nodeId: node.id,
      parentId: node.parentId,
      order: node.order ?? index,
      depth: 0,
      title: node.title || "Untitled section",
      status: node.status,
      headingLevel: 2,
      headingPath: [node.title || "Untitled section"],
      startLine: null,
      endLine: null,
      sectionIndex: null,
    }))
  }, [article])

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

  const handleThreadScroll = useCallback((): void => {
    const container = scrollContainerRef.current
    if (!container) {
      return
    }
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    const nearBottom = distanceFromBottom <= STICKY_SCROLL_THRESHOLD_PX
    isNearBottomRef.current = nearBottom
    setScrolledUpFilePath(nearBottom ? null : activeFilePath)
  }, [activeFilePath])

  const handleJumpToBottom = useCallback((): void => {
    const container = scrollContainerRef.current
    isNearBottomRef.current = true
    setScrolledUpFilePath(null)
    if (container) {
      container.scrollTop = container.scrollHeight
    }
  }, [])

  const lastMessageText = messages[messages.length - 1]?.text ?? ""
  const lastToolCount = messages[messages.length - 1]?.tools.length ?? 0
  const scrollSignature = `${activeFilePath ?? ""}:${messages.length}:${lastMessageText.length}:${lastToolCount}:${pendingProposals.length}`

  useEffect(() => {
    if (lastAutoScrollFileRef.current !== activeFilePath) {
      lastAutoScrollFileRef.current = activeFilePath
      isNearBottomRef.current = true
    }
    const container = scrollContainerRef.current
    if (!container || !scrollSignature || !isNearBottomRef.current) {
      return
    }
    container.scrollTop = container.scrollHeight
  }, [activeFilePath, scrollSignature])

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

  const activeModelOption = useMemo(() => {
    const models = agentStatus?.models ?? []
    const fallbackModel = agentStatus?.defaultModel ?? null
    const targetModel = selectedModel ?? fallbackModel
    if (!targetModel) {
      return null
    }
    return (
      models.find(model => model.providerID === targetModel.providerID && model.modelID === targetModel.modelID) ?? null
    )
  }, [agentStatus, selectedModel])

  const isRuntimeReady = agentStatus?.state === "ready"
  const allProvidersDisabled = Boolean(
    isRuntimeReady && (agentStatus?.models.length ?? 0) > 0 && enabledModelCount === 0
  )
  const canCompose = Boolean(activeFilePath && isRuntimeReady && !allProvidersDisabled)
  const canSubmit = Boolean(canCompose && hasComposerContent && !isBusy && !isSending)
  const canResetChat = Boolean(
    activeFilePath && !isBusy && !isSending && !isResetting && (messages.length > 0 || sessionId !== null)
  )
  const hasOtherSessions = Boolean(activeFilePath && sessions.some(item => item.id !== sessionId))
  const isSessionChooserOpen = Boolean(
    activeFilePath && sessionChooserForPath === activeFilePath && sessions.length > 0
  )

  const contextSummary = useMemo(
    () => computeChatContextSummary(messages, activeModelOption?.contextLimit ?? null),
    [activeModelOption?.contextLimit, messages]
  )
  const contextNudgeKey = `${activeFilePath ?? ""}:${sessionId ?? "draft"}`
  const showLongThreadNudge = Boolean(
    activeFilePath && !isBusy && canResetChat && contextSummary.isHigh && dismissedContextNudgeKey !== contextNudgeKey
  )
  const showContextIndicator = messages.length > 0 && contextSummary.tokens >= MIN_DISPLAYED_CONTEXT_TOKENS

  useEffect(() => {
    if (!isSessionChooserOpen) {
      return
    }
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        setSessionChooserForPath(null)
      }
    }
    window.addEventListener("keydown", handleEscape)
    return () => {
      window.removeEventListener("keydown", handleEscape)
    }
  }, [isSessionChooserOpen])

  const handleStartNewChat = async (): Promise<void> => {
    if (!activeFilePath || !canResetChat) {
      return
    }
    setSessionChooserForPath(null)
    try {
      await onResetSession()
    } catch {
      // Error surfaced in ChatPane error banner.
    }
  }

  const handleChooseSession = async (targetId: string): Promise<void> => {
    if (isBusy || isSwitchingSession) {
      return
    }
    setSessionChooserForPath(null)
    if (targetId === sessionId) {
      return
    }
    try {
      await onSelectSession?.(targetId)
    } catch {
      // Error surfaced in ChatPane error banner.
    }
  }

  const handleRemoveSession = async (targetId: string): Promise<void> => {
    if (isBusy || isSwitchingSession) {
      return
    }
    try {
      await onDeleteSession?.(targetId)
    } catch {
      // Error surfaced in ChatPane error banner.
    }
  }

  const handleComposerSubmit = async (submission: ChatComposerSubmission): Promise<void> => {
    // Bare `/help` resolves locally: open the help reader instead of starting a model turn.
    if (submission.clientAction === "open-help") {
      onOpenHelp()
      return
    }
    if (!canCompose || isBusy || isSending) {
      return
    }
    isNearBottomRef.current = true
    setScrolledUpFilePath(null)
    await onSendMessage(submission.message, {
      target: submission.targetOverride,
      action: submission.action,
      skillIds: submission.skillIds,
    })
  }

  const handleQuickPromptSubmit = async (prompt: string): Promise<void> => {
    const trimmed = prompt.trim()
    if (!trimmed || !canCompose || isBusy || isSending) {
      return
    }
    isNearBottomRef.current = true
    setScrolledUpFilePath(null)
    try {
      await onSendMessage(trimmed)
    } catch {
      // Error surfaced in ChatPane error banner.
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

  const fileName = activeFilePath ? getBasename(activeFilePath) : null

  if (isSessionChooserOpen) {
    return (
      <aside className="@container flex h-full flex-col bg-panel text-foreground">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <Tooltip content="Back to chat" side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Back to chat"
                onClick={() => setSessionChooserForPath(null)}
              >
                <ArrowLeft className="size-3.5" />
              </Button>
            </Tooltip>
            <span className="truncate text-xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
              Sessions
            </span>
            <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
              {sessions.length}
            </Badge>
          </div>
          <div className="flex items-center gap-0.5 text-muted-foreground/75">
            <Tooltip content="New chat" side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="New chat session"
                disabled={isBusy || isResetting || isSwitchingSession}
                onClick={() => {
                  if (canResetChat) {
                    void handleStartNewChat()
                  } else {
                    setSessionChooserForPath(null)
                  }
                }}
              >
                {isResetting ? <Loader2 className="size-3 animate-spin" /> : <SquarePen className="size-3.5" />}
              </Button>
            </Tooltip>
            <Tooltip content="Hide Chat (⌘J)" side="left">
              <Button variant="ghost" size="icon-sm" aria-label="Hide Chat panel" onClick={onCollapse}>
                <PanelRightClose className="size-3.5" />
              </Button>
            </Tooltip>
          </div>
        </div>

        <div aria-label="Chat sessions" className="min-h-0 flex-1 overflow-y-auto p-2.5">
          <div className="flex flex-col gap-1">
            {sessions.map(item => {
              const isActive = item.id === sessionId
              const timeLabel = formatRelativeSessionTime(item.updatedAt)
              return (
                <div
                  key={item.id}
                  className={cn(
                    "group/session flex items-start gap-1.5 rounded-md border px-2.5 py-2 transition-colors",
                    isActive
                      ? "border-accent-warm/40 bg-accent-warm-soft/65"
                      : "border-transparent hover:border-border/70 hover:bg-surface-hover/75"
                  )}
                >
                  <button
                    type="button"
                    disabled={isBusy || isSwitchingSession}
                    onClick={() => void handleChooseSession(item.id)}
                    className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none disabled:opacity-60"
                  >
                    <span className="line-clamp-2 text-sm leading-snug font-medium text-foreground">{item.title}</span>
                    <span className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                      {timeLabel ? <span>{timeLabel}</span> : null}
                      {isActive ? (
                        <span className="rounded bg-accent-warm/15 px-1 py-0.5 text-[10px] font-medium text-accent-warm">
                          Active
                        </span>
                      ) : null}
                    </span>
                  </button>
                  {onDeleteSession ? (
                    <Tooltip content="Delete session" side="left">
                      <button
                        type="button"
                        disabled={isBusy || isSwitchingSession}
                        aria-label={`Delete session ${item.title}`}
                        onClick={event => {
                          event.stopPropagation()
                          void handleRemoveSession(item.id)
                        }}
                        className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 transition-all hover:bg-status-error/12 hover:text-status-error focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover/session:opacity-100 disabled:pointer-events-none"
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </Tooltip>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
      </aside>
    )
  }

  return (
    <aside className="@container flex h-full flex-col bg-panel text-foreground">
      {/* Pane Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Tooltip content={statusTitle} side="bottom">
            <span className="flex items-center gap-1.5 rounded border border-border/60 bg-background/55 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", statusDotClass)} />
              <span>OpenCode</span>
            </span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-0.5 text-muted-foreground/75">
          {hasOtherSessions ? (
            <Tooltip content={isBusy ? "Wait for the current reply to finish" : "Chat sessions"} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Chat sessions"
                disabled={isBusy || isResetting || isSwitchingSession}
                onClick={() => setSessionChooserForPath(activeFilePath)}
              >
                {isSwitchingSession ? <Loader2 className="size-3 animate-spin" /> : <History className="size-3.5" />}
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip
            content={isBusy ? "Wait for the current reply to finish" : canResetChat ? "New chat" : "Already empty"}
            side="bottom"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New chat session"
              disabled={!canResetChat || isSwitchingSession}
              onClick={() => void handleStartNewChat()}
            >
              {isResetting ? <Loader2 className="size-3 animate-spin" /> : <SquarePen className="size-3.5" />}
            </Button>
          </Tooltip>
          <Tooltip content="Hide Chat (⌘J)" side="left">
            <Button variant="ghost" size="icon-sm" aria-label="Hide Chat panel" onClick={onCollapse}>
              <PanelRightClose className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Scrollable Thread Area with Sticky-Scroll Tracking */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleThreadScroll}
          aria-label="Chat messages"
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {agentStatus && (agentStatus.state === "unavailable" || agentStatus.state === "error") ? (
            <AgentSetupCard
              status={agentStatus}
              isLoading={isLoadingStatus}
              onRetry={() => void onRefreshStatus()}
              onOpenHelp={() => onOpenHelp(SETUP_GUIDE_ARTICLE_ID)}
            />
          ) : !activeFilePath ? (
            <div className="flex h-full flex-col items-center justify-center px-5 py-8 text-center">
              <MessageSquare className="mb-2.5 size-5 text-foreground-subtle/45" />
              <p className="text-sm text-foreground-subtle/65">Open a file to chat.</p>
            </div>
          ) : isLoadingChat ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-foreground-subtle/70">
              <Loader2 className="size-3.5 animate-spin text-accent-warm" />
              <span>Loading chat...</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex flex-col gap-4 px-4 py-6">
              <div className="flex flex-col items-center text-center">
                <Sparkles className="mb-2 size-4 text-accent-warm/70" />
                <h2 className="text-sm font-medium text-foreground-muted">{fileName}</h2>
                <p className="mt-1 max-w-[26ch] text-sm leading-relaxed text-foreground-subtle/65">
                  {workspaceInitialized
                    ? "Ask to outline, draft, or edit this file."
                    : "Ask to review, tighten, or suggest edits to this file."}
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                {(workspaceInitialized ? QUICK_PROMPTS : PLAIN_MARKDOWN_QUICK_PROMPTS).map(item => (
                  <button
                    key={item.label}
                    type="button"
                    disabled={!canCompose || isBusy}
                    onClick={() => void handleQuickPromptSubmit(item.prompt)}
                    className="rounded-md border border-border/70 bg-surface/75 px-2.5 py-2 text-left text-sm text-foreground-muted transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-5 px-3 py-3.5">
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

        {showJumpToBottom && messages.length > 0 ? (
          <div className="pointer-events-none absolute right-0 bottom-2 left-0 flex justify-center">
            <button
              type="button"
              onClick={handleJumpToBottom}
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-md backdrop-blur-xs transition-colors hover:border-accent-warm/50 hover:text-accent-warm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <ArrowDown className="size-3" />
              <span>Jump to bottom</span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Pending Proposals Interactive Review Strip */}
      {pendingProposals.length > 0 ? (
        <div className="shrink-0 border-t border-status-warn/35 bg-surface/90 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <FileDiff className="size-3.5 shrink-0 text-status-warn" />
            <span className="truncate text-xs font-medium text-status-warn">
              {pendingProposals.length === 1 ? "Pending edit" : `${pendingProposals.length} pending edits`}
            </span>
          </div>
          <div className="mt-1.5 flex max-h-32 flex-col gap-1 overflow-y-auto">
            {pendingProposals.map(proposal => {
              const targetLabel = resolveProposalTargetLabel(proposal, article)
              const isProcessing = processingProposalId === proposal.id
              const isAnyProcessing = processingProposalId !== null
              return (
                <div
                  key={proposal.id}
                  className="flex items-center gap-1 rounded border border-status-warn/35 bg-status-warn/10 px-2 py-1 text-xs"
                >
                  <button
                    type="button"
                    aria-label={`Review diff for ${targetLabel}`}
                    onClick={() => onReviewProposal(proposal.id)}
                    title={`${targetLabel}${proposal.rationale ? ` — ${proposal.rationale}` : ""}`}
                    className="flex min-w-0 flex-1 flex-col text-left transition-opacity hover:opacity-85"
                  >
                    <span className="flex items-center gap-1">
                      <span className="shrink-0 font-mono text-xs font-semibold uppercase text-status-warn">
                        {proposal.kind}
                      </span>
                      <span className="truncate font-medium text-foreground">{targetLabel}</span>
                    </span>
                    {proposal.rationale ? (
                      <span className="truncate text-xs text-muted-foreground">{proposal.rationale}</span>
                    ) : null}
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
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
        <div className="flex shrink-0 items-start justify-between gap-2 border-t border-status-error/30 bg-status-error/10 px-3 py-2 text-xs text-status-error">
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

      {/* Unified Composer Card */}
      {showLongThreadNudge ? (
        <div
          role="status"
          aria-label="Long chat context notice"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-status-warn/30 bg-status-warn/[0.06] px-3 py-1.5 text-xs text-status-warn"
        >
          <span className="min-w-0 truncate">
            Long thread
            {contextSummary.percent !== null
              ? ` (${contextSummary.isEstimated ? "~" : ""}${contextSummary.percent}% context)`
              : ` (${contextSummary.userTurnCount} turns)`}
            {" · OpenCode compacts automatically, or start fresh."}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void handleStartNewChat()}
              className="rounded border border-status-warn/40 bg-status-warn/12 px-1.5 py-0.5 font-medium text-status-warn transition-colors hover:bg-status-warn/20"
            >
              New session
            </button>
            <button
              type="button"
              aria-label="Dismiss long thread notice"
              onClick={() => setDismissedContextNudgeKey(contextNudgeKey)}
              className="rounded p-0.5 text-status-warn/80 transition-colors hover:bg-status-warn/15 hover:text-status-warn"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      <div className="shrink-0 px-3 pt-1 pb-3">
        <div className="elevation-card rounded-md border border-border/70 bg-surface p-2.5 transition-shadow focus-within:border-accent-warm/70 focus-within:shadow-sm">
          {target.kind !== "article" ? (
            <div className="mb-2 flex items-center justify-between gap-1.5">
              <Badge variant="warm" className="max-w-full gap-1 truncate font-mono text-xs">
                <Sparkles className="size-2.5 shrink-0" />
                <span className="truncate">{formatTargetChipLabel(target)}</span>
              </Badge>
              <button
                type="button"
                aria-label="Reset target to whole article"
                onClick={onResetTarget}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </div>
          ) : null}

          <ChatComposer
            ref={composerRef}
            activeFilePath={activeFilePath}
            disabled={!canCompose}
            isSubmitBlocked={isBusy || isSending}
            placeholder={
              !activeFilePath
                ? "Open a file to chat..."
                : !isRuntimeReady
                  ? "Connect OpenCode to chat..."
                  : allProvidersDisabled
                    ? "Enable a provider in Settings..."
                    : workspaceInitialized
                      ? "Ask about this file... (/ commands, # sections, $ skills)"
                      : "Ask about this file... (/ commands, $ skills)"
            }
            skills={skills}
            sections={workspaceInitialized ? composerSections : []}
            workspaceInitialized={workspaceInitialized}
            target={target}
            focusNonce={composerFocusNonce}
            prefill={composerPrefill}
            onCanSubmitChange={setHasComposerContent}
            onSubmit={handleComposerSubmit}
          />

          <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/45 pt-1.5">
            <div className="flex min-w-0 flex-1 items-center">
              <ModelPicker
                models={agentStatus?.models ?? []}
                selectedModel={selectedModel}
                pinnedModels={pinnedModels}
                recentModels={recentModels}
                disabledProviders={disabledProviders}
                isLoadingStatus={isLoadingStatus}
                isRuntimeReady={isRuntimeReady}
                disabled={isBusy}
                side="top"
                align="start"
                variant="composer"
                onSelectModel={onSelectModel}
                onTogglePinModel={onTogglePinModel}
                onOpenAiSettings={onOpenAiSettings}
              />
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {showContextIndicator ? (
                <Tooltip
                  content={
                    contextSummary.limit
                      ? `${contextSummary.isEstimated ? "~" : ""}${contextSummary.tokens.toLocaleString()} / ${contextSummary.limit.toLocaleString()} tokens · OpenCode auto-compacts long sessions`
                      : `${contextSummary.isEstimated ? "~" : ""}${contextSummary.tokens.toLocaleString()} tokens · OpenCode auto-compacts long sessions`
                  }
                  side="top"
                >
                  <span
                    aria-label="Chat context usage"
                    className={cn(
                      "px-1 font-mono text-[11px] tabular-nums select-none",
                      contextSummary.isHigh ? "text-status-warn" : "text-muted-foreground/70"
                    )}
                  >
                    {contextSummary.percent !== null
                      ? `${contextSummary.isEstimated ? "~" : ""}${contextSummary.percent}%`
                      : `${contextSummary.isEstimated ? "~" : ""}${formatCompactTokenCount(contextSummary.tokens)}`}
                  </span>
                </Tooltip>
              ) : null}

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
                <Tooltip content="Send message (Enter)" side="top">
                  <Button
                    variant={canSubmit ? "default" : "ghost"}
                    size="icon-sm"
                    disabled={!canSubmit}
                    aria-label="Send message"
                    onClick={() => void composerRef.current?.submit()}
                  >
                    {isSending ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <SendHorizontal className="size-3.5" />
                    )}
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>
        </div>
      </div>
    </aside>
  )
}

/** Context-connected ChatPane isolating high-frequency `useStreamingChat()` updates from the surrounding IDE shell. */
export function ChatPane({ onOpenAiSettings, onOpenHelp, onCollapse }: ChatPaneProps) {
  const { workspace, activeFilePath } = useWorkspaceContext()
  const workspaceInitialized = workspace ? workspace.initialized : true
  const { settingsController, skillsController } = useStudioSettings()
  const { article } = useArticleBlueprint()
  const { proposals, processingProposalId, reviewProposal, acceptProposal, rejectProposal } = useArticleProposals()
  const { agentStatus, isLoadingStatus, refreshStatus } = useAgentRuntime()
  const {
    selectedModel,
    sessionId,
    sessions,
    messages,
    isLoadingChat,
    isBusy,
    isSending,
    isCancelling,
    isResetting,
    isSwitchingSession,
    error,
    target,
    composerFocusNonce,
    composerPrefill,
    selectChatModel,
    togglePinModel,
    resetSession,
    selectSession,
    deleteSession,
    resetTarget,
    sendMessage,
    cancelTurn,
    clearError,
  } = useStreamingChat()

  return (
    <ChatPaneView
      activeFilePath={activeFilePath}
      article={article}
      workspaceInitialized={workspaceInitialized}
      agentStatus={agentStatus}
      isLoadingStatus={isLoadingStatus}
      selectedModel={selectedModel}
      pinnedModels={settingsController.settings.agent.pinnedModels}
      recentModels={settingsController.settings.agent.recentModels}
      disabledProviders={settingsController.settings.agent.disabledProviders}
      skills={skillsController.skills}
      sessionId={sessionId}
      sessions={sessions}
      messages={messages}
      proposals={proposals}
      isLoadingChat={isLoadingChat}
      isBusy={isBusy}
      isSending={isSending}
      isCancelling={isCancelling}
      isResetting={isResetting}
      isSwitchingSession={isSwitchingSession}
      processingProposalId={processingProposalId}
      error={error}
      target={target}
      composerFocusNonce={composerFocusNonce}
      composerPrefill={composerPrefill}
      onSelectModel={selectChatModel}
      onTogglePinModel={togglePinModel}
      onOpenAiSettings={onOpenAiSettings}
      onOpenHelp={onOpenHelp}
      onResetSession={resetSession}
      onSelectSession={selectSession}
      onDeleteSession={deleteSession}
      onResetTarget={resetTarget}
      onRefreshStatus={refreshStatus}
      onSendMessage={sendMessage}
      onCancelTurn={cancelTurn}
      onReviewProposal={reviewProposal}
      onAcceptProposal={acceptProposal}
      onRejectProposal={rejectProposal}
      onClearError={clearError}
      onCollapse={onCollapse}
    />
  )
}
