import { applyDecorators } from '@nestjs/common';
import { MinLength, ValidateBy } from 'class-validator';

export const PASSWORD_MIN_LENGTH = 8;
/** In UTF-8 bytes, not characters: the limit of the sign-in provider. */
export const PASSWORD_MAX_BYTES = 72;

/** A check with its own constraint name, so two failing checks never overwrite each other's message. */
function check(name: string, isValid: (value: string) => boolean, message: string): PropertyDecorator {
  return ValidateBy({ name, validator: { validate: (value) => typeof value === 'string' && isValid(value) } }, { message });
}

/**
 * The rule for every new password (ALY-333 BR-01, BR-02). Use it on each request field that sets or changes a
 * password, never on one that only proves an existing password (sign-in, current password).
 */
export function IsNewPassword(): PropertyDecorator {
  return applyDecorators(
    check(
      'passwordMaxBytes',
      (value) => Buffer.byteLength(value, 'utf8') <= PASSWORD_MAX_BYTES,
      'Password is too long: use at most 72 characters (accented letters and emojis count more)',
    ),
    check('passwordLetter', (value) => /[a-zA-Z]/.test(value), 'Password must contain at least one letter'),
    check('passwordNumber', (value) => /\d/.test(value), 'Password must contain at least one number'),
    MinLength(PASSWORD_MIN_LENGTH, { message: 'Password must be at least 8 characters long' }),
  );
}
