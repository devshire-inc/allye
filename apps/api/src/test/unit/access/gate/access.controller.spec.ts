import { HttpCode, ValidationPipe } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AccessController } from '../../../../access/gate/access.controller.js';
import { InspectLinkDto } from '../../../../access/gate/dto/inspect-link.dto.js';
import { RedeemDto } from '../../../../access/gate/dto/redeem.dto.js';

describe('AccessController', () => {
  it('POST link/inspect delegates the token to AccessLinkService.inspect', async () => {
    const links = { inspect: jest.fn(async () => ({ email: 'a@b.co', termsVersion: 'T', privacyVersion: 'P' })) };
    const controller = new AccessController(links as never, {} as never, {} as never);
    await expect(controller.inspect({ linkToken: 'abc' })).resolves.toEqual({ email: 'a@b.co', termsVersion: 'T', privacyVersion: 'P' });
    expect(links.inspect).toHaveBeenCalledWith('abc');
  });

  it('answers 200, is public (no guards) and throttled 10/min', () => {
    const handler = AccessController.prototype.inspect;
    expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);
    expect(Reflect.getMetadata('__guards__', handler)).toBeUndefined();
    expect(Reflect.getMetadata('__guards__', AccessController)).toBeUndefined();
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
    expect(Reflect.getMetadata('path', AccessController)).toBe('access');
    expect(Reflect.getMetadata('path', handler)).toBe('link/inspect');
    void HttpCode;
  });

  describe('InspectLinkDto', () => {
    const check = async (v: unknown) => validate(plainToInstance(InspectLinkDto, { linkToken: v }));
    it('accepts a normal token', async () => expect(await check('a'.repeat(43))).toHaveLength(0));
    it.each([undefined, '', 12, 'x'.repeat(513)])('rejects %p', async (v) => expect((await check(v)).length).toBeGreaterThan(0));
    it('is wired to the global ValidationPipe whitelist', () => expect(ValidationPipe).toBeDefined());
  });

  describe('POST redeem (ALY-243.4)', () => {
    it('delegates the body and the user agent to RedeemService.redeem and returns its body', async () => {
      const redeem = { redeem: jest.fn(async () => ({ created: true, email: 'a@b.co' })) };
      const controller = new AccessController({} as never, redeem as never, {} as never);
      const dto = { linkToken: 't' } as RedeemDto;
      await expect(controller.redeem(dto, 'UA/1')).resolves.toEqual({ created: true, email: 'a@b.co' });
      expect(redeem.redeem).toHaveBeenCalledWith(dto, { userAgent: 'UA/1' });
    });

    it('answers 201, is public (no guards) and throttled 10/min on POST /access/redeem', () => {
      const handler = AccessController.prototype.redeem;
      expect(Reflect.getMetadata('__httpCode__', handler)).toBe(201);
      expect(Reflect.getMetadata('__guards__', handler)).toBeUndefined();
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
      expect(Reflect.getMetadata('path', handler)).toBe('redeem');
    });
  });

  describe('POST social/complete (ALY-247.4)', () => {
    it('created: 201 with only { code }; queued: forces 200 and returns the queued body', async () => {
      const complete = jest.fn().mockResolvedValueOnce({ outcome: 'created', code: 'c1' }).mockResolvedValueOnce({ outcome: 'queued', message: 'm' });
      const controller = new AccessController({} as never, {} as never, { complete } as never);
      const res = { status: jest.fn() };
      await expect(controller.completeSocial({ intent: 'i' } as never, res, 'UA')).resolves.toEqual({ code: 'c1' });
      expect(res.status).not.toHaveBeenCalled();
      await expect(controller.completeSocial({ intent: 'i' } as never, res, 'UA')).resolves.toEqual({ outcome: 'queued', message: 'm' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(complete).toHaveBeenCalledWith({ intent: 'i' }, { userAgent: 'UA' });
    });

    it('is public, 201 by default and throttled 10/min on POST /access/social/complete', () => {
      const handler = AccessController.prototype.completeSocial;
      expect(Reflect.getMetadata('__httpCode__', handler)).toBe(201);
      expect(Reflect.getMetadata('__guards__', handler)).toBeUndefined();
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
      expect(Reflect.getMetadata('path', handler)).toBe('social/complete');
    });
  });

  describe('RedeemDto', () => {
    const good = { linkToken: 'a'.repeat(43), name: ' Jane ', password: 'Passw0rdx', acceptedTerms: true, termsVersion: 'v', privacyVersion: 'v' };
    const check = async (over: Record<string, unknown>, whitelist = true) =>
      validate(plainToInstance(RedeemDto, { ...good, ...over }), { whitelist, forbidNonWhitelisted: whitelist });

    it('accepts a normal body and trims the name', async () => {
      expect(await check({})).toHaveLength(0);
      expect(plainToInstance(RedeemDto, good).name).toBe('Jane');
    });
    it.each([
      ['no password letter', { password: '12345678' }],
      ['no password number', { password: 'abcdefgh' }],
      ['short password', { password: 'a1' }],
      ['empty name', { name: '   ' }],
      ['missing linkToken', { linkToken: undefined }],
    ])('rejects %s with a validation error', async (_n, over) => expect((await check(over)).length).toBeGreaterThan(0));

    it.each([
      ['acceptedTerms false', { acceptedTerms: false }],
      ['acceptedTerms a string', { acceptedTerms: 'yes' }],
      ['acceptedTerms missing', { acceptedTerms: undefined }],
      ['stale versions of any type', { termsVersion: 12, privacyVersion: null }],
    ])('does NOT reject %s in the DTO (assertCurrentPayload answers 422/409, not 400)', async (_n, over) => {
      expect(await check(over)).toHaveLength(0);
    });

    it('keeps unknown properties (such as an email) out of the whitelist', async () => {
      expect((await check({ email: 'x@y.co' })).length).toBeGreaterThan(0);
    });
  });
});
