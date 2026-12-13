import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  env: vi.fn(),
  ownedSession: vi.fn(),
  runFindOne: vi.fn(),
  taskFindOne: vi.fn(),
  decide: vi.fn(),
  grant: vi.fn(),
}));
vi.mock("@/lib/approval-projection", () => ({ projectApprovalReply: m.grant }));
vi.mock("@/config/env", () => ({ getServerEnvironment: m.env }));
vi.mock("@/lib/database/mongodb", () => ({ connectMongo: vi.fn() }));
vi.mock("@/lib/workos-session-access", () => ({ getOwnedWorkosSession: m.ownedSession }));
vi.mock("@/models/run", () => ({ RunModel: { findOne: m.runFindOne } }));
vi.mock("@/models/task", () => ({ TaskModel: { findOne: m.taskFindOne } }));
vi.mock("@/models/approval", () => ({ ApprovalRequestModel: { findOneAndUpdate: m.decide } }));

const userId = "507f1f77bcf86cd799439011";
const run = { runId: "run_1", sessionId: "ses_1", taskId: "task_1", userId, status: "waiting_approval", active: true };

function req(body: unknown, secret: string | null = "secret") {
  return new NextRequest(`http://localhost/api/test/ses_1/permissions/dsh_1`, { method: "POST", body: JSON.stringify(body), headers: secret === null ? {} : { authorization: `Bearer ${secret}` } });
}
const lean = (value: unknown) => ({ lean: vi.fn().mockResolvedValue(value), sort: vi.fn().mockReturnThis() });

const params = { params: Promise.resolve({ sessionId: "ses_1", requestId: "dsh_1" }) };

beforeEach(() => {
  vi.resetAllMocks();
  m.env.mockReturnValue({ WORKOS_SERVICE_SECRET_CURRENT: "secret", WORKOS_SERVICE_SECRET_PREVIOUS: "previous" });
  m.ownedSession.mockResolvedValue({ id: "ses_1", userId, workspaceId: "ws_1" });
  m.runFindOne.mockReturnValue(lean(run));
  m.taskFindOne.mockReturnValue(lean({ taskId: "task_1", userId, workspaceId: "ws_1" }));
  m.decide.mockReturnValue(lean({ requestId: "dsh_1", taskId: "task_1", runId: "run_1", status: "pending" }));
});

import { POST } from "./route";

it.each([null, "bad"])("rejects invalid secret %s", async (secret) => {
  expect((await POST(req({ userId, reply: "once" }, secret), params)).status).toBe(401);
  expect(m.decide).not.toHaveBeenCalled();
});

it("returns 404 when the session is not owned by the caller's user", async () => {
  m.ownedSession.mockResolvedValue(null);
  expect((await POST(req({ userId, reply: "once" }), params)).status).toBe(404);
});

it("rejects a spoofed or invalid userId", async () => {
  expect((await POST(req({ userId: "attacker", reply: "once" }), params)).status).toBe(400);
});

it("atomically decides only the caller's pending request", async () => {
  expect((await POST(req({ userId, reply: "once", feedback: "可以" }), params)).status).toBe(200);
  expect(m.decide).toHaveBeenCalledWith(
    { requestId: "dsh_1", taskId: "task_1", runId: "run_1", requesterId: userId, status: "pending" },
    { $set: expect.objectContaining({ status: "approved", decidedBy: userId, feedback: "可以" }) },
  );
});

it("limits persistent grants to connector requests", async () => {
  expect((await POST(req({ userId, reply: "always" }), params)).status).toBe(404);
  expect(m.grant).toHaveBeenCalledWith(expect.anything(), { action: "connector", taskId: "task_1", runId: "run_1", requesterId: userId });
  expect(m.decide).not.toHaveBeenCalled();
});

it("returns 404 when no pending approval row exists", async () => {
  m.decide.mockReturnValue(lean(null));
  expect((await POST(req({ userId, reply: "once" }), params)).status).toBe(404);
  expect(m.decide).toHaveBeenCalledOnce();
});
