import type { Client } from "pg";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoSales, DEMO_ORG } from "../scripts/seed.ts";
import { findRoleProblems } from "../scripts/role-checks.ts";
import { withDatabase } from "../src/db";
import { forTenant } from "../src/tenant";
import { callTool, META } from "./mcp";
import { asOwner } from "./owner";
import {
  addAlphaSales, addBravoSales, ALPHA_EMAIL, answerText, askAll, BRAVO_EMAIL, callName, READ_CALLS, signUpBoth, traceOfBravo, type Companies,
} from "./two-companies";

// The data matrix (book lesson 19.12): can one company's rows reach another,
// by any table or any tool? Alpha asks, and Bravo's rows are the bait.
const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

// The connector may only read most tables, so on its own it can't show that a
// policy refuses a write. This role, in the test database only, may write every
// table and can't skip the policies.
const WRITER = "matrix_writer";

let c: Companies;
let before: Map<string, string>; // Alpha's answers while Bravo had no data
let after: Map<string, string>; // and once Bravo's data was there

beforeAll(async () => {
  await asOwner((db) =>
    db.query(`CREATE ROLE ${WRITER} NOLOGIN NOBYPASSRLS; GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES.join(", ")} TO ${WRITER}`),
  );
  c = await signUpBoth("matrix");
  await addAlphaSales(c.alpha);
  before = await askAll(c.alpha);
  await addBravoSales(c.bravo);
  after = await askAll(c.alpha);
});

