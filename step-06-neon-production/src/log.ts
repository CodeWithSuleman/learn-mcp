// Logs a failure without any company's data (book lesson 19.10).
//
// A Postgres error can carry a whole row: its detail may say "Failing row
// contains (...)", and its message may quote a value. So for those we log only
// the error code and the names of the table and rule, which are enough to find
// the problem. https://www.postgresql.org/docs/current/errcodes-appendix.html
export function logFailure(what: string, error: unknown, orgId?: string) {
  console.error(JSON.stringify({ message: what, orgId, ...safeDetails(error) }));
}

function safeDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: "unknown" };
  // Our own errors (src/db.ts) wrap the one that says what happened.
  if (error.cause instanceof Error) return safeDetails(error.cause);
  const e = error as Error & { code?: unknown; severity?: unknown; schema?: unknown; table?: unknown; constraint?: unknown };
  // Only errors that Postgres itself sent have a severity.
  if (e.severity !== undefined) return { sqlstate: e.code, schema: e.schema, table: e.table, constraint: e.constraint };
  return { error: e.name, code: e.code, reason: e.message };
}
