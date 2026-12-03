import crypto from "node:crypto"
import type { ArticleSidecarResponse, ContextPathResolution } from "../shared/api-contracts.js"
import type { ArticleSidecar, BlueprintNode } from "../shared/domain-types.js"
import type { SseHub } from "./sse-hub.js"
import type { WorkspaceEntryDeleteEvent, WorkspaceEntryMoveEvent, WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

const ARTICLES_DIR_REL = ".loreloom/articles"

export interface ArticleStoreOptions {
  workspaceService: WorkspaceService
  sseHub?: SseHub
}

export interface ArticleSidecarPatch {
  thesis?: string
  contextPaths?: string[]
  opencodeSessionId?: string | null
  nodes?: BlueprintNode[]
}

export interface ResolveContextOptions {
  /** Optional workspace-relative POSIX path to exclude (typically the active article itself). */
  excludePath?: string
}

export interface ResolveContextResult {
  /** Deduplicated, sorted workspace-relative POSIX paths of all resolved Markdown files. */
  files: string[]
  /** Total count of unique resolved Markdown files. */
  totalCount: number
  /** Per-attached-entry breakdown preserving attachment order. */
  resolutions: ContextPathResolution[]
}

function generateArticleId(): string {
  return `art_${crypto.randomBytes(6).toString("hex")}`
}

function sidecarRelPath(articleId: string): string {
  return `${ARTICLES_DIR_REL}/${articleId}.json`
}

function remapPath(candidatePath: string, event: WorkspaceEntryMoveEvent): string {
  if (candidatePath === event.from) {
    return event.to
  }
  if (event.isDirectory && candidatePath.startsWith(`${event.from}/`)) {
    return `${event.to}/${candidatePath.slice(event.from.length + 1)}`
  }
  return candidatePath
}

function matchesDeletedPath(candidatePath: string, deletedPath: string, isDirectory: boolean): boolean {
  return candidatePath === deletedPath || (isDirectory && candidatePath.startsWith(`${deletedPath}/`))
}

function isValidSidecarShape(value: unknown): value is ArticleSidecar {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const candidate = value as Partial<ArticleSidecar>
  return (
    candidate.version === 1 &&
    typeof candidate.articleId === "string" &&
    typeof candidate.filePath === "string" &&
    typeof candidate.thesis === "string" &&
    Array.isArray(candidate.contextPaths) &&
    (candidate.opencodeSessionId === null || typeof candidate.opencodeSessionId === "string") &&
    Array.isArray(candidate.nodes) &&
    typeof candidate.updatedAt === "string"
  )
}

function createVirtualSidecar(filePath: string): ArticleSidecar {
  return {
    version: 1,
    articleId: "",
    filePath,
    thesis: "",
    contextPaths: [],
    opencodeSessionId: null,
    nodes: [],
    updatedAt: "",
  }
}

/**
 * Manages lazy per-article sidecar metadata (`.loreloom/articles/<article-id>.json`),
 * workspace article path indexing, safe context file resolution, and move/delete remapping.
 */
export class ArticleStore {
  private readonly workspaceService: WorkspaceService
  private readonly sseHub: SseHub | null
  private readonly unsubscribeMoved: () => void
  private readonly unsubscribeDeleted: () => void
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: ArticleStoreOptions) {
    this.workspaceService = options.workspaceService
    this.sseHub = options.sseHub ?? null
    this.unsubscribeMoved = this.workspaceService.onEntryMoved(event => this.handleEntryMoved(event))
    this.unsubscribeDeleted = this.workspaceService.onEntryDeleted(event => this.handleEntryDeleted(event))
  }

  /** Detaches workspace filesystem event hooks on shutdown. */
  dispose(): void {
    this.unsubscribeMoved()
    this.unsubscribeDeleted()
  }

  /**
   * Loads the persisted sidecar for a Markdown article, or returns a virtual unsaved default
   * without creating `.loreloom/articles/` or modifying `.loreloom/workspace.json`.
   */
  async getSidecar(filePath: string): Promise<ArticleSidecarResponse> {
    const posixPath = await this.requireExistingArticlePath(filePath)
    const loaded = await this.loadPersistedSidecar(posixPath)

    const sidecar = loaded ?? createVirtualSidecar(posixPath)
    const persisted = loaded !== null
    const resolved = await this.resolveContextFiles(sidecar.contextPaths, { excludePath: posixPath })

    return {
      sidecar,
      persisted,
      resolvedContextFiles: resolved.files,
      contextResolutions: resolved.resolutions,
    }
  }

  /** Lazily persists attached context paths (and optional thesis) for an article. */
  async updateContext(filePath: string, contextPaths: string[], thesis?: string): Promise<ArticleSidecarResponse> {
    if (!Array.isArray(contextPaths) || !contextPaths.every(item => typeof item === "string")) {
      throw new WorkspaceError("contextPaths must be an array of workspace-relative paths.", 400)
    }
    if (thesis !== undefined && typeof thesis !== "string") {
      throw new WorkspaceError("thesis must be a string.", 400)
    }

    return this.updateSidecar(filePath, {
      contextPaths,
      ...(thesis !== undefined ? { thesis } : {}),
    })
  }

  /** Lazily creates or updates a per-article sidecar atomically and indexes it in `.loreloom/workspace.json`. */
  async updateSidecar(filePath: string, patch: ArticleSidecarPatch): Promise<ArticleSidecarResponse> {
    return this.enqueueWrite(async () => {
      const posixPath = await this.requireExistingArticlePath(filePath)

      let normalizedContextPaths: string[] | undefined = undefined
      if (patch.contextPaths !== undefined) {
        normalizedContextPaths = await this.validateContextPaths(patch.contextPaths, posixPath)
      }

      const config = await this.workspaceService.readWorkspaceConfig()
      const existing = await this.loadPersistedSidecarFromConfig(posixPath, config.articles)
      const now = new Date().toISOString()

      const articleId = existing?.articleId || config.articles[posixPath] || generateArticleId()
      const nextSidecar: ArticleSidecar = {
        version: 1,
        articleId,
        filePath: posixPath,
        thesis: patch.thesis !== undefined ? patch.thesis : (existing?.thesis ?? ""),
        contextPaths: normalizedContextPaths !== undefined ? normalizedContextPaths : (existing?.contextPaths ?? []),
        opencodeSessionId:
          patch.opencodeSessionId !== undefined ? patch.opencodeSessionId : (existing?.opencodeSessionId ?? null),
        nodes: patch.nodes !== undefined ? patch.nodes : (existing?.nodes ?? []),
        updatedAt: now,
      }

      // Persist the sidecar before indexing it so workspace.json never references a missing file.
      await this.workspaceService.atomicWrite(sidecarRelPath(articleId), `${JSON.stringify(nextSidecar, null, 2)}\n`, {
        allowInternal: true,
      })

      if (config.articles[posixPath] !== articleId) {
        config.articles[posixPath] = articleId
        config.updatedAt = now
        await this.workspaceService.writeWorkspaceConfig(config)
      }

      this.sseHub?.broadcast("article:updated", {
        articleId: nextSidecar.articleId,
        filePath: nextSidecar.filePath,
        updatedAt: nextSidecar.updatedAt,
      })

      const resolved = await this.resolveContextFiles(nextSidecar.contextPaths, { excludePath: posixPath })
      return {
        sidecar: nextSidecar,
        persisted: true,
        resolvedContextFiles: resolved.files,
        contextResolutions: resolved.resolutions,
      }
    })
  }

  /**
   * Resolves attached workspace-relative folders (recursively finding `.md` files) and individual
   * `.md` files safely within the workspace root, returning deduplicated POSIX paths and per-entry counts.
   */
  async resolveContextFiles(
    contextPaths: string[],
    options: ResolveContextOptions = {}
  ): Promise<ResolveContextResult> {
    const excludePath = options.excludePath
    const uniqueFiles = new Set<string>()
    const resolutions: ContextPathResolution[] = []

    for (const rawPath of contextPaths) {
      const entry = await this.workspaceService.statEntry(rawPath)

      if (entry.kind === "missing") {
        resolutions.push({
          path: entry.posixPath,
          kind: "missing",
          resolvedFiles: [],
          fileCount: 0,
        })
        continue
      }

      if (entry.kind === "file") {
        const matched = excludePath && entry.posixPath === excludePath ? [] : [entry.posixPath]
        for (const file of matched) {
          uniqueFiles.add(file)
        }
        resolutions.push({
          path: entry.posixPath,
          kind: "file",
          resolvedFiles: matched,
          fileCount: matched.length,
        })
        continue
      }

      const listedFiles = await this.workspaceService.listMarkdownFilesUnder(entry.posixPath)
      const folderFiles = listedFiles.filter(file => !excludePath || file !== excludePath)
      for (const file of folderFiles) {
        uniqueFiles.add(file)
      }
      resolutions.push({
        path: entry.posixPath,
        kind: "folder",
        resolvedFiles: folderFiles,
        fileCount: folderFiles.length,
      })
    }

    const sortedFiles = [...uniqueFiles].toSorted((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
    )
    return {
      files: sortedFiles,
      totalCount: sortedFiles.length,
      resolutions,
    }
  }

  /**
   * Synchronizes workspace article index entries, sidecar `filePath` values, and any sidecar
   * `contextPaths` referencing a renamed or moved file or folder.
   */
  async handleEntryMoved(event: WorkspaceEntryMoveEvent): Promise<void> {
    await this.enqueueWrite(async () => {
      const now = new Date().toISOString()
      const config = await this.workspaceService.readWorkspaceConfig()

      let indexChanged = false
      const updatedArticles: Record<string, string> = {}
      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        const remapped = remapPath(articlePath, event)
        if (remapped !== articlePath) {
          indexChanged = true
        }
        updatedArticles[remapped] = articleId
      }

      if (indexChanged) {
        await this.workspaceService.writeWorkspaceConfig({
          ...config,
          updatedAt: now,
          articles: updatedArticles,
        })
      }

      const sidecarFiles = await this.workspaceService.listInternalDir(ARTICLES_DIR_REL)
      for (const fileName of sidecarFiles) {
        if (!fileName.endsWith(".json")) {
          continue
        }
        const relPath = `${ARTICLES_DIR_REL}/${fileName}`
        const raw = await this.workspaceService.readInternalFile(relPath)
        if (!raw) {
          continue
        }

        let parsed: unknown = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!isValidSidecarShape(parsed)) {
          continue
        }

        const nextFilePath = remapPath(parsed.filePath, event)
        const nextContextSet = new Set<string>()
        let contextChanged = false

        for (const ctxPath of parsed.contextPaths) {
          const remappedCtx = remapPath(ctxPath, event)
          if (remappedCtx !== ctxPath) {
            contextChanged = true
          }
          if (remappedCtx !== nextFilePath) {
            nextContextSet.add(remappedCtx)
          } else {
            contextChanged = true
          }
        }

        const nextContextPaths = [...nextContextSet]
        if (nextContextPaths.length !== parsed.contextPaths.length) {
          contextChanged = true
        }

        if (nextFilePath === parsed.filePath && !contextChanged) {
          continue
        }

        const nextSidecar: ArticleSidecar = {
          ...parsed,
          filePath: nextFilePath,
          contextPaths: nextContextPaths,
          updatedAt: now,
        }

        await this.workspaceService.atomicWrite(relPath, `${JSON.stringify(nextSidecar, null, 2)}\n`, {
          allowInternal: true,
        })

        this.sseHub?.broadcast("article:updated", {
          articleId: nextSidecar.articleId,
          filePath: nextSidecar.filePath,
          updatedAt: nextSidecar.updatedAt,
        })
      }
    })
  }

  /**
   * Cleans up article index entries, orphaned sidecars, and dangling `contextPaths` references
   * when a file or folder is deleted into `.loreloom/.trash/`.
   */
  async handleEntryDeleted(event: WorkspaceEntryDeleteEvent): Promise<void> {
    await this.enqueueWrite(async () => {
      const now = new Date().toISOString()
      const config = await this.workspaceService.readWorkspaceConfig()

      const removedArticleIds = new Set<string>()
      const remainingArticles: Record<string, string> = {}
      let indexChanged = false

      for (const [articlePath, articleId] of Object.entries(config.articles)) {
        if (matchesDeletedPath(articlePath, event.path, event.isDirectory)) {
          removedArticleIds.add(articleId)
          indexChanged = true
        } else {
          remainingArticles[articlePath] = articleId
        }
      }

      if (indexChanged) {
        await this.workspaceService.writeWorkspaceConfig({
          ...config,
          updatedAt: now,
          articles: remainingArticles,
        })
      }

      const stillReferencedIds = new Set(Object.values(remainingArticles))
      for (const removedId of removedArticleIds) {
        if (!stillReferencedIds.has(removedId)) {
          await this.workspaceService.deleteInternalFile(sidecarRelPath(removedId))
        }
      }

      const sidecarFiles = await this.workspaceService.listInternalDir(ARTICLES_DIR_REL)
      for (const fileName of sidecarFiles) {
        if (!fileName.endsWith(".json")) {
          continue
        }
        const relPath = `${ARTICLES_DIR_REL}/${fileName}`
        const raw = await this.workspaceService.readInternalFile(relPath)
        if (!raw) {
          continue
        }

        let parsed: unknown = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!isValidSidecarShape(parsed)) {
          continue
        }

        const filteredContextPaths = parsed.contextPaths.filter(
          ctxPath => !matchesDeletedPath(ctxPath, event.path, event.isDirectory)
        )
        if (filteredContextPaths.length === parsed.contextPaths.length) {
          continue
        }

        const nextSidecar: ArticleSidecar = {
          ...parsed,
          contextPaths: filteredContextPaths,
          updatedAt: now,
        }
        await this.workspaceService.atomicWrite(relPath, `${JSON.stringify(nextSidecar, null, 2)}\n`, {
          allowInternal: true,
        })

        this.sseHub?.broadcast("article:updated", {
          articleId: nextSidecar.articleId,
          filePath: nextSidecar.filePath,
          updatedAt: nextSidecar.updatedAt,
        })
      }
    })
  }

  private async requireExistingArticlePath(filePath: string): Promise<string> {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new WorkspaceError("Article path is required.", 400)
    }

    const entry = await this.workspaceService.statEntry(filePath)
    if (entry.kind === "missing") {
      throw new WorkspaceError(`Article file not found: ${filePath}`, 404)
    }
    if (entry.kind !== "file") {
      throw new WorkspaceError(`Article path must point to a Markdown (.md) file: ${filePath}`, 400)
    }
    return entry.posixPath
  }

  private async validateContextPaths(rawPaths: string[], activeArticlePath: string): Promise<string[]> {
    const seen = new Set<string>()
    const normalized: string[] = []

    for (const rawPath of rawPaths) {
      const trimmed = rawPath.trim()
      if (!trimmed) {
        continue
      }

      const entry = await this.workspaceService.statEntry(trimmed)
      if (entry.kind === "missing") {
        throw new WorkspaceError(`Context path not found: ${rawPath}`, 404)
      }
      if (entry.posixPath === activeArticlePath || seen.has(entry.posixPath)) {
        continue
      }

      seen.add(entry.posixPath)
      normalized.push(entry.posixPath)
    }

    return normalized
  }

  private async loadPersistedSidecar(posixPath: string): Promise<ArticleSidecar | null> {
    const config = await this.workspaceService.readWorkspaceConfig()
    return this.loadPersistedSidecarFromConfig(posixPath, config.articles)
  }

  private async loadPersistedSidecarFromConfig(
    posixPath: string,
    articleIndex: Record<string, string>
  ): Promise<ArticleSidecar | null> {
    const articleId = articleIndex[posixPath]
    if (!articleId) {
      return null
    }

    const raw = await this.workspaceService.readInternalFile(sidecarRelPath(articleId))
    if (raw === null) {
      return null
    }

    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new WorkspaceError(`Article sidecar metadata is corrupted: ${articleId}`, 500)
    }

    if (!isValidSidecarShape(parsed)) {
      throw new WorkspaceError(`Article sidecar metadata has an invalid format: ${articleId}`, 500)
    }

    return {
      ...parsed,
      filePath: posixPath,
    }
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }
}
