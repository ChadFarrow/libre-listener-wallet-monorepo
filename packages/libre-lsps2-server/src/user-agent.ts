// Workspace rule 17: every HTTP request this dev LSP sends (lnd REST, bitcoind RPC) names the app
// in ONE User-Agent instead of Node's default `node`. Regtest-only today, but the rule covers every
// request so the habit holds if a client is ever pointed at a remote node.
//
// user-agent.test.ts pins LSPS2_SERVER_VERSION to package.json so the two cannot drift.

export const LSPS2_SERVER_VERSION = "0.1.0";

export const LSPS2_SERVER_USER_AGENT =
  `LibreLSPS2DevServer/${LSPS2_SERVER_VERSION} (+https://github.com/ChadFarrow/libre-listener-wallet-monorepo)`;
