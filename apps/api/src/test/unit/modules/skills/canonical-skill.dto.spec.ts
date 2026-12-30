import { validate } from 'class-validator';
import { CanonicalSkillPackageDto } from '../../../../modules/skills/dto/canonical-skill.dto.js';

describe('CanonicalSkillPackageDto', () => {
  it('rejects licenses longer than the artifact schema column', async () => {
    const dto = Object.assign(new CanonicalSkillPackageDto(), {
      contractVersion: '1.0' as const,
      files: [{ path: 'SKILL.md', bytes: 'body' }],
      license: 'x'.repeat(256),
    });
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'license')).toBe(true);
  });
});
