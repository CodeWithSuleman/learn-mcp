https://learn-mcp-step-04.codewithsuleman.workers.dev/mcp

# Step 04 notes: auth with Better Auth and D1

**Done when:** _(Nobody can use /mcp without signing in; each user sees and changes only their own notes, scoped by the company and user from the verified token; only admins can use list_company_members; the deployed server works in Claude and ChatGPT; and all tests pass, including the isolation tests.)_

The step 03 notes server, copied as the Worker `learn-mcp-step-04` with its own KV namespace (`learn-mcp-step-04-notes`, binding `NOTES`) and a new D1 database for sign-in (`learn-mcp-step-04-auth`, binding `DB`), so steps 02 and 03 keep working while they are graded.

## What we built

- **Sign-in in front of `/mcp`.** Every request needs a valid access token. Without one, `/mcp` answers `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, which is how Claude and ChatGPT find our sign-in and start it by themselves.
- **Better Auth as the OAuth server**, inside the same Worker, with its data in D1. It serves the discovery documents (`/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth`), the sign-in flow under `/api/auth`, and our own small pages: `/sign-in`, `/select-company` and `/consent`.
- **Companies and roles.** Every user belongs to a company with a role (`admin` or `member`). The first sign-up creates a personal company with that user as admin.
- **Who is calling, inside every tool.** `/mcp` checks the token, then builds the caller's identity: the user and the company come from the verified token (`sub` and our `org_id` claim), and the role is looked up in D1's `member` table on every request. Tools, resources and the prompt read it with `identityOf(ctx)`. No tool takes a user or company id as input. Someone removed from the company gets `403` on their very next call, even with an unexpired token.
- **Per-user notes.** Every KV key starts with the company and the user: `org:<orgId>:user:<userId>:note:<noteId>` (and `...:category:<category>:<noteId>` for the category index). Listing only looks under the caller's prefix, the cursor is sealed to that prefix, and another user's note id is simply "not found". The `note://{id}` resources and the `summarize_notes` prompt are scoped the same way.
- **An admin-only tool, `list_company_members`.** It lists the people in the caller's company. A member gets a clear `403 Forbidden` tool error. The role check runs inside the tool on every call.
- **List-changed notifications only reach the note's owner.** Each user with a listen stream open gets their own MCP handler (`src/listen.ts`), so creating or deleting a note tells only that user's streams.

## Auth choices we made

