import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  classifyItemtype,
  listServiceLevels,
  listTicketRules,
  planBulkTicketUpdate,
  planCalendarHours,
  planCreateTicketRule,
  planGroupMember,
  planUpsertLevel,
} from "../src/admin.js";
import { canonical, ConfirmationStore } from "../src/confirm.js";
import { BackendProvider } from "../src/glpi/factory.js";
import { LegacyBackend } from "../src/glpi/legacy.js";
import { createServer } from "../src/server.js";
import { config, mockFetch, type Call } from "./helpers.js";

/** A tiny stateful GLPI: items per itemtype, sub-item lists by foreign key, create/update/delete. */
function fakeGlpi(seed: Record<string, Array<Record<string, unknown>>> = {}) {
  const db = new Map<string, Map<number, Record<string, unknown>>>();
  let nextId = 1000;
  for (const [t, rows] of Object.entries(seed)) db.set(t, new Map(rows.map((r) => [Number(r.id), { ...r }])));
  const table = (t: string) => db.get(t) ?? db.set(t, new Map()).get(t)!;
  const FK: Record<string, string> = { Calendar: "calendars_id", Group: "groups_id", Rule: "rules_id", RuleTicket: "rules_id" };
  const writes: Call[] = [];
  const mock = mockFetch((c) => {
    const p = c.url.pathname.replace("/apirest.php/", "");
    if (p === "initSession") return { body: { session_token: "s" } };
    if (p === "getFullSession") return { body: { session: { glpiID: 7, glpiname: "admin", glpigroups: [] } } };
    if (p === "killSession") return { body: {} };
    const parts = p.split("/");
    if (c.method !== "GET") writes.push(c);
    if (c.method === "GET") {
      if (parts.length === 1) return { body: [...table(parts[0]).values()] };
      if (parts.length === 2) {
        const item = table(parts[0]).get(Number(parts[1]));
        return item ? { body: item } : { status: 404, body: ["ERROR_ITEM_NOT_FOUND", "not found"] };
      }
      if (parts.length === 3) {
        const fk = FK[parts[0]] ?? `${parts[0].toLowerCase()}s_id`;
        return { body: [...table(parts[2]).values()].filter((r) => Number(r[fk]) === Number(parts[1])) };
      }
    }
    if (c.method === "POST" && parts.length === 1) {
      const input = JSON.parse(c.body!).input;
      const id = nextId++;
      table(parts[0]).set(id, { id, ...input });
      return { status: 201, body: { id, message: "" } };
    }
    if (c.method === "PUT" && parts.length === 2) {
      const row = table(parts[0]).get(Number(parts[1]))!;
      Object.assign(row, JSON.parse(c.body!).input, { date_mod: `changed-${Date.now()}` });
      return { body: [{ [parts[1]]: true, message: "" }] };
    }
    if (c.method === "DELETE" && parts.length === 2) {
      table(parts[0]).delete(Number(parts[1]));
      return { body: [{ [parts[1]]: true, message: "" }] };
    }
    return undefined;
  });
  return { ...mock, db, table, writes };
}

const legacy = (f: ReturnType<typeof fakeGlpi>) => new LegacyBackend(config({ GLPI_USER_TOKEN: "ut" }), f.fetch);

describe("confirmation store", () => {
  it("binds a one-time code to the exact operation, whatever the key order", () => {
    const s = new ConfirmationStore();
    expect(canonical({ b: 1, a: { d: 2, c: [3, undefined] } })).toBe('{"a":{"c":[3,null],"d":2},"b":1}');
    const code = s.issue({ tool: "t", args: { a: 1, b: 2 } });
    expect(s.consume(code, { args: { b: 2, a: 1 }, tool: "t" })).toBe(true);
    expect(s.consume(code, { tool: "t", args: { a: 1, b: 2 } })).toBe(false); // used once
    const other = s.issue({ tool: "t", args: { a: 1 } });
    expect(s.consume(other, { tool: "t", args: { a: 2 } })).toBe(false); // different args burn it
    expect(s.consume(other, { tool: "t", args: { a: 1 } })).toBe(false);
  });

  it("expires codes after 10 minutes", () => {
    const s = new ConfirmationStore();
    const code = s.issue({ x: 1 }, "u", 0);
    expect(s.consume(code, { x: 1 }, 10 * 60 * 1000 + 1)).toBe(false);
  });

  it("caps pending codes per user without touching other users", () => {
    const s = new ConfirmationStore();
    const theirs = s.issue({ who: "b" }, "b", 0);
    const first = s.issue({ n: 0 }, "a", 0);
    for (let n = 1; n <= 20; n++) s.issue({ n }, "a", 0);
    expect(s.consume(first, { n: 0 }, 1)).toBe(false); // oldest of user a dropped
    expect(s.consume(theirs, { who: "b" }, 1)).toBe(true);
  });
});

