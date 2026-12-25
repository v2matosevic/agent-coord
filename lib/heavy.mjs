import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { COORD_HOME } from "./identity.mjs";

// One machine-wide queue for commands that saturate the box (type checks, full
// test suites, production builds, renders). File leases stop agents editing the
// same file; nothing stopped nine of them starting `tsc` in the same minute, and
// every session that noticed wrote its own mkdir lock. Those locks failed in the
// two ways that matter: a waiter whose patience ran out went ahead anyway, and a
// killed holder left the lock behind. So the invariants here are:
//
//   1. A command runs only while its ticket is `running`. Giving up on the wait
//      never runs it.
//   2. A ticket is worth exactly as much as the process behind it. A dead pid
//      frees the slot on the next poll, with nothing to clean up by hand.
//   3. Every transition happens inside BEGIN IMMEDIATE, so two waiters can never
//      both take the last slot.
//
// It has its own database file. A long wait polls, and that must not add write
// traffic to state.db, which every hook on every tool call goes through.

export const HEAVY_DIR = join(COORD_HOME, "heavy");
export const POLL_MS = Number(process.env.AGENT_COORD_HEAVY_POLL_MS) || 1000;
// A live pid whose ticket has not been refreshed for this long is a recycled pid
// (or a stopped process), not a waiter. Generous: a swapping machine is exactly
// when this queue is needed, and a poll can be very late then.
const STALE_MS = 10 * 60 * 1000;
const RESULT_TTL_MS = 60 * 60 * 1000;

