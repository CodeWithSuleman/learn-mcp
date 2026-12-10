# Step 05 notes: Neon Postgres as the business database

Live URL: not deployed yet.

The step 04 server, copied as the Worker `learn-mcp-step-05` with its own D1 sign-in database (`learn-mcp-step-05-auth`, binding `DB`) and its own `BETTER_AUTH_SECRET`. The KV notes tools, the `note://` resources, the `summarize_notes` prompt and the listen stream were removed, along with the `NOTES` binding. Sales data in Neon Postgres replaces them.

## How the server reaches Neon

| Piece | Choice | Why |
| --- | --- | --- |
| Driver | node-postgres (`pg` 8.23.1) | The driver Cloudflare's Hyperdrive docs use. In step 06 only the connection string changes (to Hyperdrive's), not the query code. |
| Connection | One `Client` per request, closed in a `finally` (`src/db.ts`) | A Worker keeps nothing in memory between requests, so there is no pool to share. |
| Dropped connections | `client.on("error", ...)` on every Client | Without a listener, an `error` event from a dropped connection is thrown and crashes the request. With it, the error is logged and the running query fails normally, so the tool can answer. |
| Timeouts | 5 seconds to connect, 5 seconds per statement | A stuck query must not hold a tool call open. |
| Secret | `DATABASE_URL`: in `.dev.vars` locally, `npx wrangler secret put DATABASE_URL` in production | Never committed. `.dev.vars.example` holds placeholders only. |

### Which connection string goes where

| Name in `.dev.vars` | Branch | Pooled or direct | Used by |
| --- | --- | --- | --- |
| `DATABASE_URL` | dev | **Pooled** (host has `-pooler`) | `npm run dev` |
| `MIGRATE_URL_DEV` | dev | **Direct** | `npm run db:migrate` |
| `MIGRATE_URL_STEP05` | step-05 | **Direct** | `npm run db:migrate -- --target step-05` |
| Wrangler secret `DATABASE_URL` | step-05 | **Pooled** | The deployed Worker |

The Worker uses the pooled string because it opens a new short connection on every request, and Neon's pooler (PgBouncer) makes those cheap. Migrations use the direct string, because the runner holds a session lock while it works. A pooler may hand each statement to a different session, which would break the lock. The runner refuses a pooled string.

### Database role (for now)

**The Worker and the migrations both connect as Neon's owner role (`neondb_owner`) in this step.** The owner can do anything to the database, which is more than read-only tools need. That's acceptable only while no tool writes and the data is sample data. **Step 06 adds the limited role:** a connector role without `BYPASSRLS` that only reads and writes business rows under row-level security. From then on the Worker uses that role, and only the migrations use the owner.

## The migration runner (`npm run db:migrate`)

- **What it does:** it applies the numbered files in `db/migrations/` (`0001_….sql`, `0002_….sql`, …) in order, each one in its own transaction. It records each file in a `schema_migrations` table with a SHA-256 checksum of its SQL.
- **If a file already ran:** it's skipped.
- **If a file was edited after it ran:** the run stops with a message to put the change in a new migration instead.
- **If a file fails:** it's rolled back completely, and nothing after it runs.
- **One runner at a time:** a Postgres advisory lock means two runs can't both apply the same file.
- **Which branch:** dev by default. It reaches step-05 only with `--target step-05`.
- **Code:** `scripts/migrations.ts` holds the logic, with no files or driver, so the tests can run it in the Workers runtime. `scripts/migrate.ts` is the command line (Node.js runs the `.ts` file directly).

**Why our own runner instead of a library:** it's about 100 lines that fit on one screen and adds no new tool to learn. The same files run on every Neon branch and in the tests, and in step 07 the same runner can apply them to every company's database.

## Tests: a real Postgres that the test run owns

- **The database:** `npm test` starts **PGlite** (real Postgres compiled to WebAssembly, so there's nothing to install on Windows) behind `@electric-sql/pglite-socket`, on `127.0.0.1:54329`. It applies every migration with the same runner, and throws everything away when the run ends.
- **No mock:** the Worker under test connects to it with `pg`, exactly as it connects to Neon, so a wrong SQL statement fails the tests. It uses no Neon branch, no API key and costs nothing.
- **Safety catch:** `test/setup.ts` stops the run if the Worker was given any other `DATABASE_URL`. I checked this with a fake Neon URL in `.dev.vars`, and the tests still used PGlite.
- **The limit:** PGlite isn't Neon itself (no TLS, no pooler). So before tagging, the migrations must also run cleanly on a fresh Neon branch (`npm run db:migrate`).

## Tables, rows, primary keys and foreign keys, using what we created

The only table in the real database so far is the runner's own:

```sql
CREATE TABLE schema_migrations (
  filename   text        PRIMARY KEY,
  checksum   text        NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
```

- **A table** holds one kind of thing. `schema_migrations` holds "a migration that ran". Every column has a name and a type: `text` for the file name and checksum, and `timestamptz` (a date and time with a time zone) for when it ran.
- **A row** is one of those things: for example `('0001_flat_sales.sql', '3f9a…', 2026-12-10 11:20)`, meaning one migration that ran. `NOT NULL` means every row must have that value. `DEFAULT now()` fills in the time when nobody gives one.
- **A primary key** is the column (or columns) that tells rows apart, so no two rows can share it. Here it's `filename`, so a migration can't be recorded twice. The runner relies on this: it decides whether to skip a file by looking it up by its primary key.

The runner's tests (`test/postgres.test.ts`) create two small tables that show what a **foreign key** is:

```sql
CREATE TABLE runner_customers (customer_id integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE runner_orders (
  order_id    integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES runner_customers (customer_id)
);
```

- **A foreign key** is a column that points at another table's primary key. `runner_orders.customer_id` must name a customer who exists. The test shows Postgres accepting an order for customer 1 and refusing an order for customer 999 ("violates foreign key constraint"). It also refuses a second customer with id 1 ("duplicate key"). The database itself keeps the data consistent, not our code.
- **Next:** the sales schema (customers, products, orders, order_items) uses the same ideas, with one change from book lesson 19.7. The company goes into every key, for example a primary key of `(org_id, order_id)` and foreign keys that include `org_id`, so no row can point at another company's row.

## Carried over from step 04

`src/auth.ts` and `src/cimd-fetch.ts` refer to deferred items in step 04's `NOTES.md`. They still apply here unchanged:
- Rate limits are kept per Worker copy.
- Emails aren't verified.
- The CIMD fetcher can't check the address a name resolves to.
