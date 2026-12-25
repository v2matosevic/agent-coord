#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { writeSync } from "node:fs";
import { basename } from "node:path";
import { beat, enqueue, finish, laneSlots, openLog, poll, POLL_MS, readLog, shareKey, snapshot } from "../lib/heavy.mjs";

// Run one CPU- or GPU-heavy command when the machine has room for it.
//
//   node cli/heavy.mjs [--lane cpu] [--share] [--wait <seconds>] -- <command> [args…]
//   node cli/heavy.mjs --status
//
// A single argument after `--` goes through the shell, so pipelines work:
//   node cli/heavy.mjs -- "pnpm build 2>&1 | tail -40"

const USAGE = `usage: heavy [--lane cpu|gpu|…] [--share] [--wait <seconds>] -- <command> [args…]
       heavy --status`;
// EX_TEMPFAIL: "the command did not run, try again", distinct from any exit code
// a compiler or a test runner uses for a red result.
const NOT_RUN = 75;

function parse(argv) {
  const cut = argv.indexOf("--");
  const flags = cut < 0 ? argv : argv.slice(0, cut);
  const o = { lane: "cpu", share: false, wait: null, status: false, cmd: cut < 0 ? [] : argv.slice(cut + 1) };
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--status") o.status = true;
    else if (flags[i] === "--share") o.share = true;
    else if (flags[i] === "--lane" && /^[a-z][a-z0-9_]{0,31}$/.test(flags[i + 1] || "")) o.lane = flags[++i];
    else if (flags[i] === "--wait" && Number(flags[i + 1]) >= 0 && flags[i + 1] !== "") o.wait = Number(flags[++i]);
    else throw new Error(`bad option ${flags[i]}`);
  }
  if (!o.status && !o.cmd.length) throw new Error("no command after --");
  return o;
}

const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)}m`;
};
const say = (line) => process.stderr.write(`heavy: ${line}\n`);
const describe = (t) => `${t.label} in ${basename(t.cwd || "?")} (pid ${t.pid}, ${ago(t.started_at ?? t.queued_at)})`;

let opts;
try {
  opts = parse(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`${e.message}\n${USAGE}\n`);
  process.exit(2);
}

if (opts.status) {
  const rows = snapshot();
  if (!rows.length) console.log("nothing queued or running");
  for (const t of rows) console.log(`${t.lane}  ${t.leader != null ? `shares #${t.leader}` : t.state}  #${t.id}  ${describe(t)}`);
  process.exit(0);
}

// Already inside a slot (a script that calls heavy, wrapped by heavy). Waiting
// for a second slot here would wait for ourselves.
const nested = process.env.AGENT_COORD_HEAVY_LANE === opts.lane;

// `write` gets each chunk when the output is also kept for followers.
function run(cmd, write) {
  return new Promise((resolve) => {
    // npm, npx and pnpm are .cmd files on Windows and only start through a shell.
    const shell = cmd.length === 1 || process.platform === "win32";
    const line = cmd.length === 1 ? cmd[0] : cmd.map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(" ");
    const child = spawn(shell ? line : cmd[0], shell ? [] : cmd.slice(1), {
      shell,
      stdio: write ? ["inherit", "pipe", "pipe"] : "inherit",
      env: { ...process.env, AGENT_COORD_HEAVY_LANE: opts.lane },
      windowsHide: true,
    });
    if (write) {
      child.stdout.on("data", (b) => { process.stdout.write(b); write(b); });
      child.stderr.on("data", (b) => { process.stderr.write(b); write(b); });
    }
    let asked = null;
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { asked = sig; child.kill(sig); });
    child.on("error", (e) => { say(e.message); resolve({ code: 127, own: false }); });
    child.on("close", (code, sig) => {
      const signal = sig || asked;
      resolve(signal ? { code: 128 + (constants.signals[signal] || 1), own: false } : { code, own: true });
    });
  });
}

if (nested) process.exit((await run(opts.cmd)).code);

const slots = laneSlots(opts.lane);
const label = opts.cmd.join(" ").replace(/\s+/g, " ").slice(0, 100);
const ticket = enqueue({
  lane: opts.lane,
  label,
  cwd: process.cwd(),
  agent: process.env.AGENT_COORD_AGENT_ID || null,
  key: opts.share ? shareKey(process.cwd(), opts.cmd) : null,
});
const leave = () => { finish(ticket.id); process.exit(NOT_RUN); };
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, leave);

const queuedAt = Date.now();
let lastNote = 0;
for (;;) {
  const p = poll(ticket.id, { lane: opts.lane, slots });
  if (p.state === "run") break;
  if (p.state === "shared") {
    say(`same command was already queued, sharing the result of run #${p.leader}`);
    process.stdout.write(readLog(p.leader));
    finish(ticket.id);
    process.exitCode = p.code;
    break;
  }
  if (opts.wait != null && Date.now() - queuedAt >= opts.wait * 1000) {
    say(`gave up after ${opts.wait}s, the command did NOT run`);
    leave();
  }
  if (Date.now() - lastNote >= 30_000) {
    lastNote = Date.now();
    say(`waiting, ${p.following ? `sharing queued run #${p.following}` : `${p.ahead} ahead`}; running: ${p.running.map(describe).join(", ") || "none"}`);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}

if (process.exitCode === undefined) {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(sig, leave);
  const waited = Date.now() - queuedAt;
  if (waited > 5000) say(`starting after ${ago(queuedAt)} in the queue`);
  const timer = setInterval(() => { try { beat(ticket.id); } catch {} }, 30_000);
  const log = opts.share ? openLog(ticket.id) : null;
  let r = { code: 1, own: false };
  try {
    r = await run(opts.cmd, log && ((b) => writeSync(log.fd, b)));
  } finally {
    clearInterval(timer);
    log?.close();
    finish(ticket.id, { code: opts.share && r.own ? r.code : null });
  }
  process.exitCode = r.code;
}
