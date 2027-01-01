import { isObject } from '../api/client.ts';
import { defineTool } from './action-tool.ts';

export const health = defineTool({
  name: 'allye_health_check',
  description: 'Check if Allye API is healthy and accessible.',
  unknownFields: 'ignore',
  fields: {},
  run: async (_args, { api }) => {
    const answer = await api.call('GET /health');
    const status = isObject(answer) ? answer.status : undefined;
    return `Allye API Health\n\nstatus: ${status ?? 'unknown'}`;
  },
});
