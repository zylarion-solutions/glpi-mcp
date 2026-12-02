/**
 * Configuration (admin) operations: service levels (SLM/SLA/OLA), calendars,
 * ITIL categories, group membership, user activation, ticket business rules,
 * bulk ticket updates and deletes.
 *
 * Every operation is computed as a Plan first: a human-readable preview of the
 * changes ("before -> after") plus the state it was computed from. Tools only
 * apply a plan after the user confirms it (see confirm.ts). Implemented on the
 * legacy API's generic item endpoints (GLPI 9.5+), verified against GLPI 10.0.
 */
import { canonical } from "./confirm.js";
import type { GlpiBackend } from "./glpi/types.js";
import { UnsupportedFeatureError } from "./glpi/types.js";

export interface Change {
  action: "create" | "update" | "delete" | "link" | "unlink";
  target: string;
  field?: string;
  before?: unknown;
  after?: unknown;
}

export interface Plan {
  summary: string;
  changes: Change[];
  /** What the preview was computed from; part of the confirmation binding. */
  state: unknown;
  apply: () => Promise<unknown>;
}

// ------------------------------------------------------------------ constants

/** SLM::TTR = 0, SLM::TTO = 1. */
export const LEVEL_TARGET = { ttr: 0, tto: 1 } as const;
export const TIME_UNITS = ["minute", "hour", "day", "month"] as const;
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** Rule::PATTERN_* (GLPI 10). */
export const RULE_CONDITIONS = {
  is: 0,
  is_not: 1,
  contains: 2,
  not_contains: 3,
  begins_with: 4,
  ends_with: 5,
  regex_match: 6,
  regex_not_match: 7,
  exists: 8,
  not_exists: 9,
  under: 11,
  not_under: 12,
} as const;
export type RuleConditionName = keyof typeof RULE_CONDITIONS;
const CONDITION_NAMES = Object.fromEntries(Object.entries(RULE_CONDITIONS).map(([k, v]) => [v, k])) as Record<number, string>;

/** RuleTicket::ONADD = 1, ONUPDATE = 2 (bit mask). */
export const RULE_WHEN = { on_add: 1, on_update: 2, both: 3 } as const;

/** Rule criteria / action fields whose values are IDs of another itemtype (names are resolved). */
export const RULE_FIELD_ITEMTYPE: Record<string, string> = {
  itilcategories_id: "ITILCategory",
  _groups_id_requester: "Group",
  _groups_id_of_requester: "Group",
  _groups_id_assign: "Group",
  _groups_id_observer: "Group",
  _groups_id_of_item: "Group",
  groups_id_validate: "Group",
  _users_id_requester: "User",
  _users_id_assign: "User",
  _users_id_observer: "User",
  users_id_recipient: "User",
  users_id_validate: "User",
  locations_id: "Location",
  _locations_id_of_requester: "Location",
  _locations_id_of_item: "Location",
  entities_id: "Entity",
  requesttypes_id: "RequestType",
  _suppliers_id_assign: "Supplier",
  slas_id_ttr: "SLA",
  slas_id_tto: "SLA",
  olas_id_ttr: "OLA",
  olas_id_tto: "OLA",
};

/** Itemtypes treated as configuration: generic create/update/delete need GLPI_ALLOW_ADMIN and a confirmation. */
const ADMIN_ITEMTYPES = new Set([
  "SLM", "SLA", "OLA", "SlaLevel", "OlaLevel", "SlaLevelAction", "OlaLevelAction", "SlaLevelCriteria", "OlaLevelCriteria",
  "Calendar", "CalendarSegment", "Holiday", "Calendar_Holiday",
  "ITILCategory", "Group", "Group_User", "User", "UserEmail", "Entity", "RequestType", "SolutionType", "TaskCategory",
  "TicketTemplate", "ChangeTemplate", "ProblemTemplate",
  "Notification", "NotificationTemplate", "NotificationTemplateTranslation", "Notification_NotificationTemplate", "NotificationTarget",
  "FieldUnicity", "Blacklist", "ITILFollowupTemplate", "TaskTemplate", "SolutionTemplate", "ITILValidationTemplate",
]);

/**
 * Never changed through this server: permissions, authentication, credentials, outbound integrations and
 * system settings. Includes every rule family except ticket rules (e.g. RuleRight assigns profiles at login).
 */
