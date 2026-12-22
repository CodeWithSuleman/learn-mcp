// The three small pages a person sees while connecting this server from Claude
// or ChatGPT. Better Auth's OAuth server sends the browser here with a signed
// copy of the authorization request in the query string. Each page sends that
// signed query back (as oauth_query) when it calls Better Auth, which checks
// the signature and then continues the OAuth flow.
//
// - /sign-in: sign in or create an account with email and password.
// - /select-company: pick a company, only for people in more than one.
// - /consent: approve the app. Shows the app's name and where it will send you.

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: .8rem; }
  input, select { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .6rem 1rem; font: inherit; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; }
  .error { color: #d1242f; }
  code { background: #f6f8fa; padding: 0 .2rem; }
  [hidden] { display: none; }
`;

function page(title: string, body: string): string {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom sales</title>
<style>${STYLE}</style>
</head>
<body>
${body}
<p id="error" class="error" role="alert" hidden></p>
<script src="/auth-pages.js"></script>
</body>
</html>`;
  return html;
}

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

// No other site may frame these pages (so nobody can trick a click on
// "Allow"), and only our own script and the inline style may run.
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const SIGN_IN = page(
  "Sign in",
  `<h1>Sign in to Stockroom sales</h1>
<form id="sign-in">
  <label id="name-row" hidden>Name <input name="name" autocomplete="name"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" minlength="8" required></label>
  <button type="submit" id="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`,
);

const SELECT_COMPANY = page(
  "Choose a company",
  `<h1>Choose a company</h1>
<p>Which company is this connection for? The app will only see that company's sales data.</p>
<form id="select-company">
  <label>Company <select name="organizationId" required></select></label>
  <button type="submit">Continue</button>
</form>`,
);

const CONSENT = page(
  "Allow access",
  `<h1>Allow <span id="client-name">this app</span> to use your company's sales data?</h1>
<p id="client-check" class="muted"></p>
<p>After you allow it, you will be sent to <code id="redirect-host"></code>.</p>
<p class="muted">It asks for: <span id="scopes"></span></p>
<form id="consent">
  <button type="submit" name="accept" value="true">Allow</button>
  <button type="submit" name="accept" value="false">Deny</button>
</form>`,
);

// The browser script for all three pages. It is served from our own origin so
// the Content-Security-Policy can forbid inline scripts.
const SCRIPT = `"use strict";
const errorBox = document.getElementById("error");
function showError(message) { errorBox.textContent = message; errorBox.hidden = false; }

// The signed part of this page's query string, built the same way as Better
// Auth's own client: only the signed names (listed in ba_param), sig and ba_param.
function oauthQuery() {
  const params = new URLSearchParams(location.search);
  const signed = new Set(params.getAll("ba_param"));
  if (!params.has("sig") || signed.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || signed.has(key)) out.append(key, value);
  }
  return out.toString();
}

async function call(path, body, method = "POST") {
  const init = { method, credentials: "same-origin", headers: { Accept: "application/json" } };
  if (method === "POST") {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify({ ...body, oauth_query: oauthQuery() });
  }
  const response = await fetch("/api/auth" + path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong (" + response.status + ")");
  return data;
}

function follow(data) {
  if (data && data.url) { location.assign(data.url); return; }
  showError("Signed in, but the app did not send a next step. Go back to the app and try again.");
}

const signIn = document.getElementById("sign-in");
if (signIn) {
  let creating = false;
  document.getElementById("toggle").addEventListener("click", (event) => {
    event.preventDefault();
    creating = !creating;
    document.getElementById("name-row").hidden = !creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    event.target.textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  signIn.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    const form = new FormData(signIn);
    const email = String(form.get("email")), password = String(form.get("password"));
    try {
      const data = creating
        ? await call("/sign-up/email", { name: String(form.get("name") || email), email, password })
        : await call("/sign-in/email", { email, password });
      follow(data);
    } catch (error) { showError(error.message); }
  });
}

const selectCompany = document.getElementById("select-company");
if (selectCompany) {
  const select = selectCompany.elements.namedItem("organizationId");
  call("/organization/list", undefined, "GET").then((companies) => {
    for (const company of companies) select.add(new Option(company.name, company.id));
  }, (error) => showError(error.message));
  selectCompany.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await call("/organization/set-active", { organizationId: select.value });
      follow(await call("/oauth2/continue", { postLogin: true }));
    } catch (error) { showError(error.message); }
  });
}

const consent = document.getElementById("consent");
if (consent) {
  const params = new URLSearchParams(location.search);
  const clientId = params.get("client_id") || "";
  // The MCP spec asks the consent screen to show where the browser goes next.
  try { document.getElementById("redirect-host").textContent = new URL(params.get("redirect_uri") || "").host; }
  catch { document.getElementById("redirect-host").textContent = "(unknown)"; }
  // Anyone can register an app through Dynamic Client Registration and call it
  // "Claude". A Client ID Metadata Document is different: its client_id is a
  // URL on the app's own website, and we fetched the app's details from there.
  // So say which one this is, to help people spot a fake.
  let checkedAt = "";
  try { const url = new URL(clientId); if (url.protocol === "https:") checkedAt = url.host; } catch {}
  document.getElementById("client-check").textContent = checkedAt
    ? "This app's details come from " + checkedAt + "."
    : "This app registered itself, so its name is not checked. Only allow it if you just added this server in Claude, ChatGPT or another app you trust.";
  document.getElementById("scopes").textContent = (params.get("scope") || "your account").split(" ").join(", ");
  call("/oauth2/public-client?client_id=" + encodeURIComponent(clientId), undefined, "GET").then((client) => {
    if (client && client.client_name) document.getElementById("client-name").textContent = client.client_name;
  }, () => {});
  consent.addEventListener("submit", async (event) => {
    event.preventDefault();
    const accept = event.submitter ? event.submitter.value === "true" : false;
    try { follow(await call("/oauth2/consent", { accept })); }
    catch (error) { showError(error.message); }
  });
}
`;

const ROUTES: Record<string, () => Response> = {
  "/sign-in": () => htmlResponse(SIGN_IN),
  "/select-company": () => htmlResponse(SELECT_COMPANY),
  "/consent": () => htmlResponse(CONSENT),
  "/auth-pages.js": () =>
    new Response(SCRIPT, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" },
    }),
};

// Returns the page for a GET request to one of the paths above, or null.
export function servePage(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const route = ROUTES[new URL(request.url).pathname];
  return route ? route() : null;
}
