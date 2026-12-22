import { env } from "cloudflare:workers";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";

// The Worker's public origin, such as https://learn-mcp-step-06.codewithsuleman.workers.dev
// (cloudflare.config.ts), or http://localhost:8787 when .dev.vars overrides it for `npm run dev`.
// The Better Auth CLI (npx auth generate) loads this file outside a Worker,
// with a stand-in env whose values are not URLs. Only then do we fall back to
// localhost, which is enough for it to read the schema.
const configuredOrigin = String(env.BETTER_AUTH_URL);
const ORIGIN = URL.canParse(configuredOrigin) ? configuredOrigin.replace(/\/+$/, "") : "http://localhost:8787";

// The MCP server's own URL. Every access token is issued for exactly this
// audience, and /mcp rejects tokens issued for anything else (RFC 8707).
export const MCP_RESOURCE = `${ORIGIN}/mcp`;

// The scopes a client may ask for. These are the OpenID Connect defaults:
// openid, profile and email describe the user, and offline_access gives a
// refresh token, so Claude and ChatGPT stay signed in.
const SCOPES = ["openid", "profile", "email", "offline_access"];

// The two roles inside a company. We use Better Auth's built-in admin and
// member permission sets, and leave out its third "owner" role.
const ROLES = { admin: adminAc, member: memberAc };

// The IDs of the companies a user belongs to, oldest first. Read straight from
// D1 so it is always current.
async function companiesOf(userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC",
  )
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}

// The whole Better Auth setup, built by a function so the schema script
// (scripts/auth-schema.ts) can build a second copy with a scratch SQLite
// database. Plugins hold state, so each copy needs its own.
export function buildAuthOptions(database: BetterAuthOptions["database"]) {
  return {
    // Where Better Auth lives. Its routes are under /api/auth (the default
    // basePath), so the OAuth issuer is `${ORIGIN}/api/auth`.
    baseURL: ORIGIN,
    // Signs cookies, the OAuth query on the sign-in and consent pages, and
    // encrypts the JWT signing key in the database. A secret: it comes from
    // .dev.vars locally and from `cf workers secrets update` in production.
    secret: env.BETTER_AUTH_SECRET,
    // D1 is supported natively: Better Auth wraps the binding with its built-in
    // Kysely SQLite adapter. Only auth data lives here; business data lives in Neon.
    database,
    // Our own sign-in page uses email and password. There is no email service
    // yet, so emails are not verified.
    emailAndPassword: { enabled: true, autoSignIn: true },
    // The JWT plugin's own /token endpoint hands out session JWTs for the app's
    // own use. MCP clients get their tokens from /oauth2/token instead, so we
    // switch it off.
    disabledPaths: ["/token"],
    // Better Auth sends anonymous usage data by default. Keep it off.
    telemetry: { enabled: false },
    // Limits how often one address may call the auth endpoints: 3 tries per
    // 10 seconds for sign-in and sign-up, 100 per 10 seconds for the rest.
    // Better Auth only turns this on when NODE_ENV is "production", which a
    // Worker never sets, so we turn it on ourselves. The counts live in this
    // Worker copy's memory, and Cloudflare runs many copies, so someone whose
    // requests reach different copies gets more tries. Treat this as a brake
    // on password guessing, not a wall. A shared counter (a Durable Object or
    // Cloudflare's Rate Limiting binding) is deferred, see NOTES.md.
    rateLimit: { enabled: true, storage: "memory" },
    advanced: {
      // The caller's address, for rate limits and the session record.
      // Cloudflare sets CF-Connecting-IP itself, while X-Forwarded-For (the
      // default) can start with any value the caller likes.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    databaseHooks: {
      user: {
        create: {
          // A user's first sign-up creates a personal company, with them as admin.
          // There is no request or session here, so createOrganization runs as a
          // server action for userId.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Every new session starts in the user's oldest company, so the consent
          // step always has a company to put in the token.
          before: async (session, ctx) => {
            if (!ctx) return;
            const members = await ctx.context.adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
              sortBy: { field: "createdAt", direction: "asc" },
              limit: 1,
            });
            const first = members[0];
            if (!first) return;
            return { data: { ...session, activeOrganizationId: first.organizationId } };
          },
        },
      },
    },
    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can check a token without a database lookup.
      // disableSettingJwtHeader stops it adding a set-auth-jwt header to every
      // session response, which an OAuth server does not need.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants) and roles. creatorRole makes the person who creates
      // a company its admin. Users can't create more companies themselves: each
      // gets one personal company, made by the hook above.
      organization({
        roles: ROLES,
        creatorRole: "admin",
        allowUserToCreateOrganization: false,
      }),

      // The OAuth 2.1 authorization server for MCP. It also serves the
      // protected resource metadata at /.well-known/oauth-protected-resource.
      mcp({
        // The audience every token is bound to, also published as `resource` in
        // the protected resource metadata. It must equal the URL users paste into
        // Claude or ChatGPT.
        resource: MCP_RESOURCE,
        scopes: SCOPES,
        // Our pages (src/pages.ts). Better Auth sends the browser there with a
        // signed copy of the authorization request.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // After sign-in and before consent, a user in more than one company picks
        // which one this connection is for. The pick becomes the consent's
        // reference id, then the token's org_id claim.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, isContinuation }) => {
            if (isContinuation) return false;
            return (await companiesOf(user.id)).length > 1;
          },
          // Which company this connection is for: the one picked on
          // /select-company (the session's active company), or the user's only
          // company. It must be one the user belongs to right now.
          consentReferenceId: async ({ user, session }) => {
            const companies = await companiesOf(user.id);
            const active = session.activeOrganizationId;
            if (typeof active === "string" && companies.includes(active)) return active;
            if (companies.length === 1) return companies[0];
            throw new Error("Choose a company before connecting");
          },
        },
        // Puts the chosen company in the access token, so /mcp reads it from the
        // verified token and never from a tool argument. The role is not put in
        // the token: /mcp looks it up in D1 on every request instead.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
        // Dynamic Client Registration, kept only as the fallback the MCP spec
        // still allows for clients that don't use a Client ID Metadata Document.
        // It is open (no session needed), so registered clients only ever get
        // the scopes above.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: SCOPES,
        // Claude's and ChatGPT's servers call the token and registration
        // endpoints for all of their users from a few shared addresses, so the
        // per-address limits (20 and 5 a minute by default) would soon turn
        // real users away. Browsers still get the default limits on sign-in
        // and authorize.
        rateLimit: {
          token: { window: 60, max: 600 },
          register: { window: 60, max: 60 },
        },
      }),

      // Client ID Metadata Documents: a client's ID is an HTTPS URL to a JSON
      // document describing it (name, redirect URIs). This is what ChatGPT uses,
      // and what Claude uses when the server advertises it. It adds
      // client_id_metadata_document_supported: true to the server metadata.
      cimd({
        fetchClientMetadataResource,
        // Checks documents against the MCP 2026-07-28 rules: client_id,
        // client_name and at least one redirect URI are required.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}

export const auth = betterAuth(buildAuthOptions(env.DB));
