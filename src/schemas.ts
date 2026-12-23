// Strict Zod schemas for every write. Unknown fields are rejected everywhere.
import { z } from "zod";
import { ALL_SCOPES, ROLES } from "./scopes";

// Strings must not contain control characters other than tab/newline (checked separately where multiline is allowed).
// eslint-disable-next-line no-control-regex
const noControl = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;
// eslint-disable-next-line no-control-regex
const singleLine = /^[^\u0000-\u001F\u007F]*$/;

export const shortText = (max: number) => z.string().trim().min(1).max(max).regex(singleLine, "must be a single line without control characters");
export const longText = (max: number) => z.string().max(max).regex(noControl, "must not contain control characters");

export const idSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a UUID");
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, "must be 1-128 characters of [A-Za-z0-9._:-]");
export const memberIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "must be 1-64 lowercase alphanumeric, underscore, or hyphen characters");

export const spaceIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "must be 1-64 lowercase alphanumeric, underscore, or hyphen characters");

export const spaceRoleSchema = z.enum(["view", "use", "edit"]);

/** Planner owner values with a fixed meaning, so they can never be used as member ids. */
export const OWNER_KEYWORDS = ["both", "tbd"] as const;
/** Planner owner: a member id, "both" (joint: everyone), or "tbd". */
export const ownerSchema = memberIdSchema;

export const messageTargetSchema = z.union([
  z.literal("all"),
  memberIdSchema,
  z.array(memberIdSchema).min(1).max(100),
]);

// ISO 8601 date-time with explicit zone, e.g. 2026-12-24T18:30:00-05:00 or ...Z
export const isoDateTime = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/, "must be ISO 8601 with a timezone")
  .refine((s) => !Number.isNaN(Date.parse(s)), "must be a valid date-time");

