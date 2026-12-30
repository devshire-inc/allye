import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { isMcpDelegationRouteAllowed } from '../../../access/permissions/mcp-delegation-routes.js';
import { CreateAttachmentDto } from '../../../modules/storage/dto/create-attachment.dto.js';
import { CreateSignedUrlDto } from '../../../modules/storage/dto/create-signed-url.dto.js';
import { CreateCommentDto } from '../../../modules/comments/dto/create-comment.dto.js';
import { CommentFilterDto } from '../../../modules/comments/dto/comment-filter.dto.js';
import { ActivityEventFilterDto } from '../../../modules/activity-events/dto/activity-event-filter.dto.js';
import {
  COMMENTABLE_ENTITY_TYPES,
  READABLE_ACTIVITY_ENTITY_TYPES,
} from '../../../modules/activity-events/domain/activity-entity-types.js';

/**
 * ALY-62.3 / AC-06, AC-12, BR-06, BR-07, D-10, D-14, D-19, D-22: the legacy
 * documentation module, its routes, i18n block, Swagger tag, the `doc`
 * attachment type and the `document` comment/activity type are gone for new
 * requests. Existing rows are not touched (no migration in this slice).
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const ID = '11111111-1111-4111-8111-111111111111';

describe('legacy documentation module removal (ALY-62 AC-06)', () => {
  it('the documentation-items module directory is gone', () => {
    expect(existsSync(join(ROOT, 'src/modules/documentation-items'))).toBe(false);
  });

  it('AppModule neither imports nor registers DocumentationItemsModule', () => {
    const src = read('src/app.module.ts');
    expect(src).not.toMatch(/DocumentationItemsModule/);
    expect(src).not.toMatch(/documentation-items/);
  });

  it('Swagger has no documentation tag', () => {
    expect(read('src/main.ts')).not.toMatch(/addTag\(\s*["']documentation["']/);
  });

  it.each([
    ['GET', '/api/documentation'],
    ['GET', '/api/documentation/:id'],
    ['GET', '/api/documentation/:id/children'],
    ['GET', '/api/documentation/:id/tree'],
    ['GET', '/api/documentation/analytics'],
    ['GET', '/api/documentation/recent'],
    ['GET', '/api/documentation/roots'],
    ['GET', '/api/documentation/search'],
    ['GET', '/api/documentation/tree'],
    ['POST', '/api/documentation'],
    ['POST', '/api/documentation/:id/duplicate'],
    ['POST', '/api/documentation/:id/version'],
    ['PATCH', '/api/documentation/:id'],
    ['PATCH', '/api/documentation/:id/move'],
    ['PATCH', '/api/documentation/:id/publish'],
    ['DELETE', '/api/documentation/:id'],
  ])('the MCP delegation allowlist no longer lists %s %s', (method, route) => {
    expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
  });

  it('the delegation source has no /api/documentation entry', () => {
    expect(read('src/access/permissions/mcp-delegation-routes.ts')).not.toMatch(/\/api\/documentation/);
  });

  it.each(['en-US', 'es-ES', 'pt-BR'])('the %s locale has no documentation_items block', (locale) => {
    const json = JSON.parse(read(`src/i18n/locales/${locale}.json`)) as Record<string, unknown>;
    expect(Object.keys(json)).not.toContain('documentation_items');
  });
});

describe('storage entity type doc (ALY-62 AC-06, BR-06, D-14)', () => {
  const attachment = (entityType: string) =>
    plainToInstance(CreateAttachmentDto, {
      storagePath: 't/doc/x.png',
      entityType,
      entityId: 'e1',
      filename: 'x.png',
      mimeType: 'image/png',
      sizeBytes: 10,
    });
  const signedUrl = (entityType: string) =>
    plainToInstance(CreateSignedUrlDto, {
      entityType,
      entityId: 'e1',
      filename: 'x.png',
      mimeType: 'image/png',
      sizeBytes: 10,
    });

  it('a new attachment with entityType doc gets a validation error', async () => {
    const errors = await validate(attachment('doc'));
    expect(errors.filter((e) => e.property === 'entityType').map((e) => Object.keys(e.constraints ?? {}))).toEqual([
      ['isIn'],
    ]);
  });

  it('a signed upload URL with entityType doc gets a validation error', async () => {
    const errors = await validate(signedUrl('doc'));
    expect(errors.filter((e) => e.property === 'entityType').map((e) => Object.keys(e.constraints ?? {}))).toEqual([
      ['isIn'],
    ]);
  });
});

describe('entity type document (ALY-62 AC-12, BR-07, D-19)', () => {
  it('document is neither commentable nor a readable activity type; the others stay', () => {
    expect([...COMMENTABLE_ENTITY_TYPES]).toEqual(['epic', 'spec', 'task']);
    expect([...READABLE_ACTIVITY_ENTITY_TYPES]).toEqual(['epic', 'spec', 'task', 'project']);
  });

  it('comment create with entity_type document is a validation error', async () => {
    const dto = plainToInstance(CreateCommentDto, { entity_type: 'document', entity_id: ID, content: 'x' });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(['entity_type']);
  });

  it('comment list with entity_type document is a validation error', async () => {
    const dto = plainToInstance(CommentFilterDto, { entity_type: 'document', entity_id: ID });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(['entity_type']);
  });

  it('activity list with entity_type document is a validation error', async () => {
    const dto = plainToInstance(ActivityEventFilterDto, { entity_type: 'document', entity_id: ID });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(['entity_type']);
  });

  it.each(['epic', 'spec', 'task'])('comment create and list still accept %s', async (entity_type) => {
    expect(await validate(plainToInstance(CreateCommentDto, { entity_type, entity_id: ID, content: 'x' }))).toEqual([]);
    expect(await validate(plainToInstance(CommentFilterDto, { entity_type, entity_id: ID }))).toEqual([]);
  });

  it('the Prisma ActivityEntityType label document stays (existing rows untouched)', () => {
    expect(read('prisma/schema.prisma')).toMatch(/enum ActivityEntityType \{[^}]*\bdocument\b[^}]*\}/);
  });
});
