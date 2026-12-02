import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { BackendProvider } from "../src/glpi/factory.js";
import type { FetchLike } from "../src/glpi/http.js";
import { LegacyBackend } from "../src/glpi/legacy.js";
import { createServer } from "../src/server.js";
import { config, legacyGlpi, query, type Call, type MockResponse } from "./helpers.js";

const cfg = config({ GLPI_USER_TOKEN: "ut" });
const lastBody = (calls: Call[]) => JSON.parse(calls.at(-1)!.body!);

/** Search options as GLPI's listSearchOptions returns them (with a section header). */
const TICKET_OPTIONS = {
  common: "Características",
  "1": { name: "Título", table: "glpi_tickets", field: "name", datatype: "itemlink", uid: "Ticket.name", available_searchtypes: ["contains", "notcontains"] },
  "2": { name: "ID", table: "glpi_tickets", field: "id", datatype: "number", uid: "Ticket.id", available_searchtypes: ["contains", "equals"] },
  "12": { name: "Estado", table: "glpi_tickets", field: "status", datatype: "specific", uid: "Ticket.status", available_searchtypes: ["equals", "notequals"] },
  "15": { name: "Fecha de apertura", table: "glpi_tickets", field: "date", datatype: "datetime", uid: "Ticket.date", available_searchtypes: ["contains", "equals", "lessthan", "morethan"] },
  "19": { name: "Última actualización", table: "glpi_tickets", field: "date_mod", datatype: "datetime", uid: "Ticket.date_mod", available_searchtypes: ["lessthan", "morethan"] },
  "7": { name: "Categoría", table: "glpi_itilcategories", field: "completename", datatype: "dropdown", uid: "Ticket.ITILCategory.completename", available_searchtypes: ["contains", "equals", "under"] },
};

describe("myTasks", () => {
  it("lists my and my groups' to-do tasks, planned first, with exact filtering", async () => {
    const { fetch, calls } = legacyGlpi((c) =>
      c.url.pathname.endsWith("/TicketTask")
        ? {
            body: [
              { id: 1, tickets_id: 10, state: 1, users_id_tech: 7, content: "<p>Call user</p>", _keys_names: { tickets_id: "VPN down" } },
              { id: 2, tickets_id: 11, state: 1, users_id_tech: 0, groups_id_tech: 4, begin: "2026-12-03 09:00:00", end: "2026-12-03 10:00:00" },
              { id: 3, tickets_id: 12, state: 1, users_id_tech: 17 }, // LIKE match on 7, not mine
              { id: 4, tickets_id: 13, state: 2, users_id_tech: 7 }, // done
            ],
          }
        : undefined,
    );
    const tasks = await new LegacyBackend(cfg, fetch).myTasks({ itilType: "Ticket", includeGroups: true, states: [1], limit: 10 });
    expect(tasks.map((t) => t.task_id)).toEqual([2, 1]);
    expect(tasks[1]).toMatchObject({ item_id: 10, item_name: "VPN down", state: "to do", content: "Call user" });
    expect(query(calls.at(-1)!)).toContain("searchText[state]=1");
    expect(query(calls.at(-1)!)).toContain("add_keys_names[0]=tickets_id");
  });
});

describe("task updates", () => {
  it("plans a task through plan[begin|end] and validates the range", async () => {
    const { fetch, calls } = legacyGlpi((c) => (c.method === "PUT" ? { body: [{ 5: true }] } : undefined));
    const b = new LegacyBackend(cfg, fetch);
    await b.updateTask("Change", 5, { state: 1, begin: "2026-12-03 09:00:00", end: "2026-12-03 11:00:00", techGroupId: 4 });
    expect(calls.at(-1)!.url.pathname).toBe("/apirest.php/ChangeTask/5");
    expect(lastBody(calls)).toEqual({
      input: { state: 1, groups_id_tech: 4, plan: { begin: "2026-12-03 09:00:00", end: "2026-12-03 11:00:00" } },
    });
    await expect(b.updateTask("Ticket", 5, { begin: "2026-12-03 09:00:00" })).rejects.toThrow(/both begin and end/);
    await expect(b.updateTask("Ticket", 5, { begin: "2026-12-03 09:00:00", end: "2026-12-03 08:00:00" })).rejects.toThrow(/after begin/);
    await expect(b.updateTask("Ticket", 5, {})).rejects.toThrow(/Nothing to update/);
  });
});

