import type { Client } from "pg";
import { answerQuestion, type QuestionName } from "./sales";

// The queries behind list_orders and get_sales_summary. They follow the rules
// at the top of src/sales.ts: fixed SQL, values only as parameters, and $1 is
// always the caller's company, from the verified token.

// ---------------------------------------------------------------- list_orders

export interface OrderFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
}

export interface OrderRow {
  orderNumber: string;
  date: string;
  customer: string;
  customerEmail: string;
  city: string;
  products: number;
  units: number;
  total: number;
}

export interface OrderPage {
  orders: OrderRow[];
  nextCursor: string | null;
}

// A cursor the model changed, or used with other filters.
export class CursorError extends Error {}

// Cursor pagination: the cursor names the last order of the page, and the next
// page starts right after it. Unlike OFFSET, a page never repeats or skips an
// order because a new one was added meanwhile, and page 50 is as fast as page 1.
//
// The cursor holds the order NUMBER, which the caller has already seen, not the
// internal order_id. That id counts every company's orders together, so it
// would hint at how many orders other companies have. The cursor is not a
// secret and gives no access: the company still comes from the token.
interface Cursor {
  after: string;
  filters: string;
}

// Same filters, same text, so a cursor only continues the list it came from.
const filterKey = (f: OrderFilters) =>
  JSON.stringify([f.from ?? null, f.to ?? null, f.customer?.toLowerCase() ?? null, f.product?.toLowerCase() ?? null]);

async function fingerprint(filters: OrderFilters): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(filterKey(filters)));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Order numbers may hold any character, so encode as UTF-8 before base64.
function encodeCursor(cursor: Cursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(text: string): Cursor {
  try {
    const bytes = Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Cursor> | null;
    if (typeof value?.after === "string" && typeof value.filters === "string") return { after: value.after, filters: value.filters };
  } catch {
    // Not base64 or not JSON: the same answer as any other bad cursor.
  }
  throw new CursorError("The cursor is not valid. Call list_orders again without a cursor to start from the first page.");
}

export async function listOrders(
  db: Client,
  orgId: string,
  filters: OrderFilters,
  page: { limit: number; cursor?: string },
): Promise<OrderPage> {
  const filterPrint = await fingerprint(filters);

  let after: { order_date: string; order_id: number } | undefined;
  if (page.cursor !== undefined) {
    const cursor = decodeCursor(page.cursor);
    if (cursor.filters !== filterPrint) {
      throw new CursorError("This cursor belongs to a list with other filters. Send the same filters as before, or leave the cursor out to start a new list.");
    }
    const { rows } = await db.query<{ order_date: string; order_id: number }>(
      "SELECT order_date::text AS order_date, order_id FROM orders WHERE org_id = $1 AND order_number = $2",
      [orgId, cursor.after],
    );
    after = rows[0];
    // The same words as for a broken cursor, so an order number of another
    // company looks exactly like one that doesn't exist.
    if (!after) throw new CursorError("The cursor is not valid. Call list_orders again without a cursor to start from the first page.");
  }

  // One row more than asked for tells us whether there is a next page.
  // position() finds plain text, so "%" and "_" have no special meaning.
  const { rows } = await db.query<OrderRow>(
    `WITH page AS (
       SELECT o.order_id, o.order_number, o.order_date, c.name, c.email, c.city
         FROM orders o
         JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        WHERE o.org_id = $1
          AND ($2::date IS NULL OR o.order_date >= $2::date)
          AND ($3::date IS NULL OR o.order_date <= $3::date)
          AND ($4::text IS NULL OR c.email = lower($4) OR position(lower($4) IN lower(c.name)) > 0)
          AND ($5::text IS NULL OR EXISTS (
                SELECT 1
                  FROM order_items i
                  JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
                 WHERE i.org_id = o.org_id AND i.order_id = o.order_id
                   AND position(lower($5) IN lower(p.name)) > 0))
          AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
        ORDER BY o.order_date DESC, o.order_id DESC
        LIMIT $8
     )
     SELECT page.order_number     AS "orderNumber",
            page.order_date::text AS date,
            page.name             AS customer,
            page.email            AS "customerEmail",
            page.city,
            count(i.product_id)::int                                     AS products,
            coalesce(sum(i.quantity), 0)::int                            AS units,
            coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS total
       FROM page
       LEFT JOIN order_items i ON i.org_id = $1 AND i.order_id = page.order_id
      GROUP BY page.order_id, page.order_number, page.order_date, page.name, page.email, page.city
      ORDER BY page.order_date DESC, page.order_id DESC`,
    [
      orgId,
      filters.from ?? null,
      filters.to ?? null,
      filters.customer ?? null,
      filters.product ?? null,
      after?.order_date ?? null,
      after?.order_id ?? null,
      page.limit + 1,
    ],
  );

  const orders = rows.slice(0, page.limit);
  const last = orders.at(-1);
  const nextCursor = rows.length > page.limit && last ? encodeCursor({ after: last.orderNumber, filters: filterPrint }) : null;
  return { orders, nextCursor };
}

// ---------------------------------------------------------------- get_sales_summary

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// Each grouping is a question answer_business_question already answers, so the
// two tools can never give different numbers. "name" is the column to show.
const SUMMARIES: Record<SummaryGroup, { question: QuestionName; name: string }> = {
  month: { question: "monthly_revenue", name: "month" },
  product: { question: "top_products", name: "product" },
  customer: { question: "top_customers", name: "customer" },
};

export interface SummaryRow {
  name: string;
  city: string | null;
  orders: number | null;
  units: number | null;
  revenue: number;
}

export interface SalesSummary {
  groupBy: SummaryGroup;
  from: string | null;
  to: string | null;
  totalOrders: number;
  totalRevenue: number;
  rows: SummaryRow[];
  moreRows: boolean;
  // Revenue of the groups that are not shown, so a short list still adds up.
  otherRevenue: number;
}

const cents = (n: number) => Math.round(n * 100) / 100;
const numberOrNull = (v: unknown) => (typeof v === "number" ? v : null);

export async function salesSummary(
  db: Client,
  orgId: string,
  options: { groupBy: SummaryGroup; from?: string; to?: string; limit: number },
): Promise<SalesSummary> {
  const { groupBy, from, to, limit } = options;
  const { question, name } = SUMMARIES[groupBy];

  const totals = (await answerQuestion(db, orgId, "average_order_value", { from, to, limit: 1 })).rows[0];
  // One row more than asked for tells us whether some were left out. Months
  // ignore the limit and come oldest first, so the newest ones are kept below.
  const answer = await answerQuestion(db, orgId, question, { from, to, limit: limit + 1 });
  const kept = groupBy === "month" ? answer.rows.slice(-limit) : answer.rows.slice(0, limit);

  const rows = kept.map((r) => ({
    name: String(r[name]),
    city: typeof r.city === "string" ? r.city : null,
    orders: numberOrNull(r.orders),
    units: numberOrNull(r.units),
    revenue: Number(r.revenue),
  }));
  const totalRevenue = Number(totals?.revenue ?? 0);
  return {
    groupBy,
    from: from ?? null,
    to: to ?? null,
    totalOrders: Number(totals?.orders ?? 0),
    totalRevenue,
    rows,
    moreRows: answer.rows.length > rows.length,
    otherRevenue: cents(totalRevenue - rows.reduce((sum, r) => sum + r.revenue, 0)),
  };
}
