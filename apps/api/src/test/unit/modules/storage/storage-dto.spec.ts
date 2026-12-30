import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateAttachmentDto } from '../../../../modules/storage/dto/create-attachment.dto.js';
import { CreateSignedUrlDto } from '../../../../modules/storage/dto/create-signed-url.dto.js';

describe('storage DTO entity types', () => {
  const attachment = (entityType: string) =>
    plainToInstance(CreateAttachmentDto, {
      storagePath: 't/spec/x.png',
      entityType,
      entityId: 'e1',
      filename: 'x.png',
      mimeType: 'image/png',
      sizeBytes: 10,
    });

  it.each(['comment', 'epic', 'spec', 'task'])('attachment accepts %s', async (entityType) => {
    const errors = await validate(attachment(entityType));
    expect(errors.filter((e) => e.property === 'entityType')).toHaveLength(0);
  });

  it.each(['project_secret', 'work_item', 'doc'])('attachment rejects entity type %s', async (entityType) => {
    const errors = await validate(attachment(entityType));
    expect(errors.some((e) => e.property === 'entityType')).toBe(true);
  });

  it.each(['epic', 'spec', 'task'])('signed upload URL accepts %s', async (entityType) => {
    const dto = plainToInstance(CreateSignedUrlDto, { entityType, entityId: 'e1', filename: 'x.png', mimeType: 'image/png', sizeBytes: 10 });
    const errors = await validate(dto);
    expect(errors.filter((e) => e.property === 'entityType')).toHaveLength(0);
  });
});

// ALY-54 AC-13, BR-06, D-06 (amended): bounded storagePath and a UUID entityId for signed uploads.
describe('storage DTO path inputs', () => {
  const attachmentWithPath = (storagePath: string) =>
    plainToInstance(CreateAttachmentDto, {
      storagePath,
      entityType: 'task',
      entityId: 'e1',
      filename: 'x.png',
      mimeType: 'image/png',
      sizeBytes: 10,
    });
  const signedUrlFor = (entityId: string) =>
    plainToInstance(CreateSignedUrlDto, { entityType: 'task', entityId, filename: 'x.png', mimeType: 'image/png', sizeBytes: 10 });
  const constraintsOf = (errors: Awaited<ReturnType<typeof validate>>, property: string) =>
    errors.filter((e) => e.property === property).flatMap((e) => Object.keys(e.constraints ?? {}));

  it('attachment accepts a storagePath of 1024 characters', async () => {
    const storagePath = `t/${'a'.repeat(1022)}`;
    expect(storagePath).toHaveLength(1024);
    expect(constraintsOf(await validate(attachmentWithPath(storagePath)), 'storagePath')).toEqual([]);
  });

  it('attachment rejects a storagePath longer than 1024 characters', async () => {
    const storagePath = `t/${'a'.repeat(1023)}`;
    expect(constraintsOf(await validate(attachmentWithPath(storagePath)), 'storagePath')).toEqual(['maxLength']);
  });

  it('signed upload URL accepts a UUID entityId', async () => {
    const errors = await validate(signedUrlFor('3f2b8c1e-7d4a-4b6e-9c2f-1a2b3c4d5e6f'));
    expect(constraintsOf(errors, 'entityId')).toEqual([]);
  });

  it.each(['../../tenant-2', 'a/../b', 'e1', '', '3f2b8c1e-7d4a-4b6e-9c2f-1a2b3c4d5e6f/..'])(
    'signed upload URL rejects a non-UUID entityId %j',
    async (entityId) => {
      expect(constraintsOf(await validate(signedUrlFor(entityId)), 'entityId')).toContain('isUuid');
    },
  );
});

// ALY-238.5 a non-positive declared size must not reach the storage limit check.
describe('storage DTO declared size', () => {
  const withSize = (sizeBytes: number) =>
    plainToInstance(CreateSignedUrlDto, {
      entityType: 'task',
      entityId: '8f9c1a52-6f0e-4b53-9d0b-6a6d9a1e2c11',
      filename: 'x.png',
      mimeType: 'image/png',
      sizeBytes,
    });

  it.each([0, -1, -10485760])('signed upload URL rejects sizeBytes %s', async (sizeBytes) => {
    const errors = await validate(withSize(sizeBytes));
    expect(errors.some((e) => e.property === 'sizeBytes')).toBe(true);
  });

  it('signed upload URL accepts a positive sizeBytes', async () => {
    const errors = await validate(withSize(1));
    expect(errors.some((e) => e.property === 'sizeBytes')).toBe(false);
  });
});
