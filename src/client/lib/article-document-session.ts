import type { WorkspaceFileResponse } from "@shared/api-contracts"
import type { WriteFileApiOptions } from "@/lib/api"
import { FileConflictApiError } from "@/lib/api"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown/codec"
import { checkMarkdownRichCompatibility } from "@/lib/markdown/codec"

/** Composite identity uniquely addressing an open Markdown document across workspaces. */
export interface DocumentKey {
  workspacePath: string
  filePath: string
}

/** Active presentation mode for DraftEditor (`preview` is read-only). */
export type EditorMode = "rich" | "source" | "preview"

/** Options controlling a serialized `ArticleDocumentSession.flush()` operation. */
export interface FlushOptions {
  saveSource: "manual" | "autosave"
  force?: boolean
}

/** Explicit outcome returned by `ArticleDocumentSession.flush()`. */
export type FlushResult =
  | { status: "clean"; file: WorkspaceFileResponse | null }
  | { status: "saved"; file: WorkspaceFileResponse }
  | { status: "conflict"; conflictFile: WorkspaceFileResponse }
  | { status: "error"; error: Error }

/** Result of attempting to switch `ArticleDocumentSession` between Rich and Source modes. */
export interface EditorModeSwitchResult {
  switched: boolean
  reasons: UnsupportedMarkdownConstruct[]
}

/** Immutable snapshot exposed to React via `useSyncExternalStore` and headless tests. */
export interface ArticleDocumentSnapshot {
  key: DocumentKey | null
  file: WorkspaceFileResponse | null
  baseContent: string
  baseHash: string
  draftContent: string
  conflictFile: WorkspaceFileResponse | null
  isDirty: boolean
  isSaving: boolean
  saveError: string | null
  editorMode: EditorMode
  lossyReasons: UnsupportedMarkdownConstruct[]
  /** Monotonic counter incremented when disk/authoritative content replaces `draftContent`. */
  externalSyncVersion: number
}

export interface ArticleDocumentSessionOptions {
  writeFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  onSaved?: (key: DocumentKey, file: WorkspaceFileResponse) => void
  onDiskAccepted?: (key: DocumentKey, file: WorkspaceFileResponse) => void
  /** Window in milliseconds during which an echoed `workspace:changed` frame for a self-write is suppressed. */
  selfWriteSuppressionMs?: number
  /** Window in milliseconds during which recently self-saved hashes are recognized as our own writes. */
  selfSaveHashTtlMs?: number
  now?: () => number
}

interface SelfSaveHashEntry {
  hash: string
  expiresAt: number
}

interface SelfWriteEchoEntry {
  count: number
  expiresAt: number
}

interface ActiveFlushState {
  epoch: number
  promise: Promise<FlushResult>
}

interface QueuedFollowUp {
  saveSource: "manual" | "autosave"
  force: boolean
}

const DEFAULT_SELF_WRITE_SUPPRESSION_MS = 1500
const DEFAULT_SELF_SAVE_HASH_TTL_MS = 15_000
const MAX_SELF_SAVE_HASHES_PER_DOC = 20

/** Compares two composite document keys for exact `{ workspacePath, filePath }` equality. */
export function isSameDocumentKey(a: DocumentKey | null, b: DocumentKey | null): boolean {
  if (a === b) {
    return true
  }
  if (!a || !b) {
    return false
  }
  return a.workspacePath === b.workspacePath && a.filePath === b.filePath
}

function serializeKey(workspacePath: string, filePath: string): string {
  return `${workspacePath}\0${filePath}`
}

function remapPosixPath(entryPath: string, fromPath: string, toPath: string): string {
  if (entryPath === fromPath) {
    return toPath
  }
  if (entryPath.startsWith(`${fromPath}/`)) {
    return `${toPath}/${entryPath.slice(fromPath.length + 1)}`
  }
  return entryPath
}

function buildInitialSnapshot(): ArticleDocumentSnapshot {
  return {
    key: null,
    file: null,
    baseContent: "",
    baseHash: "",
    draftContent: "",
    conflictFile: null,
    isDirty: false,
    isSaving: false,
    saveError: null,
    editorMode: "rich",
    lossyReasons: [],
    externalSyncVersion: 0,
  }
}

