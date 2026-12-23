import type { Client } from "pg";
import { inTransaction } from "./db";
import { identityOf } from "./identity";

// The one door to the business tables. Every sales tool goes through it.
//
// It opens a transaction, tells Postgres which company the caller belongs to,
// runs the tool's queries and commits. The row-level security policies
// (db/migrations/0006_row_level_security.sql) then hide every other company's
// rows, whatever the queries say.
//
// - The company comes from ctx, which holds the verified token's identity. It
//   is never a tool input, and it goes in as a parameter ($1), never as text.
// - The last argument of set_config, true, means "for this transaction only".
//   With false it would stay on the connection, and Hyperdrive may lend that
//   connection to another company next.
//
// This is the only place that sets app.tenant_id. Postgres trusts whatever it
// says, so choosing the right company is this function's job alone.
//
// fn also gets orgId, because each query still filters on it. That is a second
// lock: if either one is ever missing, the other still holds.
export async function forTenant<T>(
  ctx: Parameters<typeof identityOf>[0],
  fn: (db: Client, orgId: string) => Promise<T>,
  // Read-only unless a tool says that it writes.
  options: { write?: boolean } = {},
): Promise<T> {
  const { orgId } = identityOf(ctx);
  return inTransaction(options.write ? "write" : "read", async (db) => {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return fn(db, orgId);
  });
}