describe("ticket lifecycle", () => {
  it("approves with add_close and refuses (reopens) with add_reopen and a reason", async () => {
    const { fetch, calls } = legacyGlpi((c) => (c.method === "POST" ? { status: 201, body: { id: 1 } } : undefined));
    const b = new LegacyBackend(cfg, fetch);
    await b.respondSolution("Ticket", 9, "approve");
    expect(lastBody(calls)).toEqual({ input: { itemtype: "Ticket", items_id: 9, content: "", add_close: 1 } });
    await b.respondSolution("Ticket", 9, "refuse", "Still broken");
    expect(lastBody(calls)).toEqual({ input: { itemtype: "Ticket", items_id: 9, content: "Still broken", add_reopen: 1 } });
    await expect(b.respondSolution("Ticket", 9, "refuse")).rejects.toThrow(/reason/);
  });

  it("edits followups, links tickets with GLPI's link types and links assets", async () => {
    const { fetch, calls } = legacyGlpi((c) => (c.method !== "GET" ? { status: 201, body: { id: 1 } } : undefined));
    const b = new LegacyBackend(cfg, fetch);
    await b.updateFollowup(33, "fixed typo", true);
    expect(calls.at(-1)!.url.pathname).toBe("/apirest.php/ITILFollowup/33");
    expect(lastBody(calls)).toEqual({ input: { content: "fixed typo", is_private: 1 } });

    await b.linkTickets(10, 11, "duplicate");
    expect(lastBody(calls)).toEqual({ input: { tickets_id_1: 10, tickets_id_2: 11, link: 2 } });
    await expect(b.linkTickets(10, 10, "linked")).rejects.toThrow(/itself/);

    await b.linkItem("Problem", 3, "Computer", 8);
    expect(calls.at(-1)!.url.pathname).toBe("/apirest.php/Item_Problem");
    expect(lastBody(calls)).toEqual({ input: { problems_id: 3, itemtype: "Computer", items_id: 8 } });
  });
});

describe("history", () => {
  it("names changed fields from the search options, newest first", async () => {
    const { fetch } = legacyGlpi((c) => {
      if (c.url.pathname.endsWith("/listSearchOptions/Ticket")) return { body: TICKET_OPTIONS };
      if (c.url.pathname.endsWith("/Ticket/9")) {
        return {
          body: {
            id: 9,
            _logs: [
              { id: 1, date_mod: "2026-12-01 10:00:00", user_name: "ana (21)", id_search_option: 12, old_value: "1", new_value: "2", linked_action: 0 },
              { id: 2, date_mod: "2026-12-02 08:00:00", user_name: "jdoe (7)", id_search_option: 0, itemtype_link: "TicketTask", linked_action: 17, new_value: "Call user" },
            ],
          },
        };
      }
      return undefined;
    });
    const h = (await new LegacyBackend(cfg, fetch).itemHistory("Ticket", 9, 10)) as any;
    expect(h.total).toBe(2);
    expect(h.entries[0]).toMatchObject({ user: "jdoe (7)", field: "TicketTask", action: 17, new_value: "Call user" });
    expect(h.entries[1]).toMatchObject({ field: "Estado", old_value: "1", new_value: "2" });
  });

  it("explains when the profile cannot read the history", async () => {
    const { fetch } = legacyGlpi((c) => (c.url.pathname.endsWith("/Ticket/9") ? { body: { id: 9, _logs: { ERROR: "no right" } } } : undefined));
    await expect(new LegacyBackend(cfg, fetch).itemHistory("Ticket", 9, 10)).rejects.toThrow(/cannot read the history/);
  });
});

