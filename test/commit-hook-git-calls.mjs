// Real commits through the installed global hooks. Two things are pinned: the
// hooks ask git for the repo state once per commit (every extra call is another
// process, 0.2-0.6 s each on a busy Windows PC), and they still see the right
// root, branch and lease holder wherever the commit starts.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "coord-gitcalls-")));
const store = join(temp, "store");
process.env.AGENT_COORD_HOME = store; // before importing modules that bind COORD_HOME
const { getDb, writeTxn, nowIso, isoInSec } = await import("../lib/store.mjs");
const { ensureAgent } = await import("../lib/agents.mjs");
const { workspaceId, canonicalFilePath } = await import("../lib/path-canon.mjs");
const { readLog } = await import("../lib/verification.mjs");

const trace = join(temp, "trace.jsonl");
const localRan = join(temp, "local-hook-ran");
const env = {
  ...process.env,
  AGENT_COORD_HOME: store,
  GIT_CONFIG_GLOBAL: join(temp, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  CLAUDECODE: "", CLAUDE_PID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", AGENT_COORD_SESSION_ID: "", AGENT_COORD_TOOL: "",
  AGENT_COORD_VERIFY_MODE: "observe", AGENT_COORD_MACHINE: "testbox",
};
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
const slash = (p) => p.replace(/\\/g, "/");
const git = (cwd, args, extra = {}) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
const must = (cwd, ...args) => {
  const r = git(cwd, args);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// One real commit; returns its exit code and every rev-parse the hooks started.
function commit(cwd, subject, extra = {}) {
  rmSync(trace, { force: true });
  rmSync(localRan, { force: true });
  const r = git(cwd, ["commit", "-q", "-m", subject], { GIT_TRACE2_EVENT: trace, ...extra });
  const revParse = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => e.event === "start" && e.argv.includes("rev-parse")).map((e) => e.argv.slice(1).join(" "));
  return { status: r.status, stderr: r.stderr, revParse, localRan: existsSync(localRan), log: readLog(store).at(-1) };
}
const stage = (cwd, name) => {
  writeFileSync(join(cwd, name), randomUUID());
  must(cwd, "add", name);
};
const holdFor = (root, name, agentId) => {
  const db = getDb();
  ensureAgent(db, { agentId, repoPath: root, branch: "main" });
  writeTxn(db, () => db
    .prepare("INSERT INTO file_leases(lease_id,workspace_id,path,agent_id,mode,reason,acquired_at,expires_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(randomUUID(), workspaceId(root), canonicalFilePath(join(root, name), root), agentId, "exclusive", "x", nowIso(), isoInSec(600)));
};

try {
  const install = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "install-global.mjs")], { env, encoding: "utf8" });
  assert.equal(install.status, 0, install.stderr);
  rmSync(join(store, "githooks", "post-commit")); // it runs in the background and would race the trace

  const main = join(temp, "main");
  mkdirSync(join(main, "sub"), { recursive: true });
  must(main, "init", "-q", "-b", "trunk");
  const localHook = join(main, ".git", "hooks", "pre-commit");
  mkdirSync(dirname(localHook), { recursive: true });
  writeFileSync(localHook, `#!/bin/sh\necho ran > "${slash(localRan)}"\n`);
  chmodSync(localHook, 0o755);

  const check = (name, r, { root, branch, local }) => {
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.log.repo, slash(root), `${name}: repo`);
    assert.equal(r.log.branch, branch, `${name}: branch`);
    assert.equal(r.localRan, local, `${name}: repo-local hook`);
    assert.deepEqual(r.revParse, ["rev-parse --show-toplevel --absolute-git-dir --abbrev-ref HEAD"], `${name}: one rev-parse per commit`);
  };

  stage(main, "first.txt");
  check("first commit", commit(main, "First"), { root: main, branch: "", local: true });
  stage(main, "a.txt");
  check("main tree, from a subfolder", commit(join(main, "sub"), "Second"), { root: main, branch: "trunk", local: true });

  const linked = join(temp, "linked");
  must(main, "worktree", "add", "-q", "-b", "side", linked);
  must(main, "checkout", "-q", "--detach");
  stage(main, "b.txt");
  check("detached HEAD", commit(main, "Third"), { root: main, branch: "HEAD", local: true });

  // A linked worktree has its own git dir (.git/worktrees/<name>): no hooks folder
  // in it, and the file that marks a merge in progress lives there.
  must(linked, "merge", "-q", "--no-commit", "--no-ff", must(main, "rev-parse", "HEAD"));
  const merged = commit(linked, "Bring in the other side");
  check("linked worktree", merged, { root: linked, branch: "side", local: false });
  assert.equal(merged.log.exempt, "merge");

  // Nothing staged: no lookup at all.
  assert.deepEqual(commit(main, "Empty").revParse, []);

  // The block still finds its lease in both kinds of tree. The committer has a name
  // of its own here, so the check need not search the process tree for one.
  for (const [name, root, cwd] of [["main tree", main, join(main, "sub")], ["linked worktree", linked, linked]]) {
    stage(root, "held.txt");
    holdFor(root, "held.txt", "holder-X");
    const r = commit(cwd, "Blocked", { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "someone-else" });
    assert.equal(r.status, 1, `${name}: a file held by a peer must block the commit`);
    assert.match(r.stderr, /held\.txt/);
  }
  console.log("PASS ✅ commit hooks ask git once per commit and still see root, branch and holder");
} finally {
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
