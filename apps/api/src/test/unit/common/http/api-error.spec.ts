import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { IsInt, IsString, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { apiError, createValidationPipe, flattenValidationErrors, parseIntParam } from '../../../../common/http/api-error.js';

class Child {
  @IsString() title!: string;
}
class Payload {
  @IsInt() @Min(1) limit!: number;
  @ValidateNested({ each: true }) @Type(() => Child) tasks!: Child[];
}

describe('api-error', () => {
  it('apiError keeps Nest classes and the { code, message, details } body', () => {
    const forbidden = apiError('MISSING_PERMISSION', 'Insufficient permissions: requires projects:update', { required: ['projects:update'] });
    expect(forbidden).toBeInstanceOf(ForbiddenException);
    expect(forbidden.getResponse()).toEqual({ code: 'MISSING_PERMISSION', message: 'Insufficient permissions: requires projects:update', details: { required: ['projects:update'] } });
    expect(apiError('VALIDATION_FAILED', 'x')).toBeInstanceOf(BadRequestException);
  });

  it('PLAN_LIMIT_REACHED yields a 403 ForbiddenException with the standard body', () => {
    const details = { feature: 'max_teams', limit: 1, current: 1 };
    const error = apiError('PLAN_LIMIT_REACHED', 'Your plan allows at most 1 team. You already have 1.', details);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual({ code: 'PLAN_LIMIT_REACHED', message: 'Your plan allows at most 1 team. You already have 1.', details });
  });

  it('the global ValidationPipe maps class-validator errors to VALIDATION_FAILED with dotted field paths', async () => {
    const pipe = createValidationPipe();
    const error = await pipe
      .transform({ limit: 0, tasks: [{ title: 3 }], extra: true }, { type: 'body', metatype: Payload })
      .catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    const body = error.getResponse();
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.message).toMatch(/^Validation failed: /);
    expect(body.details.fields).toEqual(
      expect.arrayContaining([
        { field: 'limit', constraints: ['min'], messages: ['limit must not be less than 1'] },
        { field: 'tasks.0.title', constraints: ['isString'], messages: ['title must be a string'] },
        { field: 'extra', constraints: ['whitelistValidation'], messages: ['property extra should not exist'] },
      ]),
    );
  });

  it('flattenValidationErrors skips nodes without constraints', () => {
    expect(flattenValidationErrors([{ property: 'a', children: [], constraints: undefined } as any])).toEqual([]);
  });

  it('parseIntParam answers VALIDATION_FAILED with the param name', async () => {
    const error = await parseIntParam('version').transform('abc', { type: 'param', data: 'version' }).catch((e) => e);
    expect(error.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [{ field: 'version' }] } });
  });
});
