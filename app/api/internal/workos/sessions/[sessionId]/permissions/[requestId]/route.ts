import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { projectApprovalReply } from "@/lib/approval-projection";
import { connectMongo } from "@/lib/database/mongodb";
import { isWorkosServiceAuthorized, isWorkosUserId } from "@/lib/workos-service-auth";
import { getOwnedWorkosSession } from "@/lib/workos-session-access";
import { ApprovalRequestModel } from "@/models/approval";
import { RunModel } from "@/models/run";
import { TaskModel } from "@/models/task";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const replySchema = z
  .object({
    userId: z.string().trim().min(1),
    reply: z.enum(["once", "always", "reject"]),
    feedback: z.string().trim().max(2_000).optional(),
  })
  .strict();

/** 笔记和待办只接受一次性答复，连接器沿用任务级授权。Worker 在任意进程上均可读取决定。 */
export async function POST(request: NextRequest, context: { params: Promise<{ sessionId: string; requestId: string }> }) {
  if (!isWorkosServiceAuthorized(request)) return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  const { sessionId, requestId } = await context.params;
  const parsed = replySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "INVALID_BODY" }, { status: 400 });
  if (!isWorkosUserId(parsed.data.userId)) return NextResponse.json({ error: "INVALID_USER_ID" }, { status: 400 });
  await connectMongo();

  const session = await getOwnedWorkosSession(sessionId, parsed.data.userId);
  if (!session) return NextResponse.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  const { userId, reply, feedback } = parsed.data;
  const owner = { userId, workspaceId: session.workspaceId };
  const run = await RunModel.findOne({ sessionId, ...owner, active: true, status: "waiting_approval" }).lean();
  if (!run || !await TaskModel.findOne({ taskId: run.taskId, ...owner }).lean()) {
    return NextResponse.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  }
  if (!requestId.startsWith("dsh_")) return NextResponse.json({ error: "PERMISSION_REQUEST_NOT_FOUND" }, { status: 404 });
  const resolved = reply === "always"
    ? await projectApprovalReply({ sessionId, requestId, reply, decidedBy: userId }, { taskId: run.taskId, runId: run.runId, requesterId: userId, action: "connector" })
    : await ApprovalRequestModel.findOneAndUpdate(
        { requestId, taskId: run.taskId, runId: run.runId, requesterId: userId, status: "pending" },
        { $set: { status: reply === "once" ? "approved" : "rejected", decidedBy: userId, decidedAt: new Date(), feedback: feedback ?? null } },
      ).lean();
  if (!resolved) return NextResponse.json({ error: "PERMISSION_REQUEST_NOT_FOUND" }, { status: 404 });
  return NextResponse.json({ resolved: true }, { headers: { "cache-control": "no-store" } });
}
