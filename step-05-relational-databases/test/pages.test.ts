import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./auth";

describe("the sign-in pages", () => {
  for (const path of ["/sign-in", "/select-company", "/consent"]) {
    it(`serves ${path} so no other site can frame it or run scripts in it`, async () => {
      const response = await exports.default.fetch(`${ORIGIN}${path}`);
      expect(response.status).toBe(200);
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    });
  }

  it("tells people on the consent page whether an app's name was checked", async () => {
    const page = await (await exports.default.fetch(`${ORIGIN}/consent`)).text();
    expect(page).toContain('id="client-check"');
    const script = await (await exports.default.fetch(`${ORIGIN}/auth-pages.js`)).text();
    expect(script).toContain("This app's details come from ");
    expect(script).toContain("This app registered itself, so its name is not checked.");
    // Text from the URL is only ever set with textContent, never as HTML.
    expect(script).not.toContain("innerHTML");
  });
});
