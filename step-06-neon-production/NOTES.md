# Step 06 notes: Production data tools on Neon

Live server: https://learn-mcp-step-06.codewithsuleman.workers.dev/mcp
Route:
Hours: in class ___ · at home ___ · total ___

## Done when
- [x] Neon production database connected through Cloudflare Hyperdrive.
- [x] Database migrations and Row-Level Security implemented.
- [x] Tenant isolation verified using data matrix and query checks.
- [x] All 252 automated tests passing.
- [x] Database role checks passing on both Neon branches.
- [x] MCP server deployed successfully on Cloudflare Workers.
- [x] Authentication and live server checks passing.
- [x] Claude and ChatGPT connected to the same company.
- [x] Pagination, sales summaries, and order creation tested.
- [x] All four additional MCP tools tested.
- [x] Hyperdrive connectivity verified through metrics.
- [x] Screenshots saved.
- [x] Changes committed, pushed, and tagged `step-06-done`.

## What I built and how to run it

I built six sales data tools using Neon PostgreSQL:
- list_orders
- get_sales_summary
- create_order
- answer_business_question
- Tools implemented:
    - describe_schema
    - answer_business_question
    - compare_designs
    - list_orders
    - get_sales_summary
    - create_order
    - list_company_members

The tools connect to Neon through Cloudflare Hyperdrive.
To run locally:
npm run dev

## My decisions

- Used step-06 as the production branch and step-06-dev for development.
- Kept Hyperdrive query caching disabled.
- Used stockroom_connector instead of the database owner for the Worker.
- Allowed all company members to create orders.
- Used transactions so an order and its items are saved together.
- Added Row-Level Security (RLS) to protect company data.
- Kept org_id filters in queries as an additional security layer.

## Hyperdrive config

Created on 2026-12-23 with `npm run db:create-hyperdrive` (it runs `cf hyperdrive create`).

| Setting | Value |
| --- | --- |
| Config ID | `91dfde98549b412fa5bb324f1904d1a7` |
| Neon branch | `step-06` (production), direct host |
| Database user | `stockroom_connector` |
| Query caching | Off |

Evidence: Cloudflare's reply to the create command showed `"caching": { "disabled": true }` and the user `stockroom_connector`.

## Which check catches which bug

There are two locks between companies: the row-level security policies, and the `org_id` filter in every query. Each lock has its own check.

- **The data matrix** (`test/data-matrix.test.ts`) works as the connector role, with the policies on. Company Alpha tries every table and every tool while company Bravo's rows are there as bait. It also runs the role checks (`scripts/role-checks.ts`), which compare each policy with the exact rule.
- **The query check** (`test/query-check.test.ts`) runs the same tool calls as a role that skips the policies, on the test database only. Now only the queries' own `org_id` filters keep Bravo's rows out. Both companies use the same ids, so a join that forgets `org_id` picks up Bravo's rows too.

Each bug was planted alone on 2026-12-23, on the local test database, and then removed:

| Planted bug | Data matrix | Query check | Why |
| --- | --- | --- | --- |
| 1. The `customers` policy has `WITH CHECK (true)` | **Caught** (3 tests failed) | Not caught | Alpha could save a customer that belongs to Bravo. The query check only looks at the tools, and no tool writes customers. |
| 2. `list_orders` runs outside `forTenant` | **Caught** (4 tests failed) | **Caught** (4 tests failed) | No company was set, so the policies hid every row. Nothing leaked, but Alpha could not see its own orders. The query check noticed because its answers with and without the policies no longer matched. |
| 3. The query behind the sales totals has no `org_id` in its `WHERE` | **Not caught** (every test passed) | **Caught** (11 tests failed) | The policies still hid Bravo's rows, so every answer looked right. Without the policies, Bravo's sales were added to Alpha's. |

Bug 3 matters although nothing leaked. The filter is the lock that still holds if a policy is dropped, if the Worker gets a role that skips policies, or if a cache that does not see the company is switched on.

## Live test results

Tested on 2026-12-23 on the live server, signed in with one account in both apps. My company held the demo sales: 196 orders.

