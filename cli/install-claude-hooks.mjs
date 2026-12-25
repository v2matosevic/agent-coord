import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { claudeRunsHooksDirectly } from "../lib/claude-install.mjs";

// Idempotently merge the agent-coord hooks + statusline into Claude's user
// settings.json. Safe to re-run: existing (incl. non-coord) hooks are preserved,
// and our entries are added only if absent. Backs up first.

// Repo root = this script's parent's parent (cli/ -> <repo>), so the installer
// works from wherever the project was cloned — no hardcoded path.
const ROOT = dirname(dirname(fileURLToPath(import.meta.url))).replace(/\\/g, "/");
const FILE = join(homedir(), ".claude", "settings.json");
const C = (rest) => `node --disable-warning=ExperimentalWarning "${ROOT}/${rest}"`;

// The same hook in Claude Code's two forms: one string for a shell, or a program
// with its arguments, which Claude starts directly. On Windows the shell is a Git
// Bash process (and its console host) in front of every single hook.
const direct = claudeRunsHooksDirectly();
const hook = (script, flag) => ({
  shell: { command: C(script) + (flag ? " " + flag : "") },
  exec: { command: "node", args: ["--disable-warning=ExperimentalWarning", `${ROOT}/${script}`, ...(flag ? [flag] : [])] },
});
const same = (h, form) => h.command === form.command && JSON.stringify(h.args) === JSON.stringify(form.args);
const isOurs = (h, w) => same(h, w.shell) || same(h, w.exec);

// PowerShell is matched alongside Bash everywhere: on Windows Claude Code runs
// shell work through the PowerShell tool, and its input has the same
// tool_input.command shape — without it, resource guards and the committer
// marker silently don't fire for PowerShell commands (found live: an agent's
// own PowerShell `git commit` was blocked as a "cross-agent" conflict).
// PostToolUse also covers shell calls so mid-turn delivery reaches an agent
// deep in a test/build loop, not just one that's editing files.
const WANT = [
  { event: "SessionStart", matcher: null, ...hook("hooks/session.mjs", "--register") },
  { event: "UserPromptSubmit", matcher: null, ...hook("hooks/session.mjs", "--prompt") },
  { event: "PreToolUse", matcher: "Write|Edit|MultiEdit|NotebookEdit", ...hook("hooks/guard.mjs") },
  { event: "PreToolUse", matcher: "Bash|PowerShell", ...hook("hooks/bash-guard.mjs") },
  { event: "PostToolUse", matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell", ...hook("hooks/guard.mjs", "--post") },
  // Failures heartbeat + deliver too: an agent stuck retrying a broken build is
  // exactly the one that must stay visible to the fleet and hear a peer's
  // "stop, I broke that" mid-turn. guard.mjs --post is failure-agnostic.
  { event: "PostToolUseFailure", matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell", ...hook("hooks/guard.mjs", "--post") },
  { event: "SessionEnd", matcher: null, ...hook("hooks/session.mjs", "--release") },
  { event: "SubagentStart", matcher: null, ...hook("hooks/session.mjs", "--subagent-start") },
  { event: "SubagentStop", matcher: null, ...hook("hooks/session.mjs", "--subagent-stop") },
];

const settings = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
settings.hooks = settings.hooks || {};

const has = (w) => (settings.hooks[w.event] || []).some((g) => (g.hooks || []).some((h) => isOurs(h, w)));

// Migration: a prior install registered our commands under narrower matchers
// (e.g. "Bash" without PowerShell). Upgrade those groups' matchers in place —
// only groups that contain OUR commands; user hooks are untouched.
let migrated = 0;
for (const w of WANT) {
  if (!w.matcher) continue;
  for (const g of settings.hooks[w.event] || []) {
    if ((g.matcher || null) !== w.matcher && (g.hooks || []).some((h) => isOurs(h, w))) {
      g.matcher = w.matcher;
      migrated++;
    }
  }
}

// Switch our entries to the form this Claude Code can run, in place, so a hook is
// never registered in both. A second copy (an older installer does not recognise
// the newer form and adds its own) is dropped. Other fields of an entry are kept.
let converted = 0;
for (const w of WANT) {
  const form = direct ? w.exec : w.shell;
  let kept = false;
  for (const g of settings.hooks[w.event] || []) {
    g.hooks = g.hooks?.filter((h) => {
      if (!isOurs(h, w)) return true;
      if (kept || !same(h, form)) converted++;
      if (kept) return false;
      kept = true;
      delete h.args;
      Object.assign(h, form);
      return true;
    });
  }
}

let added = 0;
for (const w of WANT) {
  const { event, matcher } = w;
  if (has(w)) continue;
  settings.hooks[event] = settings.hooks[event] || [];
  let group = settings.hooks[event].find((g) => (g.matcher || null) === matcher);
  if (!group) {
    group = matcher ? { matcher, hooks: [] } : { hooks: [] };
    settings.hooks[event].push(group);
  }
  group.hooks = group.hooks || [];
  group.hooks.push({ type: "command", ...(direct ? w.exec : w.shell) });
  added++;
}

const statusCmd = C("cli/statusline.mjs");
let statusNote = "kept existing";
if (!settings.statusLine) {
  settings.statusLine = { type: "command", command: statusCmd };
  statusNote = "set";
} else if (!String(settings.statusLine.command || "").includes("agent-coord")) {
  statusNote = "SKIPPED — you have a custom statusLine; add agent-coord manually if wanted";
}

if (added || migrated || converted || statusNote === "set") {
  if (existsSync(FILE)) copyFileSync(FILE, FILE + ".bak." + Date.now());
  else mkdirSync(dirname(FILE), { recursive: true }); // fresh machine: ~/.claude may not exist yet
  writeFileSync(FILE, JSON.stringify(settings, null, 2) + "\n");
}
console.log(`Claude hooks: ${added} added, ${migrated} matcher(s) upgraded, ${converted} converted (${WANT.length - added} already present), started ${direct ? "directly" : "through a shell"}. statusLine: ${statusNote}.`);
