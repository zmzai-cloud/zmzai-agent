import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { Writable } from "node:stream";
import { z } from "zod";

import { getServerEnvironment } from "@/config/env";
import { relayAgentContractVersion } from "@/lib/internal-contracts";

const completion = z.object({
  messages: z.array(z.object({
    role: z.string(),
    content: z.union([z.string(), z.null(), z.array(z.object({ type: z.literal("text"), text: z.string() }))]).nullish(),
  }).passthrough()).min(1),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.unknown().optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  reasoning_effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
});

async function readCompletion(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error("DSH_INPUT_TOO_LARGE");
    chunks.push(chunk);
  }
  return completion.parse(JSON.parse(Buffer.concat(chunks).toString()));
}

// DSH speaks OpenAI SSE. Only this per-run, loopback-only adapter knows the
// Relay credential. Never trust the worker to supply billing identity or model.
export async function openRelay(input: {
  userId: string; runId: string; model: string; instructions: string;
  steps: number; signal: AbortSignal; assertActive: () => Promise<void>;
}) {
  const env = getServerEnvironment();
  const secret = env.RELAY_AGENT_SERVICE_SECRET_CURRENT;
  if (!secret) throw new Error("DSH_RELAY_UNCONFIGURED");
  const key = randomBytes(32).toString("hex");
  let remaining = input.steps;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/chat/completions" || req.headers.authorization !== "Bearer " + key) {
      res.writeHead(403).end();
      return;
    }
    if (--remaining < 0) {
      res.writeHead(400).end();
      return;
    }
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const body = await readCompletion(req);
      await input.assertActive();
      const messages = body.messages.map(({ content, ...rest }) => ({
        ...rest, content: Array.isArray(content) ? content.map(block => block.text).join("\n") : content ?? null,
      }));
      // Refresh workspace instructions and recalled memory on every run, even
      // when the native session was checkpointed before the workspace changed.
      if (input.instructions) {
        if (messages[0]?.role === "system") messages[0].content = input.instructions + "\n\n" + (messages[0].content ?? "");
        else messages.unshift({ role: "system", content: input.instructions });
      }
      const response = await fetch(new URL("/api/internal/agent/chat", env.RELAY_AGENT_URL), {
        method: "POST", cache: "no-store", redirect: "error",
        headers: { authorization: "Bearer " + secret, "content-type": "application/json", "x-zmzai-contract-version": relayAgentContractVersion },
        signal: AbortSignal.any([controller.signal, input.signal]),
        body: JSON.stringify({
          userId: input.userId, taskRunId: input.runId, requestId: randomUUID(),
          model: input.model, messages, stream: true,
          tools: body.tools, tool_choice: body.tool_choice,
          max_tokens: body.max_tokens ?? body.max_completion_tokens, reasoning_effort: body.reasoning_effort,
        }),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      await response.body.pipeTo(Writable.toWeb(res));
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("DSH_LISTEN_FAILED");
  return {
    key, endpoint: "http://127.0.0.1:" + address.port,
    close() { server.close(); server.closeAllConnections(); },
  };
}
