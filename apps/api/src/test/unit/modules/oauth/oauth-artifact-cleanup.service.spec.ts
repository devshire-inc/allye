import 'reflect-metadata';
import { OAuthArtifactCleanupService } from '../../../../modules/oauth/oauth-artifact-cleanup.service.js';
import { OAuthModule } from '../../../../modules/oauth/oauth.module.js';

/** What it deletes is proven on PostgreSQL (oauth-artifact-cleanup.db.integration.spec.ts); here, that it runs at all. */
describe('OAuthArtifactCleanupService runs once a day (ALY-337 AC-13)', () => {
  it('its tick has a daily timer in UTC', () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', OAuthArtifactCleanupService.prototype.tick)).toMatchObject({ cronTime: '41 3 * * *', timeZone: 'UTC' });
  });

  it('the module provides it, so the timer is registered', () => {
    expect(Reflect.getMetadata('providers', OAuthModule)).toContain(OAuthArtifactCleanupService);
  });
});