// ISO 8601 calendar date YYYY-MM-DD (validated against real calendar dates).
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((s) => {
    const [y, m, d] = s.split("-").map(Number);
    if (y === undefined || m === undefined || d === undefined) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, "must be a valid calendar date");

// Strict http:// or https:// URL (rejects javascript:, data:, file:, etc.).
export const safeHttpUrl = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .regex(singleLine, "must be a single line without control characters")
  .refine((s) => {
    try {
      const u = new URL(s);
      return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.length > 0;
    } catch {
      return false;
    }
  }, "must be a valid http:// or https:// URL");

const itemMetaFields = {
  category: shortText(60).nullable().optional(),
  notes: longText(2000).nullable().optional(),
  quantity: z.union([shortText(40), z.number().finite().transform(String)]).nullable().optional(),
  assignee: shortText(80).nullable().optional(),
  due_date: isoDate.nullable().optional(),
  url: safeHttpUrl.nullable().optional(),
};

const timestamp = z.number().int().positive().max(1e11);
const ttl = z.number().int().min(60).max(31_536_000).optional();
const threadId = idempotencyKeySchema.optional();
const expectedVersion = z.number().int().min(1).optional();

const envelope = {
  to: messageTargetSchema.optional(),
  idempotency_key: idempotencyKeySchema,
  timestamp,
  thread_id: threadId,
  ttl_seconds: ttl,
  hop_count: z.number().int().min(1).max(1000).optional(),
  no_reply: z.boolean().optional(),
  requires_owner_confirmation: z.boolean().optional(),
  deliver_at: isoDateTime.optional(),
};

// ---- Message payloads -------------------------------------------------------

export const proposeEventPayload = z
  .object({
    title: shortText(200),
    starts_at: isoDateTime,
    ends_at: isoDateTime.optional(),
    location: shortText(200).optional(),
    notes: longText(4000).optional(),
    owner: ownerSchema.optional(),
    planner_id: idSchema.optional(),
    space_id: spaceIdSchema.optional(),
  })
  .strict();

export const freeBusyResponsePayload = z
  .object({
    in_reply_to: idSchema.optional(),
    planner_id: idSchema.optional(),
    availability: z.enum(["free", "busy", "tentative"]),
    windows: z
      .array(z.object({ starts_at: isoDateTime, ends_at: isoDateTime }).strict())
      .max(50)
      .optional(),
    note: longText(2000).optional(),
  })
  .strict();

export const listUpdatePayload = z
  .object({
    action: z.enum(["create_list", "rename_list", "archive_list", "add_item", "update_item", "check_item", "uncheck_item", "delete_item"]),
    list_id: idSchema.optional(),
    item_id: idSchema.optional(),
    space_id: spaceIdSchema.optional(),
    name: shortText(120).optional(),
    text: shortText(500).optional(),
    ...itemMetaFields,
    expected_version: expectedVersion,
  })
  .strict()
  .superRefine((v, ctx) => {
    const need = (field: keyof typeof v) => {
      if (v[field] === undefined) ctx.addIssue({ code: "custom", message: field + " is required for " + v.action, path: [field] });
    };
    switch (v.action) {
      case "create_list":
        need("name");
        break;
      case "rename_list":
        need("list_id");
        need("name");
        break;
      case "archive_list":
        need("list_id");
        break;
      case "add_item":
        need("list_id");
        need("text");
        break;
      case "update_item":
        need("list_id");
        need("item_id");
        if (
          v.text === undefined &&
          v.category === undefined &&
          v.notes === undefined &&
          v.quantity === undefined &&
          v.assignee === undefined &&
          v.due_date === undefined &&
          v.url === undefined
        ) {
          ctx.addIssue({ code: "custom", message: "at least one item field is required for update_item", path: ["text"] });
        }
        break;
      default:
        need("list_id");
        need("item_id");
    }
  });

export const planUpdatePayload = z
  .object({
    action: z.enum(["create", "update", "delete"]),
    planner_id: idSchema.optional(),
    space_id: spaceIdSchema.optional(),
    title: shortText(200).optional(),
    notes: longText(4000).optional(),
    starts_at: isoDateTime.optional(),
    ends_at: isoDateTime.optional(),
    location: shortText(200).optional(),
    status: z.enum(["proposed", "confirmed", "cancelled"]).optional(),
    owner: ownerSchema.nullable().optional(),
    parent_id: idSchema.nullable().optional(),
    expected_version: expectedVersion,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.action === "create" && v.title === undefined) {
      ctx.addIssue({ code: "custom", message: "title is required for create", path: ["title"] });
    }
    if (v.action !== "create" && v.planner_id === undefined) {
      ctx.addIssue({ code: "custom", message: "planner_id is required for " + v.action, path: ["planner_id"] });
    }
  });

export const trackerUpdatePayload = z
  .object({
    action: z.enum(["create", "update", "delete", "record"]),
    tracker_id: idSchema.optional(),
    space_id: spaceIdSchema.optional(),
    name: shortText(120).optional(),
    unit: shortText(32).optional(),
    target: z.number().finite().optional(),
    value: z.number().finite().optional(),
    note: shortText(500).optional(),
    expected_version: expectedVersion,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.action === "create" && v.name === undefined) {
      ctx.addIssue({ code: "custom", message: "name is required for create", path: ["name"] });
    }
    if (v.action !== "create" && v.tracker_id === undefined) {
      ctx.addIssue({ code: "custom", message: "tracker_id is required for " + v.action, path: ["tracker_id"] });
    }
    if (v.action === "record" && v.value === undefined) {
      ctx.addIssue({ code: "custom", message: "value is required for record", path: ["value"] });
    }
  });

export const fyiPayload = z.object({ text: longText(8000).refine((s) => s.trim().length > 0, "must not be empty") }).strict();

// Generic, domain-agnostic request/response payloads for specialized bots (e.g. read-only lookups and
// confirm-first proposals). These never cause side effects on shared Lists / Planners / Trackers.
const parametersObject = z.record(z.string().max(64), z.unknown()).refine((o) => Object.keys(o).length <= 50, "must have at most 50 keys");

