import { isObject, type Json } from '../api/client.ts';
import { CONTENT_MARKER } from './text.ts';

/** The first value that says something. */
const first = (...values: unknown[]): unknown => values.find(Boolean);

/** `label`, with the id behind it when that is something else. */
const withId = (label: unknown, id: unknown): string => (id && id !== label ? `${label} (${id})` : `${label}`);

/** The editable document, without anything about its releases. */
export function formatSkill(skill: Json, { header, content }: { header?: string; content?: boolean } = {}): string {
  const lines = header ? [header, ''] : [];
  lines.push(`**${skill.name || 'Untitled'}**`, `ID: ${skill.id || 'N/A'}`, `Scope: ${skill.scope || 'unknown'}`);
  if (skill.category) lines.push(`Category: ${skill.category}`);

  const revision = isObject(skill.revision) ? skill.revision : {};
  const revisionId = first(revision.id, revision.revision_id, revision.revisionId, skill.revision_id, skill.revisionId);
  const version = first(revision.version, skill.version);
  if (revisionId) lines.push(`Revision: ${revisionId}`);
  if (version) lines.push(`Version: ${version}`);

  const owner = first(skill.owner, skill.container, skill.author);
  if (isObject(owner)) lines.push(`Owner: ${withId(owner.name || owner.id || 'unknown', owner.id)}`);
  else if (typeof owner === 'string') lines.push(`Owner: ${owner}`);

  const updated = first(skill.updated_at, skill.updatedAt);
  if (updated) lines.push(`Updated: ${updated}`);
  if (skill.description) lines.push(`Description: ${skill.description}`);
  if (content) lines.push('', CONTENT_MARKER, String(skill.content || ''));
  return lines.join('\n');
}

/** Only what is needed to choose a revision to restore. */
export function formatRevision(revision: Json): string {
  const lines = [`Revision: ${first(revision.id, revision.revision_id, revision.revisionId) ?? 'N/A'}`];
  if (revision.version) lines.push(`Version: ${revision.version}`);

  const { author } = revision;
  if (isObject(author)) {
    const label = first(author.name, author.email, author.id);
    if (label) lines.push(`Author: ${withId(label, author.id)}`);
  } else {
    const label = first(revision.author_name, revision.author_id);
    if (label) lines.push(`Author: ${label}`);
  }

  const date = first(revision.created_at, revision.createdAt, revision.updated_at, revision.updatedAt);
  if (date) lines.push(`Date: ${date}`);
  return lines.join('\n');
}
