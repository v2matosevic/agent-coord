import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// ADE launches an Antigravity (`agy`) terminal with AGENT_COORD_SESSION_ID set
// to its capture key and registers this server with `--tool antigravity` in
// ~/.gemini/config/mcp_config.json. Antigravity has no coordination hooks, so
// the MCP server alone must give the terminal one stable name across
// reconnects, and must ignore an outer Claude/Codex session it inherited.
const root = fileURLToPath(new URL("../", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "coord-antigravity-"));
process.env.AGENT_COORD_HOME = home;
const { agentIdFromSession, sessionIdFromEnv } = await import("../lib/identity.mjs");
const capture = "ade-terminal-03988048-9f84-4431-8e05-165130817426";
const env = { ...process.env, AGENT_COORD_HOME: home, AGENT_COORD_SESSION_ID: capture, AGENT_COORD_TOOL: "antigravity", CODEX_THREAD_ID: "outer-codex", CLAUDE_CODE_SESSION_ID: "outer-claude", CLAUDECODE: "1", AGENT_COORD_NOTIFY: "0", AGENT_COORD_DIGEST: "0" };
assert.equal(sessionIdFromEnv(env, "antigravity"), capture);
assert.equal(sessionIdFromEnv(env), capture);
assert.equal(sessionIdFromEnv({ CODEX_THREAD_ID: "outer" }, "antigravity"), null);
const expected = agentIdFromSession(capture);

async function connect(args) {
  const client = new Client({ name: "antigravity-test", version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(root, "mcp/server.mjs"), ...args], cwd: root, env }));
  const call = async (name, a = {}) => JSON.parse((await client.callTool({ name, arguments: a })).content[0].text);
  return { client, call };
}

// As registered by ADE, with the explicit flag.
const first = await connect(["--tool", "antigravity"]);
try {
  const me = await first.call("whoami");
  assert.equal(me.agentId, expected);
  assert.equal(me.tool, "antigravity");
  assert.equal(me.sessionId, capture);
  assert.equal(me.identityBasis, "env");
  await first.call("announce_intent", { task: "Antigravity identity regression" });
  const claim = await first.call("claim_files", { paths: ["test/antigravity-owned-fixture.txt"] });
  assert.equal(claim.results[0].granted, true);
} finally { await first.client.close(); }

// A reconnect (or a registration without the flag) is the same agent, and the
// closed transport did not release its claim.
const second = await connect([]);
try {
  assert.equal((await second.call("whoami")).agentId, expected);
  const again = await second.call("claim_files", { paths: ["test/antigravity-owned-fixture.txt"] });
  assert.equal(again.results[0].granted, true);
} finally { await second.client.close(); }
console.log("Antigravity: MCP reconnects share one host-keyed identity; outer clients ignored");
