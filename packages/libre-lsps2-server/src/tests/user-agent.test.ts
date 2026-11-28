import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { LndRestClient } from "../lnd-client";
import { BitcoindClient } from "../bitcoind-client";
import { LSPS2_SERVER_USER_AGENT, LSPS2_SERVER_VERSION } from "../user-agent";

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as { version: string };

const okFetch = () =>
  vi.fn(async (_url: string, _init?: any) =>
    ({ ok: true, status: 200, json: async () => ({ result: "x", identity_pubkey: "02ab" }), text: async () => "" }) as any);

describe("LSPS2 dev server User-Agent (workspace rule 17)", () => {
  it("uses the package.json version and the <App>/<version> (+<link>) form", () => {
    expect(LSPS2_SERVER_VERSION).toBe(pkg.version);
    expect(LSPS2_SERVER_USER_AGENT).toMatch(/^LibreLSPS2DevServer\/\d+\.\d+\.\d+ \(\+https:\/\/\S+\)$/);
  });

  it("lnd REST calls send it", async () => {
    const f = okFetch();
    await new LndRestClient({ restUrl: "https://127.0.0.1:8088", macaroonHex: "aa", fetchImpl: f }).getInfo();
    expect(f.mock.calls[0][1].headers["User-Agent"]).toBe(LSPS2_SERVER_USER_AGENT);
  });

  it("bitcoind RPC calls send it", async () => {
    const f = okFetch();
    await new BitcoindClient({ rpcUrl: "http://127.0.0.1:18443", user: "u", pass: "p", mineAddress: "bcrt1q", fetchImpl: f })
      .mineBlocks(1);
    expect(f.mock.calls[0][1].headers["User-Agent"]).toBe(LSPS2_SERVER_USER_AGENT);
  });
});
