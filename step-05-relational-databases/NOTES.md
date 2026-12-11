# Step 05 notes: Neon Postgres as the business database

Live URL: https://learn-mcp-step-05.codewithsuleman.workers.dev/mcp (deployed 2026-12-11, migrations 0001 to 0004 on the Neon step-05 branch)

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
- **One file at a time:** PGlite is a single Postgres session shared by every connection, so one test file's `BEGIN` or `ROLLBACK` would land in another file's work. The test files therefore run one after another (`fileParallelism: false`), which makes `npm test` slower: about 2.5 minutes instead of about 1.
- **The limits:**
  - PGlite isn't Neon itself: no TLS and no pooler.
  - It runs **Postgres 19.0**, while the Neon branches run **18.7**, so SQL that only works in 19 could pass the tests and still fail on Neon.
  - That's why every migration must also run cleanly on a Neon branch (`npm run db:migrate`) before tagging. `0001_flat_sales.sql` already has, on the dev branch.
- **The Worker reached Neon too:** a throwaway local check ran the real `src/db.ts` in workerd against the dev branch, through the pooler, and got back `PostgreSQL 18.7`.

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

## The old spreadsheet and its anomalies (`0001_flat_sales.sql`)

**What it holds:** `staging.flat_sales` is Stockroom's sales spreadsheet, loaded exactly as it was. It has 393 order lines in 196 orders, from 1 December 2025 to 28 November 2026, across 10 customers and 13 products.
- **One row per order line.** The customer's name, email and city and the product's name, category and price are typed again on every row.
- **Everything is text** except the row number and the date, because a spreadsheet export arrives as text.
- **Its own schema, `staging`,** so it's never mistaken for the real tables. It's fixed sample data, not any company's data, so it has no `org_id`. The normalized tables in the next migrations load it into a demo company.

**How it was made:** a seeded generator wrote it, so the file is the same every time. These problems were planted on purpose:
- Al-Madina Store moved from Lahore to Rawalpindi on 1 July, and some later rows weren't updated.
- One Karachi Foods order has a typo in the email.
- "Cooking Oil 5L" is filed under "Oil" on two rows instead of "Edible Oil".
- Four rows have several products typed into one cell.
- Green Valley Retail ordered once, and Saffron 1g was sold only on that order.
- Basmati Rice's price really went up on 1 August. That's a real change, not an error.

The queries below ran on the **dev** branch on 2026-12-10. Every change was rolled back, so the table still has all 393 rows. `test/flat-sales.test.ts` checks the same facts on PGlite.

### Breaks 1NF: several values in one cell

```sql
SELECT row_no, order_number, product_name, unit_price, quantity
  FROM staging.flat_sales WHERE product_name LIKE '%,%';
```

| row_no | order | product_name | unit_price | quantity |
| --- | --- | --- | --- | --- |
| 47 | SO-1192 | Sugar 1kg, Black Tea 950g | 165.00, 1450.00 | 20, 5 |
| 164 | SO-1193 | Red Lentils 1kg, Chickpeas 1kg | 340.00, 410.00 | 15, 10 |
| 224 | SO-1194 | Iodized Salt 800g, Red Chilli Powder 200g, Sugar 1kg | 55.00, 290.00, 165.00 | 30, 12, 25 |
| 350 | SO-1195 | Cooking Oil 5L, Banaspati Ghee 1kg | 2890.00, 560.00 | 4, 20 |

You can't total the quantity or find "every order with Sugar" without splitting text first.

### Update anomaly: one fact is stored on many rows, so updates miss some

```sql
SELECT customer_name,
       string_agg(DISTINCT customer_city, ' | ')  AS cities,
       string_agg(DISTINCT customer_email, ' | ') AS emails
  FROM staging.flat_sales
 GROUP BY customer_name
HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_email) > 1;
```

| customer | cities | emails |
| --- | --- | --- |
| Al-Madina Store | Lahore \| Rawalpindi | almadina.store@gmail.com |
| Karachi Foods | Karachi | order@karachifoods.pk \| orders@karachifoods.pk |

After Al-Madina's move on 1 July, 15 later rows say Rawalpindi, but 7 still say Lahore. So the sheet gives one customer two cities. Fixing this one fact means updating **45 rows** (`UPDATE … WHERE customer_name = 'Al-Madina Store'` reported 45). Miss one, and the data disagrees with itself again. "Cooking Oil 5L" has the same problem with its category: 35 rows say "Edible Oil" and 2 say "Oil".

### Insert anomaly: you can't record a fact until something else happens

```sql
INSERT INTO staging.flat_sales (product_name, product_category, unit_price, quantity)
VALUES ('Olive Oil 1L', 'Edible Oil', '3200.00', '0');
-- ERROR: null value in column "order_number" of relation "flat_sales" violates not-null constraint
```

