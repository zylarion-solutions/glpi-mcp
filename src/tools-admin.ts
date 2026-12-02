/**
 * Configuration tools (GLPI_ALLOW_ADMIN) and the preview -> confirm flow shared
 * by every risky write (configuration, bulk updates, deletes).
 */
import { z } from "zod";
import {
  BULK_TICKET_FIELDS,
  getCalendar,
  listGroupMembers,
  listServiceLevels,
  listTicketRules,
  planAddHoliday,
  planBulkTicketUpdate,
  planCalendarHours,
  planCreateTicketRule,
  planGroupMember,
  planRuleActive,
  planUpsertCategory,
  planUpsertLevel,
  planUpsertSlm,
  planUserActive,
  RULE_CONDITIONS,
  RULE_FIELD_ITEMTYPE,
  RULE_WHEN,
  TIME_UNITS,
  WEEKDAYS,
  type Plan,
} from "./admin.js";
import type { Config } from "./config.js";
import { CONFIRMATION_TTL_SECONDS, confirmations } from "./confirm.js";
import type { GlpiBackend } from "./glpi/types.js";
import { resolveRef, type Ref } from "./resolve.js";
import type { ToolResult } from "./tools.js";

type Handler = (args: any) => Promise<ToolResult>;
type Runner = <A>(fn: (b: GlpiBackend, args: A) => Promise<unknown>) => (args: A) => Promise<ToolResult>;

export interface ToolContext {
  config: Config;
  add: (name: string, title: string, description: string, schema: z.ZodRawShape, annotations: Record<string, boolean>, handler: Handler) => void;
  run: Runner;
  read: Record<string, boolean>;
  write: Record<string, boolean>;
  limitSchema: z.ZodTypeAny;
  id: z.ZodTypeAny;
  ref: (what: string) => z.ZodTypeAny;
}

export const confirmSchema = z
  .string()
  .min(8)
  .max(64)
  .optional()
  .describe("Confirmation code returned by the preview. Omit it to get the preview first.");

const NEXT_STEP =
  "Nothing has been changed yet. Show this preview to the user in plain words. Only if they approve, call the same " +
  "tool again with exactly the same arguments plus confirm=<confirmation>.";

/**
 * Wrap a plan in the two-step flow: without `confirm` return the preview and a
 * one-time code; with a valid code (same tool, user, arguments and item state)
 * apply it.
 */
export function guarded(run: Runner, toolName: string, planFn: (b: GlpiBackend, args: any) => Promise<Plan>): Handler {
  return run(async (b: GlpiBackend, a: any) => {
    const { confirm, ...args } = a;
    const plan = await planFn(b, args);
    if (!plan.changes.length) return { applied: false, summary: plan.summary };
    const me = await b.session();
    // The resolved changes are part of the binding: if a name now points to another item, the code is refused.
    const binding = { tool: toolName, user: me.userId, args, state: plan.state, changes: plan.changes };
    if (!confirm) {
      return {
        dry_run: true,
        summary: plan.summary,
        changes: plan.changes,
        confirmation: confirmations.issue(binding, String(me.userId)),
        expires_in_seconds: CONFIRMATION_TTL_SECONDS,
        next: NEXT_STEP,
      };
    }
    if (!confirmations.consume(confirm, binding)) {
      throw new Error(
        "The confirmation code is invalid, expired or already used, or the arguments or the item changed since the " +
          "preview. Call the tool again without confirm to get a fresh preview.",
      );
    }
    return { applied: true, summary: plan.summary, result: await plan.apply() };
  });
}

/** Resolve names in rule criteria/action values when the field holds an ID of another itemtype. */
async function resolveRuleValue(b: GlpiBackend, field: string, value: string | number, byName: boolean): Promise<string | number> {
  const itemtype = RULE_FIELD_ITEMTYPE[field];
  if (!itemtype || !byName || typeof value === "number" || /^\d+$/.test(value)) return value;
  return (await resolveRef(b, itemtype, value as Ref))!;
}

const weekday = z.enum(WEEKDAYS);
const hhmm = z.string().regex(/^\d{2}:\d{2}$/, "Use HH:MM");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

