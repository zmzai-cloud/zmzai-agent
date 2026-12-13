import type { SessionInfo } from "@zmzai/agent-framework";
import type { WorkspaceSummary } from "@/lib/workspaces";
import { combineAgentInstructions } from "@/lib/project-agent-context";
import { getWorkspaceSkillsByIds } from "@/lib/workspace-skills";
import { getWorkspacePluginSkillsByIds } from "@/lib/workspace-plugins";
import { ProjectModel } from "@/models/project";
import { ProjectContextItemModel } from "@/models/project-context-item";
import { taskForSession } from "@/lib/task-run-control";

export async function workspaceInstructions(session: SessionInfo, ws: WorkspaceSummary) {
  const task = await taskForSession(session.id);
  const project = task?.projectId ? await ProjectModel.findOne({ projectId: task.projectId, userId: session.userId, workspaceId: session.workspaceId }).select({ projectId: 1, instructions: 1 }).lean() : null;
  const projectContext = project ? await ProjectContextItemModel.find({ projectId: project.projectId, userId: session.userId, workspaceId: session.workspaceId, enabled: true }).select({ type: 1, title: 1, content: 1, url: 1 }).sort({ createdAt: 1 }).lean() : [];
  const [skills, pluginSkills] = await Promise.all([
    getWorkspaceSkillsByIds({ userId: session.userId, workspaceId: session.workspaceId, skillIds: ws.skillIds }),
    getWorkspacePluginSkillsByIds({ userId: session.userId, workspaceId: session.workspaceId, pluginIds: ws.pluginIds }),
  ]);
  const knowledgeBase = (ws.knowledgeBase ?? []) as Array<{ entryId: string; title: string; content: string }>;
  return combineAgentInstructions(ws.prompt, project?.instructions, projectContext, knowledgeBase, [...skills, ...pluginSkills]);
}
