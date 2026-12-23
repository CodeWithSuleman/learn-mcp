import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoSales } from "../scripts/seed.ts";
import { todayInPakistan } from "../src/create-order";
import { connect, signUp, type Connection } from "./auth";
import { callTool, type ToolCallResponse } from "./mcp";
import { asOwner } from "./owner";

// create_order through the real /mcp endpoint, as the connector role.
// - Sana's company holds the sample (196 orders, the last is SO-1196).
// - Hina's company has one customer and one product of its own, and no orders.
let sana: Connection;
let hina: Connection;

type Created = {
  orderNumber: string;
  date: string;
  customer: string;
  items: { product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

const MADINA = "almadina.store@gmail.com";
const RICE = "Basmati Rice 5kg";
const OIL = "Cooking Oil 5L";

beforeAll(async () => {
  sana = await connect(await signUp("sana@create.example"));
  hina = await connect(await signUp("hina@create.example"));
  await asOwner(async (db) => {
    await copyDemoSales(db, sana.orgId);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Tea')", [hina.orgId]);
    await db.query("INSERT INTO products (org_id, category_id, name, list_price) SELECT org_id, category_id, 'Hina Tea', 99.99 FROM categories WHERE org_id = $1", [hina.orgId]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Hina Shop', 'shop@hina.example', 'Lahore')", [hina.orgId]);
  });
});

const create = (args: Record<string, unknown>, who = sana) => callTool<Created>("create_order", args, 1, who.accessToken);
const message = (r: ToolCallResponse) => r.error?.message ?? r.result?.content[0]?.text ?? "";
const order = (over: Record<string, unknown> = {}) => ({ customerEmail: MADINA, date: "2026-12-01", items: [{ product: RICE, quantity: 2 }], ...over });

const counts = (orgId = sana.orgId) =>
  asOwner(async (db) => (await db.query<{ orders: number; items: number }>(
    "SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders, (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS items",
    [orgId],
  )).rows[0]!);

// Calls the tool, expects a readable error, and proves that nothing was saved.
async function refused(args: Record<string, unknown>, who = sana): Promise<string> {
  const before = await counts(who.orgId);
  const response = await create(args, who);
  expect(response.result?.isError, message(response)).toBe(true);
  expect(await counts(who.orgId)).toEqual(before);
  return message(response);
}

describe("create_order", () => {
  it("saves the order and its lines with the next number and the list prices", async () => {
    const before = await counts();
    const response = await create(order({ items: [{ product: OIL, quantity: 3 }, { product: RICE, quantity: 2 }] }));
    const created = response.result?.structuredContent;
    expect(created, message(response)).toMatchObject({ orderNumber: "SO-1197", date: "2026-12-01", customer: "Al-Madina Store" });
    // The lines keep the caller's order, and prices are products.list_price.
    expect(created?.items.map((i) => i.product)).toEqual([OIL, RICE]);
    expect(created?.items[1]).toEqual({ product: RICE, quantity: 2, unitPrice: 2650, lineTotal: 5300 });
    expect(created?.total).toBe(created!.items[0]!.unitPrice * 3 + 5300);
    expect(await counts()).toEqual({ orders: before.orders + 1, items: before.items + 2 });

    const listed = await callTool<{ orders: { orderNumber: string; total: number }[] }>("list_orders", { from: "2026-12-01", to: "2026-12-01" }, 1, sana.accessToken);
    expect(listed.result?.structuredContent?.orders).toContainEqual(expect.objectContaining({ orderNumber: "SO-1197", total: created!.total }));
  });

  it("keeps the price of the day: a later price change doesn't touch a saved order", async () => {
    const first = (await create(order())).result!.structuredContent!;
    const setPrice = (price: number) =>
      asOwner((db) => db.query("UPDATE products SET list_price = $3 WHERE org_id = $1 AND name = $2", [sana.orgId, RICE, price]));
    await setPrice(2800.5);
    try {
      const second = (await create(order())).result!.structuredContent!;
      expect(second.items[0]).toMatchObject({ unitPrice: 2800.5, lineTotal: 5601 });
      const { rows } = await asOwner((db) =>
        db.query<{ price: number }>(
          "SELECT i.unit_price::float8 AS price FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_number = $2",
          [sana.orgId, first.orderNumber],
        ),
      );
      expect(rows).toEqual([{ price: 2650 }]);
    } finally {
      await setPrice(2650);
    }
  });

  it("makes a second order when called twice, and dates it today when no date is given", async () => {
    const { date: _, ...undated } = order();
    const a = (await create(undated)).result!.structuredContent!;
    const b = (await create(undated)).result!.structuredContent!;
    expect(Number(b.orderNumber.slice(3))).toBe(Number(a.orderNumber.slice(3)) + 1);
    expect(a.date).toBe(todayInPakistan());
  });

  it("matches the email and product names in any case, but never a near match", async () => {
    const ok = await create(order({ customerEmail: MADINA.toUpperCase(), items: [{ product: "basmati RICE 5kg", quantity: 1 }] }));
    expect(ok.result?.structuredContent?.items[0]?.product).toBe(RICE);
    const text = await refused(order({ items: [{ product: "Basmati Rice", quantity: 1 }] }));
    expect(text).toContain('No product is named "Basmati Rice"');
    expect(text).toContain(RICE);
  });

  it("reports every problem at once, so one retry can fix them all", async () => {
    const text = await refused({ customerEmail: "nobody@example.com", date: "2999-01-01", items: [{ product: "Gold Bar", quantity: 1 }] });
    expect(text).toContain("The order was not saved.");
    expect(text).toContain("in the future");
    expect(text).toContain("No customer has the email nobody@example.com");
    expect(text).toContain('No product is named "Gold Bar"');
  });

  it.each([
    ["a bad email", { customerEmail: "Al-Madina Store" }, "customerEmail must be a full email address"],
    ["a bad date", { date: "01/12/2026" }, "dates must look like"],
    ["a date before 2000", { date: "1999-12-31" }, "2000-01-01 or later"],
    ["no lines", { items: [] }, "items must list 1 to 50 products"],
    ["too many lines", { items: Array.from({ length: 51 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }, "items must list 1 to 50 products"],
    ["quantity zero", { items: [{ product: RICE, quantity: 0 }] }, "quantity must be a whole number from 1 to 100000"],
    ["a fractional quantity", { items: [{ product: RICE, quantity: 1.5 }] }, "quantity must be a whole number"],
    ["a quantity as text", { items: [{ product: RICE, quantity: "2" }] }, "quantity must be a whole number"],
    ["a price from the caller", { items: [{ product: RICE, quantity: 1, unitPrice: 1 }] }, "unitPrice"],
    ["a company from the caller", { orgId: "org_demo_stockroom" }, "orgId"],
    ["the same product twice", { items: [{ product: RICE, quantity: 1 }, { product: RICE.toLowerCase(), quantity: 1 }] }, "more than once"],
  ])("refuses %s, and saves nothing", async (_, over, expected) => {
    expect(await refused(order(over))).toContain(expected);
  });

  it("saves no order when a line fails, because both are one transaction", async () => {
    // A temporary rule in the test database makes the second insert fail.
    await asOwner((db) => db.query("ALTER TABLE order_items ADD CONSTRAINT planted CHECK (quantity <> 77777) NOT VALID"));
    try {
      const text = await refused(order({ items: [{ product: OIL, quantity: 1 }, { product: RICE, quantity: 77777 }] }));
      expect(text).toContain("The order was not saved");
      expect(text).not.toContain("planted"); // no database details
    } finally {
      await asOwner((db) => db.query("ALTER TABLE order_items DROP CONSTRAINT planted"));
    }
  });

  it("says the result is unknown when the commit itself fails", async () => {
    await asOwner((db) =>
      db.query(`CREATE FUNCTION planted_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted'; END $$;
                CREATE CONSTRAINT TRIGGER planted AFTER INSERT ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION planted_fail()`),
    );
    try {
      const text = await refused(order());
      expect(text).toContain("may or may not have been saved");
      expect(text).toContain("list_orders");
    } finally {
      await asOwner((db) => db.query("DROP TRIGGER planted ON orders; DROP FUNCTION planted_fail()"));
    }
  });

  it("can't use another company's customer or product, and says the same as for one that doesn't exist", async () => {
    const theirs = await refused(order({ customerEmail: "shop@hina.example" }));
    const nobodys = await refused(order({ customerEmail: "shop@nobody.example" }));
    expect(theirs.replace("hina", "nobody")).toBe(nobodys);
    expect(await refused(order({ items: [{ product: "Hina Tea", quantity: 1 }] }))).toContain('No product is named "Hina Tea"');
    // Nor does the error list their product names to Hina.
    expect(await refused(order({ customerEmail: "shop@hina.example" }), hina)).not.toContain(OIL);
  });

  it("numbers each company's orders on their own, starting at SO-1001", async () => {
    const response = await create({ customerEmail: "shop@hina.example", items: [{ product: "Hina Tea", quantity: 3 }] }, hina);
    expect(response.result?.structuredContent).toMatchObject({ orderNumber: "SO-1001", total: 299.97 });
  });
});