const BLOCKED_ITEMTYPES = new Set([
  "Profile", "ProfileRight", "Profile_User", "Config", "AuthLDAP", "AuthLdapReplicate", "AuthMail", "APIClient",
  "MailCollector", "CronTask", "Plugin", "OAuthClient", "Session", "SavedSearch_Alert",
  "Webhook", "QueuedNotification", "QueuedWebhook", "SNMPCredential", "Link", "Link_Itemtype", "ManualLink",
  "RuleCriteria", "RuleAction", // written only by glpi_admin_create_ticket_rule, which creates ticket rules
].map((t) => t.toLowerCase()));

const ADMIN_LOWER = new Set([...ADMIN_ITEMTYPES].map((t) => t.toLowerCase()));

export type ItemtypeClass = "blocked" | "admin" | "regular";

/**
 * GLPI resolves class names without regard to case ("user" works like "User"),
 * so the classification must not depend on it either.
 */
export function classifyItemtype(itemtype: string): ItemtypeClass {
  const t = itemtype.toLowerCase();
  if (BLOCKED_ITEMTYPES.has(t)) return "blocked";
  if (t.startsWith("rule")) return t === "ruleticket" ? "admin" : "blocked";
  if (ADMIN_LOWER.has(t) || /^(ticket|change|problem)template/.test(t)) return "admin";
  return "regular";
}

/**
 * Fields never written through generic tools, on any itemtype: credentials,
 * tokens, authentication source, and profile/entity assignment (User creates
 * Profile_User records from _profiles_id / _entities_id).
 */
const SENSITIVE_FIELD = /pass(word)?|token|secret|^_?profiles?_id$|^_entities_id$|^_?is_recursive_profile|^authtype$|^auths_id$|user_dn|^_ldap|^_reset/i;

export function assertSafeFields(itemtype: string, fields: Record<string, unknown>) {
  const bad = Object.keys(fields).filter((k) => SENSITIVE_FIELD.test(k));
  if (bad.length) {
    throw new Error(
      `Refused: ${bad.join(", ")} on ${itemtype} (credentials, tokens, authentication or profile assignment) ` +
        "cannot be written through this server. Use GLPI directly.",
    );
  }
}

// -------------------------------------------------------------------- helpers

function requireLegacy(b: GlpiBackend, feature: string) {
  if (b.kind !== "legacy") throw new UnsupportedFeatureError(feature);
}

async function rawItem(b: GlpiBackend, itemtype: string, id: number): Promise<Record<string, unknown>> {
  const res = (await b.rawGet(`${itemtype}/${id}`)) as { body: Record<string, unknown> };
  return res.body ?? {};
}

async function rawList(b: GlpiBackend, path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const res = (await b.rawGet(path, query)) as { body: unknown };
  return Array.isArray(res.body) ? (res.body as Record<string, unknown>[]) : [];
}

const label = (itemtype: string, item: Record<string, unknown> | undefined, id: number) =>
  `${itemtype} ${id}${item?.name ? ` "${String(item.name)}"` : ""}`;

const same = (a: unknown, b: unknown) =>
  a !== null && typeof a === "object" || b !== null && typeof b === "object"
    ? canonical(a ?? null) === canonical(b ?? null)
    : String(a ?? "") === String(b ?? "");

/** Fields that would really change, as Changes. */
export function diff(target: string, before: Record<string, unknown>, after: Record<string, unknown>): Change[] {
  return Object.entries(after)
    .filter(([k, v]) => v !== undefined && !same(before[k], v))
    .map(([field, v]) => ({ action: "update" as const, target, field, before: before[field] ?? null, after: v }));
}

function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

const bit = (v: boolean | undefined) => (v === undefined ? undefined : v ? 1 : 0);

function createdId(result: unknown): number {
  const id = Number((result as { id?: unknown })?.id);
  if (!Number.isFinite(id) || id <= 0) throw new Error(`GLPI did not return the new item's id: ${JSON.stringify(result).slice(0, 200)}`);
  return id;
}

