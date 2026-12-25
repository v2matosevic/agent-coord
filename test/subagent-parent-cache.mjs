// A subagent hook finds its parent's name by walking up to the Claude process.
// On macOS every hop of that walk spawns `ps`, and it ran twice per tool call.
// It must happen once per session, without freezing the parent's name.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "coord-parent-cache-"));
process.env.AGENT_COORD_HOME = home; // before importing modules that bind COORD_HOME
const { parentBaseFromProc, writeSessionLink, cachedClaudePid } = await import("../lib/session-link.mjs");

const CLAUDE = 515151;
let walks = 0;
const walk = () => (walks++, CLAUDE);
const base = (sessionId) => parentBaseFromProc(1, { sessionId, walk });

try {
  writeSessionLink(CLAUDE, "heron", "sess-parent");

  // The parent's own session id is already cached by SessionStart: no walk at all.
  assert.equal(base("sess-parent"), "heron");
  assert.equal(walks, 0, "a session SessionStart registered needs no walk");

  // A subagent can carry a session id nobody registered: one walk, then none.
  for (let i = 0; i < 5; i++) assert.equal(base("sess-child"), "heron");
  assert.equal(walks, 1, "an unregistered session id walks once");
  assert.equal(cachedClaudePid("sess-child"), CLAUDE);

  // The pid is remembered, not the name: a rename of the window is followed.
  writeSessionLink(CLAUDE, "pelican", "sess-after-clear");
  assert.equal(base("sess-child"), "pelican", "a renamed parent is picked up at once");
  assert.equal(walks, 1);

  // No Claude ancestor: still null, and nothing is remembered from the failure.
  assert.equal(parentBaseFromProc(1, { sessionId: "sess-none", walk: () => null }), null);
  assert.equal(cachedClaudePid("sess-none"), null);

  // No session id in the payload: the old behavior, a walk every time.
  parentBaseFromProc(1, { walk });
  parentBaseFromProc(1, { walk });
  assert.equal(walks, 3);

  console.log("PASS ✅ subagent hooks walk the process tree once per session");
} finally {
  rmSync(home, { recursive: true, force: true });
}
