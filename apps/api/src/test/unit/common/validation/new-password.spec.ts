import { Type } from '@nestjs/common';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { AcceptInviteDto } from '../../../../access/auth/dto/accept-invite.dto.js';
import { ChangePasswordDto } from '../../../../access/auth/dto/change-password.dto.js';
import { LoginDto } from '../../../../access/auth/dto/login.dto.js';
import { ResetPasswordDto } from '../../../../access/auth/dto/reset-password.dto.js';
import { SignupDto } from '../../../../access/auth/dto/signup.dto.js';
import { RedeemDto } from '../../../../access/gate/dto/redeem.dto.js';
import { UsersController } from '../../../../modules/users/users.controller.js';

const validate = (metatype: Type, body: object) => createValidationPipe().transform(body, { type: 'body', metatype });

// The DTO the route really binds, so this fails if POST /api/users stops validating with it.
const [createUserBody] = Reflect.getMetadata('design:paramtypes', UsersController.prototype, 'create') as Type[];

const person = { name: 'Jane Doe', email: 'jane@example.com' };
const newUser = { ...person, teamId: 'c2d3e4f5-a6b7-4901-8ccc-ddddeeeeffff' };

/** Every request that sets a password: its DTO, the password field and the rest of a valid body. */
const requests: [string, Type, string, object][] = [
  ['accept invite', AcceptInviteDto, 'password', { linkToken: 'link' }],
  ['redeem', RedeemDto, 'password', { linkToken: 'link', name: 'Jane Doe' }],
  ['reset password', ResetPasswordDto, 'newPassword', { linkToken: 'link' }],
  ['change password', ChangePasswordDto, 'newPassword', { currentPassword: 'old' }],
  ['signup', SignupDto, 'password', { ...person, tenantName: 'Acme', teamName: 'Dev' }],
];

const noLetter = 'Password must contain at least one letter';
const noNumber = 'Password must contain at least one number';
const tooLong = 'Password is too long: use at most 72 characters (accented letters and emojis count more)';

describe.each(requests)('new password rule: %s', (_name, dto, field, rest) => {
  it.each([
    ['8 characters', 'abcdefg1'],
    ['72 bytes', `${'a'.repeat(71)}1`],
    ['72 bytes with accented letters', `a1${'é'.repeat(35)}`],
  ])('accepts %s', async (_case, password) => {
    await expect(validate(dto, { ...rest, [field]: password })).resolves.toMatchObject({ [field]: password });
  });

  it.each([
    ['7 characters', 'abcdef1', 'Password must be at least 8 characters long'],
    ['no letter', '12345678', noLetter],
    ['no number', 'abcdefgh', noNumber],
    ['73 bytes', `${'a'.repeat(72)}1`, tooLong],
    ['38 characters that are 74 bytes', `a1${'é'.repeat(36)}`, tooLong],
    ['neither letter nor number', '!!!!!!!!', noLetter, noNumber],
  ])('refuses %s', async (_case, password, ...messages) => {
    await expect(validate(dto, { ...rest, [field]: password })).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDATION_FAILED', details: { fields: [{ field, messages }] } },
    });
  });
});

describe('outside the rule', () => {
  it('creates a user without a password (invite)', async () => {
    await expect(validate(createUserBody, newUser)).resolves.toMatchObject(newUser);
  });

  // ALY-332 AC-11, D-07: nobody is created directly any more, not even with a valid password
  it.each([['password', 'abcdefg1'], ['id', 'c2d3e4f5-a6b7-4901-8ccc-ddddeeeeffff'], ['status', 'active']])('refuses %s in the create-user body', async (field, value) => {
    await expect(validate(createUserBody, { ...newUser, [field]: value })).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDATION_FAILED', details: { fields: [{ field }] } },
    });
  });

  it('does not apply the rule to an existing password at sign-in or as the current password', async () => {
    await expect(validate(LoginDto, { email: person.email, password: 'abcdefgh' })).resolves.toBeDefined();
    await expect(
      validate(ChangePasswordDto, { currentPassword: 'abc', newPassword: 'abcdefg1' }),
    ).resolves.toBeDefined();
  });
});