describe("itemtype classes", () => {
  it("separates regular, configuration and blocked itemtypes", () => {
    expect(classifyItemtype("Computer")).toBe("regular");
    expect(classifyItemtype("Location")).toBe("regular");
    for (const t of ["SLA", "OLA", "Calendar", "ITILCategory", "Group_User", "User", "RuleTicket", "TicketTemplate"]) {
      expect(classifyItemtype(t)).toBe("admin");
    }
    for (const t of ["Profile", "Profile_User", "Config", "AuthLDAP", "APIClient", "MailCollector", "Webhook", "SNMPCredential", "Link"]) {
      expect(classifyItemtype(t)).toBe("blocked");
    }
  });

  it("ignores letter case, as GLPI does", () => {
    expect(classifyItemtype("user")).toBe("admin");
    expect(classifyItemtype("SLA".toLowerCase())).toBe("admin");
    expect(classifyItemtype("profile_user")).toBe("blocked");
    expect(classifyItemtype("PROFILE")).toBe("blocked");
  });

  it("blocks every rule family except ticket rules, and raw rule parts", () => {
    for (const t of ["RuleRight", "RuleRightParameter", "RuleMailCollector", "RuleImportAsset", "ruleright", "RuleCriteria", "RuleAction", "Rule"]) {
      expect(classifyItemtype(t)).toBe("blocked");
    }
    expect(classifyItemtype("ruleticket")).toBe("admin");
  });
});

describe("service levels", () => {
  const seed = {
    SLM: [{ id: 1, name: "Service Desk", calendars_id: 2, use_ticket_calendar: 0 }],
    SLA: [
      { id: 10, name: "P1 resolve", slms_id: 1, type: 0, number_time: 4, definition_time: "hour", end_of_working_day: 0 },
      { id: 11, name: "P1 own", slms_id: 1, type: 1, number_time: 15, definition_time: "minute", end_of_working_day: 0 },
    ],
    OLA: [{ id: 20, name: "L2 resolve", slms_id: 1, type: 0, number_time: 1, definition_time: "day", end_of_working_day: 1 }],
    Calendar: [{ id: 2, name: "Office hours" }],
  };

  it("lists SLMs with their calendar, SLAs and OLAs", async () => {
    const slms = await listServiceLevels(legacy(fakeGlpi(seed)));
    expect(slms[0]).toMatchObject({ slm_id: 1, name: "Service Desk", calendar: "Office hours" });
    expect(slms[0].slas.map((l) => [l.name, l.target, l.time])).toEqual([
      ["P1 resolve", "time to resolve", "4 hours"],
      ["P1 own", "time to own", "15 minutes"],
    ]);
    expect(slms[0].olas[0].time).toBe("1 day (to end of working day)");
  });

  it("previews only the fields that change, and checks units", async () => {
    const b = legacy(fakeGlpi(seed));
    const plan = await planUpsertLevel(b, { kind: "SLA", id: 10, value: 2, unit: "hour" });
    expect(plan.changes).toEqual([{ action: "update", target: 'SLA 10 "P1 resolve"', field: "number_time", before: 4, after: 2 }]);
    await expect(planUpsertLevel(b, { kind: "SLA", id: 10, unit: "hour", endOfWorkingDay: true })).rejects.toThrow(/days or months/);
    await expect(planUpsertLevel(b, { kind: "OLA", name: "x" })).rejects.toThrow(/needs slm, name, target, value and unit/);
    const create = await planUpsertLevel(b, { kind: "SLA", slmId: 1, name: "P2 resolve", target: "ttr", value: 8, unit: "hour" });
    expect(create.summary).toBe('Create SLA "P2 resolve": time to resolve 8 hour(s)');
  });
});

