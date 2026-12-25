// SessionStart and the MCP server start need the pid of the Claude process. Finding
// it by walking up lists every process on Windows (2-4 s on a busy PC) and spawns
// one `ps` per hop on macOS, so nobody may walk when CLAUDE_PID already says it.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const temp = mkdtempSync(join(tmpdir(), "coord-start-walk-"));
process.env.AGENT_COORD_HOME = join(temp, "store"); // before importing modules that bind COORD_HOME
const { sessionAnchorPids, readSessionLink, cachedClaudePid } = await import("../lib/session-link.mjs");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Loaded into the child first: notes every process listing it starts. On Windows it
// also answers for PowerShell, so the counts do not depend on how fast a real
// listing is; the answer names no Claude process, which must not cause a retry.
const spy = join(temp, "spy.mjs");
const seen = join(temp, "seen.txt");
writeFileSync(spy, `
import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
cp.execFileSync = (file, ...rest) => {
  if (/^(powershell\\.exe|ps)$/.test(file)) appendFileSync(${JSON.stringify(seen)}, file + "\\n");
  if (file === "powershell.exe") return JSON.stringify([{ ProcessId: process.ppid, ParentProcessId: 0, Name: "node.exe" }]);
  return real(file, ...rest);
};
syncBuiltinESMExports();
`);
function listings(claudePid, args, input) {
  writeFileSync(seen, "");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", pathToFileURL(spy).href, ...args], {
    cwd: root, encoding: "utf8", input, timeout: 60000,
    env: { ...process.env, CLAUDE_PID: String(claudePid), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", AGENT_COORD_HOOK_TOOL: "", AGENT_COORD_DIGEST: "0" },
  });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(seen, "utf8").split("\n").filter(Boolean).length;
}
const start = (claudePid, session_id, source) =>
  listings(claudePid, [join(root, "hooks", "session.mjs"), "--register"], JSON.stringify({ session_id, source, cwd: root }));

try {
  // Two live pids stand in for two Claude processes.
  const [first, second] = [process.pid, process.ppid];
  assert.equal(start(first, "sess-a", "startup"), 0, "startup: no process listing");
  const name = readSessionLink(first);
  assert.ok(name);
  assert.equal(cachedClaudePid("sess-a"), first);

  assert.equal(start(second, "sess-a", "resume"), 0, "resume: no process listing");
  assert.equal(readSessionLink(first), name, "the old process keeps its link");
  assert.equal(readSessionLink(second), name, "the new process gets one");
  assert.equal(cachedClaudePid("sess-a"), second, "the session is remembered under the process it runs in now");

  assert.equal(start(second, "sess-b", "clear"), 0, "clear: no process listing");
  assert.equal(readSessionLink(second), name, "/clear keeps the window's name");
  assert.equal(cachedClaudePid("sess-b"), second);

  // The MCP server and the commit tools resolve their anchor here.
  let walks = 0;
  const walk = () => (walks++, 4242);
  process.env.CLAUDE_PID = String(first);
  assert.deepEqual(sessionAnchorPids(77, { walk }), [first, 77]);
  assert.equal(walks, 0, "a known pid needs no walk");
  process.env.CLAUDE_PID = "";
  assert.deepEqual(sessionAnchorPids(77, { walk }), [4242, 77]);
  assert.equal(walks, 1, "without it the walk still answers");
  // Inherited from a session that has exited since: it names nobody, so walk.
  const exited = 2147483644; // above any pid a system hands out
  process.env.CLAUDE_PID = String(exited);
  assert.deepEqual(sessionAnchorPids(77, { walk }), [4242, 77]);
  assert.equal(walks, 2, "a pid that is gone does not replace the walk");

  // A client that does not pass the pid: one listing, not one per question.
  if (process.platform === "win32") {
    assert.equal(start("", "sess-c", "startup"), 1);
    assert.equal(start(exited, "sess-d", "startup"), 1, "nor in the hook");
    const twice = `const { findClaudePid, findAgentPid } = await import(${JSON.stringify(pathToFileURL(join(root, "lib", "proc-ancestry.mjs")).href)}); findClaudePid(); findAgentPid();`;
    assert.equal(listings("", ["--input-type=module", "-e", twice], ""), 1);
  }
  console.log("PASS ✅ session start does not list processes when the pid is known");
} finally {
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
