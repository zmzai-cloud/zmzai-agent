import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { on } from "node:events";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

import { openRelay } from "./relay";
import { executeTool, type ToolCall } from "./tools";
import type { Transcript } from "./transcript";

type Frame = ToolCall | { kind: "text"; text: string } | { kind: "usage"; usage: Parameters<Transcript["usage"]>[0] }
  | { kind: "ready" } | { kind: "done" };

export async function runWorker(ctx: Parameters<typeof executeTool>[0] & {
  prompt: string; history: string; initialized: boolean; onReady: () => Promise<void>;
  instructions: string; steps: number; model: string;
}) {
  const { userId, workspaceId, sessionId, runId } = ctx.run;
  const scope = createHash("sha256").update(JSON.stringify([userId, workspaceId, sessionId])).digest("hex");
  const cwd = resolve(process.env.WORKOS_DSH_DATA_DIR || join(homedir(), ".zmzai", "workos-dsh"), scope);
  const dir = join(process.cwd(), "workers", "workos-dsh");
  const bundledNode = join(dir, "node");
  const execPath = process.env.WORKOS_DSH_NODE || (existsSync(bundledNode) ? bundledNode : process.execPath);
  const tools = ctx.tools.map(tool => ({
    name: tool.id, description: tool.description,
    parameters: z.toJSONSchema(tool.parameters, { io: "input", unrepresentable: "any" }),
  }));
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const relay = await openRelay({ ...ctx, userId, runId });
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, ctx.signal]);
  try {
    signal.throwIfAborted();
    const child = fork(join(dir, "worker.mjs"), [], {
      cwd, execPath, execArgv: [], env: { NODE_ENV: "production", RUN_KEY: relay.key, HOME: cwd },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const frames = on(child, "message", { signal, close: ["exit"] });
    child.once("exit", code => { if (code !== 0) stop.abort(); });
    const calls = new Set<string>();
    try {
      child.send({
        endpoint: relay.endpoint, sessionId: "ses_" + scope.slice(0, 24),
        prompt: ctx.prompt, model: ctx.model, tools, initialized: ctx.initialized, history: ctx.history,
      });
      // Consume sequentially. 'done' may arrive while Mongo is still writing
      // earlier deltas, and must never overtake them.
      for await (const [message] of frames) {
        signal.throwIfAborted();
        const frame = message as Frame;
        switch (frame.kind) {
          case "ready": await ctx.onReady(); break;
          case "text": await ctx.transcript.delta(frame.text); break;
          case "usage": ctx.transcript.usage(frame.usage); break;
          case "tool": {
            if (!frame.callId || calls.has(frame.callId)) throw new Error("DSH_INVALID_CALL");
            calls.add(frame.callId);
            const result = await executeTool({ ...ctx, signal }, frame);
            child.send({ kind: "result", callId: frame.callId, ...result });
            break;
          }
          case "done": return;
          default: throw new Error("DSH_UNKNOWN_FRAME");
        }
      }
      throw new Error("DSH_INTERRUPTED");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  } finally {
    relay.close();
  }
}
