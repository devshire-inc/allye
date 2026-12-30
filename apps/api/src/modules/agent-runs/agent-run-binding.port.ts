/** Who is asking: every resolution is scoped to the credential's user and tenant (BR-02). */
export interface AgentRunBindingContext {
  tenantId: string;
  userId: string;
}

/** Spec and task keys reported by a bind event (e.g. ALY-7, ALY-7.3). */
export interface AgentRunBindingKeys {
  spec?: string;
  task?: string;
}

export interface AgentRunBindingResolution {
  specId?: string;
  taskId?: string;
  projectId?: string;
  teamId?: string;
  bound: boolean;
}

export interface AgentRunBindingPort {
  resolve(ctx: AgentRunBindingContext, keys: AgentRunBindingKeys): Promise<AgentRunBindingResolution>;
}

export const AGENT_RUN_BINDING = Symbol("AGENT_RUN_BINDING");

/** Default until the binding slice supplies the real resolver: nothing is ever bound. */
export class UnboundAgentRunBinding implements AgentRunBindingPort {
  async resolve(): Promise<AgentRunBindingResolution> {
    return { bound: false };
  }
}