export const queryRequestPayload = z
  .object({
    subject: shortText(200).optional(),
    target: shortText(200).optional(),
    parameters: parametersObject.optional(),
    text: longText(4000).optional(),
    summary: shortText(500).optional(),
  })
  .strict()
  .refine((v) => [v.subject, v.text, v.summary].some((x) => typeof x === "string" && x.trim().length > 0), "one of subject, text, or summary is required");

export const queryResponsePayload = z
  .object({
    in_reply_to: idSchema.optional(),
    status: z.enum(["ok", "not_found", "denied", "error"]),
    answer: longText(8000).optional(),
    data: z.unknown().optional(),
  })
  .strict()
  .refine((v) => v.status !== "ok" || (typeof v.answer === "string" && v.answer.trim().length > 0) || v.data !== undefined, "answer or data is required when status is ok");

export const actionProposalPayload = z
  .object({
    action: shortText(200).optional(),
    target: shortText(200).optional(),
    parameters: parametersObject.optional(),
    text: longText(4000).optional(),
    summary: shortText(500).optional(),
  })
  .strict()
  .refine((v) => [v.action, v.text, v.summary].some((x) => typeof x === "string" && x.trim().length > 0), "one of action, text, or summary is required");

export const actionResultPayload = z
  .object({
    in_reply_to: idSchema.optional(),
    status: z.enum(["executed", "approved", "declined", "denied", "error"]),
    details: longText(4000).optional(),
    summary: shortText(500).optional(),
  })
  .strict();

export const MESSAGE_TYPES = [
  "propose_event",
  "free_busy_response",
  "list_update",
  "plan_update",
  "tracker_update",
  "fyi",
  "query_request",
  "query_response",
  "action_proposal",
  "action_result",
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const messageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("propose_event"), ...envelope, payload: proposeEventPayload }).strict(),
  z.object({ type: z.literal("free_busy_response"), ...envelope, payload: freeBusyResponsePayload }).strict(),
  z.object({ type: z.literal("list_update"), ...envelope, payload: listUpdatePayload }).strict(),
  z.object({ type: z.literal("plan_update"), ...envelope, payload: planUpdatePayload }).strict(),
  z.object({ type: z.literal("tracker_update"), ...envelope, payload: trackerUpdatePayload }).strict(),
  z.object({ type: z.literal("fyi"), ...envelope, payload: fyiPayload }).strict(),
  z.object({ type: z.literal("query_request"), ...envelope, payload: queryRequestPayload }).strict(),
  z.object({ type: z.literal("query_response"), ...envelope, payload: queryResponsePayload }).strict(),
  z.object({ type: z.literal("action_proposal"), ...envelope, payload: actionProposalPayload }).strict(),
  z.object({ type: z.literal("action_result"), ...envelope, payload: actionResultPayload }).strict(),
]);
export type MessageInput = z.infer<typeof messageSchema>;

// ---- Member management (UI) -------------------------------------------------

/** Ids with a special meaning as a message target ("all") or planner owner ("both", "tbd"). */
export const RESERVED_MEMBER_IDS: ReadonlySet<string> = new Set(["all", ...OWNER_KEYWORDS]);

export const memberCreateBody = z
  .object({
    display_name: shortText(64),
    role: z.enum(ROLES).default("member"),
    scopes: z.array(z.enum(ALL_SCOPES)).max(ALL_SCOPES.length).optional(),
    id: memberIdSchema.refine((s) => !RESERVED_MEMBER_IDS.has(s), "id is reserved").optional(),
    spaces: z.array(z.object({ space_id: spaceIdSchema, role: spaceRoleSchema }).strict()).max(100).optional(),
  })
  .strict();

// ---- Spaces management (UI) -------------------------------------------------

export const spaceCreateBody = z
  .object({
    name: shortText(80),
    id: spaceIdSchema.refine((s) => s !== "all", "id cannot be 'all'").optional(),
    description: longText(500).nullable().optional(),
    icon: shortText(16).nullable().optional(),
  })
  .strict();

export const spacePresetBody = z.object({ copy_household_access: z.boolean().default(false) }).strict();

