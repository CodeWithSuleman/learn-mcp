import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { MCP_URL, ORIGIN } from "./auth";

// A made-up client that identifies itself with a Client ID Metadata Document,
// the way ChatGPT does with https://chatgpt.com/oauth/client.json.
const CLIENT_ID = "https://client.learn-mcp.dev/oauth/client.json";
const REDIRECT_URI = "https://client.learn-mcp.dev/callback";
const DOCUMENT = {
  client_id: CLIENT_ID,
  client_name: "CIMD test client",
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: "none",
};

// Replaces the network for one test: every fetch() to the client's host gets
// `answer`, and the test can see each request that went out.
function stubNetwork(answer: () => Response) {
  const sent: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    sent.push(request);
    if (new URL(request.url).host !== "client.learn-mcp.dev") throw new Error(`unexpected fetch to ${request.url}`);
    return answer();
  });
  return sent;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// The same call Better Auth's cimd() plugin makes.
function fetchDocument(headers: Record<string, string> = {}) {
  return fetchClientMetadataResource(CLIENT_ID, {
    headers: { Accept: "application/json", ...headers },
    redirect: "manual",
  });
}

describe("the Client ID Metadata Document fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect and never follows it`, async () => {
      const sent = stubNetwork(
        () => new Response(null, { status, headers: { Location: "https://169.254.169.254/latest/meta-data/" } }),
      );
      await expect(fetchDocument()).rejects.toThrow(`redirect (HTTP ${status})`);
      // One request, to the client_id URL only, sent with redirect: "manual".
      expect(sent.map((r) => r.url)).toEqual([CLIENT_ID]);
      expect(sent[0]!.redirect).toBe("manual");
    });
  }

  it("lets 304 Not Modified through, so Better Auth can revalidate its cached copy", async () => {
    const sent = stubNetwork(() => new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    const response = await fetchDocument({ "If-None-Match": '"v1"' });
    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe('"v1"');
    // The If-None-Match header reached the client's server unchanged.
    expect(sent[0]!.headers.get("If-None-Match")).toBe('"v1"');
  });

  it("returns a 200 document as is", async () => {
    stubNetwork(() => Response.json(DOCUMENT));
    const response = await fetchDocument();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(DOCUMENT);
  });

  for (const url of [
    "http://client.learn-mcp.dev/oauth/client.json",
    "https://localhost/client.json",
    "https://127.0.0.1/client.json",
    "https://10.0.0.5/client.json",
    "https://metadata.google.internal/client.json",
    "https://printer.local/client.json",
    "https://user:pass@client.learn-mcp.dev/client.json",
  ]) {
    it(`refuses ${url} without sending anything`, async () => {
      const sent = stubNetwork(() => Response.json(DOCUMENT));
      await expect(fetchClientMetadataResource(url, { redirect: "manual" })).rejects.toThrow(TypeError);
      expect(sent).toHaveLength(0);
    });
  }
});

// The whole path: an MCP client starts sign-in with a URL as its client_id,
// and Better Auth fetches the document through our fetcher.
describe("signing in with a Client ID Metadata Document", () => {
  // Each test uses its own client_id, because Better Auth caches documents.
  function authorize(clientId: string) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid",
      state: "xyz",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: MCP_URL,
    });
    return worker.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, { redirect: "manual" }),
      env as Env,
      {} as ExecutionContext,
    );
  }

  it("sends the user to sign in when the document is served directly", async () => {
    const clientId = "https://client.learn-mcp.dev/oauth/direct.json";
    stubNetwork(() => Response.json({ ...DOCUMENT, client_id: clientId }));
    const response = await authorize(clientId);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!, ORIGIN).pathname).toBe("/sign-in");
  });

  it("refuses the client when its document URL redirects", async () => {
    const clientId = "https://client.learn-mcp.dev/oauth/moved.json";
    const sent = stubNetwork(
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.learn-mcp.dev/client.json" } }),
    );
    const response = await authorize(clientId);
    expect(sent.map((r) => r.url)).toEqual([clientId]);
    const location = response.headers.get("Location") ?? "";
    // Never on to sign-in, and never back to the client's redirect URI.
    expect(location).not.toContain("/sign-in");
    expect(location).not.toContain("client.learn-mcp.dev");
    expect(response.status).toBe(400);
    expect(location).toBe("");
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  });

  it("revalidates a cached document with If-None-Match and accepts 304 Not Modified", async () => {
    const clientId = "https://client.learn-mcp.dev/oauth/cached.json";
    // no-cache: Better Auth may keep the document, but must check it again
    // with the client's server before each use.
    let answer = () =>
      Response.json({ ...DOCUMENT, client_id: clientId }, { headers: { ETag: '"v1"', "Cache-Control": "no-cache" } });
    const sent = stubNetwork(() => answer());
    expect((await authorize(clientId)).status).toBe(302);

    answer = () => new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    const response = await authorize(clientId);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers.get("If-None-Match")).toBe('"v1"');
    // The cached document is still good, so sign-in goes ahead.
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!, ORIGIN).pathname).toBe("/sign-in");
  });
});
