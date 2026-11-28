// @vitest-environment node
//
// LDK CROSS-VERSION: is channel state written by one `lightningdevkit` binding readable by another?
// A wallet's state outlives the code: the IndexedDB of a deployed PWA, a Drive backup, and a roaming
// wallet that moves between origins running DIFFERENT builds (the PWA on a new binding, a host's
// pinned embed on an old one) all hand a ChannelManager + ChannelMonitors from one binding version
// to another. If a version cannot read the other's state, the reload bootstraps nothing or
// force-closes — so this is checked on a REAL funded regtest channel, not by reading changelogs.
//
// One PHASE per run, so each phase can run under a different binding (a checkout on the old
// version, then one on the new). The storage travels between runs as a JSON file:
//
//   LDK_XVER_STATE=<file>   required (the suite is skipped without it)
//   LDK_XVER_PHASE=create   fresh wallet → zero-conf channel from the docker lnd → 2 keysends + 1
//                           received BOLT11 payment → exit (below) → write the storage to <file>
//   LDK_XVER_PHASE=resume   load <file> → start → the channel must load, reconnect, stay open and
//                           move money both ways → clean restart → pay again → exit → write <file>
//   LDK_XVER_PHASE=restore  fresh storage → importState(<backup>) → the same checks as resume
//   LDK_XVER_EXIT=stop|kill end with a clean stop(), or a HARD KILL (no stop, un-issued writes
//                           dropped, sockets severed — what a browser tab kill does) right after a
//                           keysend, so the next phase loads mid-update state
//   LDK_XVER_BACKUP=<file>  create: also write exportState() + the seed to <file> before exiting
//                           (use that chain only for restore — never resume the same state twice)
//
// Requires the docker regtest stack (bitcoind, electrs, lnd). Docs: docs/soak-testing.md.
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { LibreListenerWallet, SecureStorageProvider, WebSocketStreamProvider, WebSocketConnection } from "../../index";
import { bytesToHex } from "../../storage-cache";
import {
  createEsploraMsw,
  waitForLndSynced,
  openZeroConfChannelToWallet,
  attachCloseWatcher,
  lndSeesActiveChannel,
  lndSeesForceClose,
  loadWasmBinary,
  TCPStreamProvider,
  runCmdAsync,
  sleep,
  LNCLI,
} from "./soak-harness";

const STATE = process.env.LDK_XVER_STATE;
const PHASE = process.env.LDK_XVER_PHASE ?? "create";
const EXIT = process.env.LDK_XVER_EXIT ?? "stop";
const BACKUP = process.env.LDK_XVER_BACKUP;

interface StateFile {
  db: Record<string, string>;
  nodeId: string;
  history: Array<{ phase: string; exit: string; ldk: string; at: string; sent: number; received: number }>;
}

function bindingVersion(): string {
  for (const p of [
    path.resolve(__dirname, "../../../node_modules/lightningdevkit/package.json"),
    path.resolve(process.cwd(), "node_modules/lightningdevkit/package.json"),
  ]) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8")).version;
  }
  return "unknown";
}

function killableStorage(db: Map<string, string>, isKilled: () => boolean): SecureStorageProvider {
  return {
    getItem: async (k) => db.get(k) ?? null,
    setItem: (k, v) => {
      if (isKilled()) return new Promise<void>(() => {});
      db.set(k, v);
      return Promise.resolve();
    },
    removeItem: (k) => {
      if (isKilled()) return new Promise<void>(() => {});
      db.delete(k);
      return Promise.resolve();
    },
    keys: async () => [...db.keys()],
  };
}

class KillableTransport implements WebSocketStreamProvider {
  private inner = new TCPStreamProvider();
  private conns: WebSocketConnection[] = [];
  constructor(private isKilled: () => boolean) {}
  async connect(address: string, port: number): Promise<WebSocketConnection> {
    if (this.isKilled()) throw new Error("killed");
    const conn = await this.inner.connect(address, port);
    this.conns.push(conn);
    return conn;
  }
  severAll(): void {
    for (const c of this.conns) {
      try {
        c.close();
      } catch {
        /* already gone */
      }
    }
    this.conns = [];
  }
}

const mswServer = createEsploraMsw();
let lspPubkey = "";

