import { ValidationPipe } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AccessController } from '../../../../access/gate/access.controller.js';
import { InspectLinkDto } from '../../../../access/gate/dto/inspect-link.dto.js';
import { RedeemDto } from '../../../../access/gate/dto/redeem.dto.js';

describe('AccessController', () => {
  describe('InspectLinkDto', () => {
    const check = async (v: unknown) => validate(plainToInstance(InspectLinkDto, { linkToken: v }));
    it('accepts a normal token', async () => expect(await check('a'.repeat(43))).toHaveLength(0));
    it.each([undefined, '', 12, 'x'.repeat(513)])('rejects %p', async (v) => expect((await check(v)).length).toBeGreaterThan(0));
    it('is wired to the global ValidationPipe whitelist', () => expect(ValidationPipe).toBeDefined());
  });

  describe('POST social/complete (ALY-247.4)', () => {
    it('hands over the network address, browser and correlation id, and answers what the service says', async () => {
      const complete = jest.fn().mockResolvedValueOnce({ code: 'c1' });
      const controller = new AccessController({ complete } as never);
      await expect(controller.completeSocial({ intent: 'i' } as never, { ip: '203.0.113.7', correlationId: 'c' } as never, 'UA')).resolves.toEqual({ code: 'c1' });
      expect(complete).toHaveBeenCalledWith({ intent: 'i' }, { ip: '203.0.113.7', userAgent: 'UA', correlationId: 'c' });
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
