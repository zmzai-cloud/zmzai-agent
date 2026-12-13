// Run against built Next.js servers on loopback and a fresh local replica-set DB.
// No upstream call unless --live is explicit. No production credentials in CI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { MongoClient, ObjectId } from "mongodb";

const live = process.argv.includes("--live");
const model = live ? "glm-5.3-flash" : "deepseek-v4-flash";
const samples = Number(process.env.DSH_SAMPLES ?? 1);
assert(Number.isInteger(samples) && samples > 0 && samples <= (live ? 2 : 100));
const dbName = "dsh_smoke_" + randomUUID().replaceAll("-", "");
const uri = "mongodb://127.0.0.1:27017/" + dbName + "?replicaSet=rs0";
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
const db = client.db(dbName);
const user = new ObjectId();
const userId = user.toHexString();
const workspaceId = "ws_smoke";
const secret = randomUUID();
const home = await mkdtemp(join(tmpdir(), "dsh-smoke-"));
const host = "127.0.0.1";
const relayDir = resolve("../zmzai-relay");
const children = new Set();
const results = [];
const env = {
  PATH: process.env.PATH, HOME: home, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  MONGODB_URI: uri, AUTH_SECRET: randomUUID(), WORKOS_SERVICE_SECRET_CURRENT: secret,
  RELAY_AGENT_SERVICE_SECRET_CURRENT: secret, HINDSIGHT_ENABLED: "false", HINDSIGHT_API_URL: "",
  BILLING_INGEST_URL: "", WORKOS_DSH_DATA_DIR: home, WORKOS_DSH_NODE: process.env.WORKOS_DSH_NODE,
  WORKOS_INTERNAL_URL: "http://127.0.0.1:1", FW_MODE: "mongo",
};

async function until(read, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await wait(50);
  }
  throw Error("Timeout waiting for " + read.name);
}
async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}
async function start(cwd) {
  const socket = createServer();
  const port = await listen(socket);
  await new Promise(resolve => socket.close(resolve));
  const origin = "http://" + host + ":" + port;
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", host, "-p", String(port)], {
    cwd, env: { ...env, RELAY_INTERNAL_ORIGIN: origin }, stdio: "ignore",
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  await until(async function serverReady() {
    assert(children.has(child), "Next server exited");
    return fetch(origin + "/api/internal/workos/tasks", { redirect: "manual" }).catch(() => false);
  });
  return { child, origin };
}

let calls = 0;
let hold = false;
const relay = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url !== "/api/internal/agent/chat" || req.headers.authorization !== "Bearer " + secret ||
      JSON.parse(body).userId !== userId) return res.writeHead(403).end();
  calls++;
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (hold) return res.flushHeaders();
  const chunk = { id: "chat", model: "deepseek-v4-flash", object: "chat.completion.chunk", created: 123 };
  for (const [delta, finish_reason] of [[{ role: "assistant", content: "OK" }, null], [{}, "stop"]]) {
    res.write("data: " + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
  }
  res.write("data: " + JSON.stringify({ ...chunk, choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }) + "\n\n");
  res.end("data: [DONE]\n\n");
});
let agent;
function worker() {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,rss=,command="], { encoding: "utf8" });
  const row = out.split("\n").find(line => line.includes(resolve("workers/workos-dsh/worker.mjs")) &&
    Number(line.trim().split(/\s+/)[1]) === agent.child.pid);
  if (!row) return;
  const [pid, , rss] = row.trim().split(/\s+/).map(Number);
  return { pid, rss };
}
async function task(key, sessionId) {
  const prompt = "Reply with OK only. Do not use tools.";
  const path = sessionId ? "/sessions/" + sessionId + "/messages" : "/tasks";
  const response = await fetch(agent.origin + "/api/internal/workos" + path, {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(sessionId ? { userId, prompt } : { userId, workspaceId, goal: prompt }),
  });
  assert.equal(response.status, 202);
  return response.json();
}
const runs = db.collection("zmzaiagentruns");
const events = db.collection("zmzaiframeworkevents");
async function terminal(runId) {
  return until(async function terminalRun() {
    const run = await runs.findOne({ runId, active: false });
    if (run && !run.workspaceBudgetReserved && !await db.collection("zmzaiframeworksessions").findOne({ sessionId: run.sessionId, leaseOwner: { $ne: null } })) return run;
  }, 90000);
}
async function sample(sessionId) {
  const key = randomUUID();
  const start = Date.now();
  const response = await task(key, sessionId);
  const id = sessionId ?? response.sessionId;
  const runId = response.runId;
  let rss = 0;
  let first;
  const run = await until(async function runFinished() {
    rss = Math.max(rss, worker()?.rss ?? 0);
    first ??= await events.findOne({ sessionId: id, type: "message.part.delta", at: { $gte: new Date(start) } }, { sort: { seq: 1 } });
    return runs.findOne({ runId, active: false });
  }, 90000);
  await terminal(runId);
  if (run.status !== "succeeded") {
    const usage = await db.collection("usages").findOne({ taskRunId: runId });
    console.error("Relay attempts", await db.collection("channelattempts").find({}, { projection: { error: 1, _id: 0 } }).toArray());
    console.error("Relay diagnostic", { status: usage?.status, reason: run.terminalReason });
  }
  assert.equal(run.status, "succeeded");
  assert(first?.data.delta);
  assert(rss > 0);
  if (!sessionId) assert.equal((await task(key)).runId, runId);
  const metrics = { kind: sessionId ? "resume" : "new", firstMs: first.at.getTime() - start, totalMs: run.finishedAt.getTime() - start, peakMiB: Math.round(rss / 1024) };
  if (live) {
    const usages = await db.collection("usages").find({ taskRunId: runId }).toArray();
    assert.equal(usages.length, 1);
    const usage = usages[0];
    assert.equal(usage.status, "completed");
    assert.equal(String(usage.userId), userId);
    assert(usage.chargedMicros > 0 && usage.totalTokens > 0);
    const ledger = await db.collection("balanceledgers").find({ usageId: usage._id }).toArray();
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].kind, "usage_charge");
    assert.equal(ledger[0].balanceBeforeMicros - ledger[0].balanceAfterMicros, usage.chargedMicros);
    assert.equal(await db.collection("balancereservations").countDocuments({ usageId: usage._id, status: "settled" }), 1);
    Object.assign(metrics, { tokens: usage.totalTokens, chargedMicros: usage.chargedMicros, costMicros: usage.costMicros });
  }
  results.push(metrics);
  console.log(metrics);
  return id;
}