/** Generic plan to create or update one item. */
function upsertPlan(b: GlpiBackend, itemtype: string, id: number | undefined, fields: Record<string, unknown>, before?: Record<string, unknown>): Plan {
  const clean = defined(fields);
  if (id === undefined) {
    if (!Object.keys(clean).length) throw new Error("Nothing to create: give the fields");
    return {
      summary: `Create ${itemtype}${clean.name ? ` "${String(clean.name)}"` : ""}`,
      changes: Object.entries(clean).map(([field, after]) => ({ action: "create", target: itemtype, field, after })),
      state: null,
      apply: () => b.createItem(itemtype, clean),
    };
  }
  const changes = diff(label(itemtype, before, id), before ?? {}, clean);
  return {
    summary: changes.length ? `Update ${label(itemtype, before, id)}: ${changes.length} field(s)` : `No change: ${label(itemtype, before, id)} already matches`,
    changes,
    state: before,
    apply: async () => (changes.length ? b.updateItem(itemtype, id, Object.fromEntries(changes.map((c) => [c.field!, c.after]))) : { unchanged: true }),
  };
}

// ------------------------------------------------------------- service levels

export function describeLevel(l: Record<string, unknown>): string {
  const n = Number(l.number_time);
  const unit = String(l.definition_time ?? "");
  return `${n} ${unit}${n === 1 ? "" : "s"}${Number(l.end_of_working_day) ? " (to end of working day)" : ""}`;
}

export async function listServiceLevels(b: GlpiBackend) {
  requireLegacy(b, "Service level configuration");
  const range = { range: "0-999" };
  const [slms, slas, olas, calendars] = await Promise.all([
    rawList(b, "SLM", range),
    rawList(b, "SLA", range),
    rawList(b, "OLA", range),
    rawList(b, "Calendar", range).catch(() => []),
  ]);
  const calendarName = new Map(calendars.map((c) => [Number(c.id), String(c.name)]));
  const level = (l: Record<string, unknown>) => ({
    id: Number(l.id),
    name: l.name,
    target: Number(l.type) === LEVEL_TARGET.tto ? "time to own" : "time to resolve",
    time: describeLevel(l),
    number_time: Number(l.number_time),
    definition_time: l.definition_time,
  });
  return slms.map((m) => ({
    slm_id: Number(m.id),
    name: m.name,
    calendar: Number(m.use_ticket_calendar)
      ? "ticket's calendar"
      : Number(m.calendars_id)
        ? (calendarName.get(Number(m.calendars_id)) ?? `Calendar ${m.calendars_id}`)
        : "24/7 (no calendar)",
    slas: slas.filter((l) => Number(l.slms_id) === Number(m.id)).map(level),
    olas: olas.filter((l) => Number(l.slms_id) === Number(m.id)).map(level),
  }));
}

export interface SlmInput {
  id?: number;
  name?: string;
  calendarId?: number;
  useTicketCalendar?: boolean;
  comment?: string;
  entityId?: number;
  recursive?: boolean;
}

export async function planUpsertSlm(b: GlpiBackend, a: SlmInput): Promise<Plan> {
  requireLegacy(b, "Service level configuration");
  if (a.id === undefined && !a.name) throw new Error("A new service level (SLM) needs a name");
  const before = a.id !== undefined ? await rawItem(b, "SLM", a.id) : undefined;
  return upsertPlan(b, "SLM", a.id, {
    name: a.name,
    calendars_id: a.calendarId,
    use_ticket_calendar: bit(a.useTicketCalendar),
    comment: a.comment,
    entities_id: a.entityId,
    is_recursive: bit(a.recursive),
  }, before);
}

export interface LevelInput {
  kind: "SLA" | "OLA";
  id?: number;
  slmId?: number;
  name?: string;
  target?: "tto" | "ttr";
  value?: number;
  unit?: (typeof TIME_UNITS)[number];
  endOfWorkingDay?: boolean;
}

export async function planUpsertLevel(b: GlpiBackend, a: LevelInput): Promise<Plan> {
  requireLegacy(b, "Service level configuration");
  const before = a.id !== undefined ? await rawItem(b, a.kind, a.id) : undefined;
  if (a.id === undefined && (a.slmId === undefined || !a.name || !a.target || a.value === undefined || !a.unit)) {
    throw new Error(`A new ${a.kind} needs slm, name, target, value and unit`);
  }
  const unit = a.unit ?? (before?.definition_time as string | undefined);
  if (a.endOfWorkingDay && unit !== "day" && unit !== "month") {
    throw new Error("end_of_working_day only applies to durations in days or months");
  }
  const plan = upsertPlan(b, a.kind, a.id, {
    name: a.name,
    slms_id: a.slmId,
    type: a.target === undefined ? undefined : LEVEL_TARGET[a.target],
    number_time: a.value,
    definition_time: a.unit,
    end_of_working_day: bit(a.endOfWorkingDay),
  }, before);
  if (a.id === undefined) {
    plan.summary = `Create ${a.kind} "${a.name}": ${a.target === "tto" ? "time to own" : "time to resolve"} ${a.value} ${a.unit}(s)`;
  }
  return plan;
}

