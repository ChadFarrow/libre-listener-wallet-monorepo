import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { LibreNWCPushGateway, GATEWAY_USER_AGENT, GATEWAY_VERSION } from "../../index";

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8"),
) as { version: string };

describe("gateway User-Agent (workspace rule 17)", () => {
  it("uses the package.json version", () => {
    expect(GATEWAY_VERSION).toBe(pkg.version);
  });

  it("has the <App>/<version> (+<public link>) form, with no browser or library default", () => {
    expect(GATEWAY_USER_AGENT).toMatch(/^LibreNWCPushGateway\/\d+\.\d+\.\d+ \(\+https:\/\/\S+\)$/);
    expect(GATEWAY_USER_AGENT).not.toMatch(/Mozilla|node|undici|axios/i);
    expect(GATEWAY_USER_AGENT).not.toContain("@");
  });
});

describe("RGS upstream fetch sends the gateway User-Agent", () => {
  const UPSTREAM = "https://rapidsync.lightningdevkit.org/snapshot/";
  const PORT = 3097;
  const realFetch = globalThis.fetch;
  let gateway: LibreNWCPushGateway;
  const seen: Array<string | null> = [];

  beforeAll(async () => {
    globalThis.fetch = ((input: any, init?: any) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input);
      if (url.startsWith(UPSTREAM)) {
        seen.push(new Headers(init?.headers).get("user-agent"));
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      }
      return realFetch(input, init);
    }) as typeof fetch;
    gateway = new LibreNWCPushGateway({ host: "127.0.0.1", port: PORT, dbPath: ":memory:" });
    await gateway.start();
  });

  afterAll(async () => {
    await gateway.stop();
    globalThis.fetch = realFetch;
  });

  it("names the gateway on the upstream request", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/rgs/snapshot/1700000000`);
    expect(res.status).toBe(200);
    expect(seen).toEqual([GATEWAY_USER_AGENT]);
  });
});

describe("web push wake-up sends the gateway User-Agent", () => {
  it("passes the User-Agent header to web-push for each subscription", async () => {
    // web-push is the outbound HTTP boundary (the push service). Spy on it so no request leaves
    // the test; the DB is the real in-memory SQLite.
    const { default: webpush } = await import("web-push");
    const { vi } = await import("vitest");
    const spy = vi.spyOn(webpush, "sendNotification").mockResolvedValue({ statusCode: 201, body: "", headers: {} });
    const gateway = new LibreNWCPushGateway({ host: "127.0.0.1", port: 3096, dbPath: ":memory:" });
    await gateway.start();
    try {
      const wallet = "a".repeat(64);
      const relay = "wss://relay.example.com";
      (gateway as any).db
        .prepare("INSERT INTO subscriptions (wallet_pubkey, relay_url, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(wallet, relay, "https://push.example.com/sub/1", "p256dh-key", "auth-key", Date.now());
      await gateway.handleNwcEvent({ id: "e".repeat(64), tags: [["p", wallet]] }, relay);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][2]).toEqual({ headers: { "User-Agent": GATEWAY_USER_AGENT } });
    } finally {
      spy.mockRestore();
      await gateway.stop();
    }
  });
});
