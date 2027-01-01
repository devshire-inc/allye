import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { formatApiDetail, formatApiItem, formatSearchResult } from '../format/api-catalog.ts';
import type { Tool } from '../server.ts';
import { defineTool, field, optional } from './action-tool.ts';

const records = (value: unknown): Json[] => {
  const list = isObject(value) ? value.data : value;
  return Array.isArray(list) ? list.filter(isObject) : [];
};

/** Some clients send the word for a value that they do not have. */
const word = (value: string | null): string | null => (value === 'null' || value === 'None' || value === '' ? null : value);

export const apiCatalog: Tool = defineTool({
  name: 'api_catalog',
  description: `Discover Allye API specifications and inspect endpoint-rich API details.

Available actions:
- \`api_catalog_search\`, \`api_catalog_list\`, \`api_catalog_get\`

Common example:
- Semantic API lookup by natural language:
  \`{"action":"api_catalog_search","query":"user authentication"}\`

Team scoping:
- Optional \`team_id\` can be sent in any request.
- If omitted, no team is sent and the API decides which teams are covered.
`,
  unknownFields: 'refuse',
  fields: {
    action: z.enum(['api_catalog_search', 'api_catalog_list', 'api_catalog_get']),
    team_id: optional(field.uuid()).describe('Associated team ID (UUID).'),
    id: optional(field.uuid()).describe('Primary resource ID (UUID).'),
    limit: z.int().min(1).max(100).default(20).describe('Result limit.'),
    offset: z.int().min(0).default(0).describe('Pagination offset (when supported).'),
    query: optional(z.string()).describe('Filter/search term.'),
    api_spec_id: optional(field.uuid()).describe("API specification ID (UUID). Can also use 'id' field instead."),
    return_content: optional(z.boolean()).describe('Return full content.'),
    return_description: optional(z.boolean()).describe('Return full description.'),
    return_metadata: optional(z.boolean()).describe('Return full metadata.'),
  },
  // Every action is a read: only a team that was given is sent.
  run: async (args, { api }) => {
    const { limit, offset } = args;
    const team = args.team_id ?? undefined;

    if (args.action === 'api_catalog_search') {
      const query = word(args.query);
      if (!query) return '❌ Provide query to search APIs.';
      const found = records(await api.call('GET /api/api-catalog/semantic/apis', { query: { q: query, limit, offset: 0 }, team }));
      if (found.length === 0) {
        return `🔍 No APIs found for: **${query}**\n\nTry a different search term or use \`api_catalog_list\` to see all APIs.`;
      }
      return `🔍 **APIs found for '${query}'** (${found.length} results)\n\n${found.map(formatSearchResult).join('\n\n')}`;
    }

    if (args.action === 'api_catalog_list') {
      const apis = records(await api.call('GET /api/api-catalog', { query: { limit, offset }, team }));
      if (apis.length === 0) return '📚 No APIs found in the catalog.';
      return `📚 **API Catalog (${apis.length} APIs)**\n\n${apis.map(formatApiItem).join('\n\n')}`;
    }

    const id = args.api_spec_id ?? args.id;
    if (!id) return '❌ Provide api_spec_id or id to get the API details.';
    const answer = await api.call('GET /api/api-catalog/:api', { path: { api: id }, team });
    const record = isObject(answer) ? (isObject(answer.data) ? answer.data : answer) : {};
    return formatApiDetail(record);
  },
});
