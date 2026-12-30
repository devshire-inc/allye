import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ApplyRelocationsDto } from '../../../../../modules/memories/dto/relocation.dto.js';
import { RELOCATION_MAX_ITEMS } from '../../../../../modules/memories/domain/limits.js';

const UUID = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

async function validateBody(relocations: unknown[]) {
  const instance = plainToInstance(ApplyRelocationsDto, { relocations });
  return validate(instance, { whitelist: true, forbidNonWhitelisted: true });
}

const items = (n: number) =>
  Array.from({ length: n }, () => ({ memoryId: UUID, sector: 'decisions' }));

describe('ApplyRelocationsDto (ALY-36.21, AC-29)', () => {
  it('names the cap as 50', () => {
    expect(RELOCATION_MAX_ITEMS).toBe(50);
  });

  it('accepts exactly 50 items', async () => {
    expect(await validateBody(items(RELOCATION_MAX_ITEMS))).toHaveLength(0);
  });

  it('rejects 51 items with an error on the relocations field (400 through the pipe)', async () => {
    const errors = await validateBody(items(RELOCATION_MAX_ITEMS + 1));
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('relocations');
    expect(Object.keys(errors[0].constraints ?? {})).toContain('arrayMaxSize');
  });

  it('keeps rejecting an empty array (as before)', async () => {
    const errors = await validateBody([]);
    expect(errors[0].property).toBe('relocations');
    expect(Object.keys(errors[0].constraints ?? {})).toContain('arrayMinSize');
  });

  it('keeps validating each item', async () => {
    const errors = await validateBody([{ memoryId: 'nope', sector: 'decisions' }]);
    expect(errors).toHaveLength(1);
  });
});
