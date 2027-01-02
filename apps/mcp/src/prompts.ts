import type { Prompt } from './server.ts';

/** Texts that a client sends as the person. */
export const PROMPTS: readonly Prompt[] = [
  {
    name: 'api',
    description: 'Search the API catalog for endpoints and documentation',
    arguments: [{ name: 'query', description: 'What API or endpoint are you looking for?', required: false }],
    render: ({ query }) =>
      query
        ? {
            description: `Search API catalog for: ${query}`,
            text: `Search the API catalog for "${query}".

**Instructions:**
1. Use \`mcp__allye__api_catalog\` with \`action: api_catalog_search\` and \`query: "${query}"\`
2. Present the matching APIs with:
   - API name and description
   - Base URL
   - Available endpoints (if returned)
3. If there are multiple results, list them all
4. If I need more details about a specific API, use \`action: api_catalog_get\` with the ID`,
          }
        : {
            description: 'List all APIs in catalog',
            text: `List all available APIs in the catalog.

**Instructions:**
1. Use \`mcp__allye__api_catalog\` with \`action: api_catalog_list\`
2. Present all APIs in a clear format:
   - API name
   - Description
   - Number of endpoints (if available)
3. Group by category if applicable
4. Mention I can search for specific APIs with /allye:api "query"`,
          },
  },
  {
    name: 'mine',
    description: 'List my open tasks and the specs I own that are in review',
    render: () => ({
      description: 'List my open tasks and specs in review',
      text: `Show what is on my plate in Allye Projects.

**Instructions:**
1. Fetch my open tasks with the \`mcp__allye__tasks\` tool, \`action: task_mine\`, \`include_done: false\`.
2. Fetch the specs I own that are waiting for review: list projects with \`mcp__allye__projects\` (\`action: project_list\`), then for each project call \`mcp__allye__specs\` with \`action: spec_list\`, \`project: <KEY>\`, \`owner_id: "me"\`, \`status: "in_review"\`.
3. Present tasks grouped by status (in_progress, in_review, todo) with key, title and spec key; then list the in-review specs with key and title.
4. Highlight blocked tasks and suggest the next one to pick (\`task_next\`).`,
    }),
  },
  {
    name: 'memory',
    description: 'Save content to Allye semantic memory for future reference',
    arguments: [{ name: 'content', description: 'The content to save (optional - will summarize conversation if empty)', required: false }],
    render: ({ content }) =>
      content
        ? {
            description: 'Save content to Allye semantic memory',
            text: `Save the following content to Allye semantic memory using the \`mcp__allye__intelligence\` tool with \`action: memory_save\`.

**Content to save:**
${content}

**Instructions:**
1. Create an appropriate title that summarizes the content
2. Generate relevant tags (at least 2-3 tags)
3. Choose the \`sector\` among: decisions, sessions, patterns, incidents, plans, knowledge, preferences. Examples: technical decision -> decisions; session state/next steps -> sessions; user preference -> preferences. The scope is derived automatically from the sector (sessions/preferences = personal; others = team)
4. Use the content as provided for the memory content field
5. Confirm once saved successfully`,
          }
        : {
            description: 'Summarize and save conversation to Allye memory',
            text: `Summarize and save our conversation to Allye semantic memory using the \`mcp__allye__intelligence\` tool with \`action: memory_save\`.

**Instructions:**
1. Analyze the conversation above and identify the key decisions, learnings, or outcomes
2. Create a concise but comprehensive summary of what was discussed and decided
3. Create an appropriate title that captures the main topic
4. Generate relevant tags (at least 2-3 tags) based on the topics covered
5. Choose the \`sector\` among: decisions, sessions, patterns, incidents, plans, knowledge, preferences. Examples: technical decision -> decisions; session state/next steps -> sessions; user preference -> preferences. The scope is derived automatically from the sector (sessions/preferences = personal; others = team)
6. Save using memory_save action
7. Confirm once saved successfully

Focus on capturing information that would be useful to recall in future conversations.`,
          },
  },
  {
    name: 'todo',
    description: 'List my pending TODOs',
    render: () => ({
      description: 'List pending TODOs',
      text: `List my pending TODOs.

**Instructions:**
1. Use \`mcp__allye__productivity\` with \`action: todo_list\`
2. Present TODOs in a clear format:
   - Title
   - Priority (highlight urgent/high)
   - Status
   - Planned day (\`scheduled_for\`) and linked spec (if set)
3. Group by priority or status if there are many
4. Show a count of total pending items
5. Mention any overdue items
6. For a planning view use \`bucket\` (today, upcoming, someday, logbook) with
   \`timezone\`, or \`action: todo_buckets\` for the counts; use \`spec_key\` to list
   the TODOs of a spec

TODOs are personal, never shared: do not pass \`team_id\`.

Tip: Use /allye:todo-add to create a new TODO.`,
    }),
  },
  {
    name: 'todo-add',
    description: 'Create a TODO from conversation context',
    render: () => ({
      description: 'Create TODO from conversation',
      text: `Create a TODO based on our conversation.

**Instructions:**
1. Analyze the conversation to identify action items or things to remember
2. Use \`mcp__allye__productivity\` with \`action: todo_create\` and:
   - title: A clear, actionable title
   - content: Details and context from our conversation
   - priority: Set appropriately (low, medium, high, urgent)
   - tags: Add relevant tags
   - scheduled_for: Planned day (YYYY-MM-DD), only if the user gave one
   - spec_key: Spec key (e.g. ALY-146) when the TODO belongs to a spec
   - checklist: Short step texts, when the work has clear steps
3. Confirm the TODO was created

TODOs are personal, never shared: do not pass \`team_id\`.`,
    }),
  },
];
