import type { NextFunction, Request, Response } from "express"
import { z } from "zod"
import type { SettingsScope, UpdateSettingsRequest } from "../../shared/api-contracts.js"
import type { BlueprintNode, ChatTarget, ChatUserAction, SectionAnchor } from "../../shared/domain-types.js"
import { CHAT_USER_ACTION_KINDS } from "../../shared/domain-types.js"
import { parseSettingsPatch } from "../settings-service.js"

/** Wraps an async Express route handler so rejected promises always forward to error middleware. */
export function asyncRoute<ResBody>(
  handler: (req: Request, res: Response<ResBody>) => Promise<void>
): (req: Request, res: Response<ResBody>, next: NextFunction) => void {
  return (req, res, next) => {
    void handler(req, res).catch(next)
  }
}

const MAX_CHAT_TURN_SKILL_IDS = 20

const nonEmptyTrimmedString = z
  .string()
  .refine(value => !value.includes("\0") && value.trim().length > 0, "Expected a non-empty string.")

const optionalQueryString = z.preprocess(
  value => (value === "" || value === undefined ? undefined : value),
  z.string().optional()
)

const booleanQueryFlag = z
  .preprocess(value => {
    if (value === undefined || value === "") {
      return false
    }
    if (value === "1" || value === "true") {
      return true
    }
    if (value === "0" || value === "false") {
      return false
    }
    return value
  }, z.boolean())
  .default(false)

const optionalPositiveIntQuery = z.preprocess(value => {
  if (value === undefined || value === "") {
    return undefined
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed)
    }
  }
  return value
}, z.number().int().min(1).optional())

/** Shared route param validator for `:id` endpoints. */
export const idParamSchema = z.object({
  id: nonEmptyTrimmedString,
})

/** Shared query validator for endpoints requiring a single workspace-relative `path`. */
export const filePathQuerySchema = z.object({
  path: nonEmptyTrimmedString,
})

/** Query validator for `GET /api/fs/browse`. */
export const browseDirectoryQuerySchema = z.object({
  path: optionalQueryString,
})

/** Body validator for `POST /api/workspace/open`. */
export const openWorkspaceBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

/** Query validator for `GET /api/workspace/search`. */
export const workspaceSearchQuerySchema = z.object({
  q: z.string().optional().default(""),
  caseSensitive: booleanQueryFlag,
  maxResults: optionalPositiveIntQuery,
})

/** Body validator for `PUT /api/workspace/file`. */
export const writeFileBodySchema = z.object({
  path: nonEmptyTrimmedString,
  content: z.string(),
  expectedHash: z.string().optional(),
  saveSource: z.enum(["manual", "autosave"]).optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

/** Body validator for `POST /api/workspace/files`. */
export const createFileBodySchema = z.object({
  path: nonEmptyTrimmedString,
  content: z.string().optional().default(""),
})

/** Body validator for `POST /api/workspace/folders`. */
export const createFolderBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

/** Body validator for `POST /api/workspace/move`. */
export const moveEntryBodySchema = z.object({
  from: nonEmptyTrimmedString,
  to: nonEmptyTrimmedString,
})

/** Body validator for `PUT /api/article/context`. */
export const updateArticleContextBodySchema = z.object({
  path: nonEmptyTrimmedString,
  contextPaths: z.array(z.string()),
  thesis: z.string().optional(),
})

const sectionAnchorSchema: z.ZodType<SectionAnchor> = z.object({
  headingText: z.string(),
  headingLevel: z.number().int().min(1).max(6),
  headingPath: z.array(z.string()),
  contentHash: z.string(),
})

const blueprintNodeSchema: z.ZodType<BlueprintNode> = z.object({
  id: nonEmptyTrimmedString,
  parentId: nonEmptyTrimmedString.nullable(),
  order: z.number().int().min(0),
  title: z.string(),
  prompt: z.string(),
  status: z.enum(["empty", "draft", "synced", "stale", "unlinked"]),
  anchor: sectionAnchorSchema.nullable(),
})

/** Body validator for `PUT /api/article/blueprint`. */
export const updateArticleBlueprintBodySchema = z.object({
  path: nonEmptyTrimmedString,
  nodes: z.array(blueprintNodeSchema),
  thesis: z.string().optional(),
  expectedRevision: nonEmptyTrimmedString.optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

/** Body validator for `POST /api/article/reorder-draft`. */
export const reorderDraftBodySchema = z.object({
  path: nonEmptyTrimmedString,
  expectedHash: z.string().optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

/** Body validator for `POST /api/article/reconcile`. */
export const reconcileArticleBodySchema = z.object({
  path: nonEmptyTrimmedString,
  adoptDraftOrder: z.boolean().optional(),
})

/** Query validator for `GET /api/history`. */
export const historyListQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  limit: optionalPositiveIntQuery,
})

/** Body validator for `POST /api/history/checkpoint`. */
export const historyCheckpointBodySchema = z.object({
  path: nonEmptyTrimmedString,
  message: z.string().optional(),
})

/** Query validator for `GET /api/history/diff`. */
export const historyDiffQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  sha: nonEmptyTrimmedString,
  against: z.preprocess(
    value => (value === "" || value === undefined ? undefined : value),
    z.enum(["parent", "current"]).optional()
  ),
})

/** Body validator for `POST /api/history/restore`. */
export const historyRestoreBodySchema = z.object({
  path: nonEmptyTrimmedString,
  sha: nonEmptyTrimmedString,
  expectedHash: z.string().optional(),
  workspacePath: nonEmptyTrimmedString.optional(),
})

/** Body validator for `POST /api/proposals/:id/accept`. */
export const acceptProposalBodySchema = z
  .object({
    workspacePath: nonEmptyTrimmedString.optional(),
  })
  .default({})

/** Query validator for `GET /api/proposals`. */
export const listProposalsQuerySchema = z.object({
  path: nonEmptyTrimmedString,
  status: z.preprocess(
    value => (value === "" || value === undefined ? undefined : value),
    z.enum(["pending", "accepted", "rejected"]).optional()
  ),
})

/** Query validator for `GET /api/agent/status`. */
export const agentStatusQuerySchema = z.object({
  refresh: booleanQueryFlag,
})

const agentModelRefSchema = z.object({
  providerID: z.string().trim().min(1),
  modelID: z.string().trim().min(1),
})

const chatTargetSchema: z.ZodType<ChatTarget> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("article") }),
  z.object({
    kind: z.literal("node"),
    nodeId: z.string().trim().min(1),
    title: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("branch"),
    nodeId: z.string().trim().min(1),
    title: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("selection"),
    text: z.string().min(1),
    preview: z.string().optional(),
  }),
])

