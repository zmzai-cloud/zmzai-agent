import { finalizeInterruptedRun, type SessionInfo } from "@zmzai/agent-framework";
import { setTimeout as delay } from "node:timers/promises";
import { productEventLog } from "@/framework/core/events/product-event-log";
import { mongoSessionStore } from "@/framework/core/session/mongo-store";
import { FrameworkSessionModel } from "@/framework/core/session/mongo-models";
import { ApprovalRequestModel } from "@/models/approval";
import { IdempotencyModel } from "@/models/idempotency";
import { WorkspaceBudgetPolicyModel } from "@/models/workspace-budget-policy";
import { TaskModel } from "@/models/task";
import { RunModel, type RunRecord } from "@/models/run";
import { getWorkspace } from "@/lib/workspaces";
import { workspaceInstructions } from "@/lib/workspace-instructions";
import { resolveWorkosDomainTools } from "@/lib/workos-domain-tools";
import { resolveWorkspaceConnectorTools } from "@/lib/mcp-connector-tools";
import { resolveMemoryTools } from "@/lib/memory/search-tool";
import { memoryContextForAttempt } from "@/lib/memory/attempt-context";
import { createMemoryRetainHook } from "@/lib/memory/retain-hook";
import { takeMemoryAttempt } from "@/lib/memory/attempt-run";
import { Transcript, legacyHistory } from "./transcript";
import { runWorker } from "./worker";

// Mongo creates indexes asynchronously on a fresh database. Before accepting
// concurrent first requests, wait for uniqueness on every allocated resource.
export async function ensureWorkosCreationIndexes() {
  await Promise.all([IdempotencyModel.init(), FrameworkSessionModel.init(), TaskModel.init(), RunModel.init(), WorkspaceBudgetPolicyModel.init()]);
}

const expires = () => new Date(Date.now() + 60_000);
const failure = { name: "WorkosDshError", message: "本轮对话中断，请核对已保存的成果后重试。" };

export async function startWorkosRun(session: SessionInfo, run: RunRecord, prompt: string) {
  const { userId, workspaceId, id: sessionId } = session;
  const { runId } = run;
  const identity = { sessionId, userId, workspaceId };
  const active = { ...identity, runId, active: true };
  const lease = { ...identity, leaseOwner: "workos-dsh:" + runId };
  // A previous run can be finishing its final checkpoint just as the next
  // request arrives. Do not steal its lease or dispatch an idempotent replay.
  for (let i = 0; i < 50; i++) {
    if (!await RunModel.exists({ ...active, status: "created" })) return;
    const owned = await FrameworkSessionModel.findOneAndUpdate(
      { ...identity, leaseOwner: null }, { $set: { leaseOwner: lease.leaseOwner, leaseExpiresAt: expires() } },
    ).lean();
    if (owned) {
      void execute(!!owned.workosDshInitialized).catch(() => console.error("WorkOS DSH cleanup failed", runId));
      return;
    }
    if (await FrameworkSessionModel.exists(lease)) return;
    await delay(100);
  }
  // Never leave a newly allocated run active when the old lease is stuck.
  if (await RunModel.exists({ ...active, status: "created" })) {
    const transcript = new Transcript(session, prompt);
    await transcript.emit({ type: "session.status", data: { status: "running" } });
    await transcript.emit({ type: "session.error", data: failure });
  }
  throw new Error("DSH_SESSION_BUSY");

  async function execute(initialized: boolean) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
    const transcript = new Transcript(session, prompt);
    const running = { ...active, status: { $in: ["running", "waiting_approval"] as const } };
    const liveLease = () => ({ ...lease, leaseExpiresAt: { $gt: new Date() } });
    async function assertActive() {
      signal.throwIfAborted();
      if (!await RunModel.exists(running) || !await FrameworkSessionModel.exists(liveLease())) throw new Error("DSH_STALE_RUN");
      signal.throwIfAborted();
    }
    const heartbeat = setInterval(async () => {
      try {
        await assertActive();
        const result = await FrameworkSessionModel.updateOne(liveLease(), { $set: { leaseExpiresAt: expires() } });
        if (!result.matchedCount) controller.abort();
      } catch { controller.abort(); }
    }, 10_000);
    let began = false;
    let completed = false;
    try {
      await transcript.emit({ type: "session.status", data: { status: "running" } });
      await assertActive();
      const [history, ws] = await Promise.all([
        initialized ? "" : legacyHistory(sessionId), getWorkspace(userId, workspaceId),
      ]);
      await transcript.begin(ws?.defaultModel);
      began = true;
      if (!ws) throw new Error("DSH_NO_WORKSPACE");
      const [instructions, memory, connectors] = await Promise.all([
        workspaceInstructions(session, ws), memoryContextForAttempt(session, prompt, true),
        resolveWorkspaceConnectorTools({ userId, workspaceId, connectorIds: ws.connectorIds }),
      ]);
      await runWorker({
        run, transcript, signal, assertActive, prompt, initialized, history,
        model: ws.defaultModel, steps: ws.steps,
        instructions: [instructions, memory].filter(Boolean).join("\n\n"),
        rules: [{ permission: "*", pattern: "*", action: "ask" }, ...ws.permission, ...session.permission],
        tools: [...resolveWorkosDomainTools(), ...resolveMemoryTools(), ...connectors],
        async onReady() {
          const result = await FrameworkSessionModel.updateOne(liveLease(), { $set: { workosDshInitialized: true } });
          if (!result.matchedCount) throw new Error("DSH_STALE_LEASE");
        },
      });
      await assertActive();
      await transcript.finish();
      completed = true;
      await createMemoryRetainHook().onRunEnd?.({
        sessionId, workspaceId, agent: session.agent, ok: true, aborted: false,
        newMessages: [{ role: "user", text: prompt }, { role: "assistant", text: transcript.text }],
      });
      await transcript.emit({ type: "session.status", data: { status: "idle" } });
    } catch {
      console.warn("WorkOS DSH run interrupted", runId);
      takeMemoryAttempt(sessionId);
      if (await RunModel.exists(running) && await FrameworkSessionModel.exists(liveLease())) {
        if (began) await finalizeInterruptedRun({ sessionId, log: productEventLog, store: mongoSessionStore }).catch(() => undefined);
        if (began && !completed) await transcript.finish(failure).catch(() => undefined);
        await transcript.emit({ type: "session.error", data: failure });
      }
    } finally {
      clearInterval(heartbeat);
      controller.abort();
      await ApprovalRequestModel.updateMany({ runId, status: "pending" }, { $set: { status: "expired" } });
      // If a write failed, leave the lease for the normal crash recovery scan.
      if (!await RunModel.exists(active)) {
        await FrameworkSessionModel.updateOne(lease, { $set: { leaseOwner: null, leaseExpiresAt: null } });
      }
    }
  }
}
