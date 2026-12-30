import { randomUUID } from 'node:crypto';
import { LIVE_PUSH_RETENTION_SECONDS, LIVE_PUSH_WINDOW_SECONDS } from '../../../../modules/live/push/push-window.js';
import {
  applyDbObjects,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  describeDb,
  hex64,
  insertRequest,
  seedOwner,
  setExpiry,
  type AgentRunsSeedTracker,
  type Owner,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-274.4 on real PostgreSQL: the 30 day reachability window for the send audience and the answerable check (AC-08, BR-03), the
 * circuit-trip reset of last_ok_at (AC-09, D-12) and the 60 day retention (AC-15). Skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it. Time is the database clock: rows are backdated with SQL, nothing sleeps and nothing asserts elapsed time.
 */
const DAY = 24 * 60 * 60;

describeDb('ALY-274.4 push window, circuit-trip reset and retention on PostgreSQL (CI-only)', () => {
  let node: RequestsNode;
  let tracker: AgentRunsSeedTracker;
  let strangers: string[];

  beforeAll(async () => {
    await applyDbObjects();
    node = await createNode();
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
    strangers = [];
  });
  afterEach(async () => {
    if (strangers.length > 0) await node.prisma.livePushSubscription.deleteMany({ where: { user_id: { in: strangers } } });
    await cleanupLiveSeeds(node.prisma, tracker);
  });
  afterAll(async () => {
    await node?.close();
  });

  const keys = { p256dh: 'p256dh-key', auth: 'auth-key' };
  const endpoint = () => `https://push.example.test/${randomUUID()}`;
  /** The table holds no tenant column, so a user of no tenant is enough for the repository cases. */
  const stranger = () => {
    const id = randomUUID();
    strangers.push(id);
    return id;
  };
  /** A subscription of the user whose last_ok_at is `okAgeSeconds` old (null: never confirmed) and created `createdAgeSeconds` ago. */
  async function seedSub(userId: string, okAgeSeconds: number | null, createdAgeSeconds = 1): Promise<string> {
    const url = endpoint();
    await node.push.upsert(userId, url, keys, 10);
    if (okAgeSeconds === null) {
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = NULL, created_at = timezone('utc', now()) - make_interval(secs => ${createdAgeSeconds}) WHERE endpoint = ${url}`;
    } else {
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = timezone('utc', now()) - make_interval(secs => ${okAgeSeconds}), created_at = timezone('utc', now()) - make_interval(secs => ${createdAgeSeconds}) WHERE endpoint = ${url}`;
    }
    return url;
  }
  const exists = async (url: string) => (await node.prisma.livePushSubscription.count({ where: { endpoint: url } })) === 1;
  const lastOk = async (url: string) => (await node.prisma.$queryRaw<Array<{ last_ok_at: Date | null }>>`SELECT last_ok_at FROM live_push_subscriptions WHERE endpoint = ${url}`)[0]?.last_ok_at;
  const openDto = (owner: Owner) =>
    ({ run_id: owner.run.id, kind: 'permission', tu: `tu${randomUUID().slice(0, 8)}`, hash: hex64(), risk: 'normal', tool: 'Read', phrase: 'Read a file' }) as never;

  describe('AC-08 the window, by the database clock', () => {
    it('listForUser returns only rows confirmed inside 30 days: 29 days in, 31 days out, never confirmed out', async () => {
      const user = stranger();
      const inside = await seedSub(user, 29 * DAY);
      await seedSub(user, 31 * DAY);
      await seedSub(user, null);
      const listed = await node.push.listForUser(user, LIVE_PUSH_WINDOW_SECONDS);
      expect(listed.map((r) => r.endpoint)).toEqual([inside]);
      expect(await node.push.listForUser(user, 60)).toEqual([]);
    });

    it('hasRecentPushSuccess with the window constant: 29 days true, 31 days false, null false', async () => {
      const user = stranger();
      const url = await seedSub(user, 29 * DAY);
      expect(await node.repository.hasRecentPushSuccess(user, LIVE_PUSH_WINDOW_SECONDS)).toBe(true);
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = timezone('utc', now()) - make_interval(secs => ${31 * DAY}) WHERE endpoint = ${url}`;
      expect(await node.repository.hasRecentPushSuccess(user, LIVE_PUSH_WINDOW_SECONDS)).toBe(false);
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = NULL WHERE endpoint = ${url}`;
      expect(await node.repository.hasRecentPushSuccess(user, LIVE_PUSH_WINDOW_SECONDS)).toBe(false);
    });
  });

  /** The database clock as the UTC `timestamp` the columns hold (never the app clock). */
  const dbNow = async () => (await node.prisma.$queryRaw<Array<{ t: Date }>>`SELECT timezone('utc', now()) AS t`)[0].t;
  const minus = (d: Date, seconds: number) => new Date(d.getTime() - seconds * 1000);

  describe('AC-09, D-12 the circuit-trip reset', () => {
    it('clearHeartbeat nulls last_ok_at up to the given instant, for that user only, and is idempotent', async () => {
      const mine = stranger();
      const theirs = stranger();
      const older = await seedSub(mine, 20);
      const newer = await seedSub(mine, 10);
      const other = await seedSub(theirs, 20);
      const now = await dbNow();
      // only what was confirmed at or before now - 15 s
      expect(await node.push.clearHeartbeat(mine, minus(now, 15))).toBe(1);
      expect(await lastOk(older)).toBeNull();
      expect(await lastOk(newer)).not.toBeNull();
      expect(await lastOk(other)).not.toBeNull();
      // the same instant again changes nothing
      expect(await node.push.clearHeartbeat(mine, minus(now, 15))).toBe(0);
      // a later instant takes the newer one too; the row is reset, not deleted
      expect(await node.push.clearHeartbeat(mine, now)).toBe(1);
      expect(await lastOk(newer)).toBeNull();
      expect(await exists(older)).toBe(true);
      expect(await node.repository.hasRecentPushSuccess(mine, LIVE_PUSH_WINDOW_SECONDS)).toBe(false);
    });

    it('the instant is inclusive at timestamp(3) precision: a row confirmed exactly at it is cleared, one millisecond later is not', async () => {
      const user = stranger();
      const at = await seedSub(user, 100);
      const later = await seedSub(user, 100);
      const instant = minus(await dbNow(), 50);
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = ${instant.toISOString()}::timestamptz AT TIME ZONE 'UTC' WHERE endpoint = ${at}`;
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = (${instant.toISOString()}::timestamptz AT TIME ZONE 'UTC') + interval '1 millisecond' WHERE endpoint = ${later}`;
      expect(await node.push.clearHeartbeat(user, instant)).toBe(1);
      expect(await lastOk(at)).toBeNull();
      expect(await lastOk(later)).not.toBeNull();
    });

    it('three requests expired unseen: the open clears the heartbeats confirmed before the expiries, a heartbeat posted after them survives every later open, another user is untouched', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const bystander = await seedOwner(node.prisma, tracker);
      const before = await seedSub(owner.user.userId, 60); // confirmed a minute ago, before the expiries below
      const theirs = await seedSub(bystander.user.userId, 60);
      for (let i = 0; i < 3; i++) {
        const row = await insertRequest(node, owner);
        await setExpiry(node.prisma, row.id, -5); // pending in the table but past its expiry (5 s ago): counts as expired unseen
      }
      const first = await node.service.open(owner.principal, openDto(owner));
      expect(first.answerable).toBe(false);
      expect(await lastOk(before)).toBeNull();
      expect(await lastOk(theirs)).not.toBeNull();
      expect(await node.repository.hasRecentPushSuccess(owner.user.userId, LIVE_PUSH_WINDOW_SECONDS)).toBe(false);
      // the owner opens the app: the heartbeat is newer than every counted expiry
      const after = endpoint();
      await node.push.upsert(owner.user.userId, after, keys, 10);
      expect(await node.repository.hasRecentPushSuccess(owner.user.userId, LIVE_PUSH_WINDOW_SECONDS)).toBe(true);
      // the agent's next opens, the rule still tripped (self-healing): the new heartbeat is NOT wiped
      for (let i = 0; i < 2; i++) {
        const again = await node.service.open(owner.principal, openDto(owner));
        expect(again.answerable).toBe(false); // the rule is still tripped for 10 minutes
        expect(await lastOk(after)).not.toBeNull();
      }
      expect(await node.repository.hasRecentPushSuccess(owner.user.userId, LIVE_PUSH_WINDOW_SECONDS)).toBe(true);
    });

    it('openLimits reports the newest counted unseen expiry (null when none)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const windows = { opensSeconds: 60, unseenSeconds: 600 };
      expect((await node.repository.openLimits(owner.user.tenantId, owner.user.userId, owner.run.id, windows)).newestUnseenExpiryAt).toBeNull();
      const old = await insertRequest(node, owner);
      const recent = await insertRequest(node, owner);
      await setExpiry(node.prisma, old.id, -100);
      await setExpiry(node.prisma, recent.id, -5);
      const limits = await node.repository.openLimits(owner.user.tenantId, owner.user.userId, owner.run.id, windows);
      expect(limits.recentlyExpired).toBe(2);
      const stored = await node.prisma.$queryRaw<Array<{ newest: Date }>>`SELECT max(expires_at) AS newest FROM live_requests WHERE id IN (${old.id}, ${recent.id})`;
      expect(limits.newestUnseenExpiryAt).toEqual(stored[0].newest);
    });

    it('two requests expired unseen do not trip: the heartbeat stays', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const mine = await seedSub(owner.user.userId, 60);
      for (let i = 0; i < 2; i++) {
        const row = await insertRequest(node, owner);
        await setExpiry(node.prisma, row.id, -5);
      }
      await node.service.open(owner.principal, openDto(owner));
      expect(await lastOk(mine)).not.toBeNull();
    });
  });

  describe('AC-15 retention', () => {
    it('deleteStale removes rows older than 60 days (confirmed, or never confirmed and created that long ago) and keeps the rest', async () => {
      const user = stranger();
      const oldConfirmed = await seedSub(user, 61 * DAY, 90 * DAY);
      const oldNever = await seedSub(user, null, 61 * DAY);
      const keptConfirmed = await seedSub(user, 59 * DAY, 90 * DAY);
      const youngNever = await seedSub(user, null, 5 * DAY);
      const fresh = await seedSub(user, 1);
      await node.push.deleteStale(LIVE_PUSH_RETENTION_SECONDS);
      expect(await exists(oldConfirmed)).toBe(false);
      expect(await exists(oldNever)).toBe(false);
      expect(await exists(keptConfirmed)).toBe(true);
      expect(await exists(youngNever)).toBe(true);
      expect(await exists(fresh)).toBe(true);
    });

    it('the sweeper runs the retention after the expiry loops and reports pushPruned', async () => {
      const user = stranger();
      const stale = await seedSub(user, 61 * DAY, 90 * DAY);
      const keep = await seedSub(user, 1);
      const summary = await node.sweeper.runOnce();
      expect(summary.lockHeld).toBe(false);
      expect(summary.pushPruned).toBeGreaterThanOrEqual(1);
      expect(await exists(stale)).toBe(false);
      expect(await exists(keep)).toBe(true);
    });
  });

  describe('AC-14 deleteAllForUser (the cleaner of the account-security paths)', () => {
    it('deletes every row of that user and keeps another user\'s rows', async () => {
      const mine = stranger();
      const theirs = stranger();
      const a = await seedSub(mine, 5);
      const b = await seedSub(mine, null);
      const other = await seedSub(theirs, 5);
      expect(await node.push.deleteAllForUser(mine)).toBe(2);
      expect(await exists(a)).toBe(false);
      expect(await exists(b)).toBe(false);
      expect(await exists(other)).toBe(true);
      expect(await node.push.deleteAllForUser(mine)).toBe(0);
    });
  });
});
