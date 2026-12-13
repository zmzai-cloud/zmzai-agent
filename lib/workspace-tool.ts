import type { ToolDef, ToolContext } from "@zmzai/agent-framework";

// The host supplies identity only. Workspace tools cannot depend on a runtime's
// shell, filesystem, or model callbacks.
type WorkspaceToolContext = Pick<ToolContext, "sessionId" | "userId" | "workspaceId" | "toolCallId"> & { workosRunId?: string };
export type WorkspaceTool = Omit<ToolDef, "execute"> & {
  execute(args: Parameters<ToolDef["execute"]>[0], ctx: WorkspaceToolContext): ReturnType<ToolDef["execute"]>;
};
export type { WorkspaceToolContext };
