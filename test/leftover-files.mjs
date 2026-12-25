// The daily digest run removes files that nobody reads any more: temp snapshots of
// a killed writer, and heartbeat markers of sessions that ended over a week ago. A
// marker that goes too early could let a reader trust an old snapshot of its agent.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { COORD_HOME } from "../lib/identity.mjs";
import { endHeartbeat } from "../lib/liveness.mjs";
import { reapLeftoverFiles } from "../lib/reaper.mjs";

assert.ok(process.env.AGENT_COORD_HOME, "run through the isolated runner");
const DAY = 24 * 60 * 60 * 1000;
const at = (name) => join(COORD_HOME, name);
const marker = (id) => existsSync(join(COORD_HOME, "hb", id));

mkdirSync(at("hb"), { recursive: true });
writeFileSync(at("snapshot.json"), "{}");
writeFileSync(at("snapshot.json.111.tmp"), "{}");
writeFileSync(at("snapshot.json.222.tmp"), "{}");
const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
for (const f of ["snapshot.json", "snapshot.json.111.tmp"]) utimesSync(at(f), old, old);
writeFileSync(join(COORD_HOME, "hb", "live"), "");
endHeartbeat("ended"); // its mtime is 1970 from the first second

const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "digest.mjs")], { encoding: "utf8" });
assert.equal(run.status, 0, run.stderr);
assert.equal(existsSync(at("snapshot.json.111.tmp")), false, "an old temp snapshot goes");
assert.equal(existsSync(at("snapshot.json.222.tmp")), true, "a writer may still be using a fresh one");
assert.equal(existsSync(at("snapshot.json")), true, "the snapshot itself stays, whatever its age");
assert.ok(marker("live") && marker("ended"), "a session that just ended keeps its marker");

reapLeftoverFiles(Date.now() + 6 * DAY);
assert.ok(marker("live") && marker("ended"), "markers stay for a week");
assert.equal(reapLeftoverFiles(Date.now() + 8 * DAY).markers, 2);
assert.ok(!marker("live") && !marker("ended"), "after a week they go");
console.log("PASS ✅ leftover snapshot and marker files are removed, recent ones stay");