describe("calendars", () => {
  const seed = {
    Calendar: [{ id: 2, name: "Office hours" }],
    CalendarSegment: [
      { id: 1, calendars_id: 2, day: 1, begin: "08:00:00", end: "17:00:00" },
      { id: 2, calendars_id: 2, day: 2, begin: "08:00:00", end: "17:00:00" },
      { id: 3, calendars_id: 2, day: 6, begin: "09:00:00", end: "12:00:00" },
    ],
  };

  it("replaces the hours of the touched days only and closes days", async () => {
    const f = fakeGlpi(seed);
    const plan = await planCalendarHours(
      legacy(f),
      2,
      [
        { day: "monday", begin: "07:00", end: "12:00" },
        { day: "monday", begin: "13:00", end: "18:00" },
      ],
      ["saturday"],
    );
    expect(plan.changes).toEqual([
      { action: "unlink", target: 'Calendar 2 "Office hours"', field: "monday", before: "08:00-17:00" },
      { action: "unlink", target: 'Calendar 2 "Office hours"', field: "saturday", before: "09:00-12:00" },
      { action: "link", target: 'Calendar 2 "Office hours"', field: "monday", after: "07:00-12:00" },
      { action: "link", target: 'Calendar 2 "Office hours"', field: "monday", after: "13:00-18:00" },
    ]);
    await plan.apply();
    const left = [...f.table("CalendarSegment").values()].map((s) => [s.day, s.begin, s.end]);
    expect(left).toEqual([
      [2, "08:00:00", "17:00:00"],
      [1, "07:00:00", "12:00:00"],
      [1, "13:00:00", "18:00:00"],
    ]);
  });

  it("restores the previous hours when a new range is refused", async () => {
    const f = fakeGlpi(seed);
    let posts = 0;
    const failing: typeof f.fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/CalendarSegment") && ++posts === 2) {
        return new Response(JSON.stringify(["ERROR_GLPI_ADD", "refused"]), { status: 400 });
      }
      return f.fetch(input, init);
    };
    const b = new LegacyBackend(config({ GLPI_USER_TOKEN: "ut" }), failing);
    const plan = await planCalendarHours(
      b,
      2,
      [
        { day: "monday", begin: "07:00", end: "12:00" },
        { day: "monday", begin: "13:00", end: "18:00" },
      ],
      [],
    );
    await expect(plan.apply()).rejects.toThrow(/were not changed.*previous hours were restored/);
    const left = [...f.table("CalendarSegment").values()].map((s) => [s.day, s.begin, s.end]).sort();
    expect(left).toEqual([
      [1, "08:00:00", "17:00:00"],
      [2, "08:00:00", "17:00:00"],
      [6, "09:00:00", "12:00:00"],
    ]);
  });

  it("rejects overlapping or inverted ranges", async () => {
    const b = legacy(fakeGlpi(seed));
    await expect(
      planCalendarHours(b, 2, [{ day: "friday", begin: "08:00", end: "12:00" }, { day: "friday", begin: "11:00", end: "13:00" }], []),
    ).rejects.toThrow(/overlap on friday/);
    await expect(planCalendarHours(b, 2, [{ day: "friday", begin: "12:00", end: "08:00" }], [])).rejects.toThrow(/end after begin/);
  });
});