// ------------------------------------------------------------------ calendars

const hhmm = (t: unknown) => String(t ?? "").slice(0, 5);

export async function getCalendar(b: GlpiBackend, id: number) {
  requireLegacy(b, "Calendars");
  const [cal, segments, links] = await Promise.all([
    rawItem(b, "Calendar", id),
    rawList(b, `Calendar/${id}/CalendarSegment`),
    rawList(b, `Calendar/${id}/Calendar_Holiday`).catch(() => []),
  ]);
  const holidays = await Promise.all(
    links.map(async (l) => {
      const h = await rawItem(b, "Holiday", Number(l.holidays_id)).catch(() => ({}) as Record<string, unknown>);
      return { holiday_id: Number(l.holidays_id), name: h.name, from: h.begin_date, to: h.end_date, every_year: Boolean(Number(h.is_perpetual)) };
    }),
  );
  return {
    calendar_id: id,
    name: cal.name,
    hours: WEEKDAYS.map((day, n) => ({
      day,
      ranges: segments
        .filter((s) => Number(s.day) === n)
        .map((s) => `${hhmm(s.begin)}-${hhmm(s.end)}`)
        .sort(),
    })),
    holidays,
  };
}

export interface DayHours {
  day: (typeof WEEKDAYS)[number];
  /** "HH:MM" */
  begin: string;
  end: string;
}

export async function planCalendarHours(b: GlpiBackend, calendarId: number, ranges: DayHours[], closedDays: Array<(typeof WEEKDAYS)[number]>): Promise<Plan> {
  requireLegacy(b, "Calendars");
  for (const r of ranges) {
    if (!/^\d{2}:\d{2}$/.test(r.begin) || !/^\d{2}:\d{2}$/.test(r.end) || r.end <= r.begin) {
      throw new Error(`Invalid range for ${r.day}: ${r.begin}-${r.end} (use HH:MM, end after begin)`);
    }
  }
  const touched = new Set([...ranges.map((r) => r.day), ...closedDays]);
  for (const day of touched) {
    const mine = ranges.filter((r) => r.day === day).sort((x, y) => x.begin.localeCompare(y.begin));
    for (let i = 1; i < mine.length; i++) {
      if (mine[i].begin < mine[i - 1].end) throw new Error(`Ranges overlap on ${day}: ${mine[i - 1].begin}-${mine[i - 1].end} and ${mine[i].begin}-${mine[i].end}`);
    }
  }
  const cal = await rawItem(b, "Calendar", calendarId);
  const existing = await rawList(b, `Calendar/${calendarId}/CalendarSegment`);
  const target = label("Calendar", cal, calendarId);
  const dayNum = (d: string) => WEEKDAYS.indexOf(d as (typeof WEEKDAYS)[number]);
  const toRemove = existing.filter((s) => touched.has(WEEKDAYS[Number(s.day)]));
  const changes: Change[] = [
    ...toRemove.map((s) => ({ action: "unlink" as const, target, field: WEEKDAYS[Number(s.day)], before: `${hhmm(s.begin)}-${hhmm(s.end)}` })),
    ...ranges.map((r) => ({ action: "link" as const, target, field: r.day, after: `${r.begin}-${r.end}` })),
  ];
  return {
    summary: `Set working hours of ${target} for ${[...touched].join(", ")}`,
    changes,
    state: existing.map((s) => [s.id, s.day, s.begin, s.end]),
    apply: async () => {
      // GLPI refuses overlapping ranges, so old ranges go first; on any failure the old hours are restored.
      const removed: Record<string, unknown>[] = [];
      const created: number[] = [];
      try {
        for (const s of toRemove) {
          await b.deleteItem("CalendarSegment", Number(s.id), true);
          removed.push(s);
        }
        for (const r of ranges) {
          created.push(
            createdId(await b.createItem("CalendarSegment", { calendars_id: calendarId, day: dayNum(r.day), begin: `${r.begin}:00`, end: `${r.end}:00` })),
          );
        }
      } catch (err) {
        const notRestored: string[] = [];
        for (const id of created) await b.deleteItem("CalendarSegment", id, true).catch(() => notRestored.push(`remove new range ${id}`));
        for (const s of removed) {
          await b
            .createItem("CalendarSegment", { calendars_id: calendarId, day: Number(s.day), begin: s.begin, end: s.end })
            .catch(() => notRestored.push(`${WEEKDAYS[Number(s.day)]} ${hhmm(s.begin)}-${hhmm(s.end)}`));
        }
        throw new Error(
          `Working hours were not changed: ${(err as Error).message}.` +
            (notRestored.length ? ` Could not restore: ${notRestored.join(", ")} - check the calendar in GLPI.` : " The previous hours were restored."),
        );
      }
      return { removed: removed.length, added: created.length };
    },
  };
}

