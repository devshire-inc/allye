export type TPat = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  /** True for a token with no recognized scope (full access until the sunset date). */
  legacy?: boolean;
  source: string;
  expires_at?: string;
  last_used_at?: string;
  created_at: string;
  isActive: boolean;
};

export type TCreatePatRequest = {
  name: string;
  scopes?: string[];
  expiresAt?: string;
  source?: string;
};

export type TCreatePatResponse = {
  token: string;
  pat: TPat;
};

export type TPatsListResponse = {
  data: TPat[];
  total?: number;
};

export type TPatScopeAction = 'read' | 'write';

export type TPatScope = {
  name: string;
  description: string;
  /** Resource group the picker shows the scope under (the part after the colon). */
  resource: string;
  action: TPatScopeAction;
};

export type TPatResource = {
  id: string;
  label: string;
  description: string;
  /** Resources with no write scope (Live agent runs) only list `read:`. */
  writable: boolean;
};

/** Canonical scope vocabulary (ALY-213 D-01). The single source of truth for the web app. */
export const PAT_RESOURCES: readonly TPatResource[] = [
  { id: 'memories', label: 'Memories', description: 'Memories and smart memory', writable: true },
  { id: 'projects', label: 'Projects', description: 'Projects, epics, specs, tasks, comments and project apps', writable: true },
  { id: 'kb', label: 'Knowledge base', description: 'Knowledge base spaces and pages', writable: true },
  { id: 'skills', label: 'Skills', description: 'Skills and skill files', writable: true },
  { id: 'todos', label: 'Todos', description: 'Personal and team todos', writable: true },
  { id: 'api-catalog', label: 'API catalog', description: 'API catalog entries', writable: true },
  { id: 'teams', label: 'Teams', description: 'Teams and team members', writable: true },
  { id: 'agent_runs', label: 'Live (agent runs)', description: 'Live agent runs and activity', writable: false },
];

const resourceScopes = (r: TPatResource): [string, TPatScope][] => {
  const entry = (action: TPatScopeAction): [string, TPatScope] => [
    `${action}:${r.id}`,
    {
      name: `${action === 'read' ? 'Read' : 'Write'} ${r.label}`,
      description: `${action === 'read' ? 'Read access to' : 'Create, update and delete'} ${r.description.charAt(0).toLowerCase()}${r.description.slice(1)}`,
      resource: r.id,
      action,
    },
  ];
  return r.writable ? [entry('read'), entry('write')] : [entry('read')];
};

export const PAT_SCOPES: Record<string, TPatScope> = Object.fromEntries(PAT_RESOURCES.flatMap(resourceScopes));

export const PAT_SCOPE_NAMES: readonly string[] = Object.keys(PAT_SCOPES);

/** Adds or removes a scope keeping `write:X` => `read:X`: selecting write adds read, unselecting read also drops write. */
export function togglePatScope(selected: readonly string[], scope: string, on: boolean): string[] {
  const next = new Set(selected);
  const [action, resource] = scope.split(':');
  if (on) {
    next.add(scope);
    if (action === 'write') next.add(`read:${resource}`);
  } else {
    next.delete(scope);
    if (action === 'read') next.delete(`write:${resource}`);
  }
  return PAT_SCOPE_NAMES.filter((name) => next.has(name));
}