describe("knowledge base", () => {
  it("creates the article, publishes it to an entity and links it to the ticket", async () => {
    const { fetch, calls } = legacyGlpi((c) => (c.method === "POST" ? { status: 201, body: { id: 70, message: "" } } : undefined));
    const r = (await new LegacyBackend(cfg, fetch).createKbArticle({
      name: "VPN error 809",
      answer: "Open UDP 500/4500",
      categoryId: 3,
      entityId: 0,
      recursive: true,
      linkItemtype: "Ticket",
      linkItemId: 90,
    })) as any;
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.url.pathname)).toEqual([
      "/apirest.php/KnowbaseItem",
      "/apirest.php/Entity_KnowbaseItem",
      "/apirest.php/KnowbaseItem_Item",
    ]);
    expect(JSON.parse(posts[0].body!)).toEqual({ input: { name: "VPN error 809", answer: "Open UDP 500/4500", is_faq: 0, knowbaseitemcategories_id: 3 } });
    expect(JSON.parse(posts[1].body!)).toEqual({ input: { knowbaseitems_id: 70, entities_id: 0, is_recursive: 1 } });
    expect(r).toMatchObject({ id: 70, visible_in_entity: 0, linked_to: "Ticket 90" });
  });

  it("warns that an article without visibility is private", async () => {
    const { fetch } = legacyGlpi((c) => (c.method === "POST" ? { status: 201, body: { id: 71 } } : undefined));
    const r = (await new LegacyBackend(cfg, fetch).createKbArticle({ name: "x", answer: "y" })) as any;
    expect(r.visibility_note).toMatch(/Only its author/);
  });
});

describe("discovery", () => {
  const glpi = (extra: (c: Call) => MockResponse = () => undefined) =>
    legacyGlpi((c) => {
      if (c.url.pathname.endsWith("/listSearchOptions/Ticket")) return { body: TICKET_OPTIONS };
      if (c.url.pathname.endsWith("/apirest.php/Ticket")) return { body: [{ id: 1, name: "x", status: 1, links: [] }] };
      return extra(c);
    });

  it("describes search fields (skipping section headers) and record fields", async () => {
    const { fetch, calls } = glpi();
    const b = new LegacyBackend(cfg, fetch);
    const d = await b.describeItemtype("Ticket");
    expect(d.search_fields.map((f) => f.id)).toEqual([1, 2, 7, 12, 15, 19]);
    expect(d.record_fields).toEqual(["id", "name", "status"]);
    await b.describeItemtype("Ticket");
    expect(calls.filter((c) => c.url.pathname.endsWith("/listSearchOptions/Ticket"))).toHaveLength(1); // cached
  });

  it("resolves fields by ID, uid, localized name (accents ignored) or DB field", async () => {
    const b = new LegacyBackend(cfg, glpi().fetch);
    const fields = await b.searchOptions("Ticket");
    expect(b.resolveSearchField(fields, 12).id).toBe(12);
    expect(b.resolveSearchField(fields, "Ticket.date_mod").id).toBe(19);
    expect(b.resolveSearchField(fields, "ultima actualizacion").id).toBe(19);
    expect(b.resolveSearchField(fields, "status").id).toBe(12);
    expect(() => b.resolveSearchField(fields, "fecha")).toThrow(/not found\. Candidates: 15 = Fecha de apertura/);
  });

  it("builds an advanced search from field names and labels the columns", async () => {
    const { fetch, calls } = glpi((c) =>
      c.url.pathname.endsWith("/search/Ticket")
        ? { body: { totalcount: 1, data: [{ "1": "Old VPN ticket", "2": 5, "19": "2026-01-01 00:00:00" }] } }
        : undefined,
    );
    const b = new LegacyBackend(cfg, fetch);
    const page = await b.advancedSearch({
      itemtype: "Ticket",
      filters: [
        { field: "Estado", searchtype: "notequals", value: 6 },
        { field: "Ticket.date_mod", searchtype: "lessthan", value: "-90DAY" },
      ],
      display: ["Título", 19],
      sort: "date_mod",
      order: "ASC",
      start: 0,
      limit: 10,
    });
    const q = query(calls.at(-1)!);
    expect(q).toContain("criteria[0][field]=12&criteria[0][searchtype]=notequals&criteria[0][value]=6");
    expect(q).toContain("criteria[1][link]=AND&criteria[1][field]=19&criteria[1][searchtype]=lessthan&criteria[1][value]=-90DAY");
    expect(q).toContain("forcedisplay[0]=1&forcedisplay[1]=19&forcedisplay[2]=2");
    expect(q).toContain("sort=19&order=ASC");
    expect(page.items[0]).toEqual({ "Título": "Old VPN ticket", "Última actualización": "2026-01-01 00:00:00", ID: "5" });
    await expect(
      b.advancedSearch({ itemtype: "Ticket", filters: [{ field: 12, searchtype: "contains", value: "x" }], start: 0, limit: 5 }),
    ).rejects.toThrow(/supports: equals, notequals/);
  });
});

