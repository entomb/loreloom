/** Sync state between a blueprint outline node and its Markdown heading section. */
export type NodeStatus = "empty" | "draft" | "synced" | "stale" | "unlinked"

/** Anchor linking a blueprint node to a heading block inside an article Markdown file. */
export interface SectionAnchor {
  headingText: string
  headingLevel: number
  headingPath: string[]
  contentHash: string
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