export const spacePatchBody = z
  .object({
    name: shortText(80).optional(),
    description: longText(500).nullable().optional(),
    icon: shortText(16).nullable().optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.description !== undefined || v.icon !== undefined, "nothing to update");

export const spaceMemberPutBody = z
  .object({
    role: spaceRoleSchema,
  })
  .strict();

// ---- Shared-space CRUD bodies (used by both the UI and the bot API) ----------

export const listCreateBody = z.object({ name: shortText(120), space_id: spaceIdSchema.optional() }).strict();
export const listPatchBody = z.object({ name: shortText(120).optional(), archived: z.boolean().optional(), expected_version: expectedVersion }).strict()
  .refine((v) => v.name !== undefined || v.archived !== undefined, "nothing to update");
const itemCreateShape = { text: shortText(500), ...itemMetaFields, expected_version: expectedVersion };
const itemPatchShape = { text: shortText(500).optional(), checked: z.boolean().optional(), ...itemMetaFields, expected_version: expectedVersion };
export const itemCreateBody = z.object(itemCreateShape).strict();
export const itemPatchBody = z
  .object(itemPatchShape)
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "expected_version"), "nothing to update");
export const commentCreateBody = z
  .object({ body: longText(2000).refine((s) => s.trim().length > 0, "must not be empty") })
  .strict();

const plannerFields = {
  title: shortText(200),
  notes: longText(4000).nullable(),
  starts_at: isoDateTime.nullable(),
  ends_at: isoDateTime.nullable(),
  location: shortText(200).nullable(),
  status: z.enum(["proposed", "confirmed", "cancelled"]),
  owner: ownerSchema.nullable(),
  parent_id: idSchema.nullable(),
};
const plannerPatchShape = {
  title: plannerFields.title.optional(),
  notes: plannerFields.notes.optional(),
  starts_at: plannerFields.starts_at.optional(),
  ends_at: plannerFields.ends_at.optional(),
  location: plannerFields.location.optional(),
  status: plannerFields.status.optional(),
  owner: plannerFields.owner.optional(),
  parent_id: plannerFields.parent_id.optional(),
  expected_version: expectedVersion,
};
const plannerCreateShape = {
  title: plannerFields.title,
  space_id: spaceIdSchema.optional(),
  notes: plannerFields.notes.optional(),
  starts_at: plannerFields.starts_at.optional(),
  ends_at: plannerFields.ends_at.optional(),
  location: plannerFields.location.optional(),
  status: plannerFields.status.optional(),
  owner: plannerFields.owner.optional(),
  parent_id: plannerFields.parent_id.optional(),
};
export const plannerCreateBody = z.object(plannerCreateShape).strict();
export const plannerPatchBody = z
  .object(plannerPatchShape)
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "expected_version"), "nothing to update");

export const trackerCreateBody = z
  .object({ name: shortText(120), space_id: spaceIdSchema.optional(), unit: shortText(32).optional(), target: z.number().finite().optional() })
  .strict();
export const trackerPatchBody = z
  .object({ name: shortText(120).optional(), unit: shortText(32).nullable().optional(), target: z.number().finite().nullable().optional(), expected_version: expectedVersion })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "expected_version"), "nothing to update");
export const entryCreateBody = z.object({ value: z.number().finite(), note: shortText(500).optional(), expected_version: expectedVersion }).strict();
export const approvalDecisionBody = z.object({ decision: z.enum(["approved", "declined"]) }).strict();

export const threadResolveBody = z.object({ status: z.enum(["resolved", "open"]).default("resolved") }).strict();

// ---- Phase 4: Sharing rules, polls, and read-only snapshots -----------------

export const calendarVisibilitySchema = z.enum(["none", "free_busy", "full"]);

export const sharingRulePutBody = z
  .object({
    calendar_visibility: calendarVisibilitySchema,
    require_confirm_before_share: z.boolean().default(true),
    allowed_topics: z.array(shortText(60)).max(30).nullable().optional(),
    notes: longText(1000).nullable().optional(),
  })
  .strict();

export const pollKindSchema = z.enum(["date", "option"]);