Every row is an order line, so Stockroom can't add a new product (or a new customer) to the sheet until someone orders it.

### Delete anomaly: deleting one fact deletes others with it

```sql
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_name = 'Green Valley Retail';  -- 1 row
SELECT count(*) FILTER (WHERE customer_name = 'Green Valley Retail') AS green_valley_rows,
       count(*) FILTER (WHERE product_name = 'Saffron 1g')          AS saffron_rows
  FROM staging.flat_sales;                                                     -- 0 and 0
ROLLBACK;
```

Before the delete, the sheet knew Green Valley's email (`buy@greenvalley.pk`) and city (Abbottabad), and that Stockroom sells Saffron 1g. Cancelling their one order erases the customer, their contact details and the product.

### Not an anomaly: Basmati Rice's two prices

| unit_price | first sale | last sale | rows |
| --- | --- | --- | --- |
| 2450.00 | 2025-12-05 | 2026-07-31 | 21 |
| 2650.00 | 2026-08-09 | 2026-11-04 | 10 |

The price went up on 1 August. An order must keep the price it was sold at, which is why the normalized `order_items` will keep its own `unit_price` copy on purpose.

## Normalizing, one form at a time (`0002` to `0004`)

The migrations run in order on the dev branch and in every test run. Each one keeps the tables before it, so you can compare them: `staging.flat_sales`, then `staging.sales_1nf`, then the three `staging.*_2nf` tables, and finally the five real tables.

### 1NF: one value in every cell (`0002_first_normal_form.sql`)

**Rule:**
- Every column holds one atomic value of one type.
- There are no lists and no repeating groups.
- Every row has a key that tells it apart.

**What breaks it in `staging.flat_sales`:**
- `product_name`, `product_category`, `unit_price` and `quantity` hold lists on 4 rows (`'Sugar 1kg, Black Tea 950g'` with `'20, 5'`).
- `unit_price` and `quantity` are text, so nothing stops `'twenty'`.
- Only `row_no`, the spreadsheet's row number, tells the lines apart.

**Fix:** `staging.sales_1nf` has one row per product per order, built with `unnest()` over the split lists. It uses real types (`numeric(12,2)`, `integer`, with `CHECK`s), and a real key: `(order_number, product_name)`. The 4 list rows become 9 rows, so 393 lines become 398. The tests check that the total units sold didn't change.

### 2NF: every non-key column depends on the whole key (`0003_second_normal_form.sql`)

**Rule:**
- The table is in 1NF.
- No non-key column depends on only *part* of a composite key.

