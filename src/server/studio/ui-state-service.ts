import { promises as fs } from "node:fs"
import type {
  DiffReviewSplitLayoutState,
  UiSessionState,
  UpdateUiStateRequest,
  WorkspaceUiState,
} from "../../shared/api-contracts.js"
import type { AgentModelRef } from "../../shared/domain-types.js"
import { atomicWriteJsonFile, resolveUserConfigPath } from "../lib/atomic-fs.js"
import { SerialQueue } from "../lib/serial-queue.js"

const MAX_TRACKED_WORKSPACES = 30
const MAX_OPEN_TABS_PER_WORKSPACE = 40
const MAX_RECENT_FILES_PER_WORKSPACE = 25
const MIN_DIFF_REVIEW_PERCENT = 18
const MAX_DIFF_REVIEW_PERCENT = 85

export interface UiStateServiceOptions {
  /** Injectable file path for tests (defaults to `~/.config/loreloom/ui-state.json`). */
  uiStatePath?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("\0")) {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sanitizePathList(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    const normalized = normalizeNonEmptyString(item)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
      if (result.length >= maxItems) {
        break
      }
    }
  }
  return result
}

function sanitizeAgentModelRef(raw: unknown): AgentModelRef | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const providerID = normalizeNonEmptyString(raw.providerID)
  const modelID = normalizeNonEmptyString(raw.modelID)
  if (!providerID || !modelID) {
    return null
  }
  return { providerID, modelID }
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100
}

function sanitizeDiffReviewSplitLayout(raw: unknown): DiffReviewSplitLayoutState | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const editorSize = raw["center-editor"]
  const diffSize = raw["center-diff-review"]
  if (
    typeof editorSize !== "number" ||
    !Number.isFinite(editorSize) ||
    typeof diffSize !== "number" ||
    !Number.isFinite(diffSize)
  ) {
    return null
  }
  if (editorSize < 0 || diffSize < 0 || editorSize + diffSize <= 0) {
    return null
  }

  const total = editorSize + diffSize
  const rawDiffPercent = (diffSize / total) * 100
  const clampedDiffPercent = Math.min(MAX_DIFF_REVIEW_PERCENT, Math.max(MIN_DIFF_REVIEW_PERCENT, rawDiffPercent))
  const diffPercent = roundPercent(clampedDiffPercent)
  const editorPercent = roundPercent(100 - diffPercent)
  return {
    "center-editor": editorPercent,
    "center-diff-review": diffPercent,
  }
}

function sanitizeWorkspaceEntry(raw: unknown): WorkspaceUiState {
  if (!isPlainRecord(raw)) {
    return {
      openTabs: [],
      recentFilePaths: [],
      lastActiveFilePath: null,
    }
  }
  return {
    openTabs: sanitizePathList(raw.openTabs, MAX_OPEN_TABS_PER_WORKSPACE),
    recentFilePaths: sanitizePathList(raw.recentFilePaths, MAX_RECENT_FILES_PER_WORKSPACE),
    lastActiveFilePath: normalizeNonEmptyString(raw.lastActiveFilePath),
  }
}

function capWorkspaceMap(workspaces: Record<string, WorkspaceUiState>): Record<string, WorkspaceUiState> {
  const entries = Object.entries(workspaces)
  if (entries.length <= MAX_TRACKED_WORKSPACES) {
    return workspaces
  }
  // Entries are ordered oldest -> newest; retain the most recently touched workspaces.
  return Object.fromEntries(entries.slice(entries.length - MAX_TRACKED_WORKSPACES))
}

function createDefaultUiSessionState(): UiSessionState {
  return {
    version: 1,
    lastWorkspacePath: null,
    workspaces: {},
    selectedAgentModel: null,
    diffReviewSplitLayout: null,
    updatedAt: new Date(0).toISOString(),
  }
}

