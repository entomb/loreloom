/** Sync state between a blueprint outline node and its Markdown heading section. */
export type NodeStatus = "empty" | "draft" | "synced" | "stale" | "unlinked"

/**
 * Heading level for a Blueprint section: `0` represents an untitled prose-only (`P`) section
 * delimited by an HTML comment marker (`<!-- section: Title -->`); `1`–`6` represent ATX `#` headings.
 */
export type SectionHeadingLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6

/** Matches a single-line HTML comment delimiting an untitled (`P`) Blueprint section in Markdown. */
export const SECTION_MARKER_LINE_RE = /^ {0,3}<!--\s*section:\s*(.+?)\s*-->[ \t]*$/i

/** Returns true when `value` is a valid `SectionHeadingLevel` (`0`–`6`). */
export function isSectionHeadingLevel(value: unknown): value is SectionHeadingLevel {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6
}

/** Extracts the section title from a `<!-- section: Title -->` line, or returns null if the line is not a marker. */
export function parseSectionMarkerLine(line: string): string | null {
  const match = SECTION_MARKER_LINE_RE.exec(line)
  if (!match?.[1]) {
    return null
  }
  const title = match[1].trim()
  return title.length > 0 ? title : null
}

/** Formats an untitled (`P`) section's Markdown HTML comment marker, sanitizing `--` sequences forbidden in comments. */
export function formatSectionMarker(title: string): string {
  const safeTitle =
    title
      .replace(/\r?\n/g, " ")
      .replace(/-{2,}/g, "-")
      .replace(/^\s*-+\s*|\s*-+\s*$/g, "")
      .trim() || "Untitled section"
  return `<!-- section: ${safeTitle} -->`
}

/** Formats a section heading level badge label (`P` for `0`, `H1`–`H6` for ATX headings). */
export function formatSectionHeadingLabel(headingLevel: number): string {
  return headingLevel === 0 ? "P" : `H${headingLevel}`
}

/** Anchor linking a blueprint node to a heading block inside an article Markdown file. */
export interface SectionAnchor {
  headingText: string
  headingLevel: number
  headingPath: string[]
  contentHash: string
}

/** Parsed heading section extracted from a plain Markdown article. */
export interface ParsedMarkdownSection {
  headingText: string
  headingLevel: number
  headingPath: string[]
  /** Index of the nearest preceding ancestor section in the parsed list, or null for top-level. */
  parentIndex: number | null
  /** Zero-based sibling index under parentIndex. */
  order: number
  /** Section prose body below the heading line (excluding nested child heading blocks). */
  body: string
  /** Raw Markdown slice for this heading and its direct body (trimmed of inter-section blank lines). */
  rawSection: string
  /** 1-based line number of the section heading line. */
  startLine: number
  /** 1-based inclusive line number of the last content line belonging to this section. */
  endLine: number
  /** SHA-256 hex digest of the normalized section body. */
  contentHash: string
}

/** Ordered mapping between a BlueprintNode and its Markdown line coordinates for the Draft gutter. */
export interface SectionGutterItem {
  nodeId: string
  parentId: string | null
  order: number
  depth: number
  title: string
  status: NodeStatus
  headingLevel: number
  headingPath: string[]
  /** 1-based start line in the Markdown document, or null when unlinked/not yet drafted. */
  startLine: number | null
  /** 1-based inclusive end line in the Markdown document, or null when unlinked/not yet drafted. */
  endLine: number | null
  /** Zero-based index in the parsed Markdown sections list when linked, or null otherwise. */
  sectionIndex: number | null
}

/** Single node inside a per-article Blueprint Tree. */
export interface BlueprintNode {
  id: string
  parentId: string | null
  order: number
  title: string
  prompt: string
  /** Optional explicit heading level (`0` = untitled `P` section, `1`–`6` = ATX heading). Defaults to tree depth when omitted. */
  headingLevel?: SectionHeadingLevel
  status: NodeStatus
  anchor: SectionAnchor | null
}

/** Persisted or in-memory summary of one per-article OpenCode chat session. */
export interface ChatSessionSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

