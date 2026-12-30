import { applyDecorators } from '@nestjs/common';
import { Matches, ValidationOptions } from 'class-validator';

/** PostgreSQL text cannot hold U+0000: it would surface as a 500 at the database, so it is a 400 at the door. */
const NO_NUL = /^[^\u0000]*$/;

export function NoNul(options: ValidationOptions = {}) {
  return applyDecorators(Matches(NO_NUL, { message: '$property must not contain NUL characters', ...options }));
}
