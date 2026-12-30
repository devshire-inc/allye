import * as crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import * as webpush from 'web-push';
import { Prisma } from '@prisma/client';
import { LivePushService, type PushTransport } from '../../../../modules/live/push/push.service.js';
import {
  applyDbObjects,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  describeDb,
  outcome,
  seedOwner,
  tally,
  type AgentRunsSeedTracker,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-274.2 on real PostgreSQL: the push subscription upsert is an idempotent heartbeat (AC-05), an endpoint belongs to one user
 * (AC-06, BR-02, D-05: the unique index live_push_subscriptions_endpoint_key), the cap of 10 evicts the least recently confirmed
 * row instead of refusing (AC-07, D-06, BR-05), and DELETE touches only the caller's row (AC-10). Skipped locally without
 * OAUTH_DATABASE_URL, failed in CI without it.
 *
 * The table has no tenant column (rows are keyed by user), so "another tenant" is a user of another seeded tenant. Time is the
 * database clock: rows are backdated with SQL, nothing sleeps for a duration and nothing asserts an elapsed time bound.
 */
describeDb('ALY-274.2 push subscription heartbeat, exclusivity and eviction on PostgreSQL (CI-only)', () => {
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
  /** A user that exists in no tenant: enough for the table, which holds no tenant column. */
  const stranger = () => {
    const id = randomUUID();
    strangers.push(id);
    return id;
  };
  const rows = (userId: string) =>
    node.prisma.$queryRaw<Array<{ id: string; endpoint: string; keys: unknown; created_at: Date; last_ok_at: Date | null }>>`
      SELECT id, endpoint, keys, created_at, last_ok_at FROM live_push_subscriptions WHERE user_id = ${userId} ORDER BY created_at, id`;
  const byEndpoint = (url: string) =>
    node.prisma.$queryRaw<Array<{ id: string; user_id: string; keys: unknown; created_at: Date; last_ok_at: Date | null }>>`
      SELECT id, user_id, keys, created_at, last_ok_at FROM live_push_subscriptions WHERE endpoint = ${url}`;
  /** created_at and last_ok_at as seconds before the database clock (null last_ok_at stays null). */
  const age = (url: string, createdAgo: number, confirmedAgo: number | null) =>
    node.prisma.$executeRaw`
      UPDATE live_push_subscriptions
         SET created_at = timezone('utc', now()) - make_interval(secs => ${createdAgo}),
             last_ok_at = CASE WHEN ${confirmedAgo}::int IS NULL THEN NULL ELSE timezone('utc', now()) - make_interval(secs => ${confirmedAgo ?? 0}) END
       WHERE endpoint = ${url}`;
  const dbNow = async () => (await node.prisma.$queryRaw<Array<{ now: Date }>>`SELECT timezone('utc', now()) AS now`)[0].now;
  const heldBy = async (url: string) => (await byEndpoint(url))[0]?.user_id;

  /** Ten rows for the user, oldest first, with distinct confirmations: index 0 is the least recently confirmed. */
  async function fillToCap(userId: string): Promise<string[]> {
    const urls: string[] = [];
    for (let i = 0; i < 10; i++) {
      const url = endpoint();
      urls.push(url);
      expect((await node.push.upsert(userId, url, keys, 10)).status).toBe('created');
      await age(url, (10 - i) * 1000, (10 - i) * 100);
    }
    expect(await rows(userId)).toHaveLength(10);
    return urls;
  }

  describe('idempotent upsert and heartbeat (AC-05, D-04)', () => {
    it('a new subscription counts at once: last_ok_at is set by the database clock', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const url = endpoint();
      await expect(node.push.upsert(owner.user.userId, url, keys, 10)).resolves.toEqual({ status: 'created', evicted: 0 });
      const [row] = await byEndpoint(url);
      expect(row.last_ok_at).not.toBeNull();
      expect(row.last_ok_at!.getTime()).toBeLessThanOrEqual((await dbNow()).getTime());
      expect(await node.repository.hasRecentPushSuccess(owner.user.userId, 3600)).toBe(true);
    });

    it('a repeat POST leaves one row, replaces the keys and moves last_ok_at forward', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const url = endpoint();
      await node.push.upsert(owner.user.userId, url, keys, 10);
      await age(url, 7200, 3600);
      const [before] = await byEndpoint(url);
      await expect(node.push.upsert(owner.user.userId, url, { p256dh: 'new', auth: 'new' }, 10)).resolves.toEqual({ status: 'updated', evicted: 0 });
      await expect(node.push.upsert(owner.user.userId, url, { p256dh: 'new', auth: 'new' }, 10)).resolves.toEqual({ status: 'updated', evicted: 0 });
      const after = await byEndpoint(url);
      expect(after).toHaveLength(1);
      expect(after[0].id).toBe(before.id);
      expect(after[0].keys).toEqual({ p256dh: 'new', auth: 'new' });
      expect(after[0].created_at.getTime()).toBe(before.created_at.getTime());
      expect(after[0].last_ok_at!.getTime()).toBeGreaterThan(before.last_ok_at!.getTime());
      expect(await rows(owner.user.userId)).toHaveLength(1);
    });

    it('a stale (null last_ok_at) row of the caller is confirmed again by the next POST', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const url = endpoint();
      await node.push.upsert(owner.user.userId, url, keys, 10);
      await age(url, 100, null);
      expect((await byEndpoint(url))[0].last_ok_at).toBeNull();
      await node.push.upsert(owner.user.userId, url, keys, 10);
      expect((await byEndpoint(url))[0].last_ok_at).not.toBeNull();
    });

    it('the same new endpoint posted concurrently by its owner is one row', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const url = endpoint();
      const results = await Promise.all(Array.from({ length: 4 }, () => node.push.upsert(owner.user.userId, url, keys, 10)));
      expect(tally(results.map((r) => r.status))).toEqual({ created: 1, updated: 3 });
      expect(await byEndpoint(url)).toHaveLength(1);
    });
  });

  describe('exclusivity (AC-06, BR-02, D-05)', () => {
    it('the unique index on endpoint refuses a second owner at the table itself', async () => {
      const a = stranger();
      const url = endpoint();
      await node.push.upsert(a, url, keys, 10);
      await expect(
        node.prisma.livePushSubscription.create({ data: { id: randomUUID(), user_id: stranger(), endpoint: url, keys } }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it.each([
      ['a user of another tenant', 'seeded'],
      ['another user', 'stranger'],
    ])('an endpoint held by %s: invalid_subscription, nothing changed and nothing of the caller evicted', async (_name, kind) => {
      const holder = kind === 'seeded' ? (await seedOwner(node.prisma, tracker)).user.userId : stranger();
      const caller = (await seedOwner(node.prisma, tracker)).user.userId;
      const held = endpoint();
      await node.push.upsert(holder, held, keys, 10);
      await age(held, 5000, 500);
      const heldBefore = await byEndpoint(held);
      await fillToCap(caller);
      const callerBefore = await rows(caller);

      expect(await outcome(node.push.upsert(caller, held, { p256dh: 'taken', auth: 'taken' }, 10))).toBe('ERR:400:invalid_subscription');

      expect(await byEndpoint(held)).toEqual(heldBefore); // owner, keys, created_at and last_ok_at untouched
      expect(await rows(caller)).toEqual(callerBefore); // the caller kept all ten: nothing evicted for a refused call
    });

    it('through the service the held answer is the same status and body as a malformed subscription', async () => {
      const pair = webpush.generateVAPIDKeys();
      const values: Record<string, string> = { VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: 'mailto:ops@example.com' };
      const transport: PushTransport = { send: async () => ({ statusCode: 201 }) };
      const service = new LivePushService(node.push, { get: (k: string) => values[k] } as never, transport, async () => [{ address: '142.250.1.1', family: 4 }]);
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      const goodKeys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
      const url = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
      const holder = stranger();
      const caller = stranger();
      await service.subscribe(holder, { endpoint: url, keys: goodKeys });

      const held = await outcome(service.subscribe(caller, { endpoint: url, keys: goodKeys }));
      const malformed = await outcome(service.subscribe(caller, { endpoint: url, keys: 'not-keys' }));
      expect(held).toBe('ERR:400:invalid_subscription');
      expect(held).toBe(malformed);
      const err = await service.subscribe(caller, { endpoint: url, keys: goodKeys }).catch((e) => e);
      const err2 = await service.subscribe(caller, { endpoint: url, keys: 'not-keys' }).catch((e) => e);
      expect(JSON.stringify(err.getResponse())).toBe(JSON.stringify(err2.getResponse()));
      expect(await heldBy(url)).toBe(holder);
      expect(await rows(caller)).toHaveLength(0);
      // the owner can still refresh it
      await expect(service.subscribe(holder, { endpoint: url, keys: goodKeys })).resolves.toBeUndefined();
    });

    it('two users posting the same new endpoint at once: exactly one owns it, the other is invalid_subscription', async () => {
      const a = stranger();
      const b = stranger();
      const url = endpoint();
      const results = await Promise.all([a, b].map((u) => outcome(node.push.upsert(u, url, keys, 10).then((r) => r.status))));
      expect(tally(results)).toEqual({ 'OK:"created"': 1, 'ERR:400:invalid_subscription': 1 });
      expect(await byEndpoint(url)).toHaveLength(1);
    });

    it('a unique violation on the INSERT itself (the loser of a cross-user race) is invalid_subscription and rolls back its eviction', async () => {
      const winner = stranger();
      const loser = stranger();
      const loserRows = await fillToCap(loser);
      const loserBefore = await rows(loser);
      const url = endpoint();

      // The winner's INSERT is in flight (uncommitted) while the loser runs: the loser's owner lookup cannot see it, its eviction
      // runs, and its INSERT then waits on the winner's unique entry and fails with 23505 once the winner commits.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let inserted!: () => void;
      const insertedFlag = new Promise<void>((resolve) => { inserted = resolve; });
      const winnerTx = node.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw(Prisma.sql`INSERT INTO live_push_subscriptions (id, user_id, endpoint, keys, created_at, last_ok_at)
            VALUES (${randomUUID()}, ${winner}, ${url}, ${JSON.stringify(keys)}::jsonb, timezone('utc', now()), timezone('utc', now()))`);
          inserted();
          await gate;
        },
        { timeout: 60_000, maxWait: 30_000 },
      );
      await insertedFlag;
      const loserCall = outcome(node.push.upsert(loser, url, keys, 10));
      // Wait (by iteration count, not by elapsed time) until the loser's INSERT is blocked on the winner's lock.
      let blocked = 0;
      for (let i = 0; i < 400 && blocked === 0; i++) {
        blocked = Number(
          (await node.prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%INSERT INTO live_push_subscriptions%'`)[0].n,
        );
        if (blocked === 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked).toBeGreaterThan(0);
      release();
      await winnerTx;

      expect(await loserCall).toBe('ERR:400:invalid_subscription');
      expect(await heldBy(url)).toBe(winner);
      expect(await rows(loser)).toEqual(loserBefore); // the eviction rolled back with the failed insert
      expect((await rows(loser)).map((r) => r.endpoint)).toEqual(expect.arrayContaining(loserRows));
    });
  });

  describe('eviction at the cap of 10 (AC-07, D-06, BR-05)', () => {
    it('the 11th new endpoint evicts the least recently confirmed row and the user keeps exactly 10', async () => {
      const user = stranger();
      const urls = await fillToCap(user);
      const fresh = endpoint();
      await expect(node.push.upsert(user, fresh, keys, 10)).resolves.toEqual({ status: 'created', evicted: 1 });
      const left = (await rows(user)).map((r) => r.endpoint);
      expect(left).toHaveLength(10);
      expect(left).not.toContain(urls[0]); // the one with the oldest last_ok_at
      expect(left).toEqual(expect.arrayContaining([...urls.slice(1), fresh]));
      expect((await byEndpoint(fresh))[0].last_ok_at).not.toBeNull();
    });

    it('a null last_ok_at goes first, then the oldest created_at among the nulls, then the oldest last_ok_at', async () => {
      const user = stranger();
      const urls = await fillToCap(user);
      // urls[5] and urls[7] were never confirmed; urls[7] was created earlier than urls[5]
      await age(urls[5], 400, null);
      await age(urls[7], 900, null);

      await node.push.upsert(user, endpoint(), keys, 10);
      expect((await rows(user)).map((r) => r.endpoint)).not.toContain(urls[7]);
      expect((await rows(user)).map((r) => r.endpoint)).toContain(urls[5]);

      await node.push.upsert(user, endpoint(), keys, 10);
      expect((await rows(user)).map((r) => r.endpoint)).not.toContain(urls[5]);

      await node.push.upsert(user, endpoint(), keys, 10); // no nulls left: the oldest last_ok_at (urls[0])
      const left = (await rows(user)).map((r) => r.endpoint);
      expect(left).not.toContain(urls[0]);
      expect(left).toHaveLength(10);
    });

    it('re-posting an existing endpoint at the cap refreshes it and evicts nothing', async () => {
      const user = stranger();
      const urls = await fillToCap(user);
      await expect(node.push.upsert(user, urls[0], keys, 10)).resolves.toEqual({ status: 'updated', evicted: 0 });
      expect(await rows(user)).toHaveLength(10);
    });

    it('eviction touches only the caller: another user at the cap keeps all ten', async () => {
      const user = stranger();
      const other = stranger();
      await fillToCap(user);
      await fillToCap(other);
      const otherBefore = await rows(other);
      await node.push.upsert(user, endpoint(), keys, 10);
      expect(await rows(other)).toEqual(otherBefore);
    });

    it('concurrent new endpoints at the cap never exceed 10 (the advisory lock serialises them)', async () => {
      const user = stranger();
      await fillToCap(user);
      const results = await Promise.all(Array.from({ length: 4 }, () => node.push.upsert(user, endpoint(), keys, 10)));
      expect(results.every((r) => r.status === 'created' && r.evicted === 1)).toBe(true);
      expect(await rows(user)).toHaveLength(10);
    });
  });

  describe('DELETE touches only the caller (AC-10)', () => {
    it('removes the caller\'s own row, never another user\'s, and repeating it is a no-op', async () => {
      const mine = stranger();
      const theirs = stranger();
      const url = endpoint();
      await node.push.upsert(theirs, url, keys, 10);
      const theirBefore = await byEndpoint(url);

      expect(await node.push.deleteByEndpoint(mine, url)).toBe(false); // not mine: nothing matched
      expect(await byEndpoint(url)).toEqual(theirBefore);

      const own = endpoint();
      await node.push.upsert(mine, own, keys, 10);
      expect(await node.push.deleteByEndpoint(mine, own)).toBe(true);
      expect(await node.push.deleteByEndpoint(mine, own)).toBe(false);
      expect(await rows(mine)).toHaveLength(0);
      expect(await byEndpoint(url)).toEqual(theirBefore);
    });
  });
});
