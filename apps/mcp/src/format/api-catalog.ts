import { isObject, type Json } from '../api/client.ts';
import { firstCharacters, teamLine } from './text.ts';

const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const filled = (value: unknown): value is Json => isObject(value) && Object.keys(value).length > 0;

const titleOf = (api: Json): unknown => api.title ?? 'Untitled API';
const statusOf = (api: Json): string => `Status: ${api.lifecycle_status ?? 'unknown'}`;
const endpointName = ({ method, path }: Json): string => `**${String(method ?? '').toUpperCase()} ${path ?? ''}**`;

function addTeam(lines: string[], api: Json): void {
  const line = teamLine(isObject(api.team) ? api.team : undefined);
  if (line) lines.push(line);
}

function addTags(lines: string[], api: Json, ...before: string[]): void {
  if (Array.isArray(api.tags) && api.tags.length > 0) lines.push(...before, `Tags: ${api.tags.join(', ')}`);
}

export function formatSearchResult(api: Json): string {
  const { similarity, description, matchedEndpoint: matched, current_version: version } = api;
  const match = similarity === undefined || similarity === null ? '' : ` (${(Number(similarity) * 100).toFixed(0)}% match)`;
  const lines = [`🔗 **${titleOf(api)}**${match}`, `Slug: ${api.slug ?? ''}`, statusOf(api)];
  if (description) {
    const text = String(description);
    const start = firstCharacters(text, 150);
    lines.push(`Description: ${start === text ? text : `${start}...`}`);
  }
  addTeam(lines, api);
  if (filled(matched)) {
    const { method, path, summary } = matched;
    lines.push(`Best match: ${endpointName({ method, path })}`);
    if (summary) lines.push(`  └─ ${summary}`);
  }
  if (isObject(version)) lines.push(`Version: ${version.version ?? 'N/A'}`);
  return lines.join('\n');
}

export function formatApiItem(api: Json): string {
  const lines = [`📦 **${titleOf(api)}**`, `ID: ${api.id ?? 'N/A'}`, `Slug: ${api.slug ?? ''}`, statusOf(api)];
  addTags(lines, api);
  addTeam(lines, api);
  const version = api.current_version;
  if (isObject(version)) lines.push(`Version: ${version.version ?? 'N/A'}`);
  return lines.join('\n');
}

const PERMISSIONS = [
  ['canEdit', 'Edit'],
  ['canDelete', 'Delete'],
  ['canPublish', 'Publish'],
  ['canManageVersions', 'Manage Versions'],
] as const;

const MAX_ENDPOINTS = 10;

export function formatApiDetail(api: Json): string {
  const { description, current_version: version, permissions } = api;
  const lines = [`📚 **${titleOf(api)}**`, '', `ID: ${api.id ?? 'N/A'}`, `Slug: ${api.slug ?? ''}`, statusOf(api)];
  if (description) lines.push('', '**Description:**', String(description));
  addTags(lines, api, '');
  addTeam(lines, api);

  if (isObject(version)) {
    lines.push('', '**Current Version:**', `- Version: ${version.version ?? 'N/A'}`, `- OpenAPI: ${version.openapi_version ?? 'N/A'}`);
    const endpoints = records(version.endpoint_embeddings);
    if (endpoints.length > 0) {
      lines.push(`- Endpoints: ${endpoints.length}`, '', '**Endpoints:**');
      for (const endpoint of endpoints.slice(0, MAX_ENDPOINTS)) {
        const summary = endpoint.summary ? ` - ${endpoint.summary}` : '';
        lines.push(`- **${String(endpoint.method ?? '').toUpperCase()}** ${endpoint.path ?? ''}${summary}`);
      }
      const rest = endpoints.length - MAX_ENDPOINTS;
      if (rest > 0) lines.push(`  ... and ${rest} more endpoints`);
    }
  }

  const environments = records(api.environments);
  if (environments.length > 0) {
    lines.push('', '**Environments:**', ...environments.map((env) => `- ${env.name ?? 'Unnamed'}: ${env.base_url ?? ''}`));
  }

  if (filled(permissions)) {
    lines.push('', '**Your Permissions:**');
    for (const [key, label] of PERMISSIONS) if (permissions[key]) lines.push(`- ✅ ${label}`);
  }
  return lines.join('\n');
}
