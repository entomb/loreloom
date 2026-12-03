/** Sync state between a blueprint outline node and its Markdown heading section. */
export type NodeStatus = "empty" | "draft" | "synced" | "stale" | "unlinked"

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
  status: NodeStatus
  anchor: SectionAnchor | null
}

/** Sidecar metadata persisted under .loreloom/articles/<article-id>.json. */
export interface ArticleSidecar {
  version: 1
  articleId: string
  filePath: string
  thesis: string
  contextPaths: string[]
  opencodeSessionId: string | null
  nodes: BlueprintNode[]
  updatedAt: string
}

/** Pending or resolved AI edit proposal awaiting writer accept/reject review. */
export interface EditProposal {
  id: string
  articleId: string
  kind: "section" | "selection" | "full-reorder"
  nodeId: string | null
  originalText: string
  proposedText: string
  rationale: string
  status: "pending" | "accepted" | "rejected"
  createdAt: string
}

/** Kind of visible node inside the local workspace Explorer tree. */
export type WorkspaceEntryKind = "folder" | "file"

/** Folder or Markdown file node in the workspace Explorer hierarchy. */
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
