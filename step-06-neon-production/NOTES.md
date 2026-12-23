# Step 06 notes: Production data tools on Neon

Live server: not deployed yet
Route:
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

I built six sales data tools using Neon PostgreSQL:
- list_orders
- get_sales_summary
- create_order
- answer_business_question
- Other sales tools already implemented in the project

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

## Practice

- I practised testing database security by planting three bugs.
- I learned how the data matrix and query check detect different security problems.
- I also practised using Neon branches, Hyperdrive, transactions, and Row-Level Security.

## Reflection

- What I learned:
I learned how to connect a Cloudflare Worker to Neon using Hyperdrive, build sales data tools, and protect company data using Row-Level Security.

- What was hard, and how I got past it:
Understanding the difference between the data matrix and query check was difficult. I understood it by planting bugs and observing which tests caught them.

- What I will learn next on my own:
I will learn how to deploy the Worker, test the tools using the production connector role, and verify that multiple companies' data remains isolated.
