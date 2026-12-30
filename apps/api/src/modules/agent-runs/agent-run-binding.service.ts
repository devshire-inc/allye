import { Injectable } from "@nestjs/common";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import type {
  AgentRunBindingContext,
  AgentRunBindingKeys,
  AgentRunBindingPort,
  AgentRunBindingResolution,
} from "./agent-run-binding.port.js";
import {
  AgentRunBindingRepository,
  type BindingSpecRow,
  type BindingTaskRow,
} from "./infrastructure/agent-run-binding.repository.js";

/**
 * Resolves the spec / task keys of a bind or sub_start event inside the credential's tenant (ALY-201 BR-05, D-12).
 * Reads only. The work is constant: the membership read, one lookup per key given and the readability check always
 * run, so a found, a missing and an unreadable key take the same queries and answer the same `{ bound: false }`
 * shape. Only ids are returned; keys are derived by join at read time (AC-22).
 */
@Injectable()
export class AgentRunBindingService implements AgentRunBindingPort {
  constructor(
    private readonly repository: AgentRunBindingRepository,
    private readonly access: ProjectAccessService,
  ) {}

  async resolve(ctx: AgentRunBindingContext, keys: AgentRunBindingKeys): Promise<AgentRunBindingResolution> {
    const { tenantId, userId } = ctx;
    const teamIds = await this.repository.findTeamIds(tenantId, userId);
    const specRow = keys.spec ? await this.repository.findSpecByKey(tenantId, userId, keys.spec) : null;
    const taskRow = keys.task ? await this.repository.findTaskByKey(tenantId, userId, keys.task) : null;

    // AC-22: a task that is not in the spec that was given is ignored; a task alone fixes its spec.
    const task: BindingTaskRow | null = taskRow && (!keys.spec || (specRow && specRow.id === taskRow.spec_id)) ? taskRow : null;
    const spec: BindingSpecRow | null = keys.spec ? specRow : (task?.spec ?? null);

    // Always asked, even for no row: the permission query must not depend on what was found.
    const readable = await this.access.readableSpecIds({ tenantId, userId, teamIds }, spec ? [spec] : []);
    // like TodoSpecLinkResolver: no teams (or no tenant) means nothing is readable, whatever the grants
    const allowed = teamIds.length > 0 && tenantId !== "" && spec !== null && readable.has(spec.id);
    if (!allowed || !spec) return { bound: false };

    return {
      bound: true,
      specId: spec.id,
      ...(task && { taskId: task.id }),
      projectId: spec.project_id,
      teamId: spec.project.team_id,
    };
  }
}