export async function planAddHoliday(
  b: GlpiBackend,
  calendarId: number,
  h: { name: string; from: string; to: string; everyYear: boolean },
): Promise<Plan> {
  requireLegacy(b, "Calendars");
  if (h.to < h.from) throw new Error("'to' must be on or after 'from'");
  const cal = await rawItem(b, "Calendar", calendarId);
  const target = label("Calendar", cal, calendarId);
  return {
    summary: `Add holiday "${h.name}" (${h.from} to ${h.to}${h.everyYear ? ", every year" : ""}) to ${target}`,
    changes: [{ action: "link", target, field: "holiday", after: `${h.name}: ${h.from} - ${h.to}` }],
    state: { calendar: calendarId, date_mod: cal.date_mod },
    apply: async () => {
      const holidayId = createdId(
        await b.createItem("Holiday", { name: h.name, begin_date: h.from, end_date: h.to, is_perpetual: h.everyYear ? 1 : 0 }),
      );
      await b.createItem("Calendar_Holiday", { calendars_id: calendarId, holidays_id: holidayId });
      return { holiday_id: holidayId };
    },
  };
}

// --------------------------------------------------------- categories, groups

export interface CategoryInput {
  id?: number;
  name?: string;
  parentId?: number;
  comment?: string;
  techGroupId?: number;
  techUserId?: number;
  forIncidents?: boolean;
  forRequests?: boolean;
  visibleInHelpdesk?: boolean;
  code?: string;
}

export async function planUpsertCategory(b: GlpiBackend, a: CategoryInput): Promise<Plan> {
  requireLegacy(b, "Category configuration");
  if (a.id === undefined && !a.name) throw new Error("A new category needs a name");
  const before = a.id !== undefined ? await rawItem(b, "ITILCategory", a.id) : undefined;
  return upsertPlan(b, "ITILCategory", a.id, {
    name: a.name,
    itilcategories_id: a.parentId,
    comment: a.comment,
    groups_id: a.techGroupId,
    users_id: a.techUserId,
    is_incident: bit(a.forIncidents),
    is_request: bit(a.forRequests),
    is_helpdeskvisible: bit(a.visibleInHelpdesk),
    code: a.code,
  }, before);
}

export async function listGroupMembers(b: GlpiBackend, groupId: number) {
  requireLegacy(b, "Group membership");
  const links = await rawList(b, `Group/${groupId}/Group_User`, { expand_dropdowns: true });
  return links.map((l) => ({ link_id: Number(l.id), user: l.users_id, manager: Boolean(Number(l.is_manager)), delegatee: Boolean(Number(l.is_userdelegate)) }));
}