describe("groups", () => {
  const seed = {
    Group: [{ id: 4, name: "Service Desk" }],
    User: [{ id: 21, name: "ana" }, { id: 22, name: "mario" }],
    Group_User: [{ id: 50, groups_id: 4, users_id: 21, is_manager: 0 }],
  };

  it("adds, promotes and removes members, and says when nothing changes", async () => {
    const f = fakeGlpi(seed);
    const b = legacy(f);
    expect((await planGroupMember(b, 4, 21, "add")).changes).toEqual([]);
    const promote = await planGroupMember(b, 4, 21, "add", true);
    expect(promote.changes[0]).toMatchObject({ field: "is_manager", before: 0, after: 1 });
    const add = await planGroupMember(b, 4, 22, "add");
    expect(add.summary).toBe('Add User 22 "mario" to Group 4 "Service Desk"');
    await add.apply();
    const remove = await planGroupMember(b, 4, 21, "remove");
    await remove.apply();
    expect([...f.table("Group_User").values()].map((l) => l.users_id)).toEqual([22]);
  });
});

describe("ticket rules", () => {
  it("lists rules with readable criteria and actions", async () => {
    const f = fakeGlpi({
      RuleTicket: [{ id: 3, name: "VPN to network team", is_active: 1, ranking: 1, match: "AND", condition: 1 }],
      RuleCriteria: [{ id: 1, rules_id: 3, criteria: "name", condition: 2, pattern: "VPN" }],
      RuleAction: [{ id: 1, rules_id: 3, action_type: "assign", field: "_groups_id_assign", value: "9" }],
    });
    const rules = await listTicketRules(legacy(f), false);
    expect(rules[0]).toMatchObject({
      rule_id: 3,
      when: "on add",
      criteria: [{ field: "name", condition: "contains", value: "VPN" }],
      actions: [{ field: "_groups_id_assign", action: "assign", value: "9" }],
    });
  });

  it("creates the rule inactive, adds criteria and actions, then activates it", async () => {
    const f = fakeGlpi();
    const plan = await planCreateTicketRule(legacy(f), {
      name: "VPN to network team",
      match: "AND",
      when: "on_add",
      active: true,
      entityId: 0,
      recursive: true,
      criteria: [{ field: "name", condition: "contains", value: "VPN" }],
      actions: [{ field: "_groups_id_assign", action: "assign", value: 9 }],
    });
    await plan.apply();
    const sequence = f.writes.map((c) => `${c.method} ${c.url.pathname.replace("/apirest.php/", "")}`);
    expect(sequence).toEqual(["POST RuleTicket", "POST RuleCriteria", "POST RuleAction", "PUT RuleTicket/1000"]);
    expect(JSON.parse(f.writes[0].body!).input).toMatchObject({ is_active: 0, condition: 1, match: "AND", sub_type: "RuleTicket" });
    expect(JSON.parse(f.writes[1].body!).input).toEqual({ rules_id: 1000, criteria: "name", condition: 2, pattern: "VPN" });
    expect(f.table("RuleTicket").get(1000)!.is_active).toBe(1);
  });

  it("removes a half-built rule when a step fails", async () => {
    const f = fakeGlpi();
    const failing = mockFetch((c) => (c.url.pathname.endsWith("/RuleAction") ? { status: 400, body: ["ERROR", "bad action"] } : undefined));
    const fetchImpl = (async (input: any, init: any) => {
      if (String(input).endsWith("/RuleAction")) return failing.fetch(input, init);
      return f.fetch(input, init);
    }) as typeof fetch;
    const plan = await planCreateTicketRule(new LegacyBackend(config({ GLPI_USER_TOKEN: "ut" }), fetchImpl), {
      name: "x",
      match: "AND",
      when: "on_add",
      active: true,
      entityId: 0,
      recursive: true,
      criteria: [{ field: "name", condition: "contains", value: "x" }],
      actions: [{ field: "urgency", action: "assign", value: 5 }],
    });
    await expect(plan.apply()).rejects.toThrow(/could not be completed and was removed: .*bad action/);
    expect(f.table("RuleTicket").size).toBe(0);
  });
});

describe("bulk ticket updates", () => {
  it("previews only tickets that change and applies them one by one", async () => {
    const f = fakeGlpi({
      Ticket: [
        { id: 1, name: "a", urgency: 3, date_mod: "x" },
        { id: 2, name: "b", urgency: 5, date_mod: "x" },
      ],
    });
    const plan = await planBulkTicketUpdate(legacy(f), [1, 2, 2], { urgency: 5 });
    expect(plan.summary).toBe("Update 1 of 2 tickets (urgency)");
    expect(await plan.apply()).toEqual({ updated: 1, failed: [] });
    expect(f.table("Ticket").get(1)!.urgency).toBe(5);
  });
});