try {
  await client.connect();
  const createdAt = new Date();
  await db.collection("zmzaiagentworkspaces").insertOne({ workspaceId, userId, name: "WorkOS", defaultModel: model, steps: 1, createdAt, updatedAt: createdAt });
  if (live) {
    assert(process.env.RELAY_KEY_FILE, "Set RELAY_KEY_FILE to a Relay evaluation key");
    const apiKey = (await readFile(process.env.RELAY_KEY_FILE, "utf8")).trim();
    // Local test rates in Relay micros per 1K tokens. This is a test ledger,
    // never an adjustment of the remote wallet.
    await db.collection("modelprices").insertOne({
      model, multiplier: 1, inputPricePer1kMicros: 25, outputPricePer1kMicros: 100,
      cacheReadPricePer1kMicros: 25, cacheWritePricePer1kMicros: 25,
      maxInputTokens: 128000, maxOutputTokens: 8192, allowedReasoningEfforts: ["low", "medium", "high"], enabled: true,
    });
    await db.collection("channels").insertOne({
      name: "relay-evaluation", baseUrl: "https://relay.zmzai.cloud/api/v1", apiKey,
      models: [{ public: model, upstream: model }], protocol: "openai-compat", enabled: true,
      inputCostPer1kTokensMicros: 25, outputCostPer1kTokensMicros: 100, priority: 10, timeoutMs: 30000,
    });
    await db.collection("users").insertOne({ _id: user, status: "active", role: "user", emailVerified: true });
    await db.collection("balanceaccounts").insertOne({ userId: user, balanceMicros: 1000000, reservedMicros: 0, welcomeGrantedAt: new Date() });
    env.RELAY_AGENT_URL = (await start(relayDir)).origin;
  } else {
    env.RELAY_AGENT_URL = "http://" + host + ":" + await listen(relay);
  }
  agent = await start(process.cwd());
  for (let i = 0; i < samples; i++) {
    const sessionId = await sample();
    await sample(sessionId);
  }
  if (live) {
    const account = await db.collection("balanceaccounts").findOne({ userId: user });
    assert.equal(account.reservedMicros, 0);
    assert.equal(1000000 - account.balanceMicros, results.reduce((sum, r) => sum + r.chargedMicros, 0));
    console.log("Real Relay billing reconciled", { model });
  } else {
    assert.equal(calls, 2 * samples);
    for (const kind of ["new", "resume"]) {
      const rows = results.filter(row => row.kind === kind);
      const metrics = {};
      for (const metric of ["firstMs", "totalMs", "peakMiB"]) {
        const sorted = rows.map(r => r[metric]).sort((a,b) => a-b);
        const percentile = p => sorted[Math.ceil(p * sorted.length) - 1];
        metrics[metric] = { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
      }
      console.log(JSON.stringify({ kind, samples, metrics }));
    }

    // Interrupt real processes mid-stream. Tests only signal their own direct
    // children and the DSH child of the specific server spawned above.
    for (const restart of [false, true]) {
      hold = true;
      const previousCalls = calls;
      const { runId, sessionId } = await task(randomUUID());
      const active = await until(function waitingForModel() {
        return calls === previousCalls + 1 && worker();
      });
      if (restart) {
        const exited = once(agent.child, "exit");
        agent.child.kill("SIGKILL");
        await exited;
        // Advance the abandoned lease instead of waiting a full minute.
        const expired = await db.collection("zmzaiframeworksessions").updateOne(
          { sessionId, leaseOwner: "workos-dsh:" + runId }, { $set: { leaseExpiresAt: new Date(0) } },
        );
        assert.equal(expired.matchedCount, 1);
        agent = await start(process.cwd());
      } else {
        assert.equal(worker()?.pid, active.pid);
        process.kill(active.pid, "SIGKILL");
      }
      assert.equal((await terminal(runId)).status, "failed");
      assert.equal(calls, previousCalls + 1);
      hold = false;
      await sample(sessionId);
      assert.equal(calls, previousCalls + 2);
      console.log(restart ? "Agent restart recovered" : "Worker crash recovered");
    }
  }
} finally {
  await Promise.all([...children].map(async child => {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }));
  relay.close();
  relay.closeAllConnections();
  await db.dropDatabase();
  await client.close();
  await rm(home, { recursive: true, force: true });
}
