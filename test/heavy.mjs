// The heavy-command queue: never more jobs at once than slots, a timed-out wait
// never runs its command, a killed holder frees its slot, and identical waiting
// commands share one run (but never join one that already started).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../lib/heavy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "cli", "heavy.mjs");
const JOB = join(here, "_heavy-job.mjs");
const dir = mkdtempSync(join(tmpdir(), "heavy-test-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
  if (!ok) failures++;
};

function heavy(flags, cmd, env = {}) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...flags, "--", ...cmd], {
    env: { ...process.env, AGENT_COORD_HEAVY_POLL_MS: "40", AGENT_COORD_HEAVY_SLOTS: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));
  const done = new Promise((r) => child.on("close", (code, signal) => r({ code, signal, out, err })));
  return { child, done };
}
const job = (journal, ms, code) => [process.execPath, JOB, journal, String(ms), ...(code != null ? [String(code)] : [])];
const events = (journal) => {
  try {
    return readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" "));
  } catch {
    return [];
  }
};
function mostAtOnce(journal) {
  let now = 0, most = 0;
  for (const [kind] of events(journal)) most = Math.max(most, (now += kind === "start" ? 1 : -1));
  return most;
}
const starts = (journal) => events(journal).filter(([k]) => k === "start").length;
const queued = () => snapshot();
async function until(fn, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(20);
  }
  return false;
}
async function blocker(name) {
  const journal = join(dir, `blocker-${name}`), gate = join(dir, `gate-${name}`);
  const { child, done } = heavy([], job(journal, gate));
  await until(() => starts(journal) === 1);
  return { child, release: () => (writeFileSync(gate, ""), done) };
}

try {
  // 1 and 2: the slot count is a hard ceiling.
  for (const slots of [1, 2]) {
    const j = join(dir, `slots-${slots}`);
    const rs = await Promise.all(Array.from({ length: 6 }, () => heavy([], job(j, 120), { AGENT_COORD_HEAVY_SLOTS: String(slots) }).done));
    check(`${slots} slot(s): 6 callers all ran`, starts(j) === 6 && rs.every((r) => r.code === 0), JSON.stringify(rs.map((r) => [r.code, r.err])));
    check(`${slots} slot(s): never more than ${slots} at once`, mostAtOnce(j) <= slots, `saw ${mostAtOnce(j)}`);
  }

  // Below, a blocker holds the only slot until the test has SEEN the queue in the
  // state it is about. Sleeping instead passes on a quiet machine and lies on a
  // loaded one, which is where this queue is used.

  // 3: running out of patience must not run the command (the bug that let nine
  // type checks start together).
  {
    const b = await blocker("wait");
    const j = join(dir, "wait");
    const late = await heavy(["--wait", "0.2"], job(j, 10)).done;
    check("a timed-out wait exits 75", late.code === 75, `code ${late.code}`);
    check("a timed-out wait never ran the command", starts(j) === 0);
    await b.release();
  }

  // 4: a holder killed outright leaves nothing to clean up.
  {
    const b = await blocker("kill");
    const j = join(dir, "kill");
    b.child.kill("SIGKILL");
    const next = await heavy(["--wait", "30"], job(j, 10)).done;
    check("a killed holder frees the slot", next.code === 0 && starts(j) === 1, next.err);
    await b.release();
  }

  // 5: identical waiting commands share one run and its exit code and output.
  {
    const b = await blocker("share");
    const j = join(dir, "share");
    const all = Array.from({ length: 5 }, () => heavy(["--share"], job(j, 60, 3)).done);
    check("4 of 5 identical waiting commands follow the first", await until(() => queued().filter((t) => t.leader != null).length === 4));
    await b.release();
    const rs = await Promise.all(all);
    check("5 identical waiting commands ran once", starts(j) === 1, `ran ${starts(j)}`);
    check("every caller got the real exit code", rs.every((r) => r.code === 3), JSON.stringify(rs.map((r) => r.code)));
    check("every caller got the output", rs.every((r) => r.out === rs[0].out && /job ran in/.test(r.out)));
  }

  // 6: a run that already started may have read files from before the caller's
  // edit, so it is never shared.
  {
    const j = join(dir, "started");
    const gate = join(dir, "started-gate");
    const first = heavy(["--share"], job(j, gate));
    await until(() => starts(j) === 1);
    const second = heavy(["--share"], job(j, gate));
    await until(() => queued().length === 2);
    check("a running command is not joined", queued().every((t) => t.leader == null), JSON.stringify(queued()));
    writeFileSync(gate, "");
    const codes = [(await first.done).code, (await second.done).code];
    check("the second caller got its own run", codes.join() === "0,0" && starts(j) === 2, `codes ${codes}, ran ${starts(j)}`);
  }

  // 7: followers of a leader that dies run the command themselves.
  {
    const b = await blocker("orphans");
    const j = join(dir, "orphans");
    const leader = heavy(["--share"], job(j, 30));
    await until(() => queued().length === 2);
    const follower = heavy(["--share"], job(j, 30));
    await until(() => queued().some((t) => t.leader != null));
    leader.child.kill("SIGKILL");
    await b.release();
    const r = await follower.done;
    check("a follower outlives its leader", r.code === 0 && starts(j) === 1, `code ${r.code}, ran ${starts(j)}: ${r.err}`);
  }

  // 8: a heavy script that calls heavy must not wait for itself.
  {
    const j = join(dir, "nested");
    const r = await heavy(["--wait", "10"], [process.execPath, "--disable-warning=ExperimentalWarning", CLI, "--", ...job(j, 10, 4)]).done;
    check("nested use does not deadlock and keeps the exit code", r.code === 4 && starts(j) === 1, `code ${r.code}: ${r.err}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failures ? `${failures} FAILED` : "all green");
process.exit(failures ? 1 : 0);