| App | What I asked | Result | Screenshot |
| --- | --- | --- | --- |
| Claude | Latest orders, 10 per page, then the next page | SO-1191 to SO-1182, then a second page from SO-1181 | `claude.png` |
| Claude | Sales summary by product, January to June 2026, and the top 3 customers | Matched the expected totals: 103 orders and PKR 4,877,585, then 196 orders and PKR 9,286,425 | none |
| Claude | Create an order: 2 Basmati Rice 5kg and 1 Cooking Oil 5L | SO-1197, PKR 8,190 | `claude-2.png` |
| ChatGPT | Latest orders, 10 per page, then the next page | SO-1197 first, then SO-1191 | `chatgpt.png` |
| ChatGPT | Total sales and the top 3 customers | Matched the expected totals: 197 orders and PKR 9,294,615 | none |
| ChatGPT | Create an order: 5 Cooking Oil 5L | SO-1198, PKR 14,450 | `chatgpt-2.png` |

After the redeploy with the fixes, I asked Claude to call the four tools that were not tested yet. All four worked (`claude-3.png`):

| Tool | Result |
| --- | --- |
| `list_company_members` | One member: me, as admin |
| `describe_schema` | 8 categories, 10 customers, 13 products, 198 orders, 401 order items |
| `answer_business_question`, revenue by city | Multan first with PKR 1,429,575; the ten cities add up to PKR 9,309,065 |
| `compare_designs`, customer cities | One difference: Al-Madina Store is in Lahore and Rawalpindi in the spreadsheet, but only in Rawalpindi in the new design |

Claude noticed one order more than before: SO-1198, which I created in ChatGPT.

A read-only check in Neon after the first tests found both new orders with these totals, and 198 orders and PKR 9,309,065 in my company.

Claude wondered why the number jumped from SO-1191 to SO-1197. SO-1192 to SO-1196 exist, but have earlier dates, so they are not at the top of the list. The `create_order` description now explains this.

## Evidence that requests went through Hyperdrive

The Metrics tab of the Hyperdrive config `learn-mcp-step-06`, after the tests (`hyperdrive-metrics.png` and `hyperdrive-metrics-2.png`):

| Metric | Value |
| --- | --- |
| Queries | 59 |
| Cache hits / misses | 0 / 0 |
| Transaction | 35 |
| Cache disabled | 13 |
| Uncacheable | 11 |
| Errors | 0 |

The Worker has no other way to reach Neon, because it holds no database connection string.

## Things to remember

- **Don't change `BETTER_AUTH_SECRET` on this server.** It encrypts the sign-in keys stored in D1, so a new value can break sign-in for everyone.
- **The first deploy needed the secret with it.** `cf` refuses to deploy a new Worker without it, and `cf workers secrets update` fails before the Worker exists. I put a random value in `.dev.vars.deploy` (git-ignored), Claude ran `npx cf deploy --secrets-file .dev.vars.deploy`, and I deleted the file. Later deploys keep the secret.
- **Neon's owner role, `neondb_owner`, has `BYPASSRLS`,** so row-level security does not stop it, even with `FORCE`. Only the migration, seed and check scripts use it, from my computer. The Worker signs in as `stockroom_connector`, which does not have `BYPASSRLS`.

## When Claude ran `cf` without asking

My rule was that Claude explains every `cf` command and waits for my approval. On 2026-12-22, while moving the step from `wrangler` to `cf`, it ran three lookups without asking:

1. `npx cf --help`
2. `npx cf workers types --help`
3. `npx cf cli search "create a D1 database"`

They only looked up commands and changed nothing. Claude told me in its next report, and listed the later lookups for approval first. A rule in a prompt is not a permission: it did not stop these commands.

## Check before the commit

On 2026-12-23 Claude ran the tests, went through the submission checklist and graded the work in three rounds. What it found and fixed:

- **A wrong answer:** for a company with more than 100 months of sales, `get_sales_summary` by month showed old months as the newest. A new test failed first and passes now.
- **Silent limits:** `answer_business_question` now says when a list may be cut off at 100 rows.
- **A new isolation test:** two companies call at the same moment. It caught a planted bug that kept the company in the Worker's memory.
- **Clearer code:** the four database scripts share `scripts/target.ts`, and `create_order` is split into a check and a save.

## Practice

_`Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C`._

**Score: 15/15**

- I practised testing database security by planting three bugs.
- I learned how the data matrix and query check detect different security problems.
- I also practised using Neon branches, Hyperdrive, transactions, and Row-Level Security.

## Reflection

_I want to learn more about database security, tenant isolation, and writing reliable MCP tools independently._

- What I learned:
I learned how to connect a Cloudflare Worker to Neon using Hyperdrive, build sales data tools, and protect company data using Row-Level Security.

- What was hard, and how I got past it:
Understanding the difference between the data matrix and query check was difficult. I understood it by planting bugs and observing which tests caught them.

- What I will learn next on my own:
I will learn how to deploy the Worker, test the tools using the production connector role, and verify that multiple companies' data remains isolated.