describe("tools", () => {
  async function client(fetchImpl: FetchLike, env: Record<string, string> = {}) {
    const c = config({ GLPI_USER_TOKEN: "ut", GLPI_READ_ONLY: "false", ...env });
    const server = createServer(c, new BackendProvider(c, fetchImpl));
    const cl = new Client({ name: "t", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), cl.connect(b)]);
    return cl;
  }

  it("registers the new read and write tools", async () => {
    const names = (await (await client(legacyGlpi(() => undefined).fetch)).listTools()).tools.map((t) => t.name);
    for (const n of [
      "glpi_my_tasks",
      "glpi_item_history",
      "glpi_describe_itemtype",
      "glpi_advanced_search",
      "glpi_update_task",
      "glpi_complete_task",
      "glpi_respond_solution",
      "glpi_reopen",
      "glpi_update_followup",
      "glpi_link_tickets",
      "glpi_link_item",
      "glpi_create_kb_article",
    ]) {
      expect(names).toContain(n);
    }
  });

  it("marks a task done and plans one from friendly inputs", async () => {
    const { fetch, calls } = legacyGlpi((c) => {
      if (c.method === "PUT") return { body: [{ 1: true }] };
      if (c.url.pathname.endsWith("/search/Group")) return { body: { totalcount: 1, data: [{ "1": "Service Desk", "2": 4 }] } };
      return undefined;
    });
    const cl = await client(fetch);
    await cl.callTool({ name: "glpi_complete_task", arguments: { task_id: 5, duration_seconds: 1800 } });
    expect(lastBody(calls)).toEqual({ input: { state: 2, actiontime: 1800 } });
    const res = (await cl.callTool({
      name: "glpi_update_task",
      arguments: { task_id: 5, state: "todo", group: "service desk", begin: "2026-12-03T09:00", end: "2026-12-03 10:30" },
    })) as any;
    expect(res.isError).toBeFalsy();
    expect(lastBody(calls)).toEqual({
      input: { state: 1, groups_id_tech: 4, plan: { begin: "2026-12-03 09:00:00", end: "2026-12-03 10:30:00" } },
    });
  });

  it("keeps operations tools out of a read-only server", async () => {
    const names = (await (await client(legacyGlpi(() => undefined).fetch, { GLPI_READ_ONLY: "true" })).listTools()).tools.map((t) => t.name);
    expect(names).toContain("glpi_my_tasks");
    expect(names).not.toContain("glpi_complete_task");
    expect(names).not.toContain("glpi_create_kb_article");
  });
});
