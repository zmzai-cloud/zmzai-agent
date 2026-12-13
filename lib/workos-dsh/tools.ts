import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { evaluateRules, newPartId, type PermissionRequest, type Ruleset } from "@zmzai/agent-framework";
import { ApprovalRequestModel, ApprovalGrantModel } from "@/models/approval";
import type { RunRecord } from "@/models/run";
import type { WorkspaceTool } from "@/lib/workspace-tool";
import type { Transcript } from "./transcript";

export type ToolCall = { kind: "tool"; name: string; args: unknown; callId: string };
type Context = {
  run: RunRecord; transcript: Transcript; rules: Ruleset; tools: WorkspaceTool[];
  signal: AbortSignal; assertActive: () => Promise<void>;
};

async function ask(ctx: Context, request: PermissionRequest) {
  const { run, transcript, signal } = ctx;
  const filter = { runId: run.runId, taskId: run.taskId, requestId: request.id, requesterId: run.userId };
  await transcript.emit({ type: "session.status", data: { status: "waiting_permission" } });
  await transcript.emit({ type: "permission.asked", data: { request } });
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const row = await ApprovalRequestModel.findOne(filter).lean();
    if (!row) throw new Error("DSH_APPROVAL_MISSING");
    if (row.status !== "pending") {
      await ctx.assertActive();
      const approved = row.status === "approved" && row.decidedBy === run.userId && (!row.grantId || request.permission === "connector");
      const reply = approved ? (row.grantId ? "always" : "once") : "reject";
      await transcript.emit({ type: "permission.replied", data: { id: request.id, reply } });
      await transcript.emit({ type: "session.status", data: { status: "running" } });
      return approved ? null : "用户拒绝了本次操作，请勿重复提交。" + (row.feedback ?? "");
    }
    await delay(350, undefined, { signal });
  }
  throw new Error("DSH_APPROVAL_TIMEOUT");
}

export async function executeTool(ctx: Context, call: ToolCall) {
  const { transcript, run } = ctx;
  const tool = ctx.tools.find(t => t.id === call.name);
  const parsed = tool?.parameters.safeParse(call.args);
  if (!tool || !parsed?.success) return { error: "工具不存在或参数不合法，请核对后再试。" };
  const input = parsed.data;
  const id = newPartId();
  const start = new Date().toISOString();
  const { name, callId } = call;
  const sessionId = run.sessionId;
  await ctx.assertActive();
  await transcript.tool(id, callId, name, { status: "running", title: tool.label, input, time: { start } });
  const fail = async (error: string) => {
    await transcript.tool(id, callId, name, { status: "error", input, error, time: { start, end: new Date().toISOString() } });
    return { error };
  };
  const permission = tool.permission(input);
  if (permission) {
    const decisions = permission.patterns.map(pattern => evaluateRules([ctx.rules], permission.permission, pattern));
    if (decisions.includes("deny")) return fail("工作区禁止该操作。");
    // Include the registered tool ID so two same-named connectors do not share grants.
    const scope = permission.permission === "connector" ? permission.patterns.map(pattern => name + ":" + pattern) : [];
    const granted = scope.length && await ApprovalGrantModel.exists({
      taskId: run.taskId, grantedBy: run.userId, action: "connector", allowContinuation: true,
      resourceScope: { $all: scope }, revokedAt: null, expiresAt: { $gt: new Date() },
    });
    if (!granted && (!decisions.length || decisions.includes("ask"))) {
      const rejection = await ask(ctx, {
        ...permission, sessionId, id: "dsh_" + randomUUID(), always: scope,
        tool: { messageId: transcript.assistant.id, callId },
      });
      if (rejection) return fail(rejection);
    }
  }
  await ctx.assertActive();
  let result;
  try {
    result = await tool.execute(input, {
      sessionId, userId: run.userId, workspaceId: run.workspaceId, workosRunId: run.runId, toolCallId: callId,
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("REVISION_CONFLICT")) return fail("笔记版本已改变，请重新读取并申请确认。");
    return fail("工具调用未确认成功，请核对结果，避免重复写入。");
  }
  await transcript.tool(id, callId, name, { ...result, status: "completed", input, time: { start, end: new Date().toISOString() } });
  return { output: result.output };
}