// Runs fn as the writer with one company set (or none), then undoes it all.
async function asWriter<T>(orgId: string | null, fn: (db: Client) => Promise<T>): Promise<T> {
  return asOwner(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(`SET LOCAL ROLE ${WRITER}`);
      if (orgId !== null) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

// forTenant takes the context a tool gets. This one holds a company directly.
const contextOf = (orgId: string) =>
  ({ http: { authInfo: { extra: { identity: { orgId, userId: "u", role: "member", clientId: "x" } } } } }) as unknown as Parameters<typeof forTenant>[0];

describe("every table", () => {
  it.each(TABLES)("%s: with no company set, the connector sees nothing", async (table) => {
    const { rows } = await withDatabase((db) => db.query(`SELECT * FROM ${table}`));
    expect(rows).toEqual([]);
  });

  it.each(TABLES)("%s: each company sees its own rows and no others, with no WHERE at all", async (table) => {
    for (const who of [c.alpha, c.bravo]) {
      const { rows } = await forTenant(contextOf(who.orgId), (db) => db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`));
      expect(rows).toEqual([{ org_id: who.orgId }]);
    }
  });

  // One row per table that is valid in every way except whose it is.
  const newRow: Record<(typeof TABLES)[number], string> = {
    categories: "(org_id, name) VALUES ($1, 'Planted')",
    customers: "(org_id, name, email, city) VALUES ($1, 'Planted', 'planted@x.example', 'X')",
    products: "(org_id, category_id, name, list_price) VALUES ($1, 900001, 'Planted', 1)",
    orders: "(org_id, order_number, customer_id, order_date) VALUES ($1, 'SO-PLANTED', 900001, '2026-01-01')",
    order_items: "(org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 900001, 900002, 1, 1)",
  };
  it.each(TABLES)("%s: Alpha can add its own row, but not one of Bravo's", async (table) => {
    const insert = (orgId: string) => asWriter(c.alpha.orgId, (db) => db.query(`INSERT INTO ${table} ${newRow[table]}`, [orgId]));
    expect((await insert(c.alpha.orgId)).rowCount).toBe(1);
    await expect(insert(c.bravo.orgId)).rejects.toThrow(/violates row-level security policy/);
  });

  it.each(TABLES)("%s: Alpha can't change, take, give away or delete a row across companies", async (table) => {
    const run = (sql: string, params: string[]) => asWriter(c.alpha.orgId, (db) => db.query(sql, params));
    expect((await run(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [c.alpha.orgId, c.bravo.orgId])).rowCount).toBe(0);
    expect((await run(`DELETE FROM ${table} WHERE org_id = $1`, [c.bravo.orgId])).rowCount).toBe(0);
    await expect(run(`UPDATE ${table} SET org_id = $2 WHERE org_id = $1`, [c.alpha.orgId, c.bravo.orgId])).rejects.toThrow(
      /violates row-level security policy/,
    );
  });

  it.each(TABLES)("%s: FORCE holds the table's own owner to the policy too", async (table) => {
    const seen = await asOwner(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query(`GRANT CREATE ON SCHEMA public TO ${WRITER}; ALTER TABLE ${table} OWNER TO ${WRITER}; SET LOCAL ROLE ${WRITER}`);
        return (await db.query(`SELECT 1 FROM ${table}`)).rows.length;
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(seen).toBe(0);
  });
});

describe("every tool", () => {
  it("is in this matrix: a new tool without a row here fails", async () => {
    const response = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        Authorization: `Bearer ${c.alpha.accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    const tested = new Set([...READ_CALLS.map((r) => r.tool), "create_order"]);
    expect(new Set(result.tools.map((t) => t.name))).toEqual(tested);
  });

  it.each(READ_CALLS.map((r) => [callName(r), r.own]))("%s: gives Alpha its own data and nothing of Bravo's", (name, own) => {
    const answer = after.get(name)!;
    expect(answer).not.toContain('"isError":true');
    expect(answer).toContain(own);
    expect(answer).not.toMatch(traceOfBravo(c));
    // Totals carry no name, so compare: Bravo's data must not change a digit.
    expect(answer).toBe(before.get(name));
  });

  const create = (args: Record<string, unknown>) => callTool("create_order", { date: "2026-03-01", ...args }, 1, c.alpha.accessToken);

  it("create_order: another company's customer or product gets the same answer as one that exists nowhere", async () => {
    const answers = async (email: string, product: string) => [
      answerText(await create({ customerEmail: email, items: [{ product: "ALPHA Rice", quantity: 1 }] })),
      answerText(await create({ customerEmail: ALPHA_EMAIL, items: [{ product, quantity: 1 }] })),
    ];
    const theirs = await answers(BRAVO_EMAIL, "BRAVO Rice");
    const nobodys = await answers("orders@ghost.example", "GHOST Rice");
    expect(theirs.map((t) => t.replaceAll("bravo", "ghost").replaceAll("BRAVO", "GHOST"))).toEqual(nobodys);
    for (const t of theirs) expect(t).toContain('"isError":true');
  });

  it("list_orders: a cursor from Bravo's list gets the same answer as a broken one", async () => {
    const bravos = await callTool<{ nextCursor: string }>("list_orders", { limit: 1 }, 1, c.bravo.accessToken);
    const cursor = bravos.result!.structuredContent!.nextCursor;
    expect(cursor).toBeTruthy();
    const ask = async (value: string) => answerText(await callTool("list_orders", { limit: 1, cursor: value }, 1, c.alpha.accessToken));
    expect(await ask(cursor)).toBe(await ask("broken"));
  });

  it("create_order: saves to Alpha, with Alpha's number and price, and leaves Bravo's rows alone", async () => {
    const orders = (orgId: string) => asOwner(async (db) => (await db.query("SELECT 1 FROM orders WHERE org_id = $1", [orgId])).rows.length);
    const answer = answerText(await create({ customerEmail: ALPHA_EMAIL, items: [{ product: "ALPHA Rice", quantity: 1 }] }));
    expect(answer).toContain('"orderNumber":"SO-1003"');
    expect(answer).toContain('"total":100');
    expect(answer).not.toMatch(traceOfBravo(c));
    expect([await orders(c.alpha.orgId), await orders(c.bravo.orgId)]).toEqual([3, 2]);
  });

  it("keeps two companies apart when their calls arrive at the same moment", async () => {
    // Both companies' requests are open in one Worker together, so anything
    // kept in its memory between requests would mix them up. (The test database
    // is a single session, so this can't show how Hyperdrive shares connections.)
    const ask = async (who: Companies["alpha"]) => answerText(await callTool("list_orders", {}, 1, who.accessToken));
    const alone = { alpha: await ask(c.alpha), bravo: await ask(c.bravo) };
    expect(alone.alpha).not.toBe(alone.bravo);
    const together = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(i % 2 === 0 ? c.alpha : c.bravo)));
    together.forEach((answer, i) => expect(answer).toBe(i % 2 === 0 ? alone.alpha : alone.bravo));
  });

  it("leaves no company behind on the connection", async () => {
    // The test database is one session, so a setting that outlived its
    // transaction would still be here, as it could be on a pooled connection.
    await callTool("list_orders", {}, 1, c.bravo.accessToken);
    const { rows } = await withDatabase((db) => db.query("SELECT coalesce(current_setting('app.tenant_id', true), '') AS company"));
    expect(rows).toEqual([{ company: "" }]);
  });
});

describe("ways around the policies (lesson 19.10)", () => {
  it("the role checks find nothing wrong", async () => {
    expect(await asOwner(findRoleProblems)).toEqual([]);
  });

  // Each mistake is planted in a transaction that is rolled back.
  it.each([
    ["a SECURITY DEFINER function", "CREATE FUNCTION peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM orders'", "SECURITY DEFINER function peek()"],
    ["a view with its owner's rights", "CREATE VIEW peek AS SELECT * FROM orders; GRANT SELECT ON peek TO stockroom_connector", "public.peek, a view that is not security_invoker"],
    ["a materialized view", "CREATE MATERIALIZED VIEW peek AS SELECT * FROM orders; GRANT SELECT ON peek TO stockroom_connector", "public.peek, a materialized view"],
    ["the right to TRUNCATE", "GRANT TRUNCATE ON orders TO stockroom_connector", "stockroom_connector: may TRUNCATE public.orders"],
    ["BYPASSRLS", "ALTER ROLE stockroom_connector BYPASSRLS", "can skip row-level security"],
    ["a membership in another role", `GRANT ${WRITER} TO stockroom_connector`, `is a member of ${WRITER}`],
    ["a table that isn't forced", "ALTER TABLE orders NO FORCE ROW LEVEL SECURITY", "public.orders: row-level security is not both"],
    ["a second policy", "CREATE POLICY report ON orders FOR SELECT USING (true)", "public.orders: must have exactly one policy"],
    ["a new company table with no policy", "CREATE TABLE peek (org_id text PRIMARY KEY)", "public.peek: must have exactly one policy"],
    ["a key without the company", "CREATE TABLE peek (org_id text NOT NULL, id integer PRIMARY KEY)", "does not include org_id"],
  ])("the role checks catch %s", async (_what, sql, problem) => {
    const problems = await asOwner(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query(sql);
        return await findRoleProblems(db);
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(problems.join("\n")).toContain(problem);
  });

  it("a view that is security_invoker is fine", async () => {
    const problems = await asOwner(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("CREATE VIEW ok WITH (security_invoker = true) AS SELECT * FROM orders; GRANT SELECT ON ok TO stockroom_connector");
        return await findRoleProblems(db);
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(problems).toEqual([]);
  });

  describe("logs", () => {
    afterEach(() => vi.restoreAllMocks());

    it("a failed write logs the tool, company and error code, but no row", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      // Makes Postgres answer "Failing row contains (...)" in the error's detail.
      await asOwner((db) => db.query("ALTER TABLE order_items ADD CONSTRAINT planted CHECK (quantity <> 77777) NOT VALID"));
      let answer: string;
      try {
        answer = answerText(
          await callTool("create_order", { customerEmail: ALPHA_EMAIL, date: "2026-03-01", items: [{ product: "ALPHA Rice", quantity: 77777 }] }, 1, c.alpha.accessToken),
        );
      } finally {
        await asOwner((db) => db.query("ALTER TABLE order_items DROP CONSTRAINT planted"));
      }
      const logged = JSON.stringify(log.mock.calls);
      for (const part of ["create_order failed", c.alpha.orgId, "23514", "order_items", "planted"]) expect(logged).toContain(part);
      expect(logged + answer).not.toMatch(/77777|Failing row|INSERT/);
    });
  });
});

describe("the owner's scripts", () => {
  it("db:seed-company works for a role that can't skip the policies", async () => {
    const result = await asOwner(async (db) => {
      await db.query(`SET ROLE ${WRITER}`);
      try {
        return await copyDemoSales(db, "org_seeded_under_policies");
      } finally {
        await db.query("RESET ROLE");
      }
    });
    expect(result).toEqual({ categories: 8, customers: 10, products: expect.any(Number), orders: 196, orderItems: 398 });
  });

  it("a migration that forgets to set the company changes nothing, and one that sets it works", async () => {
    const change = "UPDATE products SET list_price = list_price WHERE org_id = $1";
    expect((await asWriter(null, (db) => db.query(change, [DEMO_ORG]))).rowCount).toBe(0);
    expect((await asWriter(DEMO_ORG, (db) => db.query(change, [DEMO_ORG]))).rowCount).toBeGreaterThan(0);
  });
});
