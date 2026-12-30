import { GUARDS_METADATA } from '@nestjs/common/constants';
import { InviteCodesController } from '../../../../access/gate/invite-codes.controller.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';

describe('InviteCodesController (ALY-247.6)', () => {
  it('GET invite-codes is behind AuthGuard and reads the session user', async () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, InviteCodesController.prototype.list);
    expect(guards).toContain(AuthGuard);
    const list = jest.fn(async () => ({ max: 3, codes: [] }));
    const controller = new InviteCodesController({ list } as never);
    expect(await controller.list({ user: { userId: 'u1' } })).toEqual({ max: 3, codes: [] });
    expect(list).toHaveBeenCalledWith('u1');
  });

  it('POST redeem is public (no guard), throttled, and answers 202 {message} directly', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, InviteCodesController.prototype.redeem)).toBeUndefined();
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', InviteCodesController.prototype.redeem)).toBe(10);
    const redeem = jest.fn(async () => ({ message: 'm' }));
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    await new InviteCodesController({ redeem } as never).redeem({ code: 'c', email: 'e@x.com' }, { status } as never);
    expect(status).toHaveBeenCalledWith(202);
    expect(json).toHaveBeenCalledWith({ message: 'm' });
  });
});
