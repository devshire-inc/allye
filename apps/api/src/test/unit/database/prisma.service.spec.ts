import fs from 'node:fs';
import { PrismaService } from '../../../database/prisma.service.js';

describe('PrismaService lifecycle', () => {
  it('releases its connection pool when the Nest context closes', async () => {
    const service = new PrismaService();
    const disconnect = jest.spyOn(service, '$disconnect').mockResolvedValue();

    await service.onModuleDestroy();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('PrismaService without the certificate file (AC-09)', () => {
  const saved = process.env.DATABASE_URL;

  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it('does not start: the message names the file and holds no address', () => {
    process.env.DATABASE_URL = 'postgresql://reader:pw-canary@db.example.test:5432/app';
    const read = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file).endsWith('.cer')) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      return (read as (...args: unknown[]) => unknown)(file, ...rest);
    }) as never);

    let message = '';
    try {
      new PrismaService();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('certs/supabase-root-2021.cer');
    expect(message).not.toMatch(/canary|example\.test|postgresql:/);
  });

  it('does not start without DATABASE_URL: Prisma would look for an unchecked one in a .env file', () => {
    delete process.env.DATABASE_URL;
    expect(() => new PrismaService()).toThrow('DATABASE_URL is required');
  });
});
