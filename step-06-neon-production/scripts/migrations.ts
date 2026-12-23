// The heart of the migration runner, kept free of files and drivers so the
// same code runs from the command line (scripts/migrate.ts, in Node.js) and
// inside the tests (in the Workers runtime, against PGlite).
//
// A migration is one numbered SQL file, such as 0001_flat_sales.sql. They
// run in name order, each in its own transaction, and each one that ran is
// recorded in a table with a checksum of its SQL, so:
// - a file that already ran is skipped,
// - a file that ran and was edited afterwards stops the run (write a new
//   migration instead: the database never sees the edit otherwise),
// - a file that fails is rolled back completely, and nothing after it runs.
//
// The business tables have forced row-level security since 0006. A migration
// that touches their rows must set the company itself, the way the Worker does:
//   SELECT set_config('app.tenant_id', '<company id>', true);
// It ends with that file's transaction, so it never reaches the next file.

// Anything that can run SQL: a pg Client, or a test double for one.
export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface Migration {
  name: string;
  sql: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

// 0001_flat_sales.sql: four digits, an underscore, lowercase words.
export const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

// Postgres advisory locks take a number. Any fixed number works, as long as
// every copy of the runner uses the same one.
const LOCK_ID = 5_050_505;

export async function checksum(sql: string): Promise<string> {
  // Git on Windows may rewrite a file's line endings when it checks it out.
  // That is not an edit, so it must not change the checksum.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql.replaceAll("\r\n", "\n")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function applyMigrations(
  db: SqlRunner,
  migrations: Migration[],
  // Only the tests change this, so they can run without touching the real table.
  table = "schema_migrations",
): Promise<MigrationResult> {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Bad migrations table name: ${table}`);

  const sorted = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
  for (const m of sorted) {
    if (!MIGRATION_NAME.test(m.name)) {
      throw new Error(`"${m.name}" is not a migration name. Use four digits, an underscore and lowercase words, such as 0001_flat_sales.sql.`);
    }
  }

  // One row per migration that ran. filename is the primary key: no
  // migration can be recorded twice.
  await db.query(`CREATE TABLE IF NOT EXISTS ${table} (
    filename   text        PRIMARY KEY,
    checksum   text        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);

  // Only one runner at a time, so two runs can't both apply the same file.
  // A session lock: it needs a direct (unpooled) connection to Neon.
  await db.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    const { rows } = await db.query(`SELECT filename, checksum FROM ${table}`);
    const done = new Map(rows.map((r) => [String(r.filename), String(r.checksum)]));
    const result: MigrationResult = { applied: [], skipped: [] };

    for (const m of sorted) {
      const sum = await checksum(m.sql);
      const recorded = done.get(m.name);
      if (recorded !== undefined) {
        if (recorded !== sum) {
          throw new Error(
            `${m.name} was changed after it ran. Undo the edit, and put the change in a new migration with the next number.`,
          );
        }
        result.skipped.push(m.name);
        continue;
      }

      await db.query("BEGIN");
      try {
        await db.query(m.sql);
        await db.query(`INSERT INTO ${table} (filename, checksum) VALUES ($1, $2)`, [m.name, sum]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw new Error(`${m.name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
      result.applied.push(m.name);
    }
    return result;
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