**What breaks it in `staging.sales_1nf`, whose key is `(order_number, product_name)`:**
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_number` alone, so every line of an order repeats them.
- `product_category` depends on `product_name` alone.
- Only `unit_price` and `quantity` depend on both parts of the key.

**First, data fixes.** Splitting forces one value per order and one per product, so the sheet's contradictions had to be settled first. They're written in the migration as decisions "confirmed with Stockroom", and the raw sheet keeps the original values:
- Al-Madina Store's city is Lahore before 1 July 2026 and Rawalpindi from then on. 7 orders had rows that disagreed with each other.
- Karachi Foods' email is `orders@karachifoods.pk`. One order had the typo `order@`.
- `Oil` means `Edible Oil`.

**Fix:**
- `staging.orders_2nf` has key `order_number`.
- `staging.products_2nf` has key `product_name`.
- `staging.order_lines_2nf` has key `(order_number, product_name)` and foreign keys to the other two.
- **Safety net:** the inserts use `DISTINCT`. If any order still had two values for one fact, the primary key would refuse the duplicate and the whole migration would roll back.
- The tests check that joining the three tables back together gives exactly the 1NF table, so nothing was lost.

### 3NF: nothing but the key (`0004_third_normal_form.sql`)

**Rule:**
- The table is in 2NF.
- No non-key column depends on another non-key column. That means no transitive dependency (key → A → B).

**What breaks it:**
- In `staging.orders_2nf`, `customer_email` and `customer_city` depend on the customer, not the order (`order_number → customer → city`). Storing the city once per order instead of once per customer is exactly how Al-Madina ended up with two cities.
- `product_category` in `staging.products_2nf` is a plain name, so strictly it doesn't break 3NF. We still made `categories` a table of its own: each category's name is stored once, and every product must point at one that exists. So "Oil" next to "Edible Oil" can't happen again.

**Fix:** the five final tables, each owned by a company:

| Table | Primary key | Unique | Foreign keys | Other constraints |
| --- | --- | --- | --- | --- |
| `categories` | `(org_id, category_id)` | `(org_id, name)` | none | name trimmed, 1 to 60 characters |
| `customers` | `(org_id, customer_id)` | `(org_id, email)` | none | email lowercase and shaped like an email; name and city not blank |
| `products` | `(org_id, product_id)` | `(org_id, name)` | `(org_id, category_id)` → `categories` | `list_price >= 0` |
| `orders` | `(org_id, order_id)` | `(org_id, order_number)` | `(org_id, customer_id)` → `customers` | `order_date >= 2000-01-01` |
| `order_items` | `(org_id, order_id, product_id)` | (the key) | `(org_id, order_id)` → `orders` (on delete cascade), `(org_id, product_id)` → `products` | `quantity` 1 to 100,000, `unit_price >= 0` |

Every column is `NOT NULL`. Every `org_id` must be 1 to 64 characters. The columns that foreign keys use are indexed.

**The company is in every key** (book lesson 19.7):
- `org_id` is the Better Auth organization id from step 04's sign-in.
- Because the primary keys are `(org_id, id)` and the foreign keys include `org_id`, **a row can only point at a row of the same company**. The tests try to create an order in one company that names another company's customer, and an order line that names another company's product. Postgres refuses both (`violates foreign key constraint`), whatever the code does.
- `UNIQUE` is per company: two companies may both have a customer with the same email, but one company can't have two.
- Postgres can't hold a foreign key to the companies themselves, because they live in D1. The server only ever takes `org_id` from the verified token.

**Why `order_items.unit_price` is a copy on purpose:** it records what this customer paid on this order, which is a fact about the sale, not about the product. `products.list_price` is today's price, and it changes. Basmati Rice went from 2,450 to 2,650 on 1 August 2026, and old orders and last year's revenue must not change with it. So this isn't the duplication 3NF removes: it depends on the whole key (this order, this product), and it's allowed to differ from `list_price`. If we "normalized" it away, every past invoice would be repriced. The tests check that Basmati Rice sold at both prices and lists at 2,650 today.

**What 3NF fixes, checked by the tests:**
- **Update anomaly:** Al-Madina Store is one row with one city (Rawalpindi). Moving a customer is now one `UPDATE` of one row, not 45.
- **Insert anomaly:** a new product ("Olive Oil 1L") can be added before anyone orders it.
- **Delete anomaly:** deleting Green Valley Retail's only order keeps the customer and the Saffron 1g product.
- **Nothing lost:** total revenue is the same as the spreadsheet's, to the rupee. On the dev branch both give **PKR 9,286,425.00**.

**One trade-off to know:** the customer's city is now a single current value. Al-Madina's old Lahore orders no longer say where it was then. If Stockroom ever needs the delivery address at the time of each order, it becomes a column on `orders`, copied on purpose like `unit_price`.

### The demo company and your own company

`0004` loads the sample into the company `org_demo_stockroom`, which nobody can sign in as. On the dev branch it has 8 categories, 10 customers, 13 products, 196 orders and 398 order lines.

To see the data with your own account:
- Run `npm run db:seed-company -- --org <your company id>` (add `--target step-05` for the step-05 branch).
- It copies the demo rows into your company, in one transaction.
- It only fills an empty company, so it never mixes the sample into real data or copies twice.
- `scripts/seed-company.ts` explains how to find your company id in D1 with your email.

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "is sold as"

    categories {
        text org_id PK
        integer category_id PK
        text name UK "unique per company"
    }
    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email UK "unique per company"
        text city
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name UK "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK, FK
        integer order_id PK
        text order_number UK "unique per company"
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        integer order_id PK, FK
        integer product_id PK, FK
        integer quantity "1 to 100,000"
        numeric unit_price "price at the time of sale, a copy on purpose"
    }
```

Every relationship above includes `org_id` in the foreign key, so each line connects rows of one company only.

## The three read-only tools

| Tool | What it does | When the model should use it |
| --- | --- | --- |
| `describe_schema` | The five tables with their columns, types, primary key, foreign keys, `UNIQUE` and `CHECK` constraints, read live from Postgres's catalog, plus how many rows **your** company has in each | "How is the sales data organised?", or before explaining an answer |
| `answer_business_question` | One of ten fixed questions, with an optional date range (`from`, `to`) and, for top lists, a `limit` (1 to 20, default 5). Amounts are in PKR | Any question about revenue, best sellers, customers, categories, cities, order value, price changes or products that didn't sell |
| `compare_designs` | Asks one question of the old spreadsheet and of your company's normalized tables, and reports each difference and the anomaly behind it | "Why does normalization matter?", or "Why did the spreadsheet give a customer two cities?" |

**The ten questions:**
- `monthly_revenue`
- `top_products` and `top_customers` (these two use `limit`)
- `revenue_by_category` and `revenue_by_city`
- `average_order_value`
- `orders_per_customer`
- `inactive_customers` (no order in the 90 days before the end of the range; it uses only the end date, so an order just before a start date still counts)
- `price_changes`
- `products_not_sold`

**The four comparisons:** `monthly_revenue`, `revenue_by_category`, `product_list` and `customer_cities`.

