import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeTxn, nowIso, isoAgoMs } from "./store.mjs";
import { COORD_HOME } from "./identity.mjs";
import { reapSessionLinks } from "./session-link.mjs";
import { reapContentionInTxn } from "./contention.mjs";

// Keeps the store from accumulating dead agents / expired leases. No daemon —
// this runs opportunistically (on SessionStart, and throttled from the
// statusline), which is enough churn to stay tidy.

const REAP_AGENT_MS = 30 * 60 * 1000; // drop agents dead/silent longer than this
const MARK = join(COORD_HOME, ".last-reap");
const THROTTLE_MS = 60 * 1000;

export function reap(db) {
  const now = nowIso();
  writeTxn(db, () => {
    reapContentionInTxn(db);
    db.prepare("DELETE FROM agents WHERE status='dead' OR last_heartbeat < ?").run(isoAgoMs(REAP_AGENT_MS));
    db.prepare("DELETE FROM file_leases WHERE expires_at <= ? OR agent_id NOT IN (SELECT agent_id FROM agents)").run(now);
    db.prepare("DELETE FROM resource_leases WHERE expires_at <= ? OR agent_id NOT IN (SELECT agent_id FROM agents)").run(now);
    db.prepare("DELETE FROM lease_queue WHERE agent_id NOT IN (SELECT agent_id FROM agents)").run();
    db.prepare("DELETE FROM messages WHERE expires_at <= ?").run(now);
    db.prepare("DELETE FROM message_reads WHERE agent_id NOT IN (SELECT agent_id FROM agents)").run();
  });
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {}
  reapSessionLinks();
}

// Files nobody reads any more. Runs once a day from the detached cli/digest.mjs,
// never from a hook: the marker folder can hold tens of thousands of files.
const TMP_KEEP_MS = 60 * 60 * 1000;
const MARKER_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function reapLeftoverFiles(now = Date.now()) {
  const drop = (dir, pattern, keepMs, stamp) => {
    let names = [];
    try { names = readdirSync(dir); } catch {}
    let dropped = 0;
    for (const name of names) {
      if (!pattern.test(name)) continue;
      try {
        if (now - stamp(statSync(join(dir, name))) <= keepMs) continue;
        rmSync(join(dir, name));
        dropped++;
      } catch {}
    }
    return dropped;
  };
  return {
    // From a writer killed between its write and its rename.
    snapshots: drop(COORD_HOME, /^snapshot\.json\.\d+\.tmp$/, TMP_KEEP_MS, (s) => s.mtimeMs),
    // endHeartbeat sets the mtime to 1970 on purpose, so only the ctime says when a
    // session ended. A marker must outlive any snapshot that still lists its agent.
    markers: drop(join(COORD_HOME, "hb"), /./, MARKER_KEEP_MS, (s) => Math.max(s.mtimeMs, s.ctimeMs)),
  };
}

export function reapThrottled(db) {
  try {
    if (existsSync(MARK) && Date.now() - statSync(MARK).mtimeMs < THROTTLE_MS) return;
    writeFileSync(MARK, String(Date.now()));
  } catch {}
  try {
    reap(db);
  } catch {}
}