// ------------------------------------------------------------------ read tools

export function registerAdminReadTools(ctx: ToolContext) {
  const { add, run, read, id, ref } = ctx;

  add(
    "glpi_list_service_levels",
    "Service levels (SLM, SLA, OLA)",
    "Service level configuration: each SLM with its calendar and its SLAs and OLAs (time to own / time to resolve and their durations).",
    {},
    read,
    run((b) => listServiceLevels(b)),
  );

  add(
    "glpi_get_calendar",
    "Working hours calendar",
    "A calendar's working hours per weekday and its holidays (used by SLAs). Calendar by name or ID.",
    { calendar: ref("Calendar") },
    read,
    run(async (b, a: any) => getCalendar(b, (await resolveRef(b, "Calendar", a.calendar))!)),
  );

  add(
    "glpi_list_ticket_rules",
    "Ticket business rules",
    "Ticket business rules in execution order, with their criteria and actions (auto-assignment, categorization, SLA...).",
    { active_only: z.boolean().default(false) },
    read,
    run((b, a: any) => listTicketRules(b, a.active_only)),
  );

  add(
    "glpi_list_group_members",
    "Group members",
    "Users in a group, with manager and delegatee flags. Group by name or ID.",
    { group: ref("Group") },
    read,
    run(async (b, a: any) => listGroupMembers(b, (await resolveRef(b, "Group", a.group))!)),
  );

  void id;
}

// ----------------------------------------------------------------- write tools

/** Bulk ticket update: a regular write, but always previewed and confirmed. */
export function registerBulkTools(ctx: ToolContext) {
  const { add, run, write, ref } = ctx;
  add(
    "glpi_bulk_update_tickets",
    "Update many tickets",
    "Change the same fields on up to 100 tickets (status, urgency, impact, priority, category, location, type). " +
      "Returns a preview of every change and a confirmation code first; nothing changes until it is confirmed.",
    {
      ticket_ids: z.array(z.number().int().positive()).min(1).max(100),
      status: z.number().int().min(1).max(6).optional(),
      urgency: z.number().int().min(1).max(5).optional(),
      impact: z.number().int().min(1).max(5).optional(),
      priority: z.number().int().min(1).max(6).optional(),
      category: ref("ITIL category").optional(),
      location: ref("Location").optional(),
      ticket_type: z.number().int().min(1).max(2).optional(),
      confirm: confirmSchema,
    },
    { ...write, idempotentHint: true },
    guarded(run, "glpi_bulk_update_tickets", async (b, a) => {
      const fields: Record<string, unknown> = {
        status: a.status,
        urgency: a.urgency,
        impact: a.impact,
        priority: a.priority,
        itilcategories_id: await resolveRef(b, "ITILCategory", a.category),
        locations_id: await resolveRef(b, "Location", a.location),
        type: a.ticket_type,
      };
      for (const k of Object.keys(fields)) if (!(BULK_TICKET_FIELDS as readonly string[]).includes(k)) delete fields[k];
      return planBulkTicketUpdate(b, a.ticket_ids, fields);
    }),
  );
}