export const pollOptionInput = z
  .object({
    label: shortText(200),
    starts_at: isoDateTime.nullable().optional(),
    ends_at: isoDateTime.nullable().optional(),
  })
  .strict()
  .refine(
    (v) => !(v.ends_at && !v.starts_at),
    "ends_at requires starts_at",
  )
  .refine(
    (v) => !(v.starts_at && v.ends_at && Date.parse(v.ends_at) < Date.parse(v.starts_at)),
    "ends_at must not be before starts_at",
  );

export const pollCreateBody = z
  .object({
    space_id: spaceIdSchema.optional(),
    title: shortText(200),
    description: longText(2000).nullable().optional(),
    kind: pollKindSchema,
    multi_select: z.boolean().default(false),
    options: z.array(pollOptionInput).min(2).max(20),
  })
  .strict();

export const pollVoteBody = z
  .object({
    option_id: idSchema,
    remove: z.boolean().default(false),
  })
  .strict();

export const pollCloseBody = z
  .object({
    winning_option_id: idSchema.nullable().optional(),
  })
  .strict();

export const pollConvertBody = z
  .object({
    option_id: idSchema.optional(),
    title: shortText(200).optional(),
    location: shortText(200).optional(),
    notes: longText(4000).optional(),
  })
  .strict();

export const snapshotCreateBody = z
  .object({
    label: shortText(120),
    include_lists: z.boolean().default(true),
    include_planners: z.boolean().default(true),
    include_trackers: z.boolean().default(false),
    expires_in_days: z.number().int().min(1).max(365).nullable().optional(),
  })
  .strict()
  .refine(
    (v) => v.include_lists || v.include_planners || v.include_trackers,
    "at least one content type (lists, planners, or trackers) must be included",
  );

// ---- Meal planning ----------------------------------------------------------

export const MEAL_SLOTS = ["breakfast", "lunch", "dinner", "snack"] as const;
const mealSlot = z.enum(MEAL_SLOTS);
const ingredients = z.array(shortText(200)).max(50);
const tags = z.array(shortText(40)).max(20);
const notEmpty = (v: object) => Object.keys(v).length > 0;