const chatUserActionSchema: z.ZodType<ChatUserAction> = z.object({
  kind: z.enum(CHAT_USER_ACTION_KINDS),
  label: z.string().trim().min(1),
  subject: z.string().optional(),
})

const turnSkillIdsSchema = z
  .array(
    z.string().refine(value => !value.includes("\0") && value.trim().length > 0, {
      message: "Invalid skillIds[]: expected a non-empty string.",
    })
  )
  .transform(items => {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of items) {
      const trimmed = item.trim()
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        deduped.push(trimmed)
        if (deduped.length >= MAX_CHAT_TURN_SKILL_IDS) {
          break
        }
      }
    }
    return deduped
  })

/** Body validator for `POST /api/agent/chat`. */
export const sendChatBodySchema = z.object({
  path: nonEmptyTrimmedString,
  message: z.string().refine(value => value.trim().length > 0, "Message is required."),
  model: agentModelRefSchema.optional(),
  target: chatTargetSchema.optional(),
  action: chatUserActionSchema.optional(),
  skillIds: turnSkillIdsSchema.optional(),
})

/** Body validator for `POST /api/agent/cancel` and `POST /api/agent/reset`. */
export const agentPathBodySchema = z.object({
  path: nonEmptyTrimmedString,
})

/** Body validator for `PUT /api/settings`, delegating field coercion and allowlists to `settings-schema.ts`. */
export const updateSettingsBodySchema = z
  .record(z.string(), z.unknown())
  .transform((raw, ctx): UpdateSettingsRequest => {
    const rawScope = raw.scope
    if (rawScope !== undefined && rawScope !== "global" && rawScope !== "workspace") {
      ctx.addIssue({
        code: "custom",
        message: `Invalid settings scope: ${String(rawScope)}`,
        path: ["scope"],
      })
      return z.NEVER
    }
    const scope: SettingsScope | undefined = rawScope
    const validatedPatch = parseSettingsPatch(raw, { strict: true, scope: scope ?? "global" })
    return {
      ...validatedPatch,
      ...(scope !== undefined ? { scope } : {}),
    }
  })

/** Body validator for `POST /api/settings/reset`. */
export const resetSettingsBodySchema = z
  .object({
    scope: z.enum(["global", "workspace", "all"]).optional(),
  })
  .default({})

/** Query validator for `GET /api/skills/search`. */
export const skillsSearchQuerySchema = z.object({
  q: z.string().optional().default(""),
})

/** Body validator for `POST /api/skills/install`. */
export const installSkillBodySchema = z.object({
  packageRef: nonEmptyTrimmedString,
  enable: z.boolean().optional().default(true),
})

/** Body validator for `POST /api/updates/check`. */
export const checkUpdatesBodySchema = z
  .object({
    force: z.boolean().optional().default(false),
    includePrereleases: z.boolean().optional(),
    platform: z.string().trim().min(1).max(64).optional(),
    arch: z.string().trim().min(1).max(64).optional(),
  })
  .default({ force: false })

const workspaceUiStatePatchSchema = z.object({
  openTabs: z.array(nonEmptyTrimmedString).max(100).optional(),
  recentFilePaths: z.array(nonEmptyTrimmedString).max(100).optional(),
  lastActiveFilePath: nonEmptyTrimmedString.nullable().optional(),
})

const diffReviewSplitLayoutSchema = z
  .object({
    "center-editor": z.number().finite().min(0).max(100),
    "center-diff-review": z.number().finite().min(0).max(100),
  })
  .refine(value => value["center-editor"] + value["center-diff-review"] > 0, {
    message: "Diff review split layout panel sizes must sum to a positive number.",
  })

/** Body validator for `PUT /api/ui-state`. */
export const updateUiStateBodySchema = z.object({
  lastWorkspacePath: nonEmptyTrimmedString.nullable().optional(),
  workspaces: z.record(nonEmptyTrimmedString, workspaceUiStatePatchSchema.nullable()).optional(),
  selectedAgentModel: agentModelRefSchema.nullable().optional(),
  diffReviewSplitLayout: diffReviewSplitLayoutSchema.nullable().optional(),
})
