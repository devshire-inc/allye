import 'reflect-metadata';
import { ArgumentMetadata } from '@nestjs/common';
import { UpdateUserSettingsDto } from '../../../../../modules/user-settings/dto/update-user-settings.dto.js';
import { createValidationPipe } from '../../../../../common/http/api-error.js';

describe('UpdateUserSettingsDto theme (ALY-89 D-01)', () => {
  const pipe = createValidationPipe();
  const meta: ArgumentMetadata = { type: 'body', metatype: UpdateUserSettingsDto, data: '' };
  const validate = (body: unknown) => pipe.transform(body, meta);

  it.each([
    ['v2 id catppuccinlatte', 'catppuccinlatte'],
    ['v2 id allyelight', 'allyelight'],
    ['legacy light', 'light'],
    ['legacy dark', 'dark'],
    ['legacy system', 'system'],
    ['32-char id', 'a'.repeat(32)],
  ])('accepts %s', async (_label, theme) => {
    await expect(validate({ theme })).resolves.toEqual({ theme });
  });

  it('accepts a body without theme', async () => {
    await expect(validate({})).resolves.toEqual({});
  });

  it.each([
    ['uppercase', 'Dark'],
    ['space', 'cat ppuccin'],
    ['too short', 'a'],
    ['33 chars', 'x'.repeat(33)],
    ['empty', ''],
    ['number', 123],
    ['markup', '<script>'],
  ])('rejects %s with VALIDATION_FAILED', async (_label, theme) => {
    const error: any = await validate({ theme }).catch((e: unknown) => e);
    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('UpdateUserSettingsDto detailedLive (ALY-257 AC-06, D-04)', () => {
  const pipe = createValidationPipe();
  const meta: ArgumentMetadata = { type: 'body', metatype: UpdateUserSettingsDto, data: '' };
  const validate = (body: unknown) => pipe.transform(body, meta);
  const fail = async (body: unknown): Promise<any> => validate(body).catch((e: unknown) => e);

  it.each([[true], [false]])('accepts detailedLive %s alone', async (detailedLive) => {
    await expect(validate({ detailedLive })).resolves.toEqual({ detailedLive });
  });

  it('accepts both keys together and a theme-only body from the old app', async () => {
    await expect(validate({ theme: 'dark', detailedLive: false })).resolves.toEqual({ theme: 'dark', detailedLive: false });
    await expect(validate({ theme: 'dark' })).resolves.toEqual({ theme: 'dark' });
  });

  it.each([['string true', 'true'], ['string false', 'false'], ['number 1', 1], ['number 0', 0], ['null', null], ['object', {}]])(
    'rejects non-boolean %s naming detailedLive',
    async (_label, detailedLive) => {
      const error = await fail({ detailedLive });
      expect(error.getStatus()).toBe(400);
      expect(JSON.stringify(error.getResponse())).toContain('detailedLive');
    },
  );

  it('rejects an unknown key naming it', async () => {
    const error = await fail({ detailedLive: true, detailed_live: false });
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('detailed_live');
  });
});