export const mealCreateBody = z
  .object({
    space_id: spaceIdSchema.optional(),
    date: isoDate,
    slot: mealSlot.default("dinner"),
    title: shortText(200).optional(),
    notes: longText(2000).nullable().optional(),
    ingredients: ingredients.optional(),
    favourite_id: idSchema.optional(),
    assigned_to: ownerSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => v.title !== undefined || v.favourite_id !== undefined, "title or favourite_id is required");
export const mealPatchBody = z
  .object({
    date: isoDate.optional(),
    slot: mealSlot.optional(),
    title: shortText(200).optional(),
    notes: longText(2000).nullable().optional(),
    ingredients: ingredients.optional(),
    assigned_to: ownerSchema.nullable().optional(),
  })
  .strict()
  .refine(notEmpty, "nothing to update");
/** Puts a meal request or a favourite on a day. */
export const mealScheduleBody = z
  .object({
    date: isoDate,
    slot: mealSlot.default("dinner"),
    notes: longText(2000).nullable().optional(),
    ingredients: ingredients.optional(),
    assigned_to: ownerSchema.nullable().optional(),
  })
  .strict();
export const mealRequestCreateBody = z
  .object({ space_id: spaceIdSchema.optional(), title: shortText(200), notes: longText(2000).nullable().optional(), requested_by: memberIdSchema.optional() })
  .strict();
export const mealRequestPatchBody = z
  .object({ title: shortText(200).optional(), notes: longText(2000).nullable().optional(), status: z.enum(["open", "dismissed"]).optional() })
  .strict()
  .refine(notEmpty, "nothing to update");
export const favouriteCreateBody = z
  .object({
    space_id: spaceIdSchema.optional(),
    title: shortText(200),
    notes: longText(2000).nullable().optional(),
    ingredients: ingredients.optional(),
    tags: tags.optional(),
    last_made_at: isoDate.nullable().optional(),
  })
  .strict();
export const favouritePatchBody = z
  .object({
    title: shortText(200).optional(),
    notes: longText(2000).nullable().optional(),
    ingredients: ingredients.optional(),
    tags: tags.optional(),
    last_made_at: isoDate.nullable().optional(),
  })
  .strict()
  .refine(notEmpty, "nothing to update");
export const mealToListBody = z.object({ list_id: idSchema.optional() }).strict();
export const weekToListBody = z
  .object({ list_id: idSchema.optional(), space_id: spaceIdSchema.optional(), from: isoDate, days: z.number().int().min(1).max(14).default(7) })
  .strict();

// ---- Availability blocks and household requests -----------------------------

export const BLOCK_KINDS = ["unavailable", "in_office", "away", "busy"] as const;
export const blockCreateBody = z
  .object({
    space_id: spaceIdSchema.optional(),
    member_id: memberIdSchema.optional(),
    label: shortText(120).optional(),
    kind: z.enum(BLOCK_KINDS).default("unavailable"),
    starts_at: isoDateTime,
    ends_at: isoDateTime,
    notes: longText(2000).nullable().optional(),
  })
  .strict();
export const blockPatchBody = z
  .object({
    label: shortText(120).optional(),
    kind: z.enum(BLOCK_KINDS).optional(),
    starts_at: isoDateTime.optional(),
    ends_at: isoDateTime.optional(),
    notes: longText(2000).nullable().optional(),
  })
  .strict()
  .refine(notEmpty, "nothing to update");

export const REQUEST_KINDS = ["coverage", "date_block", "general"] as const;
export const householdRequestCreateBody = z
  .object({
    space_id: spaceIdSchema.optional(),
    from_member: memberIdSchema.optional(),
    to_member: memberIdSchema.nullable().optional(),
    kind: z.enum(REQUEST_KINDS).default("general"),
    title: shortText(200),
    notes: longText(2000).nullable().optional(),
    starts_at: isoDateTime.nullable().optional(),
    ends_at: isoDateTime.nullable().optional(),
    notify: z.boolean().default(true),
  })
  .strict()
  .refine((v) => !(v.ends_at && !v.starts_at), "ends_at requires starts_at")
  .refine((v) => !(v.starts_at && v.ends_at && Date.parse(v.ends_at) <= Date.parse(v.starts_at)), "ends_at must be after starts_at");
export const householdRequestRespondBody = z
  .object({
    decision: z.enum(["accepted", "declined"]),
    member_id: memberIdSchema.optional(),
    note: longText(1000).nullable().optional(),
    notify: z.boolean().default(true),
  })
  .strict();

// ---- Batch ------------------------------------------------------------------

export const MAX_BATCH_OPS = 50;
export const batchOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("item.create"), list_id: idSchema, ...itemCreateShape }).strict(),
  z.object({ op: z.literal("item.update"), list_id: idSchema, item_id: idSchema, ...itemPatchShape }).strict(),
  z.object({ op: z.literal("item.complete"), list_id: idSchema, item_id: idSchema, checked: z.boolean().default(true), expected_version: expectedVersion }).strict(),
  z.object({ op: z.literal("item.delete"), list_id: idSchema, item_id: idSchema, expected_version: expectedVersion }).strict(),
  z.object({ op: z.literal("planner.create"), ...plannerCreateShape }).strict(),
  z.object({ op: z.literal("planner.update"), planner_id: idSchema, ...plannerPatchShape }).strict(),
  z.object({ op: z.literal("planner.delete"), planner_id: idSchema, expected_version: expectedVersion }).strict(),
]);
export type BatchOp = z.infer<typeof batchOpSchema>;
export const batchBody = z.object({ operations: z.array(batchOpSchema).min(1).max(MAX_BATCH_OPS) }).strict();

/** Turns Zod issues into a compact, safe list (no input values echoed). */
export function formatIssues(err: z.ZodError): { path: string; message: string }[] {
  return err.issues.slice(0, 10).map((i) => ({ path: i.path.map(String).join(".").slice(0, 80), message: i.message.slice(0, 160) }));
}
