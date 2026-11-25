import { readFileSync, writeFileSync } from "node:fs";
import { resolveAgentId, sessionTokenFromId } from "../lib/identity.mjs";
import { gitContext } from "../lib/git-context.mjs";
import { getDb, setDegraded, clearDegraded } from "../lib/store.mjs";
import { ensureAgent, heartbeatFresh } from "../lib/agents.mjs";
import { claimFile, enqueue } from "../lib/leases.mjs";
import { logActivity } from "../lib/activity.mjs";
import { workspaceId, canonicalFilePath, isRepoRelative } from "../lib/path-canon.mjs";
import { FILE_ACTIVE_MS } from "../lib/config.mjs";
import { preparePostToolContext, markPreparedContextOffered } from "../lib/coord-context.mjs";
import { overlapHardBlock, earlierOverlappingPeers } from "../lib/overlap.mjs";
import { parentBaseFromProc } from "../lib/session-link.mjs";
import { notify } from "../lib/notify.mjs";
import { writeSnapshotThrottled } from "../lib/snapshot.mjs";
import { finishFileOperation } from "../lib/contention.mjs";
import { observeGuardDenial } from "../lib/guard-observation.mjs";
import { beginHookHealth, bindHealthContext, markHealthDenied } from "../lib/runtime-health.mjs";

// PreToolUse (default) on Write|Edit|MultiEdit|NotebookEdit: claim the file, or
// exit 2 to block when another live agent holds it. PostToolUse (--post): just
// refresh heartbeat + log the edit. Always fails OPEN (exit 0) but LOUD (sets
// the degraded flag + stderr) so a store problem never freezes real work.
const POST = process.argv.includes("--post");