/** Sidecar metadata persisted under .loreloom/articles/<article-id>.json. */
export interface ArticleSidecar {
  version: 1
  articleId: string
  filePath: string
  thesis: string
  contextPaths: string[]
  opencodeSessionId: string | null
  chatSessions?: ChatSessionSummary[]
  nodes: BlueprintNode[]
  updatedAt: string
}

/** Pending or resolved AI edit proposal awaiting writer accept/reject review. */
export interface EditProposal {
  id: string
  /** Durable article sidecar ID when in an initialized workspace, or null for in-memory plain-folder proposals. */
  articleId: string | null
  /** Workspace-relative POSIX article path for convenience in UI and SSE consumers. */
  filePath: string
  kind: "section" | "selection"
  nodeId: string | null
  originalText: string
  proposedText: string
  rationale: string
  /** Optional 0-based occurrence index disambiguating repeated selection matches. */
  occurrenceIndex?: number
  /** Optional surrounding text context disambiguating repeated selection matches. */
  surroundingContext?: string
  status: "pending" | "accepted" | "rejected"
  createdAt: string
}

/** Kind of visible node inside the local workspace Explorer tree. */
export type WorkspaceEntryKind = "folder" | "file"

/** Raster image extensions shown in the workspace Explorer and image viewer (SVG excluded intentionally). */
export const VIEWABLE_IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
] as const

const VIEWABLE_IMAGE_EXTENSION_SET = new Set<string>(VIEWABLE_IMAGE_EXTENSIONS)

/** Returns true when a file path has a supported Markdown extension (`.md` or `.markdown`). */
export function isMarkdownFilePath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".markdown")
}

/** Returns true when a file path has a supported viewable raster image extension (excluding SVG). */
export function isImageFilePath(filePath: string): boolean {
  const trimmed = filePath.trim().toLowerCase()
  const dotIndex = trimmed.lastIndexOf(".")
  if (dotIndex === -1) {
    return false
  }
  const slashIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  if (dotIndex < slashIndex) {
    return false
  }
  return VIEWABLE_IMAGE_EXTENSION_SET.has(trimmed.slice(dotIndex))
}

/** Folder or file node (Markdown or supported raster image) in the workspace Explorer hierarchy. */
export interface WorkspaceTreeNode {
  /** Workspace-relative POSIX path, e.g. "posts/launch-post.md" or "posts". */
  path: string
  /** Entry basename, e.g. "launch-post.md" or "posts". */
  name: string
  kind: WorkspaceEntryKind
  /** Workspace-relative POSIX path of parent folder, or null for top-level entries. */
  parentPath: string | null
  /** Sorted child nodes for folders (folders before files, alphabetical). */
  children?: WorkspaceTreeNode[]
}

/** Studio metadata persisted at <workspace>/.loreloom/workspace.json. */
export interface WorkspaceConfigFile {
  version: 1
  createdAt: string
  updatedAt: string
  /** Workspace-relative POSIX file path -> stable article ID mapping. */
  articles: Record<string, string>
}

/** Summary metadata describing the currently open local workspace folder. */
export interface WorkspaceInfo {
  path: string
  name: string
  openedAt: string
  /** True when the open folder is an initialized Loreloom workspace (`.loreloom/workspace.json` exists). */
  initialized: boolean
  /** True when recursive folder watching was paused because the folder exceeded the large-folder threshold. */
  watcherPaused?: boolean
  /** True when the Explorer tree scan hit the maximum node or entry limit for a large folder. */
  treeTruncated?: boolean
}

/** Entry stored in the local recent-workspaces list. */
export interface RecentWorkspace {
  path: string
  name: string
  lastOpenedAt: string
}

/** Single commit entry in an article's isolated `.loreloom/history.git` timeline. */
export interface HistoryEntry {
  sha: string
  shortSha: string
  message: string
  timestamp: string
  author: string
}

/** Availability state of the local OpenCode agent runtime. */
export type AgentAvailabilityState = "ready" | "starting" | "unavailable" | "error"

/** Provider and model pair referencing a specific OpenCode model. */
export interface AgentModelRef {
  providerID: string
  modelID: string
}

/** Lifecycle status of an OpenCode / models.dev model entry. */
export type AgentModelStatus = "active" | "beta" | "alpha" | "deprecated"