**How they stay safe:**
- **No SQL from the model.** The questions are an enum, and each one runs a fixed query in `src/sales.ts`. Dates and the limit are passed as parameters (`$2`, `$3`, `$4`), never pasted into SQL. An extra field such as `sql` is dropped by the input schema, and a test checks that sending `sql: "DELETE FROM orders"` changes nothing.
- **One company only.** `$1` is always `orgId` from the verified token. Every query filters on it, and every join matches `org_id` too. A test signs in a second company with no data and gets empty answers, never the first company's.
- **Read-only twice over.**
  - All three tools carry `readOnlyHint: true`.
  - Every query runs inside `BEGIN READ ONLY`, so Postgres refuses any write, even one caused by a mistake in our own SQL. A test checks this.
  - The real walls (a limited role and row-level security) come in step 06.
- **Small answers.** Top lists take at most 20 rows, everything else stops at 100, and `compare_designs` shows at most 25 differences.
- **Clear errors.** An unknown question, a badly formed date, a range that ends before it starts, or a limit over 20 each get a message the model can act on. A database outage returns "temporarily unavailable", and the details go only to the log.

**About `compare_designs`:** the spreadsheet (`staging.flat_sales`) is Stockroom's sample, the same for everyone, and holds no company's data. The tool compares it with **your** company's tables, so it only makes sense for a company that holds the sample (after `db:seed-company`). A company with no sales gets a clear message instead.

**Checked on the dev branch (Postgres 18.7)**, for the demo company, by a throwaway local Worker running the real `src/sales.ts` through `pg`:
- `describe_schema`: 8, 10, 13, 196 and 398 rows.
- `average_order_value`: 196 orders, PKR 9,286,425, an average of PKR 47,379.72.
- Top product: Cooking Oil 5L. Top customer: Multan Mart.
- `price_changes`: Basmati Rice (2,450 to 2,650) and Wheat Flour.
- `compare_designs`:
  - `monthly_revenue`: 4 months too low, because 4 list rows were skipped.
  - `revenue_by_category`: 6 differences, including "Oil".
  - `customer_cities`: one difference, Al-Madina Store "Lahore / Rawalpindi" against "Rawalpindi".

### Prompts to try in Claude and ChatGPT

- "Explain how my sales database is organised: the tables, their keys, and why each foreign key includes the company."
- "Which three products brought in the most revenue between January and June 2026?"
- "Show me revenue by month for 2026 and tell me which month was best."
- "Which products changed price during the year, and why do old orders still show the old price?"
- "Why did the old spreadsheet give Al-Madina Store two different cities, and how does the new design stop that?"

## Carried over from step 04

`src/auth.ts` and `src/cimd-fetch.ts` refer to deferred items in step 04's `NOTES.md`. They still apply here unchanged:
- Rate limits are kept per Worker copy.
- Emails aren't verified.
- The CIMD fetcher can't check the address a name resolves to.

## Test results

**Automated (2026-12-11):** `npm run typecheck` is clean, and `npm test` passes 14 files and 103 tests against a real Postgres (PGlite) that the test run owns.

**Live server, tested on https://learn-mcp-step-05.codewithsuleman.workers.dev/mcp**, with the sample sales copied into my company on the Neon `step-05` branch:

| Screenshot | Client | What it shows |
| --- | --- | --- |
| `claude.png` | Claude | "Explain how my sales database is organised…": Claude calls `describe_schema` and explains the five tables, their primary keys and why every key includes `org_id` (8, 10 and 13 rows shown for my company) |
| `claude-2.png` | Claude | "Which three products brought in the most revenue between January and June 2026?": Claude calls `answer_business_question` with `top_products` and a date range: Cooking Oil 5L (PKR 1,601,060), Sella Rice 5kg and Basmati Rice 5kg |
| `chatgpt.png` | ChatGPT | The same schema question: ChatGPT calls `describe_schema` and shows my company's counts (8 categories, 10 customers, 13 products, 196 orders, 398 order items) |

## Done when

_To do: **Step 05 is complete when the MCP server is deployed, my company's sales data is seeded, and I can successfully explain the schema and answer business questions using Claude and ChatGPT.**._

## Practice

_`Practice: 1C, 2A, 3D, 4B, 5A, 6C, 7B, 8D, 9A, 10C, 11D, 12C, 13B, 14B, 15A`._

## Reflection

_**What I learned:** I learned how to design a relational database, normalize data into 1NF, 2NF, and 3NF, and build secure read-only MCP tools to answer business questions.._

_**What was hard and how I got past it:** Understanding database relationships, foreign keys, and migrations was challenging, but I overcame it by studying each concept step by step and testing my implementation.._

_**What I will learn next on my own:** I will learn database security in more depth, especially limited database roles, Row-Level Security (RLS), and Cloudflare Hyperdrive.._