export function registerAdminWriteTools(ctx: ToolContext) {
  const { add, run, write, id, ref } = ctx;
  const admin = { ...write, idempotentHint: true };

  add(
    "glpi_admin_slm",
    "Create or update a service level (SLM)",
    "Create an SLM (the container of SLAs/OLAs) or change its name, calendar or entity. Previewed and confirmed.",
    {
      id: id.optional().describe("SLM to update; omit to create"),
      name: z.string().min(1).max(255).optional(),
      calendar: ref("Calendar").optional(),
      use_ticket_calendar: z.boolean().optional().describe("Use each ticket's calendar instead of the SLM's"),
      comment: z.string().max(5000).optional(),
      entity_id: z.number().int().min(0).optional(),
      recursive: z.boolean().optional(),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_slm", async (b, a) =>
      planUpsertSlm(b, {
        id: a.id,
        name: a.name,
        calendarId: await resolveRef(b, "Calendar", a.calendar),
        useTicketCalendar: a.use_ticket_calendar,
        comment: a.comment,
        entityId: a.entity_id,
        recursive: a.recursive,
      }),
    ),
  );

  add(
    "glpi_admin_sla",
    "Create or update an SLA or OLA",
    "Create an SLA/OLA in an SLM, or change its duration or target: time to own (tto) or time to resolve (ttr), " +
      "value and unit (minute, hour, day, month). Example: P1 time to resolve 4 hours. Previewed and confirmed.",
    {
      kind: z.enum(["SLA", "OLA"]).default("SLA"),
      id: id.optional().describe("SLA/OLA to update; omit to create"),
      slm: ref("SLM").optional().describe("Required to create"),
      name: z.string().min(1).max(255).optional(),
      target: z.enum(["tto", "ttr"]).optional().describe("tto = time to own, ttr = time to resolve"),
      value: z.number().int().min(1).max(100000).optional(),
      unit: z.enum(TIME_UNITS).optional(),
      end_of_working_day: z.boolean().optional().describe("Only for days or months: due at the end of the working day"),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_sla", async (b, a) =>
      planUpsertLevel(b, {
        kind: a.kind,
        id: a.id,
        slmId: await resolveRef(b, "SLM", a.slm),
        name: a.name,
        target: a.target,
        value: a.value,
        unit: a.unit,
        endOfWorkingDay: a.end_of_working_day,
      }),
    ),
  );

  add(
    "glpi_admin_calendar_hours",
    "Set working hours",
    "Replace a calendar's working hours for the given weekdays (other days stay as they are). Several ranges per " +
      "day are allowed (e.g. 08:00-12:00 and 14:00-18:00); list days in closed_days to remove their hours. Previewed and confirmed.",
    {
      calendar: ref("Calendar"),
      ranges: z.array(z.object({ day: weekday, begin: hhmm, end: hhmm })).max(50).default([]),
      closed_days: z.array(weekday).max(7).default([]),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_calendar_hours", async (b, a) => {
      if (!a.ranges.length && !a.closed_days.length) throw new Error("Give ranges and/or closed_days");
      return planCalendarHours(b, (await resolveRef(b, "Calendar", a.calendar))!, a.ranges, a.closed_days);
    }),
  );

  add(
    "glpi_admin_add_holiday",
    "Add a holiday",
    "Add a closed period (holiday) to a calendar, optionally repeating every year. Previewed and confirmed.",
    {
      calendar: ref("Calendar"),
      name: z.string().min(1).max(255),
      from: ymd,
      to: ymd,
      every_year: z.boolean().default(false),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_add_holiday", async (b, a) =>
      planAddHoliday(b, (await resolveRef(b, "Calendar", a.calendar))!, { name: a.name, from: a.from, to: a.to, everyYear: a.every_year }),
    ),
  );

  add(
    "glpi_admin_category",
    "Create or update an ITIL category",
    "Create an ITIL category or change it: name, parent, default technician group and technician, whether it is " +
      "offered for incidents and requests and in the self-service portal, and its code. Previewed and confirmed.",
    {
      id: id.optional().describe("Category to update; omit to create"),
      name: z.string().min(1).max(255).optional(),
      parent: ref("Parent category").optional(),
      comment: z.string().max(5000).optional(),
      tech_group: ref("Default technician group").optional(),
      technician: ref("Default technician").optional(),
      for_incidents: z.boolean().optional(),
      for_requests: z.boolean().optional(),
      visible_in_helpdesk: z.boolean().optional(),
      code: z.string().max(255).optional(),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_category", async (b, a) =>
      planUpsertCategory(b, {
        id: a.id,
        name: a.name,
        parentId: await resolveRef(b, "ITILCategory", a.parent),
        comment: a.comment,
        techGroupId: await resolveRef(b, "Group", a.tech_group),
        techUserId: await resolveRef(b, "User", a.technician),
        forIncidents: a.for_incidents,
        forRequests: a.for_requests,
        visibleInHelpdesk: a.visible_in_helpdesk,
        code: a.code,
      }),
    ),
  );

  add(
    "glpi_admin_group_member",
    "Add or remove a group member",
    "Add a user to a group (optionally as manager) or remove them. Group and user by name or ID. Previewed and confirmed.",
    {
      group: ref("Group"),
      user: ref("User"),
      action: z.enum(["add", "remove"]).default("add"),
      manager: z.boolean().optional(),
      confirm: confirmSchema,
    },
    admin,
    guarded(run, "glpi_admin_group_member", async (b, a) =>
      planGroupMember(b, (await resolveRef(b, "Group", a.group))!, (await resolveRef(b, "User", a.user))!, a.action, a.manager),
    ),
  );

  add(
    "glpi_admin_user_active",
    "Activate or deactivate a user",
    "Activate or deactivate a GLPI user (e.g. during offboarding). Profiles and permissions are never changed by " +
      "this server. Previewed and confirmed.",
    { user: ref("User"), active: z.boolean(), confirm: confirmSchema },
    admin,
    guarded(run, "glpi_admin_user_active", async (b, a) => planUserActive(b, (await resolveRef(b, "User", a.user))!, a.active)),
  );

  add(
    "glpi_admin_create_ticket_rule",
    "Create a ticket business rule",
    "Create a ticket rule: criteria (field, condition, value) and actions (field, action, value). Common fields: " +
      "name, content, itilcategories_id, _groups_id_requester, _users_id_requester, locations_id, urgency, type; " +
      "actions on _groups_id_assign, _users_id_assign, itilcategories_id, urgency, impact, priority, slas_id_ttr, slas_id_tto. " +
      "Values of user/group/category/location/SLA fields can be names. Created inactive by default so it can be " +
      "reviewed in GLPI first. Previewed and confirmed.",
    {
      name: z.string().min(1).max(255),
      description: z.string().max(5000).optional(),
      match: z.enum(["AND", "OR"]).default("AND"),
      when: z.enum(Object.keys(RULE_WHEN) as [keyof typeof RULE_WHEN, ...Array<keyof typeof RULE_WHEN>]).default("on_add"),
      active: z.boolean().default(false),
      entity_id: z.number().int().min(0).default(0),
      recursive: z.boolean().default(true),
      criteria: z
        .array(
          z.object({
            field: z.string().regex(/^[a-z_][a-z0-9_]*$/),
            condition: z.enum(Object.keys(RULE_CONDITIONS) as [keyof typeof RULE_CONDITIONS, ...Array<keyof typeof RULE_CONDITIONS>]),
            value: z.union([z.string().max(500), z.number()]),
          }),
        )
        .min(1)
        .max(20),
      actions: z
        .array(
          z.object({
            field: z.string().regex(/^[a-z_][a-z0-9_]*$/),
            action: z.enum(["assign", "append", "regex_result", "compute", "do_not_compute", "defaultfromuser", "fromuser", "fromitem", "add_validation", "delete"]).default("assign"),
            value: z.union([z.string().max(500), z.number()]),
          }),
        )
        .min(1)
        .max(20),
      confirm: confirmSchema,
    },
    write,
    guarded(run, "glpi_admin_create_ticket_rule", async (b, a) => {
      const byName = new Set(["is", "is_not", "under", "not_under"]);
      const criteria = [];
      for (const c of a.criteria) criteria.push({ ...c, value: await resolveRuleValue(b, c.field, c.value, byName.has(c.condition)) });
      const actions = [];
      for (const x of a.actions) actions.push({ ...x, value: await resolveRuleValue(b, x.field, x.value, ["assign", "append"].includes(x.action)) });
      return planCreateTicketRule(b, {
        name: a.name,
        description: a.description,
        match: a.match,
        when: a.when,
        active: a.active,
        entityId: a.entity_id,
        recursive: a.recursive,
        criteria,
        actions,
      });
    }),
  );

  add(
    "glpi_admin_rule_active",
    "Activate or deactivate a ticket rule",
    "Turn a ticket business rule on or off (rule_id from glpi_list_ticket_rules). Previewed and confirmed.",
    { rule_id: id, active: z.boolean(), confirm: confirmSchema },
    admin,
    guarded(run, "glpi_admin_rule_active", (b, a) => planRuleActive(b, a.rule_id, a.active)),
  );
}