/** Available LLM option exposed by the configured OpenCode providers. */
export interface AgentModelOption {
  providerID: string
  modelID: string
  providerName: string
  name: string
  free: boolean
  recommended?: boolean
  releaseDate?: string | null
  family?: string | null
  rawFamily?: string | null
  status?: AgentModelStatus
  reasoning?: boolean
  supportsTools?: boolean
  contextLimit?: number | null
  inputCost?: number | null
  outputCost?: number | null
}

/** Connected OpenCode provider summary exposed to the UI without credentials or API keys. */
export interface AgentProviderSummary {
  id: string
  name: string
  modelCount: number
  freeModelCount: number
}

/** Registration state of Loreloom's local MCP server inside the OpenCode runtime. */
export type AgentMcpStatus = "connected" | "registered" | "not-configured" | "unavailable"

/** Structured runtime availability, model catalog, and active turn summary for OpenCode. */
export interface AgentStatus {
  state: AgentAvailabilityState
  reason: string | null
  setupInstructions: string | null
  setupCommands?: string[]
  binaryPath: string | null
  serverUrl: string | null
  runtimeVersion: string | null
  mcpStatus: AgentMcpStatus
  providers: AgentProviderSummary[]
  models: AgentModelOption[]
  defaultModel: AgentModelRef | null
  activeTurnPaths: string[]
}

/** Canonical list of supported Loreloom IDE color theme identifiers (Editorial + `@shikijs/themes`). */
export const THEME_IDS = [
  "loreloom-light",
  "obsidian",
  "warm-paper",
  "catppuccin-mocha",
  "catppuccin-macchiato",
  "catppuccin-frappe",
  "tokyo-night",
  "nord",
  "dracula",
  "rose-pine",
  "rose-pine-moon",
  "gruvbox-dark-medium",
  "one-dark-pro",
  "github-dark",
  "solarized-dark",
  "kanagawa-wave",
  "everforest-dark",
  "vesper",
  "catppuccin-latte",
  "rose-pine-dawn",
  "github-light",
  "solarized-light",
  "gruvbox-light-medium",
  "everforest-light",
] as const

/** Curated Loreloom IDE color theme identifiers. */
export type ThemeId = (typeof THEME_IDS)[number]

/** Font family preset applied to the studio UI chrome (menus, buttons, labels, panels). */
export type UiFontFamily = "inter" | "system" | "mono"

/** Font family preset applied to the Draft prose editor. */
export type EditorFontFamily = "serif" | "sans" | "mono"

/** Monospace font family preset applied to Source mode, code blocks, and diff views. */
export type EditorMonoFontFamily = "jetbrains" | "system" | "typewriter"

/** Simplified size preset applied across both Markdown prose and monospace inner content. */
export type EditorContentFontSize = "small" | "medium" | "large"

/** Discrete whole-app interface zoom/scale percentage steps. */
export type UiScale = 50 | 67 | 75 | 90 | 100 | 110 | 125 | 133 | 150 | 167 | 200

/** Maximum readable column width preset for the Draft editor. */
export type ProseWidth = "comfortable" | "full"

/** Supported debounced autosave intervals in milliseconds. */
export type AutosaveDelayMs = 800 | 1200 | 3000

/** Default center workspace view when opening Loreloom. */
export type DefaultCenterView = "blueprint" | "split" | "draft"

/** Default layout for pending AI edit proposal diff review. */
export type DefaultDiffLayout = "unified" | "split"

/** Presentation surface used when expanding pending AI edit proposal diff review. */
export type DiffReviewDisplay = "bottom" | "modal" | "drawer"

/** Writer-configurable typography, layout, autosave, and workflow preferences. */
export interface EditorSettings {
  uiFontFamily: UiFontFamily
  fontFamily: EditorFontFamily
  monoFontFamily: EditorMonoFontFamily
  fontSize: number
  proseWidth: ProseWidth
  uiScale: UiScale
  showSourceLineNumbers: boolean
  sourceWordWrap: boolean
  autosaveEnabled: boolean
  autosaveDelayMs: AutosaveDelayMs
  defaultView: DefaultCenterView
  defaultDiffLayout: DefaultDiffLayout
  diffReviewDisplay: DiffReviewDisplay
  autoCheckpointOnSave: boolean
}