// --------------------------------------------------------------------- tools

async function client(f: ReturnType<typeof fakeGlpi>, env: Record<string, string> = {}) {
  const c = config({ GLPI_USER_TOKEN: "ut", GLPI_READ_ONLY: "false", GLPI_ALLOW_ADMIN: "true", ...env });
  const server = createServer(c, new BackendProvider(c, f.fetch));
  const cl = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), cl.connect(b)]);
  return cl;
}

const json = (res: any) => {
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text);
};

describe("admin tools", () => {
  const seed = () =>
    fakeGlpi({
      SLM: [{ id: 1, name: "Service Desk", calendars_id: 0, use_ticket_calendar: 0 }],
      SLA: [{ id: 10, name: "P1 resolve", slms_id: 1, type: 0, number_time: 4, definition_time: "hour", end_of_working_day: 0, date_mod: "v1" }],
      Profile: [{ id: 4, name: "Super-Admin" }],
      Location: [],
      User: [{ id: 21, name: "ana", is_active: 1, date_mod: "v1" }],
    });

  it("registers configuration tools only with GLPI_ALLOW_ADMIN, read tools always", async () => {
    const f = seed();
    const off = (await (await client(f, { GLPI_ALLOW_ADMIN: "false" })).listTools()).tools.map((t) => t.name);
    expect(off).toContain("glpi_list_service_levels");
    expect(off).toContain("glpi_bulk_update_tickets");
    expect(off).not.toContain("glpi_admin_sla");
    const on = (await (await client(f)).listTools()).tools.map((t) => t.name);
    for (const n of ["glpi_admin_slm", "glpi_admin_sla", "glpi_admin_calendar_hours", "glpi_admin_add_holiday", "glpi_admin_category", "glpi_admin_group_member", "glpi_admin_user_active", "glpi_admin_create_ticket_rule", "glpi_admin_rule_active"]) {
      expect(on).toContain(n);
    }
  });

  it("previews, then applies only with the matching one-time code", async () => {
    const f = seed();
    const cl = await client(f);
    const args = { id: 10, value: 2, unit: "hour" };
    const preview = json(await cl.callTool({ name: "glpi_admin_sla", arguments: args }));
    expect(preview).toMatchObject({ dry_run: true, summary: 'Update SLA 10 "P1 resolve": 1 field(s)' });
    expect(f.writes).toHaveLength(0);

    // Different arguments with that code: refused, and the code is spent.
    const tampered = (await cl.callTool({ name: "glpi_admin_sla", arguments: { ...args, value: 1, confirm: preview.confirmation } })) as any;
    expect(tampered.isError).toBe(true);
    expect(tampered.content[0].text).toMatch(/fresh preview/);

    const fresh = json(await cl.callTool({ name: "glpi_admin_sla", arguments: args }));
    const applied = json(await cl.callTool({ name: "glpi_admin_sla", arguments: { ...args, confirm: fresh.confirmation } }));
    expect(applied).toMatchObject({ applied: true });
    expect(f.table("SLA").get(10)!.number_time).toBe(2);
    const again = (await cl.callTool({ name: "glpi_admin_sla", arguments: { ...args, value: 3, confirm: fresh.confirmation } })) as any;
    expect(again.isError).toBe(true);
  });

  it("refuses a code when the item changed after the preview", async () => {
    const f = seed();
    const cl = await client(f);
    const preview = json(await cl.callTool({ name: "glpi_admin_user_active", arguments: { user: 21, active: false } }));
    f.table("User").get(21)!.date_mod = "edited-by-someone-else";
    const res = (await cl.callTool({ name: "glpi_admin_user_active", arguments: { user: 21, active: false, confirm: preview.confirmation } })) as any;
    expect(res.isError).toBe(true);
    expect(f.table("User").get(21)!.is_active).toBe(1);
  });

  it("gates generic writes: blocked, admin with preview, regular direct", async () => {
    const f = seed();
    const noAdmin = await client(f, { GLPI_ALLOW_ADMIN: "false" });
    const denied = (await noAdmin.callTool({ name: "glpi_update_item", arguments: { itemtype: "SLA", id: 10, fields: { number_time: 1 } } })) as any;
    expect(denied.content[0].text).toMatch(/GLPI_ALLOW_ADMIN/);

    const cl = await client(f);
    const blocked = (await cl.callTool({ name: "glpi_update_item", arguments: { itemtype: "Profile", id: 4, fields: { name: "x" } } })) as any;
    expect(blocked.content[0].text).toMatch(/cannot be changed through this server/);

    const preview = json(await cl.callTool({ name: "glpi_update_item", arguments: { itemtype: "SLA", id: 10, fields: { number_time: 1 } } }));
    expect(preview.dry_run).toBe(true);

    json(await cl.callTool({ name: "glpi_create_item", arguments: { itemtype: "Location", fields: { name: "Bogotá" } } }));
    expect([...f.table("Location").values()][0]).toMatchObject({ name: "Bogotá" });
  });

  it("refuses a code when what the preview resolved to changed", async () => {
    const f = seed();
    const cl = await client(f);
    const args = { id: 10, value: 2, unit: "hour" };
    const preview = json(await cl.callTool({ name: "glpi_admin_sla", arguments: args }));
    f.table("SLA").get(10)!.number_time = 3; // same date_mod, different current value
    const res = (await cl.callTool({ name: "glpi_admin_sla", arguments: { ...args, confirm: preview.confirmation } })) as any;
    expect(res.isError).toBe(true);
    expect(f.table("SLA").get(10)!.number_time).toBe(3);
  });

  it("never writes credentials, tokens or profile assignments, in any letter case", async () => {
    const f = seed();
    const cl = await client(f);
    for (const fields of [{ password: "x", password2: "x" }, { api_token: "x" }, { _profiles_id: 4, _entities_id: 0 }, { authtype: 1 }, { PassWord: "x" }]) {
      const res = (await cl.callTool({ name: "glpi_update_item", arguments: { itemtype: "user", id: 21, fields } })) as any;
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/cannot be written through this server/);
    }
    const create = (await cl.callTool({ name: "glpi_create_item", arguments: { itemtype: "Location", fields: { name: "x", personal_token: "t" } } })) as any;
    expect(create.isError).toBe(true);
    expect(f.writes).toHaveLength(0);
    const rule = (await cl.callTool({ name: "glpi_create_item", arguments: { itemtype: "RuleRight", fields: { name: "x" } } })) as any;
    expect(rule.content[0].text).toMatch(/cannot be changed through this server/);
  });

  it("always previews deletes", async () => {
    const f = fakeGlpi({ Computer: [{ id: 5, name: "PC-05", date_mod: "v1" }] });
    const cl = await client(f, { GLPI_ALLOW_DELETE: "true", GLPI_ALLOW_ADMIN: "false" });
    const preview = json(await cl.callTool({ name: "glpi_delete_item", arguments: { itemtype: "Computer", id: 5 } }));
    expect(preview.summary).toBe('Move to trash Computer 5 "PC-05"');
    expect(f.table("Computer").has(5)).toBe(true);
    json(await cl.callTool({ name: "glpi_delete_item", arguments: { itemtype: "Computer", id: 5, confirm: preview.confirmation } }));
    expect(f.table("Computer").has(5)).toBe(false);
  });
});

describe("raw GET paths", () => {
  it("refuses encoded parent paths and session endpoints", async () => {
    const b = legacy(fakeGlpi());
    for (const p of ["%2e%2e/apirest.php/getFullSession", "Ticket/%2E%2E/x", "killSession", "/apirest.php/KillSession", "changeActiveProfile?profiles_id=4", "Ticket%3Fx"]) {
      await expect(b.rawGet(p)).rejects.toThrow(/Invalid path|Session endpoints/);
    }
  });
});