/**
 * Headless single owner for the active Markdown document's content, optimistic hash,
 * conflict state, lossless Rich/Source mode guard, and serialized save/trailing-flush queue.
 *
 * Keeps zero React or DOM dependencies so every save, conflict, workspace-switch, and
 * rename invariant is deterministically unit-testable.
 */
export class ArticleDocumentSession {
  private readonly writeFileImpl: ArticleDocumentSessionOptions["writeFile"]
  private onSavedCallback: ArticleDocumentSessionOptions["onSaved"]
  private onDiskAcceptedCallback: ArticleDocumentSessionOptions["onDiskAccepted"]
  private readonly selfWriteSuppressionMs: number
  private readonly selfSaveHashTtlMs: number
  private readonly now: () => number

  private readonly listeners = new Set<() => void>()
  private readonly recentSelfSaveHashes = new Map<string, SelfSaveHashEntry[]>()
  private readonly pendingSelfWriteEchoes = new Map<string, SelfWriteEchoEntry>()

  private snapshot: ArticleDocumentSnapshot = buildInitialSnapshot()
  private sessionEpoch = 0
  private activeFlush: ActiveFlushState | null = null
  private pendingFollowUp: QueuedFollowUp | null = null

  constructor(options: ArticleDocumentSessionOptions) {
    this.writeFileImpl = options.writeFile
    this.onSavedCallback = options.onSaved
    this.onDiskAcceptedCallback = options.onDiskAccepted
    this.selfWriteSuppressionMs = options.selfWriteSuppressionMs ?? DEFAULT_SELF_WRITE_SUPPRESSION_MS
    this.selfSaveHashTtlMs = options.selfSaveHashTtlMs ?? DEFAULT_SELF_SAVE_HASH_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Subscribes to snapshot updates (compatible with React `useSyncExternalStore`). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Returns the current immutable document snapshot. */
  getSnapshot = (): ArticleDocumentSnapshot => this.snapshot

  /** Updates lifecycle callbacks (e.g. from a React effect) without recreating the session instance. */
  setCallbacks(callbacks: {
    onSaved?: (key: DocumentKey, file: WorkspaceFileResponse) => void
    onDiskAccepted?: (key: DocumentKey, file: WorkspaceFileResponse) => void
  }): void {
    this.onSavedCallback = callbacks.onSaved
    this.onDiskAcceptedCallback = callbacks.onDiskAccepted
  }

  /** Opens a document for `{ workspacePath, filePath }`, resetting dirty, conflict, and mode state cleanly. */
  open(key: DocumentKey, file: WorkspaceFileResponse): void {
    const compatibility = checkMarkdownRichCompatibility(file.content)
    this.sessionEpoch += 1
    this.pendingFollowUp = null
    this.commit({
      key: { workspacePath: key.workspacePath, filePath: key.filePath },
      file,
      baseContent: file.content,
      baseHash: file.hash,
      draftContent: file.content,
      conflictFile: null,
      isDirty: false,
      isSaving: false,
      saveError: null,
      editorMode: compatibility.lossless ? "rich" : "source",
      lossyReasons: compatibility.lossless ? [] : compatibility.reasons,
      externalSyncVersion: this.snapshot.externalSyncVersion + 1,
    })
  }

  /** Clears the active document (e.g. before workspace switch or when closing the last tab). */
  close(): void {
    this.sessionEpoch += 1
    this.pendingFollowUp = null
    if (this.snapshot.key === null && this.snapshot.file === null && !this.snapshot.isSaving) {
      return
    }
    this.commit({
      ...buildInitialSnapshot(),
      externalSyncVersion: this.snapshot.externalSyncVersion + 1,
    })
  }

  /** Applies an in-editor keystroke or formatting edit without mutating `baseHash` or `editorMode`. */
  applyLocalEdit(content: string): void {
    if (!this.snapshot.key) {
      return
    }
    if (content === this.snapshot.draftContent && this.snapshot.saveError === null) {
      return
    }
    this.commit({
      ...this.snapshot,
      draftContent: content,
      isDirty: content !== this.snapshot.baseContent,
      saveError: null,
    })
  }

  /**
   * Reconciles a background disk reload for the active file.
   * When local edits diverge from disk, sets `conflictFile` WITHOUT mutating `baseHash` so no
   * subsequent flush can silently overwrite the external disk edit (H2).
   */
  applyExternalReload(file: WorkspaceFileResponse, workspacePath?: string): boolean {
    const currentKey = this.snapshot.key
    if (!currentKey || file.path !== currentKey.filePath) {
      return false
    }
    if (workspacePath !== undefined && workspacePath !== currentKey.workspacePath) {
      return false
    }
    if (file.hash === this.snapshot.baseHash) {
      return false
    }
    if (this.isRecentlySelfSavedHash(currentKey, file.hash)) {
      return false
    }

    const currentlyDirty = this.snapshot.isDirty && file.content !== this.snapshot.draftContent
    if (currentlyDirty) {
      this.commit({
        ...this.snapshot,
        conflictFile: file,
      })
      return true
    }

    const compatibility = checkMarkdownRichCompatibility(file.content)
    const nextMode: EditorMode =
      this.snapshot.editorMode === "preview" ? "preview" : compatibility.lossless ? this.snapshot.editorMode : "source"
    const nextReasons: UnsupportedMarkdownConstruct[] = compatibility.lossless ? [] : compatibility.reasons
    const contentChanged = file.content !== this.snapshot.draftContent

    this.commit({
      ...this.snapshot,
      file,
      baseContent: file.content,
      baseHash: file.hash,
      draftContent: file.content,
      conflictFile: null,
      isDirty: false,
      saveError: null,
      editorMode: nextMode,
      lossyReasons: nextReasons,
      externalSyncVersion: contentChanged ? this.snapshot.externalSyncVersion + 1 : this.snapshot.externalSyncVersion,
    })
    return true
  }

  /**
   * Replaces the active buffer and `baseHash` after an explicit server mutation (history restore,
   * accepted proposal, or draft reorder) ONLY if `key` matches the currently active document.
   */
  applyAuthoritativeReplace(key: DocumentKey, file: WorkspaceFileResponse): boolean {
    if (!isSameDocumentKey(this.snapshot.key, key)) {
      return false
    }
    this.recordSelfSave(key, file.hash)
    this.sessionEpoch += 1
    this.pendingFollowUp = null

    const compatibility = checkMarkdownRichCompatibility(file.content)
    const nextMode: EditorMode =
      this.snapshot.editorMode === "preview" ? "preview" : compatibility.lossless ? this.snapshot.editorMode : "source"
    const nextReasons: UnsupportedMarkdownConstruct[] = compatibility.lossless ? [] : compatibility.reasons

    this.commit({
      ...this.snapshot,
      file,
      baseContent: file.content,
      baseHash: file.hash,
      draftContent: file.content,
      conflictFile: null,
      isDirty: false,
      isSaving: false,
      saveError: null,
      editorMode: nextMode,
      lossyReasons: nextReasons,
      externalSyncVersion: this.snapshot.externalSyncVersion + 1,
    })
    return true
  }

  /**
   * Resolves an active external-edit conflict either by adopting the disk revision (`reload-disk`)
   * or by explicitly forcing the writer's local buffer onto disk (`overwrite-disk`).
   */
  async resolveConflict(action: "reload-disk"): Promise<WorkspaceFileResponse | null>
  async resolveConflict(action: "overwrite-disk"): Promise<FlushResult>
  async resolveConflict(action: "reload-disk" | "overwrite-disk"): Promise<FlushResult | WorkspaceFileResponse | null> {
    if (action === "overwrite-disk") {
      return this.flush({ saveSource: "manual", force: true })
    }

    const latest = this.snapshot.conflictFile
    const currentKey = this.snapshot.key
    if (!latest || !currentKey) {
      return null
    }

    this.sessionEpoch += 1
    this.pendingFollowUp = null
    const compatibility = checkMarkdownRichCompatibility(latest.content)
    const nextMode: EditorMode =
      this.snapshot.editorMode === "preview" ? "preview" : compatibility.lossless ? this.snapshot.editorMode : "source"
    const nextReasons: UnsupportedMarkdownConstruct[] = compatibility.lossless ? [] : compatibility.reasons

    this.commit({
      ...this.snapshot,
      file: latest,
      baseContent: latest.content,
      baseHash: latest.hash,
      draftContent: latest.content,
      conflictFile: null,
      isDirty: false,
      isSaving: false,
      saveError: null,
      editorMode: nextMode,
      lossyReasons: nextReasons,
      externalSyncVersion: this.snapshot.externalSyncVersion + 1,
    })
    this.onDiskAcceptedCallback?.(currentKey, latest)
    return latest
  }

  /** Reverts unsaved local edits back to the last loaded/saved `baseContent` without writing to disk. */
  discardLocalChanges(): void {
    if (!this.snapshot.key) {
      return
    }
    this.sessionEpoch += 1
    this.pendingFollowUp = null
    this.commit({
      ...this.snapshot,
      draftContent: this.snapshot.baseContent,
      conflictFile: null,
      isDirty: false,
      isSaving: false,
      saveError: null,
      externalSyncVersion: this.snapshot.externalSyncVersion + 1,
    })
  }

  /**
   * Remaps the active document's relative path in place after a flushed file or parent-folder rename/move
   * so editor state, undo history, and dirty tracking never interpret the move as a file switch.
   */
  remapPath(fromPath: string, toPath: string): boolean {
    const currentKey = this.snapshot.key
    if (!currentKey) {
      return false
    }
    const nextFilePath = remapPosixPath(currentKey.filePath, fromPath, toPath)
    if (nextFilePath === currentKey.filePath) {
      return false
    }

    const oldMapKey = serializeKey(currentKey.workspacePath, currentKey.filePath)
    const newMapKey = serializeKey(currentKey.workspacePath, nextFilePath)
    const hashes = this.recentSelfSaveHashes.get(oldMapKey)
    if (hashes) {
      this.recentSelfSaveHashes.delete(oldMapKey)
      this.recentSelfSaveHashes.set(newMapKey, hashes)
    }
    const echo = this.pendingSelfWriteEchoes.get(oldMapKey)
    if (echo) {
      this.pendingSelfWriteEchoes.delete(oldMapKey)
      this.pendingSelfWriteEchoes.set(newMapKey, echo)
    }

    const nextKey: DocumentKey = {
      workspacePath: currentKey.workspacePath,
      filePath: nextFilePath,
    }
    const nextFile: WorkspaceFileResponse | null = this.snapshot.file
      ? { ...this.snapshot.file, path: nextFilePath }
      : null

    this.commit({
      ...this.snapshot,
      key: nextKey,
      file: nextFile,
    })
    return true
  }

  /**
   * Transitions between Rich and Source modes while preserving Task 14's lossless compatibility guard.
   * Switching to Rich on lossy Markdown returns `{ switched: false, reasons }` unless `forceRich: true`.
   */
  setEditorMode(nextMode: EditorMode, options: { forceRich?: boolean } = {}): EditorModeSwitchResult {
    if (nextMode === this.snapshot.editorMode) {
      return { switched: true, reasons: [] }
    }

    if (nextMode === "rich") {
      if (!options.forceRich) {
        const compatibility = checkMarkdownRichCompatibility(this.snapshot.draftContent)
        if (!compatibility.lossless) {
          return { switched: false, reasons: compatibility.reasons }
        }
      }
      this.commit({
        ...this.snapshot,
        editorMode: "rich",
        lossyReasons: [],
      })
      return { switched: true, reasons: [] }
    }

    this.commit({
      ...this.snapshot,
      editorMode: nextMode,
    })
    return { switched: true, reasons: [] }
  }

  /** Clears a transient save error banner without altering dirty state. */
  clearSaveError(): void {
    if (this.snapshot.saveError === null) {
      return
    }
    this.commit({
      ...this.snapshot,
      saveError: null,
    })
  }

  /**
   * Serialized save and trailing-flush queue.
   *
   * - Always sends `expectedHash: baseHash` (unless `force: true`) and `workspacePath: key.workspacePath`.
   * - Refuses to flush when `conflictFile !== null` unless `force: true`, issuing zero `writeFile` calls.
   * - If a save is already in flight, awaits it and immediately runs a coalesced follow-up save for
   *   any trailing keystrokes typed during the in-flight request.
   */
  async flush(options: FlushOptions = { saveSource: "manual" }): Promise<FlushResult> {
    const startEpoch = this.sessionEpoch
    const force = Boolean(options.force)

    if (!this.snapshot.key) {
      return { status: "clean", file: null }
    }

    // If a flush loop is already in flight for this document epoch, await it and upgrade follow-up intent.
    if (this.activeFlush && this.activeFlush.epoch === startEpoch) {
      if (force || options.saveSource === "manual") {
        this.pendingFollowUp = {
          saveSource:
            this.pendingFollowUp?.saveSource === "manual" || options.saveSource === "manual" ? "manual" : "autosave",
          force: Boolean(this.pendingFollowUp?.force || force),
        }
      }

      const activeResult = await this.activeFlush.promise

      if (this.sessionEpoch !== startEpoch || !this.snapshot.key) {
        return activeResult
      }
      if (this.snapshot.conflictFile !== null && !force) {
        return { status: "conflict", conflictFile: this.snapshot.conflictFile }
      }
      if (this.snapshot.isDirty || (force && activeResult.status !== "saved")) {
        return this.flush(options)
      }
      return activeResult
    }

    if (this.snapshot.conflictFile !== null && !force) {
      return { status: "conflict", conflictFile: this.snapshot.conflictFile }
    }

    if (!this.snapshot.isDirty && !force) {
      return { status: "clean", file: this.snapshot.file }
    }

    const flushPromise = this.runSerializedFlushLoop(startEpoch, options.saveSource, force)
    this.activeFlush = { epoch: startEpoch, promise: flushPromise }

    try {
      return await flushPromise
    } finally {
      if (this.activeFlush?.promise === flushPromise) {
        this.activeFlush = null
      }
    }
  }

  /**
   * Consumes one expected `workspace:changed` SSE echo for a recent self-write so autosave
   * does not trigger a redundant `readFile` + `getArticle` waterfall (NEW-5).
   */
  consumeSelfWriteEcho(workspacePath: string, filePath: string): boolean {
    const mapKey = serializeKey(workspacePath, filePath)
    const entry = this.pendingSelfWriteEchoes.get(mapKey)
    if (!entry) {
      return false
    }
    const now = this.now()
    if (entry.expiresAt <= now || entry.count <= 0) {
      this.pendingSelfWriteEchoes.delete(mapKey)
      return false
    }
    entry.count -= 1
    if (entry.count <= 0) {
      this.pendingSelfWriteEchoes.delete(mapKey)
    }
    return true
  }

  /** Returns true when `hash` matches a recent self-save or authoritative write for `key`. */
  isRecentlySelfSavedHash(key: DocumentKey, hash: string): boolean {
    const mapKey = serializeKey(key.workspacePath, key.filePath)
    const entries = this.recentSelfSaveHashes.get(mapKey)
    if (!entries || entries.length === 0) {
      return false
    }
    const now = this.now()
    const active = entries.filter(entry => entry.expiresAt > now)
    if (active.length !== entries.length) {
      if (active.length === 0) {
        this.recentSelfSaveHashes.delete(mapKey)
      } else {
        this.recentSelfSaveHashes.set(mapKey, active)
      }
    }
    return active.some(entry => entry.hash === hash)
  }

  private async runSerializedFlushLoop(
    runEpoch: number,
    initialSaveSource: "manual" | "autosave",
    initialForce: boolean
  ): Promise<FlushResult> {
    let currentSaveSource: "manual" | "autosave" = initialSaveSource
    let currentForce = initialForce
    let lastSaved: WorkspaceFileResponse | null = null

    this.commit({
      ...this.snapshot,
      isSaving: true,
      saveError: null,
    })

    while (true) {
      const targetKey = this.snapshot.key
      if (!targetKey || this.sessionEpoch !== runEpoch) {
        return lastSaved ? { status: "saved", file: lastSaved } : { status: "clean", file: this.snapshot.file }
      }

      if (this.snapshot.conflictFile !== null && !currentForce) {
        this.commit({ ...this.snapshot, isSaving: false })
        return { status: "conflict", conflictFile: this.snapshot.conflictFile }
      }

      const contentToSave = this.snapshot.draftContent
      const expectedHash = currentForce ? undefined : this.snapshot.baseHash

      try {
        const saved = await this.writeFileImpl(targetKey.filePath, contentToSave, {
          ...(expectedHash !== undefined ? { expectedHash } : {}),
          saveSource: currentSaveSource,
          workspacePath: targetKey.workspacePath,
        })

        this.recordSelfSave(targetKey, saved.hash)
        lastSaved = saved

        if (this.sessionEpoch !== runEpoch || !isSameDocumentKey(this.snapshot.key, targetKey)) {
          return { status: "saved", file: saved }
        }

        const latestDraft = this.snapshot.draftContent
        const stillDirty = latestDraft !== saved.content
        // Own saves never flip mode; clear the quiet Source hint once unsupported constructs are gone.
        const nextLossyReasons =
          this.snapshot.editorMode === "source" &&
          this.snapshot.lossyReasons.length > 0 &&
          checkMarkdownRichCompatibility(saved.content).lossless
            ? []
            : this.snapshot.lossyReasons

        this.commit({
          ...this.snapshot,
          file: saved,
          baseContent: saved.content,
          baseHash: saved.hash,
          conflictFile: null,
          isDirty: stillDirty,
          isSaving: stillDirty,
          saveError: null,
          lossyReasons: nextLossyReasons,
        })

        this.onSavedCallback?.(targetKey, saved)

        // Coalesce any trailing edits typed during the in-flight request into one follow-up save.
        if (this.sessionEpoch === runEpoch && this.snapshot.conflictFile === null && this.snapshot.isDirty) {
          const followUp = this.pendingFollowUp
          this.pendingFollowUp = null
          currentSaveSource = followUp?.saveSource ?? currentSaveSource
          currentForce = Boolean(followUp?.force)
          continue
        }

        if (this.snapshot.isSaving) {
          this.commit({ ...this.snapshot, isSaving: false })
        }
        return { status: "saved", file: saved }
      } catch (rawError) {
        if (this.sessionEpoch !== runEpoch || !isSameDocumentKey(this.snapshot.key, targetKey)) {
          const err = rawError instanceof Error ? rawError : new Error("Failed to save Markdown file")
          return { status: "error", error: err }
        }

        if (rawError instanceof FileConflictApiError) {
          this.pendingFollowUp = null
          // Preserve original baseHash so subsequent non-forced flushes continue to report conflict.
          this.commit({
            ...this.snapshot,
            conflictFile: rawError.latestFile,
            isSaving: false,
            saveError: null,
          })
          return { status: "conflict", conflictFile: rawError.latestFile }
        }

        this.pendingFollowUp = null
        const error = rawError instanceof Error ? rawError : new Error("Failed to save Markdown file")
        this.commit({
          ...this.snapshot,
          isSaving: false,
          saveError: error.message,
        })
        return { status: "error", error }
      }
    }
  }

  private recordSelfSave(key: DocumentKey, hash: string): void {
    const now = this.now()
    const mapKey = serializeKey(key.workspacePath, key.filePath)

    const existingHashes = (this.recentSelfSaveHashes.get(mapKey) ?? []).filter(entry => entry.expiresAt > now)
    existingHashes.push({ hash, expiresAt: now + this.selfSaveHashTtlMs })
    if (existingHashes.length > MAX_SELF_SAVE_HASHES_PER_DOC) {
      existingHashes.splice(0, existingHashes.length - MAX_SELF_SAVE_HASHES_PER_DOC)
    }
    this.recentSelfSaveHashes.set(mapKey, existingHashes)

    const existingEcho = this.pendingSelfWriteEchoes.get(mapKey)
    const activeCount = existingEcho && existingEcho.expiresAt > now ? existingEcho.count : 0
    this.pendingSelfWriteEchoes.set(mapKey, {
      count: activeCount + 1,
      expiresAt: now + this.selfWriteSuppressionMs,
    })
  }

  private commit(next: ArticleDocumentSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) {
      listener()
    }
  }
}
