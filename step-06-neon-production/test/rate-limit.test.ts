import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN, randomTestIp, signUp } from "./auth";

function signIn(email: string, password: string, ip: string) {
  return exports.default.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": ip },
    body: JSON.stringify({ email, password }),
  });
}

describe("auth rate limits", () => {
  it("allows 3 sign-in tries per 10 seconds from one address, then answers 429", async () => {
    const email = "rate-limit@example.com";
    await signUp(email);
    const attacker = randomTestIp();

    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await signIn(email, "wrong password", attacker)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);

    // The limit is per address: the real user, elsewhere, can still sign in.
    expect((await signIn(email, "correct horse battery", randomTestIp())).status).toBe(200);
  });

  it("counts by CF-Connecting-IP, so a made-up X-Forwarded-For doesn't reset the limit", async () => {
    const email = "spoof@example.com";
    await signUp(email);
    const attacker = randomTestIp();
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": attacker,
          "X-Forwarded-For": randomTestIp(),
        },
        body: JSON.stringify({ email, password: "wrong password" }),
      });
      statuses.push(response.status);
    }
    expect(statuses.at(-1)).toBe(429);
  });
});
