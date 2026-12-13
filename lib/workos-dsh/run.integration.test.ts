import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { POST as create } from "@/app/api/internal/workos/tasks/route";
import { POST as followUp } from "@/app/api/internal/workos/sessions/[sessionId]/messages/route";
import { POST as reply } from "@/app/api/internal/workos/sessions/[sessionId]/permissions/[requestId]/route";
import { resetServerEnvironmentForTest } from "@/config/env";
import { FrameworkSessionModel } from "@/framework/core/session/mongo-models";
import { mongoSessionStore } from "@/framework/core/session/mongo-store";
import { mongoEventLog } from "@/framework/core/events/mongo-event-log";
import { connectMongo } from "@/lib/database/mongodb";
import { ApprovalRequestModel } from "@/models/approval";
import { WorkspaceBudgetPolicyModel } from "@/models/workspace-budget-policy";
import { WorkspaceModel } from "@/models/workspace";
import { RunModel } from "@/models/run";

const userId = "507f1f77bcf86cd799439011";
const workspaceId = "ws_test";
const secret = "test-workos-secret-0123456789abcdef";
const request = (body: object) => new NextRequest("http://localhost/test", {
  method: "POST", body: JSON.stringify({ userId, ...body }),
  headers: { authorization: "Bearer " + secret, "idempotency-key": "test-idempotent-create" },
});