function readInput() {
  try {
    return JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

const input = readInput();
const hookTool = process.env.AGENT_COORD_HOOK_TOOL === "kimi-code" ? "kimi-code" : "claude-code";
beginHookHealth(hookTool, input, { event: input.hook_event_name || (POST ? "PostToolUse" : "PreToolUse") });
// Subagent edits: inherit the parent session's base name (see session-link),
// so a subagent's file claims and overlap checks belong to its parent's family
// instead of a separate phantom session.
const parentBase = input?.agent_id ? parentBaseFromProc(process.ppid) : null;
const agentId = resolveAgentId(input, { parentBase });
bindHealthContext({ agentId });
const cwd = input.cwd || process.cwd();
const fp = input.tool_input?.file_path || input.tool_input?.notebook_path || null;

try {
  const db = getDb();
  const { repoRoot, branch } = gitContext(cwd);
  const ws = workspaceId(repoRoot);
  bindHealthContext({ agentId, ws });
  // This hook fires on EVERY tool call; skip the upsert (a write txn on the
  // shared store) while the local heartbeat marker is fresh — the row exists
  // and is at most HB_THROTTLE_MS stale. ensureAgent itself refreshes the
  // marker, so a stale/missing marker self-heals on the next event.
  if (!heartbeatFresh(agentId)) ensureAgent(db, { agentId, tool: hookTool, repoPath: repoRoot, branch });

  if (POST) {
    // Shell calls (Bash/PowerShell) ride this hook too, with no file_path —
    // they still heartbeat and deliver, so an agent deep in a test/build loop
    // isn't deaf to peers; only the edit log needs a path. PostToolUseFailure
    // rides this same mode (a stuck-retrying agent must stay visible and
    // reachable), but a failed tool didn't edit anything — don't log one.
    const failed = input.hook_event_name === "PostToolUseFailure";
    finishFileOperation(db, { agentId, operationId: input.tool_use_id });
    if (fp && !failed) logActivity(db, { agentId, workspaceId: ws, event: "edit", detail: canonicalFilePath(fp, repoRoot) });
    writeSnapshotThrottled(db); // keeps ~/.agent-coord/snapshot.json live for sessions with no statusline (ADE tiles)
    // Mid-turn delivery: surface peer messages, freed files we were blocked on,
    // + duplicate-work advisory between tool calls. Non-blocking.
    try {
      // postToolContext, not midTurnContext + wrap by hand: the payload has to be
      // budgeted against the bytes this write actually puts on the wire (the JSON
      // wrapper escapes every newline), or the ones nearest the 8192 cliff are
      // exactly the ones that get under-measured and filed away.
      const delivery = preparePostToolContext(db, {
        agentId, sessionToken: sessionTokenFromId(agentId), workspaceId: ws,
        eventName: failed ? "PostToolUseFailure" : "PostToolUse",
      });
      if (delivery.text) {
        writeFileSync(1, delivery.text);
        markPreparedContextOffered(db, delivery);
      }
    } catch {}
    process.exit(0);
  }

  if (!fp) process.exit(0);
  const path = canonicalFilePath(fp, repoRoot);

  // Escalation (advisory -> block): if I'm the later-starter on overlapping work
  // and have already been advised enough times, my OWN guard stops me from
  // grabbing more of the same area. Escape hatch: announce a narrower lane.
  // Scoped to files INSIDE the repo — a stand-down is about this workspace's
  // work, so it must never block writes elsewhere (a memory dir, another tree).
  const dup = isRepoRelative(path) ? overlapHardBlock(db, { agentId, workspaceId: ws }) : null;
  if (dup) {
    markHealthDenied();
    observeGuardDenial(db, () => logActivity(db, { agentId, workspaceId: ws, event: "overlap-block", detail: dup.agentId }));
    notify({
      title: "⛔ agent-coord — stood down",
      message: `Your task duplicates ${dup.agentId}'s (they started first). Narrow your lane or hand off.`,
      key: `overlap:${dup.agentId}`,
      sound: true,
    });
    process.stderr.write(
      `⛔ agent-coord: standing you down — your task duplicates ${dup.agentId}'s, who started before you ` +
        `("${String(dup.task).slice(0, 80)}"). You've been advised and kept editing the same area.\n` +
        `   To proceed: narrow your lane with the announce_intent tool (a distinct sub-task clears this), ` +
        `or post_message ${dup.agentId} to split the work. Don't rebuild what they're already building.\n`,
    );
    process.exit(2);
  }

  const res = claimFile(db, { agentId, workspaceId: ws, repoPath: repoRoot, branch, path, mode: "exclusive", reason: input.tool_name, operationId: input.tool_use_id });
  if (!res.granted) {
    markHealthDenied();
    observeGuardDenial(db, () => {
      enqueue(db, { kind: "file", key: ws + "||" + path, agentId });
      logActivity(db, { agentId, workspaceId: ws, event: "conflict", detail: path });
    });
    notify({
      title: "⛔ agent-coord — blocked",
      message: `"${path}" is held by ${res.conflict.agent_id} (${res.conflict.current_task || "working"}).`,
      key: `block:${path}`,
      sound: true,
    });
    // The holder is ACTIVELY editing this file right now (cold leases don't reach
    // here). Tell the model how to self-resolve — it auto-frees when they move
    // on; never escalate to the human or force-release a live peer.
    const mins = Math.max(1, Math.ceil((new Date(res.conflict.acquired_at).getTime() + FILE_ACTIVE_MS - Date.now()) / 60000));
    let extra = `They're editing it now; it auto-frees in ~${mins} min once they move on. Edit another file and retry, or post_message ${res.conflict.agent_id} to coordinate. Don't force-release or ask the human to unlock.`;
    try {
      const dupHolder = earlierOverlappingPeers(db, { agentId, workspaceId: ws, task: db.prepare("SELECT current_task FROM agents WHERE agent_id=?").get(agentId)?.current_task })
        .find((p) => p.agentId === res.conflict.agent_id);
      if (dupHolder)
        extra =
          `⚠ ${res.conflict.agent_id} started before you and is on overlapping work — you're likely DUPLICATING it. ` +
          `Narrow your lane (announce_intent) or post_message to hand off — don't rebuild it.`;
    } catch {}
    process.stderr.write(
      `⛔ agent-coord: "${path}" is held by ${res.conflict.agent_id} (${res.conflict.current_task || "working"}). ${extra}\n`,
    );
    process.exit(2); // blocks the tool; Claude feeds this stderr back to the model
  }

  clearDegraded();
  logActivity(db, { agentId, workspaceId: ws, event: "claim", detail: path });
  process.exit(0);
} catch (e) {
  setDegraded(e);
  process.stderr.write(`⚠ agent-coord DEGRADED: ${e.code || e.message}; proceeding without lock enforcement.\n`);
  process.exit(0);
}