function sanitizePersistedState(raw: unknown): UiSessionState {
  const fallback = createDefaultUiSessionState()
  if (!isPlainRecord(raw)) {
    return fallback
  }

  const workspaces: Record<string, WorkspaceUiState> = {}
  if (isPlainRecord(raw.workspaces)) {
    for (const [rawKey, rawEntry] of Object.entries(raw.workspaces)) {
      const key = normalizeNonEmptyString(rawKey)
      if (!key) {
        continue
      }
      workspaces[key] = sanitizeWorkspaceEntry(rawEntry)
    }
  }

  return {
    version: 1,
    lastWorkspacePath: normalizeNonEmptyString(raw.lastWorkspacePath),
    workspaces: capWorkspaceMap(workspaces),
    selectedAgentModel: sanitizeAgentModelRef(raw.selectedAgentModel),
    diffReviewSplitLayout: sanitizeDiffReviewSplitLayout(raw.diffReviewSplitLayout),
    updatedAt:
      typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0 ? raw.updatedAt : fallback.updatedAt,
  }
}

/**
 * Atomically persists durable studio UI session state under `~/.config/loreloom/ui-state.json`
 * so open tabs, active files, recent files, model selection, and diff split heights survive
 * Electron restarts across random loopback ports.
 */
export class UiStateService {
  private readonly uiStatePath: string
  private readonly writeQueue = new SerialQueue()

  constructor(options: UiStateServiceOptions = {}) {
    this.uiStatePath = options.uiStatePath ?? resolveUserConfigPath("ui-state.json")
  }

  /** Returns the resolved on-disk path for `ui-state.json`. */
  getStatePath(): string {
    return this.uiStatePath
  }

  /** Reads the persisted UI session state, returning sanitized defaults when missing or corrupt. */
  async getState(): Promise<UiSessionState> {
    return this.readFromDisk()
  }

  /** Atomically merges a partial patch into `ui-state.json`, serialized through `SerialQueue`. */
  async updateState(patch: UpdateUiStateRequest): Promise<UiSessionState> {
    return this.writeQueue.enqueue(async () => {
      const current = await this.readFromDisk()
      const nextWorkspaces: Record<string, WorkspaceUiState> = { ...current.workspaces }

      if (patch.workspaces) {
        for (const [rawWsPath, wsPatch] of Object.entries(patch.workspaces)) {
          const wsPath = normalizeNonEmptyString(rawWsPath)
          if (!wsPath) {
            continue
          }
          if (wsPatch === null) {
            delete nextWorkspaces[wsPath]
            continue
          }

          const existing = nextWorkspaces[wsPath] ?? {
            openTabs: [],
            recentFilePaths: [],
            lastActiveFilePath: null,
          }
          const merged: WorkspaceUiState = {
            openTabs:
              wsPatch.openTabs !== undefined
                ? sanitizePathList(wsPatch.openTabs, MAX_OPEN_TABS_PER_WORKSPACE)
                : existing.openTabs,
            recentFilePaths:
              wsPatch.recentFilePaths !== undefined
                ? sanitizePathList(wsPatch.recentFilePaths, MAX_RECENT_FILES_PER_WORKSPACE)
                : existing.recentFilePaths,
            lastActiveFilePath:
              wsPatch.lastActiveFilePath !== undefined
                ? normalizeNonEmptyString(wsPatch.lastActiveFilePath)
                : existing.lastActiveFilePath,
          }
          // Re-insert at the end to maintain LRU recency order before capping.
          delete nextWorkspaces[wsPath]
          nextWorkspaces[wsPath] = merged
        }
      }

      const nextState: UiSessionState = {
        version: 1,
        lastWorkspacePath:
          patch.lastWorkspacePath !== undefined
            ? normalizeNonEmptyString(patch.lastWorkspacePath)
            : current.lastWorkspacePath,
        workspaces: capWorkspaceMap(nextWorkspaces),
        selectedAgentModel:
          patch.selectedAgentModel !== undefined
            ? sanitizeAgentModelRef(patch.selectedAgentModel)
            : current.selectedAgentModel,
        diffReviewSplitLayout:
          patch.diffReviewSplitLayout !== undefined
            ? sanitizeDiffReviewSplitLayout(patch.diffReviewSplitLayout)
            : current.diffReviewSplitLayout,
        updatedAt: new Date().toISOString(),
      }

      await atomicWriteJsonFile(this.uiStatePath, nextState)
      return nextState
    })
  }

  private async readFromDisk(): Promise<UiSessionState> {
    try {
      const raw = await fs.readFile(this.uiStatePath, "utf8")
      return sanitizePersistedState(JSON.parse(raw) as unknown)
    } catch {
      return createDefaultUiSessionState()
    }
  }
}
