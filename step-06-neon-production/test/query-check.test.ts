import { beforeAll, describe, expect, it } from "vitest";
import { callTool } from "./mcp";
import { asOwner } from "./owner";
import { addAlphaSales, addBravoSales, ALPHA_EMAIL, answerText, askAll, BRAVO_EMAIL, callName, READ_CALLS, signUpBoth, traceOfBravo, type Companies } from "./two-companies";

// The query check: does every query name the company ITSELF?
//
// Row-level security hides a forgotten org_id filter, so the data matrix can't
// see one. Here every tool runs as the test database's superuser, which skips
// the policies. Only the queries' own org_id conditions are left to keep
// Bravo's rows out, so a query that forgot one shows them.
//
// This matters because the filter is the second lock: it still holds if a
// policy is dropped, if the Worker is ever given a role that skips policies, or
// if a cache that doesn't see app.tenant_id is switched on.
let c: Companies;
let withPolicies: Map<string, string>;
let withoutPolicies: Map<string, string>;

beforeAll(async () => {
  c = await signUpBoth("queries");
  await addAlphaSales(c.alpha);
  await addBravoSales(c.bravo);
  withPolicies = await askAll(c.alpha);
  // Every connection to the test database shares one session, so tools called
  // inside asOwner run as the superuser too. Here that is the whole point.
  withoutPolicies = await asOwner(() => askAll(c.alpha));
});

describe("with row-level security out of the way", () => {
  it("really does skip the policies, or this file would prove nothing", async () => {
    const { rows } = await asOwner((db) => db.query("SELECT 1 FROM orders WHERE org_id = $1", [c.bravo.orgId]));
    expect(rows).toHaveLength(2);
  });

  it.each(READ_CALLS.map((r) => [callName(r), r.own]))("%s: its own org_id filters keep Bravo out", (name, own) => {
    const answer = withoutPolicies.get(name)!;
    expect(answer).toContain(own);
    expect(answer).not.toMatch(traceOfBravo(c));
    expect(answer).toBe(withPolicies.get(name));
  });

  const create = (args: Record<string, unknown>) =>
    asOwner(async () => answerText(await callTool("create_order", { date: "2026-03-01", ...args }, 1, c.alpha.accessToken)));

  it("create_order: finds only Alpha's customers and products, and uses Alpha's next number and price", async () => {
    expect(await create({ customerEmail: BRAVO_EMAIL, items: [{ product: "ALPHA Rice", quantity: 1 }] })).toContain("No customer has the email");
    const product = await create({ customerEmail: ALPHA_EMAIL, items: [{ product: "BRAVO Rice", quantity: 1 }] });
    expect(product).toContain("No product is named");
    expect(product).toContain("Products include: ALPHA Rice, ALPHA Unsold.");

    const saved = await create({ customerEmail: ALPHA_EMAIL, items: [{ product: "ALPHA Rice", quantity: 1 }] });
    expect(saved).toContain('"orderNumber":"SO-1003"');
    expect(saved).toContain('"total":100');
    expect(saved).not.toMatch(traceOfBravo(c));
  });

  it("list_orders: a cursor from Bravo's list doesn't work for Alpha", async () => {
    const bravos = await callTool<{ nextCursor: string }>("list_orders", { limit: 1 }, 1, c.bravo.accessToken);
    const cursor = bravos.result!.structuredContent!.nextCursor;
    const answer = await asOwner(async () => answerText(await callTool("list_orders", { limit: 1, cursor }, 1, c.alpha.accessToken)));
    expect(answer).toContain("cursor is not valid");
  });
});