export async function planGroupMember(
  b: GlpiBackend,
  groupId: number,
  userId: number,
  action: "add" | "remove",
  isManager?: boolean,
): Promise<Plan> {
  requireLegacy(b, "Group membership");
  const [group, user, links] = await Promise.all([
    rawItem(b, "Group", groupId),
    rawItem(b, "User", userId),
    rawList(b, `Group/${groupId}/Group_User`),
  ]);
  const link = links.find((l) => Number(l.users_id) === userId);
  const target = label("Group", group, groupId);
  const who = label("User", user, userId);
  const state = links.map((l) => [l.id, l.users_id, l.is_manager]);
  if (action === "remove") {
    return {
      summary: link ? `Remove ${who} from ${target}` : `No change: ${who} is not in ${target}`,
      changes: link ? [{ action: "unlink", target, field: "member", before: who }] : [],
      state,
      apply: async () => (link ? b.deleteItem("Group_User", Number(link.id), true) : { unchanged: true }),
    };
  }
  if (link) {
    const changes = isManager === undefined ? [] : diff(`${who} in ${target}`, link, { is_manager: bit(isManager) });
    return {
      summary: changes.length ? `Change ${who}'s role in ${target}` : `No change: ${who} is already in ${target}`,
      changes,
      state,
      apply: async () => (changes.length ? b.updateItem("Group_User", Number(link.id), { is_manager: bit(isManager) }) : { unchanged: true }),
    };
  }
  return {
    summary: `Add ${who} to ${target}${isManager ? " as manager" : ""}`,
    changes: [{ action: "link", target, field: "member", after: who }],
    state,
    apply: () => b.createItem("Group_User", { groups_id: groupId, users_id: userId, is_manager: isManager ? 1 : 0 }),
  };
}

export async function planUserActive(b: GlpiBackend, userId: number, active: boolean): Promise<Plan> {
  requireLegacy(b, "User administration");
  const before = await rawItem(b, "User", userId);
  const plan = upsertPlan(b, "User", userId, { is_active: active ? 1 : 0 }, before);
  if (plan.changes.length) plan.summary = `${active ? "Activate" : "Deactivate"} ${label("User", before, userId)}`;
  return plan;
}

// ---------------------------------------------------------------------- rules

export async function listTicketRules(b: GlpiBackend, activeOnly: boolean) {
  requireLegacy(b, "Business rules");
  const [rules, criteria, actions] = await Promise.all([
    rawList(b, "RuleTicket", { range: "0-999", sort: "ranking", order: "ASC" }),
    rawList(b, "RuleCriteria", { range: "0-4999" }),
    rawList(b, "RuleAction", { range: "0-4999" }),
  ]);
  return rules
    .filter((r) => !activeOnly || Number(r.is_active))
    .map((r) => ({
      rule_id: Number(r.id),
      name: r.name,
      active: Boolean(Number(r.is_active)),
      ranking: Number(r.ranking),
      match: r.match,
      when: Number(r.condition) === 3 ? "on add and on update" : Number(r.condition) === 2 ? "on update" : "on add",
      description: r.description || undefined,
      criteria: criteria
        .filter((c) => Number(c.rules_id) === Number(r.id))
        .map((c) => ({ field: c.criteria, condition: CONDITION_NAMES[Number(c.condition)] ?? Number(c.condition), value: c.pattern })),
      actions: actions
        .filter((a) => Number(a.rules_id) === Number(r.id))
        .map((a) => ({ field: a.field, action: a.action_type, value: a.value })),
    }));
}

export interface RuleInput {
  name: string;
  description?: string;
  match: "AND" | "OR";
  when: keyof typeof RULE_WHEN;
  active: boolean;
  entityId: number;
  recursive: boolean;
  criteria: Array<{ field: string; condition: RuleConditionName; value: string | number }>;
  actions: Array<{ field: string; action: string; value: string | number }>;
}

export async function planCreateTicketRule(b: GlpiBackend, r: RuleInput): Promise<Plan> {
  requireLegacy(b, "Business rules");
  if (!r.criteria.length) throw new Error("A rule needs at least one criterion");
  if (!r.actions.length) throw new Error("A rule needs at least one action");
  const changes: Change[] = [
    { action: "create", target: "RuleTicket", field: "rule", after: `${r.name} (${r.match}, ${r.when}, ${r.active ? "active" : "inactive"})` },
    ...r.criteria.map((c) => ({ action: "create" as const, target: "criterion", field: c.field, after: `${c.condition} ${c.value}` })),
    ...r.actions.map((a) => ({ action: "create" as const, target: "action", field: a.field, after: `${a.action} ${a.value}` })),
  ];
  return {
    summary: `Create ticket rule "${r.name}" with ${r.criteria.length} criteria and ${r.actions.length} actions, ${r.active ? "active" : "inactive"}`,
    changes,
    state: null,
    apply: async () => {
      // Created inactive, completed, then activated: a half-built rule never runs.
      const ruleId = createdId(
        await b.createItem("RuleTicket", {
          name: r.name,
          description: r.description ?? "",
          match: r.match,
          condition: RULE_WHEN[r.when],
          is_active: 0,
          entities_id: r.entityId,
          is_recursive: r.recursive ? 1 : 0,
          sub_type: "RuleTicket",
        }),
      );
      try {
        for (const c of r.criteria) {
          await b.createItem("RuleCriteria", { rules_id: ruleId, criteria: c.field, condition: RULE_CONDITIONS[c.condition], pattern: c.value });
        }
        for (const a of r.actions) {
          await b.createItem("RuleAction", { rules_id: ruleId, action_type: a.action, field: a.field, value: a.value });
        }
        if (r.active) await b.updateItem("RuleTicket", ruleId, { is_active: 1 });
      } catch (err) {
        await b.deleteItem("RuleTicket", ruleId, true).catch(() => undefined);
        throw new Error(`The rule could not be completed and was removed: ${(err as Error).message}`);
      }
      return { rule_id: ruleId, active: r.active };
    },
  };
}

