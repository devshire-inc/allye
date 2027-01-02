import type { Resource } from './server.ts';
import { loadTeams } from './teams.ts';

export const RESOURCES: readonly Resource[] = [
  {
    uri: 'allye://my-teams',
    name: 'My Teams',
    mimeType: 'application/json',
    read: async (context) => JSON.stringify({ teams: await loadTeams(context) }, null, 2),
  },
];
