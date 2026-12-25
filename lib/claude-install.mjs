import { spawnSync } from "node:child_process";

// Claude Code 2.1.139 added `args` to command hooks: with it the program is started
// directly, without it the command string goes through a shell. An older client
// ignores `args` and would run a bare `node`, which silently turns every guard off.
// So anything short of a clear yes (old version, no `claude` on PATH, a `node` that
// is only a .cmd shim and cannot be started without a shell) counts as no.
const SINCE = [2, 1, 139];

export function versionRunsHooksDirectly(text) {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ""));
  if (!found) return false;
  const version = found.slice(1).map(Number);
  const i = version.findIndex((n, k) => n !== SINCE[k]);
  return i < 0 || version[i] > SINCE[i];
}

export function claudeRunsHooksDirectly() {
  // Through a shell on purpose: an npm-installed `claude` is a .cmd on Windows.
  const claude = spawnSync("claude --version", { shell: true, encoding: "utf8", timeout: 20000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  if (claude.status !== 0 || !versionRunsHooksDirectly(claude.stdout)) return false;
  return spawnSync("node", ["--version"], { stdio: "ignore", timeout: 20000, windowsHide: true }).status === 0;
}