| Choice | What we picked | Why |
| --- | --- | --- |
| How people sign in | Email and password, on our own `/sign-in` page | Simplest to run. There is no email service yet, so emails are not verified (see "Still open"). |
| Role of the person who creates a company | `admin` (Better Auth's `owner` role is not used) | The step asks for two roles, `member` and `admin`. |
| Better Auth | 1.7.30, with `mcp()` (the OAuth server), `cimd()`, `jwt()` and `organization()` | `mcp()` is itself the OAuth server, so there is no separate `oauthProvider()`. |
| MCP handler | Kept `createMcpHandler` from `agents/mcp/server` | No Durable Object needed. `requireMcpAuth` from `@better-auth/mcp` wraps it. |
| How apps identify themselves | Client ID Metadata Documents first, Dynamic Client Registration only as the fallback | The 2026-07-28 spec prefers CIMD. ChatGPT uses CIMD (`https://chatgpt.com/oauth/client.json`). Claude uses CIMD when the metadata offers it (our connector form showed "Claude's OAuth client (CIMD)"), and DCR otherwise. |
| CIMD fetcher | Our own (`src/cimd-fetch.ts`) | Better Auth only ships a Node.js one. Ours allows HTTPS only, GET or HEAD only, refuses private and special addresses, refuses every redirect (301, 302, 303, 307, 308) and lets `304 Not Modified` through, because Better Auth revalidates a cached document with `If-None-Match`. |
| Access tokens | JWTs signed by the `jwt()` plugin, for exactly `https://learn-mcp-step-04.codewithsuleman.workers.dev/mcp` | `/mcp` checks signature, issuer, audience, expiry and `azp` without a database lookup. A token for any other server is refused. |
| Which company a connection is for | Picked at sign-in (on `/select-company` if the user is in more than one), stored in the token as `org_id` | The company always comes from the verified token, never from anything the model sends. |
| Rate limits | On, by `CF-Connecting-IP` | Better Auth only turns them on when `NODE_ENV` is `production`, which a Worker never sets. |
| `compatibility_date` | `2026-12-06` | The installed workerd rejects later dates in the tests. |

**SSO (prompt 9) was skipped for time.** We did not add the `@better-auth/sso` plugin or the Enterprise-Managed Authorization notes.

## The zod alias, and why

The first deploy failed: Cloudflare rejected the Worker because it crashed at startup with `ZodLazy is not a constructor` (`wrangler dev` crashed the same way). The tests passed because Vitest bundles the code differently from Wrangler.

- **The cause.** One Better Auth file is loaded later with a dynamic `import()`, so esbuild (Wrangler's bundler) packs Zod to start only on demand. The MCP SDK imports `zod/v4` at the top, and esbuild skipped starting Zod first, because Zod marks its files as having no side effects. So the SDK used Zod's classes before they existed.
- **The fix.** `"alias": { "zod/v4": "zod" }` in `wrangler.jsonc`. The SDK's import then goes through `zod`, which gives it Zod's CommonJS build. That build starts as soon as it is loaded, so it is always ready.
- **Not what the README says.** The step README blames two copies of Zod. In our bundle the cause was Zod starting too late, and the alias actually leaves two copies in the bundle (about 1 MB more), which does no harm. We chose the alias over upgrading Wrangler or switching to Cloudflare's Vite plugin, because it is one line and easy to remove when esbuild fixes the ordering.

## The remote migration that ran before I approved it

In prompt 4, Claude applied `migrations/0001_better_auth.sql` (15 tables) to the **remote** D1 database as well as the local one, because the prompt said "generate the schema migrations ... and apply them". I had not separately approved a change to the live database. Nothing was lost (the database was new and empty), but a remote change should always wait for an explicit yes. From then on, Claude asked me before every remote change and every deploy.

## Rotating the secret

`BETTER_AUTH_SECRET` signs cookies and the OAuth query on the sign-in pages, and it also encrypts the token-signing key that Better Auth keeps in D1. So changing it is not a quick swap: plan for everyone to sign in and reconnect again, and check sign-in from Claude and ChatGPT right after. I have not tested a rotation. The secret lives only in Wrangler secrets (production) and `.dev.vars` (local, ignored by git). The tests use a throwaway value.

## Security review (prompt 8 and the end-of-step review)

| Area | What we checked or fixed | Test |
| --- | --- | --- |
| Tokens | Signature, issuer, audience, expiry and `azp` are checked. Missing token, garbage, tampered signature, wrong audience, wrong issuer, expired, `alg: none` and a token with no company are all refused with `401`. | `test/mcp-auth.test.ts` |
| Redirect URIs | Registration accepts HTTPS only (plus loopback for native apps), with no fragments. The code only goes back to a registered URI, matched exactly. PKCE with `S256` is required. | `test/redirect-uris.test.ts` |
| CIMD fetcher | Refuses each redirect and never fetches its `Location`. Lets `304` through. End to end, a redirecting document gets `invalid_client` and a cached document is revalidated with `If-None-Match`. | `test/cimd-fetch.test.ts` |
| Sign-in pages and fake app names | The pages can't be framed by another site and run only our own script. Anyone can register an app through DCR and call it "Claude", so the consent page now says when an app's name wasn't checked, and names the website a CIMD app's details came from. | `test/pages.test.ts` |
| Notifications | A note change reaches only its owner's listen streams. | `test/notifications.test.ts` |
| CORS | A browser's preflight to `/mcp` works, and a browser can read the `401` challenge. A page on another website still gets `403`. The sign-in endpoints send no CORS headers on purpose, because they use cookies. | `test/mcp-auth.test.ts` |
| Rate limits | Turned on, keyed by `CF-Connecting-IP`. Sign-in and sign-up allow 3 tries per 10 seconds per address. The token and registration endpoints allow more, because Claude's and ChatGPT's servers call them for all of their users. | `test/rate-limit.test.ts` |
| Tenant isolation | Another user in the same company, and a user in another company, can't get, list, delete or read (as a resource) someone else's note. A member can't use the admin tool. | `test/isolation.test.ts` |

The tests: 14 files, 82 tests, all passing.

## Test results in each client (2026-12-09)

I tested the deployed server at the URL at the top of this file, with made-up notes.

| Client | Who | What happened | Screenshot |
| --- | --- | --- | --- |
| Claude (claude.ai) | Me | Added the custom connector with "Claude's OAuth client (CIMD)", signed in on our page and allowed access. "Show me my notes" listed my note "Call with Ali at Karachi Foods". "Who are the members of my company?" ran `list_company_members` and showed me as the only member, with the `admin` role. | `claude-connect-form.png`, `claude-consent.png`, `claude.png`, `claude-members.png` |
| ChatGPT (custom MCP server) | A second user | Signed in as a different user and allowed access. Saved a meeting note ("Meeting with Sana – Lahore Traders"). "Show me my notes" listed only that note, so the second user could not see my notes. | `chatgpt-consent.png`, `chatgpt.png` |

The consent screenshots were taken before the "app's details come from ..." line was added in the security review.

## Still open

- **Rate limits are kept per Worker copy.** They slow down password guessing but can't stop someone spread over many Cloudflare copies. A shared limit needs a Durable Object or Cloudflare's Rate Limiting binding (deferred).
- **Emails are not verified,** so anyone can sign up with an address they don't own. Today that only gives them a personal company of their own. It matters once invitations exist (deferred: needs an email service).
- **The CIMD fetcher can't check the resolved address** of a client's document URL, because a Worker has no DNS API (deferred: an egress proxy that checks the address).
- **Registration is open** (needed for DCR). The rate limit slows it, but old unused registrations are never cleaned up.
- **Notifications only reach streams on the same Worker copy** that ran the tool (they are only a hint; lists are never cached).
- **An access token stays valid until it expires** (1 hour) after the user revokes the app. Removing someone from the company takes effect at once, because the role is checked on every request.

## Second AI review

ChatGPT reviewed a zip of `step-04-auth/` (code, tests and the README, without NOTES.md, the screenshots or Claude's grades).

| Area | ChatGPT's grade |
| --- | --- |
| Correctness | 9.0 |
| Security and tenant isolation | 8.5 |
| Clarity | 9.3 |

**Its main conclusion:** the architecture is sound. Identity comes from the verified token, the role is checked in D1 on every request, and notes, resources, the prompt and notifications are all scoped to the company and user. It found no way for one user or company to read or change another's notes, and recommended keeping the current structure.

| Finding | Holds? | What we did |
| --- | --- | --- |
| 1. Rate limits are kept in each Worker copy's memory, so they can be spread across copies | Yes | **Deferred.** A shared counter needs a Durable Object or Cloudflare's Rate Limiting binding, which is new infrastructure for a later step (step 11 covers Durable Objects, step 16 security hardening). The code comment in `src/auth.ts` now says plainly that this is a brake on password guessing, not a wall. |
| 2. The CIMD fetcher can't check or pin the address a name resolves to | Yes, as a limit of Workers | **Documented, deferred.** A Worker has no DNS API, so pinning isn't possible here. We already refuse private IPs, private names, redirects and non-HTTPS. `src/cimd-fetch.ts` now states the remaining risk and the stronger fix (an egress proxy that checks the address). We have not tested how Cloudflare treats a public name that resolves to a private address. |
| 3. Emails aren't verified | Yes | **Deferred.** It needs an email service. There are no invitations yet, so today a fake address only gets its own personal company. Verification must come before invitations. |
| 4. Deployment and real Claude and ChatGPT use aren't shown | No | **Rejected.** The zip left out NOTES.md and the screenshots on purpose. The deployed `/mcp` URL was live-checked on 2026-12-09, and both clients worked (see "Test results in each client"). |
| 5. Submission checklist items are missing from the zip | Partly | **Rejected for the zip, open for me:** NOTES.md and the screenshots exist. The defence video, the tag, the push and the form are mine to do. |
| "Could not run the tests" | n/a | The typecheck and all 82 tests pass on my PC. |

## Practice

_(`Practice: 1B, 2C, 3D, 4A, 5B, 6C, 7A, 8D, 9C, 10A`, `Score: 10/10`)_

## Defence video

_([Defence Video](https://www.loom.com/share/80103be29fa44a8f9314dfb284d8b12e))_

## Reflection

1. **What I learned**

_(I learned how to secure an MCP server using Better Auth and OAuth. I understood access tokens, company-based authorization, tenant isolation, CIMD, DCR, and how to protect tools and resources. I also learned how to use D1 for authentication data and KV for storing user notes securely.)_

2. **What was hard and how I got past it**

_(The most challenging part was understanding authentication and company-level data isolation. Initially, I was confused about how the server identifies a user's company from the access token and prevents users from accessing other users' notes. I overcame this by studying the authentication flow, understanding token verification, reviewing the code, and running security tests.)_

3. **What I will learn next on my own**

_(I will learn more about OAuth security, MCP authorization, enterprise-managed authorization, and advanced tenant isolation. I also want to improve my skills in security testing and understand how to build and deploy production-ready MCP servers.)_
