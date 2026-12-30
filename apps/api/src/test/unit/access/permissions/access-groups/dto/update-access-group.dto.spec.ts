import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { createValidationPipe } from '../../../../../../common/http/api-error.js';
import { UpdateAccessGroupDto } from '../../../../../../access/permissions/access-groups/dto/update-access-group.dto.js';
import { ClientModule, ModuleAction } from '../../../../../../access/permissions/access-groups/dto/create-access-group-permission.dto.js';

/** ALY-300 only known "module:action" pairs get past the app's validation pipe. */
describe('UpdateAccessGroupDto.permissions', () => {
  const known = Object.values(ClientModule).flatMap((module) =>
    Object.values(ModuleAction).map((action) => `${module}:${action}`),
  );
  const metadata: ArgumentMetadata = { type: 'body', metatype: UpdateAccessGroupDto };
  const validate = (body: object) => createValidationPipe().transform(body, metadata);

  const refusal = async (body: object) => {
    const error = await validate(body).then(
      () => undefined,
      (e: unknown) => e as BadRequestException,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    const response = (error as BadRequestException).getResponse() as any;
    expect(response.code).toBe('VALIDATION_FAILED');
    return {
      text: JSON.stringify(response),
      constraints: response.details.fields.flatMap((f: { constraints: string[] }) => f.constraints),
    };
  };

  it.each([
    ['translator syntax', '$t(,'.repeat(5)],
    ['translator syntax behind a known pair', 'audit:select$t(access_groups.created)'],
    ['an unknown module', 'billing:select'],
    ['an unknown action', 'audit:approve'],
    ['an extra segment', 'audit:select:extra'],
    ['no action', 'audit'],
  ])('refuses %s without echoing it', async (_name, entry) => {
    const { text, constraints } = await refusal({ permissions: [entry] });

    expect(constraints).toContain('isIn');
    expect(text).not.toContain(JSON.stringify(entry).slice(1, -1));
  });

  it('refuses a duplicate', async () => {
    const { constraints } = await refusal({ permissions: ['audit:select', 'audit:select'] });

    expect(constraints).toEqual(['arrayUnique']);
  });

  it('refuses a list longer than the number of known pairs', async () => {
    const { constraints } = await refusal({ permissions: [...known, known[0]] });

    expect(constraints).toContain('arrayMaxSize');
  });

  it('refuses null instead of reading it as not sent', async () => {
    const { constraints } = await refusal({ permissions: null });

    expect(constraints).toContain('isArray');
  });

  it.each([
    ['every known pair', known],
    ['an empty list', []],
  ])('accepts %s', async (_name, permissions) => {
    await expect(validate({ permissions })).resolves.toEqual(expect.objectContaining({ permissions }));
  });

  it('keeps the list optional', async () => {
    await expect(validate({ name: 'Editors' })).resolves.toEqual(expect.objectContaining({ name: 'Editors' }));
  });
});
