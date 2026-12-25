// snapshot.json must stay fresh from the paths every session runs (hooks + MCP
// handler), not only from a TUI statusline — and refreshing must be cheap: a
// stat, and a rewrite at most once per SNAPSHOT_MAX_AGE_MS (i-da708fe8).
import { existsSync, statSync, utimesSync, readFileSync, readdirSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDb } from "../lib/store.mjs";
import { writeSnapshot, writeSnapshotThrottled, SNAPSHOT_PATH, SNAPSHOT_MAX_AGE_MS } from "../lib/snapshot.mjs";

// This test replaces the snapshot file, so it must never run on a live store.
if (!process.env.AGENT_COORD_HOME) throw new Error("run through the isolated runner: node test/run-all.mjs snapshot-throttle");

const db = getDb();
const checks = {};

checks["missing snapshot → written"] = writeSnapshotThrottled(db) === true && existsSync(SNAPSHOT_PATH);
const first = statSync(SNAPSHOT_PATH).mtimeMs;
checks["fresh snapshot → skipped"] = writeSnapshotThrottled(db) === false && statSync(SNAPSHOT_PATH).mtimeMs === first;
const old = new Date(Date.now() - SNAPSHOT_MAX_AGE_MS - 1000);
utimesSync(SNAPSHOT_PATH, old, old);
checks["stale snapshot → rewritten"] = writeSnapshotThrottled(db) === true && statSync(SNAPSHOT_PATH).mtimeMs > old.getTime() + 500;
const body = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
checks["snapshot carries generatedAt + agents"] = typeof body.generatedAt === "string" && Array.isArray(body.agents);

// A rename that fails (on Windows: a reader has the snapshot open) must not leave
// the temp file. A folder in the snapshot's place makes it fail everywhere.
const temps = () => readdirSync(dirname(SNAPSHOT_PATH)).filter((f) => f.endsWith(".tmp"));
rmSync(SNAPSHOT_PATH);
mkdirSync(join(SNAPSHOT_PATH, "in-the-way"), { recursive: true });
writeSnapshot(db);
checks["failed rename leaves no temp file"] = temps().length === 0;
rmSync(SNAPSHOT_PATH, { recursive: true });
writeSnapshot(db);
checks["the next write works again"] = statSync(SNAPSHOT_PATH).isFile() && temps().length === 0;

let ok = true;
for (const [k, v] of Object.entries(checks)) {
  if (!v) ok = false;
  console.log(`${v ? "✅" : "❌"} ${k}`);
}
console.log(ok ? "PASS ✅ snapshot refresh is throttled, not statusline-bound" : "FAIL ❌");
process.exit(ok ? 0 : 1);