it.runIf(process.env.WORKOS_DSH_INTEGRATION === "1")("runs WorkOS routes against native DSH, Mongo and controlled Relay SSE", async () => {
  const dbName = "dsh_test_" + randomUUID().replaceAll("-", "");
  const dir = await mkdtemp(join(tmpdir(), "dsh-test-"));
  const actions: Record<string, unknown>[] = [];
  const requests: { taskRunId: string; messages: { role: string; content: string }[]; requestId: string }[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    let json = "";
    for await (const chunk of req) json += chunk;
    if (req.url === "/api/internal/agent/actions" && req.headers.authorization === "Bearer " + secret) {
      actions.push(JSON.parse(json));
      res.end(JSON.stringify({ ok: true, actionId: "act_1", result: { noteId: "note_1", revision: 2 } }));
      return;
    }
    if (req.url !== "/api/internal/agent/chat" || req.headers.authorization !== "Bearer test-relay") {
      res.writeHead(404).end();
      return;
    }
    const step = requests.push(JSON.parse(json));
    if (step === 5) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    function send(delta: object, finish_reason: string | null = null) {
      res.write("data: " + JSON.stringify({
        id: "chat", model: "deepseek-v4-flash", object: "chat.completion.chunk", created: 123,
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
    }
    send({ role: "assistant", content: "收到" });
    if (step === 1) await hold;
    const name = step === 1 ? "workos_update_note" : step === 3 ? "workos_update_todo" : "";
    const args = step === 1 ? { noteId: "note_1", expectedRevision: 1, markdown: "修改" } : { todoId: "todo_1", status: "done" };
    if (name) send({ tool_calls: [{ index: 0, id: "call_" + step, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    send({}, name ? "tool_calls" : "stop");
    res.write("data: " + JSON.stringify({ id: "chat", model: "deepseek-v4-flash", object: "chat.completion.chunk",
      choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const url = "http://127.0.0.1:" + address.port;
  for (const [key, value] of Object.entries({
    MONGODB_URI: "mongodb://127.0.0.1:27017/" + dbName + "?replicaSet=rs0",
    AUTH_SECRET: secret, WORKOS_SERVICE_SECRET_CURRENT: secret, WORKOS_INTERNAL_URL: url,
    RELAY_AGENT_SERVICE_SECRET_CURRENT: "test-relay", RELAY_AGENT_URL: url, WORKOS_DSH_DATA_DIR: dir,
    HINDSIGHT_ENABLED: "false", HINDSIGHT_API_URL: "", BILLING_INGEST_URL: "",
  })) vi.stubEnv(key, value);
  resetServerEnvironmentForTest();
  const mongo = await connectMongo();
  try {
    expect(mongo.connection.name).toBe(dbName);
    await WorkspaceModel.create({ workspaceId, userId, name: "WorkOS", defaultModel: "deepseek-v4-flash", prompt: "测试指令" });
    const goal = { workspaceId, goal: "修改笔记" };
    const [first, concurrent] = await Promise.all([create(request(goal)), create(request(goal))]);
    expect(first.status).toBe(202);
    const { sessionId, runId } = await first.json();
    expect(concurrent.status).toBe(202);
    expect(await concurrent.json()).toMatchObject({ sessionId, runId });
    expect((await create(request({ ...goal, goal: "换个目标" }))).status).toBe(409);
    const follow = () => followUp(request({ prompt: "继续" }), { params: Promise.resolve({ sessionId }) });
    const wait = { interval: 75, timeout: 20000 };
    const terminal = async (id: string, status: string, currentSession = sessionId) => vi.waitFor(async () => {
      expect((await RunModel.findOne({ runId: id }).lean())?.status).toBe(status);
      expect((await FrameworkSessionModel.findOne({ sessionId: currentSession }).lean())?.leaseOwner).toBeNull();
    }, wait);
    const decide = async (id: string, answer: string) => {
      const approval = await vi.waitFor(async () => {
        const row = await ApprovalRequestModel.findOne({ runId: id, status: "pending" }).lean();
        expect(row).toBeTruthy();
        return row!;
      }, wait);
      const params = Promise.resolve({ sessionId, requestId: approval.requestId });
      const submit = (replyValue: string) => reply(request({ reply: replyValue }), { params });
      expect((await reply(request({ userId: "507f1f77bcf86cd799439012", reply: "once" }), { params })).status).toBe(404);
      expect((await submit("always")).status).toBe(404);
      expect(actions).toHaveLength(answer === "once" ? 0 : 1);
      expect((await submit(answer)).status).toBe(200);
      expect((await submit("once")).status).toBe(404);
    };
    await vi.waitFor(async () => {
      const events = await mongoEventLog.read(sessionId, 0, 50);
      expect(events.some(e => e.type === "message.part.delta" && e.data.delta === "收到")).toBe(true);
    }, wait);
    expect((await (await create(request(goal))).json()).replayed).toBe(true);
    expect((await follow()).status).toBe(409);
    expect(requests).toHaveLength(1);
    expect(await WorkspaceBudgetPolicyModel.findOne({ workspaceId }).lean()).toMatchObject({ reservedRuns: 1 });
    release();
    await decide(runId, "once");
    await terminal(runId, "succeeded");
    expect(await WorkspaceBudgetPolicyModel.findOne({ workspaceId }).lean()).toMatchObject({ reservedRuns: 0 });
    expect(actions).toEqual([expect.objectContaining({ runId, sessionId, workspaceId, userId, expectedRevision: 1, type: "update_note" })]);
    await WorkspaceModel.updateOne({ workspaceId }, { $set: { prompt: "第二轮指令" } });
    const competing = await Promise.all([follow(), follow()]);
    expect(competing.map(r => r.status).sort()).toEqual([202, 409]);
    const second = await competing.find(r => r.status === 202)!.json();
    expect(await (await create(request(goal))).json()).toMatchObject({ sessionId, runId, replayed: true });
    await decide(second.runId, "reject");
    await terminal(second.runId, "succeeded");
    expect(actions).toHaveLength(1);
    expect(requests[2].messages[0].content).toContain("第二轮指令");
    expect(requests[2].messages.map(m => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    expect(requests[2]).toMatchObject({ userId, taskRunId: second.runId, model: "deepseek-v4-flash" });
    const messages = await mongoSessionStore.getMessages(sessionId);
    expect(messages).toHaveLength(4);
    expect(messages[1].info).toMatchObject({ tokens: { input: 20, output: 6 } });
    expect(messages[3].parts).toContainEqual(expect.objectContaining({ type: "tool", state: expect.objectContaining({ status: "error" }) }));
    const third = await (await follow()).json();
    await terminal(third.runId, "failed");
    expect(requests).toHaveLength(5);
    expect(new Set(requests.map(r => r.requestId)).size).toBe(5);
    const fourth = await (await follow()).json();
    await terminal(fourth.runId, "succeeded");

    const legacyId = "ses_legacy";
    const legacy = { ...(await mongoSessionStore.getSession(sessionId))!, id: legacyId };
    await mongoSessionStore.createSession(legacy);
    await mongoSessionStore.appendPart({ sessionId: legacyId, messageId: "msg_old", id: "prt_old", type: "text", text: "历史纪要" });
    await mongoSessionStore.appendPart({ sessionId: legacyId, messageId: "msg_old", id: "prt_hidden", type: "reasoning", text: "不可导入" });
    const old = await followUp(request({ prompt: "查找纪要" }), { params: Promise.resolve({ sessionId: legacyId }) });
    await terminal((await old.json()).runId, "succeeded", legacyId);
    const imported = JSON.stringify(requests.at(-1)?.messages);
    expect(imported).toContain("历史纪要");
    expect(imported).not.toContain("不可导入");

    // Same idempotency key across owners must not merge either session.
    const other = "507f1f77bcf86cd799439012";
    const otherWorkspace = "ws_other";
    await WorkspaceModel.create({ workspaceId: otherWorkspace, userId: other, name: "Other", defaultModel: "deepseek-v4-flash" });
    expect((await create(request({ ...goal, userId: other }))).status).toBe(404);
    const startCount = requests.length;
    const [mine, theirs] = await Promise.all([
      followUp(request({ prompt: "仅用户甲可见" }), { params: Promise.resolve({ sessionId }) }),
      create(request({ userId: other, workspaceId: otherWorkspace, goal: "仅用户乙可见" })),
    ]);
    const a = await mine.json();
    const b = await theirs.json();
    expect(b.sessionId).not.toBe(sessionId);
    await Promise.all([terminal(a.runId, "succeeded"), terminal(b.runId, "succeeded", b.sessionId)]);
    const parallel = requests.slice(startCount);
    expect(parallel).toHaveLength(2);
    for (const [owner, run, ownText, foreignText] of [
      [userId, a.runId, "仅用户甲可见", "仅用户乙可见"],
      [other, b.runId, "仅用户乙可见", "仅用户甲可见"],
    ]) {
      const modelRequest = parallel.find(r => r.taskRunId === run);
      expect(modelRequest).toMatchObject({ userId: owner });
      expect(JSON.stringify(modelRequest?.messages)).toContain(ownText);
      expect(JSON.stringify(modelRequest?.messages)).not.toContain(foreignText);
    }
    for (const [owner, target] of [[other, sessionId], [userId, b.sessionId]]) {
      const spoof = await followUp(request({ userId: owner, prompt: "越权" }), { params: Promise.resolve({ sessionId: target }) });
      expect(spoof.status).toBe(404);
    }

    // Missing native state must fail without calling a second engine.
    const count = requests.length;
    vi.stubEnv("WORKOS_DSH_DATA_DIR", join(dir, "empty"));
    const missing = await (await follow()).json();
    await terminal(missing.runId, "failed");
    expect(requests).toHaveLength(count);
    expect(actions).toHaveLength(1);
  } finally {
    release();
    server.close();
    server.closeAllConnections();
    if (mongo.connection.name === dbName) await mongo.connection.dropDatabase();
    await mongo.disconnect();
    await rm(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    resetServerEnvironmentForTest();
  }
}, 120000);