let db;
export function heavyDb() {
  if (db) return db;
  mkdirSync(HEAVY_DIR, { recursive: true });
  db = new DatabaseSync(join(HEAVY_DIR, "queue.db"));
  db.exec("PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  db.exec(`CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, pid INTEGER NOT NULL, state TEXT NOT NULL,
    label TEXT, cwd TEXT, agent TEXT, share_key TEXT, leader INTEGER,
    queued_at INTEGER NOT NULL, started_at INTEGER, beat INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS results (ticket INTEGER PRIMARY KEY, code INTEGER NOT NULL, ended_at INTEGER NOT NULL);`);
  return db;
}

function txn(fn) {
  const d = heavyDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const out = fn(d);
    d.exec("COMMIT");
    return out;
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
}

// One heavy job per ten cores, at least one. AGENT_COORD_HEAVY_SLOTS (or
// AGENT_COORD_HEAVY_SLOTS_GPU for a lane named "gpu") overrides it. Named lanes
// default to one: a second GPU render only takes memory from the first.
export function laneSlots(lane) {
  const own = Number(process.env[`AGENT_COORD_HEAVY_SLOTS_${lane.toUpperCase()}`]);
  if (own >= 1) return Math.floor(own);
  if (lane !== "cpu") return 1;
  const all = Number(process.env.AGENT_COORD_HEAVY_SLOTS);
  return all >= 1 ? Math.floor(all) : Math.max(1, Math.floor(cpus().length / 10));
}

export const shareKey = (cwd, argv) => createHash("sha256").update(JSON.stringify([cwd, argv])).digest("hex");
export const logPath = (id) => join(HEAVY_DIR, `run-${id}.log`);

function dropDead(d, now) {
  for (const t of d.prepare("SELECT id, pid, beat FROM tickets").all()) {
    if (!pidAlive(t.pid) || now - t.beat > STALE_MS) d.prepare("DELETE FROM tickets WHERE id=?").run(t.id);
  }
}

// Join the queue. With a share key, an identical command that is still WAITING
// becomes the leader and this ticket follows it. One that is already RUNNING is
// never joined: it may have read files before the caller's last edit, so its
// answer would be about an older tree.
export function enqueue({ lane, label, cwd, agent = null, key = null, pid = process.pid }) {
  return txn((d) => {
    const now = Date.now();
    dropDead(d, now);
    const leader = key
      ? d.prepare("SELECT id FROM tickets WHERE share_key=? AND lane=? AND state='waiting' AND leader IS NULL ORDER BY id LIMIT 1").get(key, lane)?.id ?? null
      : null;
    const r = d
      .prepare("INSERT INTO tickets(lane,pid,state,label,cwd,agent,share_key,leader,queued_at,beat) VALUES(?,?,'waiting',?,?,?,?,?,?,?)")
      .run(lane, pid, label, cwd, agent, key, leader, now, now);
    return { id: Number(r.lastInsertRowid), leader };
  });
}

// One poll. Returns {state:"run"}, {state:"shared", code, leader} or
// {state:"wait", ahead, running}.
export function poll(id, { lane, slots }) {
  return txn((d) => {
    const now = Date.now();
    d.prepare("UPDATE tickets SET beat=? WHERE id=?").run(now, id);
    dropDead(d, now);
    const me = d.prepare("SELECT * FROM tickets WHERE id=?").get(id);
    if (!me) throw new Error("this ticket was removed from the queue");
    if (me.leader != null) {
      const done = d.prepare("SELECT code FROM results WHERE ticket=?").get(me.leader);
      if (done) return { state: "shared", code: done.code, leader: me.leader };
      if (d.prepare("SELECT 1 FROM tickets WHERE id=?").get(me.leader)) {
        return { state: "wait", ahead: 0, running: running(d, lane), following: me.leader };
      }
      // The leader died without an answer. Stand in line at this ticket's own
      // place; the other followers do the same.
      d.prepare("UPDATE tickets SET leader=NULL WHERE id=?").run(id);
    }
    const active = running(d, lane);
    const ahead = d.prepare("SELECT count(*) n FROM tickets WHERE lane=? AND state='waiting' AND leader IS NULL AND id<?").get(lane, id).n;
    if (active.length + ahead < slots) {
      d.prepare("UPDATE tickets SET state='running', started_at=?, beat=? WHERE id=?").run(now, now, id);
      return { state: "run" };
    }
    return { state: "wait", ahead, running: active };
  });
}

function running(d, lane) {
  return d.prepare("SELECT id, pid, label, cwd, agent, started_at FROM tickets WHERE lane=? AND state='running' ORDER BY id").all(lane);
}

export function beat(id) {
  heavyDb().prepare("UPDATE tickets SET beat=? WHERE id=?").run(Date.now(), id);
}

// Leave the queue. `code` is recorded only for a command that ran to its own
// end: a killed run has no answer to share, and followers must run it themselves.
export function finish(id, { code = null } = {}) {
  txn((d) => {
    if (code != null) d.prepare("INSERT OR REPLACE INTO results(ticket,code,ended_at) VALUES(?,?,?)").run(id, code, Date.now());
    d.prepare("DELETE FROM tickets WHERE id=?").run(id);
    d.prepare("DELETE FROM results WHERE ended_at < ?").run(Date.now() - RESULT_TTL_MS);
  });
  reapLogs();
}

function reapLogs() {
  try {
    for (const f of readdirSync(HEAVY_DIR)) {
      if (!/^run-\d+\.log$/.test(f)) continue;
      const p = join(HEAVY_DIR, f);
      if (Date.now() - statSync(p).mtimeMs > RESULT_TTL_MS) rmSync(p, { force: true });
    }
  } catch {}
}

export function openLog(id) {
  mkdirSync(HEAVY_DIR, { recursive: true });
  const fd = openSync(logPath(id), "w", 0o600);
  return { fd, close: () => closeSync(fd) };
}

export function readLog(id) {
  try {
    return readFileSync(logPath(id));
  } catch {
    return Buffer.alloc(0);
  }
}

export function snapshot() {
  return txn((d) => {
    dropDead(d, Date.now());
    return d.prepare("SELECT id, lane, pid, state, label, cwd, agent, leader, queued_at, started_at FROM tickets ORDER BY lane, id").all();
  });
}