export async function planRuleActive(b: GlpiBackend, ruleId: number, active: boolean): Promise<Plan> {
  requireLegacy(b, "Business rules");
  const before = await rawItem(b, "RuleTicket", ruleId);
  const plan = upsertPlan(b, "RuleTicket", ruleId, { is_active: active ? 1 : 0 }, before);
  if (plan.changes.length) plan.summary = `${active ? "Activate" : "Deactivate"} ${label("rule", before, ruleId)}`;
  return plan;
}

// ----------------------------------------------------------- bulk and deletes

export const BULK_TICKET_FIELDS = ["status", "urgency", "impact", "priority", "itilcategories_id", "locations_id", "type"] as const;

export async function planBulkTicketUpdate(b: GlpiBackend, ids: number[], fields: Record<string, unknown>): Promise<Plan> {
  requireLegacy(b, "Bulk updates");
  const clean = defined(fields);
  if (!Object.keys(clean).length) throw new Error("Nothing to update: give at least one field");
  const unique = [...new Set(ids)];
  const befores: Array<[number, Record<string, unknown>]> = [];
  for (let i = 0; i < unique.length; i += 10) {
    const chunk = unique.slice(i, i + 10);
    befores.push(...(await Promise.all(chunk.map(async (id) => [id, await rawItem(b, "Ticket", id)] as [number, Record<string, unknown>]))));
  }
  const perTicket = befores.map(([id, before]) => ({ id, before, changes: diff(label("Ticket", before, id), before, clean) }));
  const toChange = perTicket.filter((t) => t.changes.length);
  return {
    summary: `Update ${toChange.length} of ${unique.length} tickets (${Object.keys(clean).join(", ")})`,
    changes: toChange.flatMap((t) => t.changes),
    state: befores.map(([id, before]) => [id, before.date_mod]),
    apply: async () => {
      const results: Array<{ id: number; ok: boolean; error?: string }> = [];
      for (const t of toChange) {
        try {
          await b.updateItem("Ticket", t.id, Object.fromEntries(t.changes.map((c) => [c.field!, c.after])));
          results.push({ id: t.id, ok: true });
        } catch (err) {
          results.push({ id: t.id, ok: false, error: (err as Error).message });
        }
      }
      return { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) };
    },
  };
}

export async function planDelete(b: GlpiBackend, itemtype: string, id: number, purge: boolean): Promise<Plan> {
  requireLegacy(b, "Previewing deletes");
  const before = await rawItem(b, itemtype, id);
  return {
    summary: `${purge ? "Permanently delete" : "Move to trash"} ${label(itemtype, before, id)}`,
    changes: [{ action: "delete", target: label(itemtype, before, id), before: purge ? "exists" : "active", after: purge ? "purged" : "in trash" }],
    state: { id: before.id, date_mod: before.date_mod },
    apply: () => b.deleteItem(itemtype, id, purge),
  };
}

export async function planGenericWrite(
  b: GlpiBackend,
  itemtype: string,
  id: number | undefined,
  fields: Record<string, unknown>,
): Promise<Plan> {
  requireLegacy(b, "Previewing configuration changes");
  assertSafeFields(itemtype, fields);
  const before = id !== undefined ? await rawItem(b, itemtype, id) : undefined;
  return upsertPlan(b, itemtype, id, fields, before);
}