/** Non-secret OpenCode runtime and editorial assistant preferences. */
export interface AgentSettings {
  defaultModel: AgentModelRef | null
  pinnedModels: AgentModelRef[]
  recentModels: AgentModelRef[]
  disabledProviders: string[]
  enabledSkillIds: string[]
  customSystemInstructions: string
  opencodeBinaryOverride: string
  opencodeUrlOverride: string
  /** Opt-in flag controlling whether Loreloom fetches model metadata from `https://models.dev/api.json`. */
  enrichModelsFromCatalog: boolean
}

/** Origin classification for a discovered or installed agent skill. */
export type SkillSource = "loreloom" | "workspace" | "local"

/** Local, workspace, or Loreloom-installed agent skill discovered from SKILL.md. */
export interface DiscoveredSkill {
  id: string
  name: string
  description: string
  source: SkillSource
  sourceLabel: string
  filePath: string
  directoryPath: string
  packageRef?: string
  removable: boolean
  enabled: boolean
}

/** Remote skill entry returned when searching the skills.sh directory. */
export interface RemoteSkillResult {
  id: string
  name: string
  packageRef: string
  owner: string
  repo: string
  description: string
  installs: number | null
  url: string
}

/** Partial update payload for patching AgentSettings fields. */
export type AgentSettingsPatch = Partial<AgentSettings>

/** Lightweight in-app update-check preferences (checks GitHub Releases without auto-installing). */
export interface UpdateSettings {
  checkOnStartup: boolean
  includePrereleases: boolean
  dismissedVersion: string | null
}

/** Partial update payload for patching UpdateSettings fields. */
export type UpdateSettingsPatch = Partial<UpdateSettings>

/** Complete persisted studio configuration (never stores API keys or credentials). */
export interface StudioSettings {
  theme: ThemeId
  editor: EditorSettings
  agent: AgentSettings
  updates: UpdateSettings
}

/** Partial update payload for patching one or more StudioSettings fields. */
export interface StudioSettingsPatch {
  theme?: ThemeId
  editor?: Partial<EditorSettings>
  agent?: AgentSettingsPatch
  updates?: UpdateSettingsPatch
}

/** Scope targeted by a chat turn (whole article, single node, branch, or highlighted passage). */
export type ChatTarget =
  | { kind: "article" }
  | { kind: "node"; nodeId: string; title: string }
  | { kind: "branch"; nodeId: string; title: string }
  | { kind: "selection"; text: string; preview?: string }

/** Execution status of a single tool call inside an assistant chat message. */
export type ChatToolStatus = "pending" | "running" | "completed" | "error"

/** Compact tool-call activity entry rendered inline inside an assistant message. */
export interface ChatToolActivity {
  callId: string
  tool: string
  title: string
  status: ChatToolStatus
  inputSummary?: string
  outputSummary?: string
  error?: string
  startedAt: string
  completedAt?: string
}

/** Lifecycle status of a chat message in an article thread. */
export type ChatMessageStatus = "streaming" | "completed" | "cancelled" | "error"

/** Canonical list of structured editorial workflow action kinds dispatched from the UI. */
export const CHAT_USER_ACTION_KINDS = [
  "generate-section",
  "generate-branch",
  "generate-all",
  "smooth-transitions",
  "revise-proposal",
  "de-slop",
  "analyze",
  "outline",
  "tighten",
  "help",
] as const

/** Structured kind for auto-generated editorial workflow actions dispatched from the UI. */
export type ChatUserActionKind = (typeof CHAT_USER_ACTION_KINDS)[number]

/** Compact human-invoked action metadata rendered as a tool-call-like pill on user chat messages. */
export interface ChatUserAction {
  kind: ChatUserActionKind
  label: string
  subject?: string
}

/** Token accounting reported by the model runtime for an assistant message. */
export interface ChatTokenUsage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

/** Single user or assistant turn in a per-article chat session. */
export interface ChatMessage {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: string
  completedAt?: string
  status: ChatMessageStatus
  error?: string
  model?: AgentModelRef
  target?: ChatTarget
  action?: ChatUserAction
  tokenUsage?: ChatTokenUsage
  tools: ChatToolActivity[]
}
