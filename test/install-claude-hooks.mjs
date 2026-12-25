// The Claude hook installer against a throwaway home. The form that skips the shell
// is only written for a Claude Code that knows it: an older one would run a bare
// `node` and every guard would be off without a word.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { versionRunsHooksDirectly } from "../lib/claude-install.mjs";

for (const [text, want] of [["2.1.139 (Claude Code)", true], ["2.1.138 (Claude Code)", false], ["2.2.0", true], ["3.0.0", true], ["1.9.200", false], ["2.0.999", false], ["", false], ["not a version", false]])
  assert.equal(versionRunsHooksDirectly(text), want, `version "${text}"`);

const temp = mkdtempSync(join(tmpdir(), "coord-claude-hooks-"));
const root = dirname(dirname(fileURLToPath(import.meta.url))).replace(/\\/g, "/");
const file = join(temp, ".claude", "settings.json");
const bin = join(temp, "bin");
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
const env = { ...process.env, HOME: temp, USERPROFILE: temp, AGENT_COORD_HOME: join(temp, "store"), [pathKey]: bin + delimiter + process.env[pathKey] };
mkdirSync(bin);
mkdirSync(dirname(file));

// A stand-in `claude` that only answers --version, or fails.
function claudeIs(version) {
  const windows = process.platform === "win32";
  const path = join(bin, windows ? "claude.cmd" : "claude");
  if (windows) writeFileSync(path, version ? `@echo ${version} (Claude Code)\r\n` : "@exit /b 1\r\n");
  else writeFileSync(path, version ? `#!/bin/sh\necho "${version} (Claude Code)"\n` : "#!/bin/sh\nexit 1\n");
  chmodSync(path, 0o755);
}
const script = (name) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(root, "cli", name)], { env, encoding: "utf8" });
const install = () => {
  const r = script("install-claude-hooks.mjs");
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(readFileSync(file, "utf8"));
};
const entries = (s) => Object.entries(s.hooks).flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher ?? null, ...h }))));
const ours = (s) => entries(s).filter((h) => JSON.stringify(h).includes(root + "/hooks/"));

const FLAG = "--disable-warning=ExperimentalWarning";
const EVERY = [
  ["SessionStart", "session.mjs", "--register"], ["UserPromptSubmit", "session.mjs", "--prompt"], ["PreToolUse", "guard.mjs"], ["PreToolUse", "bash-guard.mjs"],
  ["PostToolUse", "guard.mjs", "--post"], ["PostToolUseFailure", "guard.mjs", "--post"], ["SessionEnd", "session.mjs", "--release"],
  ["SubagentStart", "session.mjs", "--subagent-start"], ["SubagentStop", "session.mjs", "--subagent-stop"],
];
const asString = ([, name, flag]) => `node ${FLAG} "${root}/hooks/${name}"${flag ? " " + flag : ""}`;
const names = (list) => list.map((h) => `${h.event} ${h.command} ${JSON.stringify(h.args)}`).sort();
const wantDirect = names(EVERY.map(([event, name, flag]) => ({ event, command: "node", args: [FLAG, `${root}/hooks/${name}`, ...(flag ? [flag] : [])] })));
const wantShell = names(EVERY.map((e) => ({ event: e[0], command: asString(e) })));

try {
  // An older install next to the user's own hooks: a narrow matcher, a timeout.
  const mine = { type: "command", command: "my-own-check --fast" };
  writeFileSync(file, JSON.stringify({ model: "x", statusLine: { type: "command", command: "node agent-coord/cli/statusline.mjs" }, hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [mine, { type: "command", command: asString(EVERY[3]), timeout: 20 }] }],
    SessionStart: [{ hooks: [{ type: "command", command: asString(EVERY[0]) }] }],
  } }));

  claudeIs("2.1.139");
  const now = install();
  assert.deepEqual(names(ours(now)), wantDirect, "each hook once, started directly");
  const guard = ours(now).find((h) => JSON.stringify(h.args).includes("bash-guard"));
  assert.equal(guard.timeout, 20, "other fields of an entry survive");
  assert.equal(guard.matcher, "Bash|PowerShell");
  assert.deepEqual(now.hooks.PreToolUse[0].hooks[0], mine, "the user's own hook is untouched and keeps its place");
  assert.equal(now.model, "x");
  assert.equal(readdirSync(dirname(file)).filter((f) => f.includes(".bak.")).length, 1, "the old settings are backed up");

  const before = readFileSync(file, "utf8");
  install();
  assert.equal(readFileSync(file, "utf8"), before, "a second run changes nothing");

  // What Claude Code does with such an entry: start it without a shell.
  const start = ours(now).find((h) => h.event === "SessionStart");
  const ran = spawnSync(start.command, start.args, { cwd: temp, env: { ...env, AGENT_COORD_DIGEST: "0" }, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: temp, source: "startup" }) });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /agent-coord/, "the hook really ran and wrote its brief");

  // An older installer does not recognise the new entries and adds its own.
  const twice = JSON.parse(before);
  twice.hooks.SessionEnd.push({ hooks: [{ type: "command", command: asString(EVERY[6]) }] });
  writeFileSync(file, JSON.stringify(twice));
  assert.deepEqual(names(ours(install())), wantDirect, "a second copy is dropped");

  // Older, then unknown: back to the form every version can run.
  for (const version of ["2.1.138", null]) {
    writeFileSync(file, before);
    claudeIs(version);
    const doctor = script("doctor.mjs").stdout.split("\n").find((l) => l.includes("Claude hooks"));
    assert.match(doctor, /^❌.*run cli\/install-claude-hooks\.mjs again/u, "doctor notices hooks this Claude cannot run");
    const back = install();
    assert.deepEqual(names(ours(back)), wantShell, `claude ${version}: each hook once, through the shell`);
    assert.deepEqual(back.hooks.PreToolUse[0].hooks[0], mine);
    assert.match(script("doctor.mjs").stdout, /✅ Claude hooks/u);
  }
  console.log("PASS ✅ Claude hooks are registered once, in a form this Claude Code can run");
} finally {
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
