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
