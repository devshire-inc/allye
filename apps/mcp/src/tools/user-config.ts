import { z } from 'zod';
import { defineTool, field, optional } from './action-tool.ts';

/** For old clients: the documents are gone, and so are the calls to the API. */
export const USER_CONFIG_DEPRECATED =
  'user_config and include_user_docs are deprecated and return no data; update the Allye plugin; use memory_preferences ' +
  'for preferences.';

export const userConfig = defineTool({
  name: 'user_config',
  description: 'Deprecated: returns no data. Use `memory_preferences` for preferences.',
  unknownFields: 'explain',
  fields: {
    action: z
      .enum(['create', 'list', 'get', 'update', 'delete', 'help'])
      .describe('Deprecated and ignored: every action returns no data. Use `memory_preferences` for preferences.'),
    id: optional(field.uuid()).describe('Document ID (UUID).'),
    name: optional(field.title()).describe('Document name.'),
    content: optional(field.markdown()).describe('Content in Markdown/JSON.'),
    mode_id: optional(field.uuid()).describe('Associated mode ID (UUID).'),
    is_default: optional(z.boolean()).describe('Marks the document as default.'),
    metadata: optional(field.markdown()).describe('Structured document metadata (Markdown).'),
    limit: z.int().min(1).max(100).default(20).describe('Listing limit.'),
    offset: z.int().min(0).default(0).describe('Listing offset.'),
    return_content: optional(z.boolean()).describe('Return full content.'),
    team_id: optional(field.uuid()).describe('Associated team ID (UUID).'),
  },
  run: async () => `⚠️ ${USER_CONFIG_DEPRECATED}\n\n\`\`\`json\n{"data": []}\n\`\`\``,
});