describe.skipIf(!STATE)(`LDK cross-version (${PHASE}, exit=${EXIT})`, () => {
  beforeAll(async () => {
    mswServer.listen({ onUnhandledRequest: "bypass" });
    lspPubkey = await waitForLndSynced(lspPubkey);
  }, 60000);
  afterEach(() => mswServer.resetHandlers());
  afterAll(() => mswServer.close());

  it(
    `binding ${bindingVersion()}: ${PHASE}`,
    async () => {
      const ldk = bindingVersion();
      let killed = false;
      const isKilled = () => killed;
      const db = new Map<string, string>();
      let prior: StateFile | null = null;
      let sent = 0;
      let received = 0;
      let closeReason: string | null = null;

      const makeWallet = (transport: WebSocketStreamProvider) => {
        const w = new LibreListenerWallet({
          config: { network: "regtest", esploraUrl: "http://127.0.0.1:3002", trustedZeroConfPeers: [lspPubkey] },
          storage: killableStorage(db, isKilled),
          socketProvider: transport,
          wasmBinary: loadWasmBinary(),
        });
        attachCloseWatcher(w, (r) => {
          closeReason = r;
        });
        return w;
      };
      const keysend = async (w: LibreListenerWallet, label: string) => {
        const res = await w.sendKeysendPayment({
          destinationPubkey: lspPubkey,
          amountSats: 500,
          customRecords: { 7629169: JSON.stringify({ action: "boost", app_name: `xver-${label}` }) },
        });
        expect(res.ok, `keysend ${label} (${ldk})`).toBe(true);
        sent++;
        await sleep(2000);
      };
      const receive = async (w: LibreListenerWallet, label: string) => {
        const settledBefore = (await w.getPayments()).filter((p) => p.direction === "received" && p.status === "settled").length;
        const bolt11 = await w.createInvoice(1000, `xver ${label}`);
        await runCmdAsync(`${LNCLI} payinvoice --force --timeout 60s ${bolt11}`).catch((e) => {
          throw new Error(`lnd could not pay the ${label} invoice (${ldk}): ${String(e).slice(0, 300)}`);
        });
        let settled = settledBefore;
        for (let i = 0; i < 30 && settled === settledBefore; i++) {
          await sleep(1000);
          settled = (await w.getPayments()).filter((p) => p.direction === "received" && p.status === "settled").length;
        }
        expect(settled, `received ${label} settled in the wallet (${ldk})`).toBe(settledBefore + 1);
        received++;
      };
      const reconnectAndCheck = async (w: LibreListenerWallet, nodeId: string, step: string) => {
        expect(w.getChannels().length, `${step}: channel loaded from storage before any peer dial (${ldk})`).toBe(1);
        await w.connectPeer(lspPubkey, "127.0.0.1", 9735);
        for (let i = 0; i < 30 && !w.getChannels()[0]?.isUsable; i++) await sleep(1000);
        expect(closeReason, `${step}: no ChannelClosed event (${ldk})`).toBeNull();
        expect(w.getChannels()[0]?.isUsable, `${step}: channel usable after reestablish (${ldk})`).toBeTruthy();
        expect(await lndSeesForceClose(nodeId), `${step}: lnd must not be force-closing (${ldk})`).toBe(false);
        expect(await lndSeesActiveChannel(nodeId), `${step}: lnd sees the channel active (${ldk})`).toBe(true);
      };

      // ---- Bring up the wallet for this phase ----
      if (PHASE === "resume") {
        prior = JSON.parse(fs.readFileSync(STATE!, "utf8")) as StateFile;
        for (const [k, v] of Object.entries(prior.db)) db.set(k, v);
      } else if (PHASE === "restore") {
        const b = JSON.parse(fs.readFileSync(BACKUP!, "utf8")) as { envelope: string; seedHex: string; nodeId: string };
        const importer = makeWallet(new TCPStreamProvider());
        await importer.importState(b.envelope, b.seedHex);
        prior = { db: {}, nodeId: b.nodeId, history: [] };
      } else if (PHASE !== "create") {
        throw new Error(`unknown LDK_XVER_PHASE ${PHASE}`);
      }

      let transport = new KillableTransport(isKilled);
      let wallet = makeWallet(transport);
      await wallet.start();
      const nodeId = bytesToHex(wallet.getChannelManager()!.get_our_node_id());

      if (PHASE === "create") {
        await openZeroConfChannelToWallet(wallet, nodeId, lspPubkey, { localAmtSat: 1_000_000, pushAmtSat: 200_000 });
        expect(wallet.getChannels()[0]?.isUsable, "fresh channel usable").toBeTruthy();
        await keysend(wallet, "create-1");
        await keysend(wallet, "create-2");
        await receive(wallet, "create");
      } else {
        expect(nodeId, "same node identity as the state that was loaded").toBe(prior!.nodeId);
        await reconnectAndCheck(wallet, nodeId, "first load");
        await keysend(wallet, "resume-1");
        await receive(wallet, "resume");

        // A clean restart on the SAME binding, over the state this binding just wrote.
        await wallet.stop();
        transport = new KillableTransport(isKilled);
        wallet = makeWallet(transport);
        await wallet.start();
        await reconnectAndCheck(wallet, nodeId, "restart");
        await keysend(wallet, "restart-1");
      }

      if (BACKUP && PHASE === "create") {
        const envelope = await wallet.exportState();
        fs.writeFileSync(BACKUP, JSON.stringify({ envelope, seedHex: db.get("ldk_seed"), nodeId }));
      }

      // ---- Exit ----
      if (EXIT === "kill") {
        // Advance state, then kill inside the persist window, exactly like soak-hardkill-reload.
        const burst = await wallet.sendKeysendPayment({
          destinationPubkey: lspPubkey,
          amountSats: 500,
          customRecords: { 7629169: JSON.stringify({ action: "boost", app_name: "xver-kill-burst" }) },
        });
        expect(burst.ok, "kill-burst keysend initiated").toBe(true);
        sent++;
        await sleep(300);
        killed = true;
        transport.severAll();
        await sleep(1000);
      } else {
        await wallet.stop();
      }
      expect(closeReason, `no ChannelClosed event at exit (${ldk})`).toBeNull();

      const out: StateFile = {
        db: Object.fromEntries(db),
        nodeId,
        history: [...(prior?.history ?? []), { phase: PHASE, exit: EXIT, ldk, at: new Date().toISOString(), sent, received }],
      };
      fs.writeFileSync(STATE!, JSON.stringify(out));
      console.log(`[xver] ${PHASE} on ${ldk} (exit=${EXIT}) OK — sent ${sent}, received ${received}; history: ${out.history.map((h) => `${h.phase}@${h.ldk}/${h.exit}`).join(" → ")}`);
    },
    300000,
  );
});
