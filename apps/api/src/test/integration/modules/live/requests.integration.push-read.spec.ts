import { randomUUID } from 'node:crypto';
import { LIVE_PUSH_WINDOW_SECONDS } from '../../../../modules/live/push/push-window.js';
import { LIVE_REQUEST_AUDIT_CAP, LIVE_REQUEST_LIST_CAP } from '../../../../modules/live/requests/requests.read.js';
import { LIVE_WIRE_SHAPES, wireShapeViolations } from '../../../../modules/live/requests/requests.types.js';
import {
  applyDbObjects,
  backdateCreated,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  describeDb,
  hex64,
  insertRequest,
  outcome,
  ownerWithRun,
  seedOwner,
  tally,
  type AgentRunsSeedTracker,
  type Owner,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-268.10 on real PostgreSQL: the push repository (AC-14, AC-22: the 10 subscription cap under concurrency, isolation, the
 * at-most-once claim and its database-clock throttles) and the owner read of a run's requests (AC-12 owner read, AC-23: caps,
 * nonce rules, no leak, a constant number of statements). Skipped locally without OAUTH_DATABASE_URL, failed in CI without it.
 */
describeDb('ALY-268.10 push repository and owner read on PostgreSQL (CI-only)', () => {
  let node: RequestsNode;
  let tracker: AgentRunsSeedTracker;

  beforeAll(async () => {
    await applyDbObjects();
    node = await createNode();
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupLiveSeeds(node.prisma, tracker);
  });
  afterAll(async () => {
    await node?.close();
  });

  const keys = { p256dh: 'p256dh-key', auth: 'auth-key' };
  const endpoint = () => `https://push.example.test/${randomUUID()}`;
  const subCount = (userId: string) => node.prisma.livePushSubscription.count({ where: { user_id: userId } });
  const seconds = (n: number) => n;

  describe('subscriptions (AC-22)', () => {
    it('a new endpoint is created (heartbeat set at once, ALY-274 D-04), the same endpoint is updated, the 11th new endpoint evicts the least recently confirmed row', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const first = endpoint();
      expect(await node.push.upsert(owner.user.userId, first, keys, 10)).toEqual({ status: 'created', evicted: 0 });
      expect(await node.repository.hasRecentPushSuccess(owner.user.userId, 3600)).toBe(true);
      expect(await node.push.upsert(owner.user.userId, first, { p256dh: 'new', auth: 'new' }, 10)).toEqual({ status: 'updated', evicted: 0 });
      expect((await node.push.listForUser(owner.user.userId, LIVE_PUSH_WINDOW_SECONDS))[0].keys).toEqual({ p256dh: 'new', auth: 'new' });
      const others: string[] = [];
      for (let i = 0; i < 9; i++) {
        others.push(endpoint());
        expect(await node.push.upsert(owner.user.userId, others[i], keys, 10)).toEqual({ status: 'created', evicted: 0 });
      }
      // the 11th is accepted and `first` (confirmed longest ago) goes
      expect(await node.push.upsert(owner.user.userId, endpoint(), keys, 10)).toEqual({ status: 'created', evicted: 1 });
      expect(await subCount(owner.user.userId)).toBe(10);
      expect(await node.prisma.livePushSubscription.count({ where: { user_id: owner.user.userId, endpoint: first } })).toBe(0);
      expect(await node.push.upsert(owner.user.userId, others[0], keys, 10)).toEqual({ status: 'updated', evicted: 0 }); // an existing one is still refreshed at the cap
      expect(await subCount(owner.user.userId)).toBe(10);
    });

    it('race: 6 concurrent new endpoints with 8 existing never exceed 10 (all created, 4 evictions); the same endpoint concurrently is one row', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 8; i++) await node.push.upsert(owner.user.userId, endpoint(), keys, 10);
      const results = await Promise.all(Array.from({ length: 6 }, () => node.push.upsert(owner.user.userId, endpoint(), keys, 10)));
      expect(tally(results.map((r) => r.status))).toEqual({ created: 6 });
      expect(results.reduce((sum, r) => sum + r.evicted, 0)).toBe(4);
      expect(await subCount(owner.user.userId)).toBe(10);

      const solo = await seedOwner(node.prisma, tracker);
      const same = endpoint();
      const dup = await Promise.all(Array.from({ length: 4 }, () => node.push.upsert(solo.user.userId, same, keys, 10)));
      expect(tally(dup.map((r) => r.status))).toEqual({ created: 1, updated: 3 });
      expect(await subCount(solo.user.userId)).toBe(1);
    });

    it('(user, endpoint) is unique in the table itself', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const url = endpoint();
      await node.push.upsert(owner.user.userId, url, keys, 10);
      await expect(
        node.prisma.livePushSubscription.create({ data: { id: randomUUID(), user_id: owner.user.userId, endpoint: url, keys } }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('isolation: delete by endpoint, by id and for the user touch only the caller\'s rows (another user\'s endpoint survives; a shared endpoint is refused, ALY-274 D-05)', async () => {
      const mine = await seedOwner(node.prisma, tracker);
      const theirs = await seedOwner(node.prisma, tracker);
      const shared = endpoint();
      await node.push.upsert(mine.user.userId, shared, keys, 10);
      expect(await outcome(node.push.upsert(theirs.user.userId, shared, keys, 10))).toBe('ERR:400:invalid_subscription');
      await node.push.upsert(theirs.user.userId, endpoint(), keys, 10);
      const extra = endpoint();
      await node.push.upsert(mine.user.userId, extra, keys, 10);
      const theirRow = (await node.push.listForUser(theirs.user.userId, LIVE_PUSH_WINDOW_SECONDS))[0];

      expect(await node.push.deleteByEndpoint(mine.user.userId, shared)).toBe(true);
      expect(await node.push.deleteByEndpoint(mine.user.userId, shared)).toBe(false);
      expect(await subCount(theirs.user.userId)).toBe(1);
      await node.push.deleteById(mine.user.userId, theirRow.id); // another user's id: nothing
      expect(await subCount(theirs.user.userId)).toBe(1);
      expect(await node.push.deleteAllForUser(mine.user.userId)).toBe(1);
      expect(await subCount(mine.user.userId)).toBe(0);
      expect(await subCount(theirs.user.userId)).toBe(1);
    });

    it('markOk sets the heartbeat for the owner only and hasRecentPushSuccess reads it within its window (database clock)', async () => {
      const mine = await seedOwner(node.prisma, tracker);
      const theirs = await seedOwner(node.prisma, tracker);
      await node.push.upsert(mine.user.userId, endpoint(), keys, 10);
      await node.push.upsert(theirs.user.userId, endpoint(), keys, 10);
      // a POST confirms at once (ALY-274 D-04); this case is about markOk, so start from never confirmed
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = NULL WHERE user_id IN (${mine.user.userId}, ${theirs.user.userId})`;
      // last_ok_at is null here, so the windowed listForUser (ALY-274.4) would not return the row: read it directly
      const mineRow = (await node.prisma.$queryRaw<{ id: string }[]>`SELECT id FROM live_push_subscriptions WHERE user_id = ${mine.user.userId} LIMIT 1`)[0];
      expect(await node.repository.hasRecentPushSuccess(mine.user.userId, 86_400)).toBe(false);
      await node.push.markOk(theirs.user.userId, mineRow.id); // wrong user: no effect
      expect(await node.repository.hasRecentPushSuccess(mine.user.userId, 86_400)).toBe(false);
      await node.push.markOk(mine.user.userId, mineRow.id);
      expect(await node.repository.hasRecentPushSuccess(mine.user.userId, 86_400)).toBe(true);
      expect(await node.repository.hasRecentPushSuccess(theirs.user.userId, 86_400)).toBe(false);
      // the window, with a minute of margin either side
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = timezone('utc', now()) - make_interval(secs => ${86_400 - 60}) WHERE id = ${mineRow.id}`;
      expect(await node.repository.hasRecentPushSuccess(mine.user.userId, 86_400)).toBe(true);
      await node.prisma.$executeRaw`UPDATE live_push_subscriptions SET last_ok_at = timezone('utc', now()) - make_interval(secs => ${86_400 + 60}) WHERE id = ${mineRow.id}`;
      expect(await node.repository.hasRecentPushSuccess(mine.user.userId, 86_400)).toBe(false);
    });
  });

  describe('claimPush (AC-14): at most once, throttled by the database clock', () => {
    const claimFull = (o: Owner, id: string) => node.push.claimPush(o.user.tenantId, o.user.userId, id, o.run.id);
    const claim = async (o: Owner, id: string) => (await claimFull(o, id)).claimed;
    const pushedAt = (id: string, secondsAgo: number) =>
      node.prisma.$executeRaw`UPDATE live_requests SET pushed_at = timezone('utc', now()) - make_interval(secs => ${secondsAgo}) WHERE id = ${id}`;

    it('wins once per request; the second call, another user\'s call and a foreign run all lose', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const other = await seedOwner(node.prisma, tracker);
      const req = await insertRequest(node, owner);
      expect(await claim(other, req.id)).toBe(false);
      expect((await node.push.claimPush(owner.user.tenantId, owner.user.userId, req.id, other.run.id)).claimed).toBe(false);
      expect(await claim(owner, req.id)).toBe(true);
      expect(await claim(owner, req.id)).toBe(false);
    });

    it('a won claim returns the run\'s short id and the request\'s expiry as stored (ALY-274.3); a lost claim returns only { claimed: false }', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const req = await insertRequest(node, owner);
      const [run] = await node.prisma.$queryRaw<Array<{ short_id: string }>>`SELECT short_id FROM agent_runs WHERE id = ${owner.run.id}`;
      expect(run.short_id).toMatch(/^[0-9a-f]{4,8}$/);
      const [stored] = await node.prisma.$queryRaw<Array<{ expires_at: Date }>>`SELECT expires_at FROM live_requests WHERE id = ${req.id}`;
      const won = await claimFull(owner, req.id);
      expect(won).toEqual({ claimed: true, shortId: run.short_id, expiresAt: stored.expires_at });
      if (won.claimed) expect(won.expiresAt.getTime()).toBe(req.expires_at.getTime());
      // already pushed
      expect(await claimFull(owner, req.id)).toEqual({ claimed: false });
      // throttled (a claim under a minute old for the user)
      expect(await claimFull(owner, (await insertRequest(node, owner)).id)).toEqual({ claimed: false });
    });

    it('loses for a request that is not pending, not answerable or expired', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const answered = await insertRequest(node, owner);
      await node.repository.transition({ tenantId: owner.user.tenantId, id: answered.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' } });
      const unanswerable = await insertRequest(node, owner, { answerable: false, phrase: null });
      const expired = await insertRequest(node, owner, { ttlSeconds: -5 });
      for (const id of [answered.id, unanswerable.id, expired.id]) expect(await claim(owner, id)).toBe(false);
    });

    it('per-minute throttle boundary: a claim 59 s ago blocks the next one, 61 s ago does not (same user and run)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const first = await insertRequest(node, owner);
      expect(await claim(owner, first.id)).toBe(true);
      await pushedAt(first.id, seconds(59));
      expect(await claim(owner, (await insertRequest(node, owner)).id)).toBe(false);
      await pushedAt(first.id, seconds(61));
      expect(await claim(owner, (await insertRequest(node, owner)).id)).toBe(true);
    });

    it('per-hour throttle boundary: six claims within the hour block the seventh, six that are older than an hour do not', async () => {
      const recent = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 6; i++) {
        const row = await insertRequest(node, recent);
        await pushedAt(row.id, seconds(3600 - 60));
      }
      expect(await claim(recent, (await insertRequest(node, recent)).id)).toBe(false);

      const old = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 6; i++) {
        const row = await insertRequest(node, old);
        await pushedAt(row.id, seconds(3600 + 60));
      }
      expect(await claim(old, (await insertRequest(node, old)).id)).toBe(true);

      const five = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 5; i++) await pushedAt((await insertRequest(node, five)).id, seconds(3000));
      expect(await claim(five, (await insertRequest(node, five)).id)).toBe(true); // the sixth in the hour is still allowed
    });

    it('the throttle is per run as well: a claim on the run blocks another request of that run even for the same user across runs', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const second: Owner = await ownerWithRun(node.prisma, owner.user);
      const first = await insertRequest(node, owner);
      expect(await claim(owner, first.id)).toBe(true);
      await pushedAt(first.id, seconds(30));
      // the user-level minute window already blocks the second run's request
      expect(await claim(second, (await insertRequest(node, second)).id)).toBe(false);
    });

    it('two concurrent claims for two requests of one user: exactly one wins (the advisory lock serialises the throttle)', async () => {
      for (let i = 0; i < 4; i++) {
        const owner = await seedOwner(node.prisma, tracker);
        const [a, b] = [await insertRequest(node, owner), await insertRequest(node, owner)];
        const results = await Promise.all([claim(owner, a.id), claim(owner, b.id)]);
        expect(results.filter(Boolean)).toHaveLength(1);
      }
    });

    it('pushed_at exists after the migration and is not part of the row the application reads', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner);
      const column = await node.prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'live_requests' AND column_name = 'pushed_at'`;
      expect(column[0].n).toBe(1);
      expect(Object.keys(row)).not.toContain('pushed_at');
      expect(Object.keys((await node.repository.findById(owner.user.tenantId, row.id)) ?? {})).not.toContain('pushed_at');
    });
  });

  describe('owner read (AC-12, AC-15, AC-23)', () => {
    async function appendAudit(owner: Owner, requestId: string, n: number, extra: { credentialId?: string | null } = {}) {
      for (let i = 0; i < n; i++) {
        await node.repository.appendAudit({
          id: randomUUID(), tenantId: owner.user.tenantId, requestId, runId: owner.run.id, event: i === 0 ? 'opened' : 'delivered', actorKind: 'plugin',
          actorUserId: owner.user.userId, clientKind: 'plugin', device: 'My Phone', latencyMs: i, tool: 'Bash', risk: 'normal', inputHash: hex64(),
          phraseHash: hex64(), decisionSummary: 'allow', credentialId: extra.credentialId ?? null,
        });
      }
    }

    it('caps the list at 50 newest first and the audit at 20 per request in seq order; the shape is exact', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const ids: string[] = [];
      for (let i = 0; i < LIVE_REQUEST_LIST_CAP + 5; i++) {
        const row = await insertRequest(node, owner, { phrase: null, answerable: false });
        await backdateCreated(node.prisma, row.id, (LIVE_REQUEST_LIST_CAP + 5 - i) * 10); // i = 0 is the oldest
        ids.push(row.id);
      }
      await appendAudit(owner, ids[ids.length - 1], LIVE_REQUEST_AUDIT_CAP + 5);
      const { requests } = await node.reader.list(owner.caller, owner.run.id);
      expect(requests).toHaveLength(LIVE_REQUEST_LIST_CAP);
      expect(requests.map((r) => r.id)).toEqual([...ids].reverse().slice(0, LIVE_REQUEST_LIST_CAP));
      expect(requests[0].audit).toHaveLength(LIVE_REQUEST_AUDIT_CAP);
      expect(requests[0].audit.every((a) => a.clientKind === 'plugin')).toBe(true);
      expect(requests[0].audit.map((a) => a.latencyMs)).toEqual(Array.from({ length: LIVE_REQUEST_AUDIT_CAP }, (_, i) => i));
      for (const item of requests) {
        expect(wireShapeViolations(item, LIVE_WIRE_SHAPES.requestListItem)).toEqual([]);
        expect(wireShapeViolations(item.decision, LIVE_WIRE_SHAPES.decisionSummary)).toEqual([]);
        for (const a of item.audit) expect(wireShapeViolations(a, LIVE_WIRE_SHAPES.auditItem)).toEqual([]);
      }
    });

    it('the nonce appears only for a pending, answerable request while Detailed Live is on and the key is usable', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const pending = await insertRequest(node, owner);
      const notAnswerable = await insertRequest(node, owner, { answerable: false, phrase: null });
      const answered = await insertRequest(node, owner);
      await node.repository.transition({ tenantId: owner.user.tenantId, id: answered.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' } });
      const byId = (list: { requests: Array<{ id: string; nonce?: string; phrase: string | null }> }) => new Map(list.requests.map((r) => [r.id, r]));

      const on = byId(await node.reader.list(owner.caller, owner.run.id));
      expect(on.get(pending.id)).toMatchObject({ nonce: node.nonce.issue(pending), phrase: 'run ls' });
      expect(on.get(notAnswerable.id)).not.toHaveProperty('nonce');
      expect(on.get(answered.id)).not.toHaveProperty('nonce');
      expect(on.get(answered.id)?.phrase).toBeNull();

      const keyless = await createNode({ nonceKey: undefined });
      try {
        expect(byId(await keyless.reader.list(owner.caller, owner.run.id)).get(pending.id)).not.toHaveProperty('nonce');
      } finally {
        await keyless.close();
      }

      await node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: false });
      const off = byId(await node.reader.list(owner.caller, owner.run.id));
      expect(off.get(pending.id)).not.toHaveProperty('nonce');
      expect(off.get(pending.id)?.phrase).toBeNull();
    });

    it('nothing of the row leaks: no fingerprint, open seq, typed text, hash, credential, user or tenant id, or audit hash anywhere in the body', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const canary = `CANARY_${randomUUID()}`;
      const row = await insertRequest(node, owner, { phrase: null, answerable: false, openSeq: 424242 });
      await node.repository.transition({
        tenantId: owner.user.tenantId, id: row.id, from: ['pending'], to: 'answered',
        decision: { behavior: 'allow', message: `${canary}_MSG`, fp: `${canary}_FP`, answers: [{ q: 0, picks: [0], other: `${canary}_OTHER` }] },
      });
      await appendAudit(owner, row.id, 3, { credentialId: `${canary}_CRED` });
      const pending = await insertRequest(node, owner, { phrase: 'visible phrase', openSeq: 515151 });
      await node.prisma.$executeRaw`UPDATE live_requests SET decision = jsonb_set(decision, '{openAfter}', '737373'::jsonb) WHERE id = ${pending.id}`;
      const dump = JSON.stringify(await node.reader.list(owner.caller, owner.run.id));
      const audit = await node.prisma.$queryRaw<Array<{ input_hash: string; phrase_hash: string }>>`SELECT input_hash, phrase_hash FROM live_request_audit WHERE request_id = ${row.id}`;
      const leaks = [
        canary, 'openSeq', 'openAfter', '737373', '424242', '515151', 'fp', 'nonce_failures', 'credential', row.hash, owner.user.credentialId, owner.user.userId, owner.user.tenantId,
        owner.run.hash, ...audit.flatMap((a) => [a.input_hash, a.phrase_hash]),
      ];
      for (const leak of leaks) expect([leak, dump.includes(leak)]).toEqual([leak, false]);
      expect(dump).toContain('visible phrase'); // the one text that is meant to be there (pending, owner, Detailed Live on)
      expect(dump).toContain('"summary":"allow"');
      // ALY-268.14: the pending, answerable request's hash is served (with its nonce) and only as the item's own `hash`, never in audit.
      const served = (JSON.parse(dump) as { requests: Array<{ id: string; hash?: string; audit: unknown[] }> }).requests.find((r) => r.id === pending.id);
      expect(served?.hash).toBe(pending.hash);
      expect(JSON.stringify(served?.audit)).not.toContain(pending.hash);
    });

    it('a constant number of statements however many requests there are (three), and not found for a foreign or unknown run', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const spy = jest.spyOn(node.prisma, '$queryRaw');
      try {
        await insertRequest(node, owner);
        spy.mockClear();
        await node.reader.list(owner.caller, owner.run.id);
        const small = spy.mock.calls.length;
        for (let i = 0; i < 30; i++) await appendAudit(owner, (await insertRequest(node, owner)).id, 1);
        spy.mockClear();
        const { requests } = await node.reader.list(owner.caller, owner.run.id);
        expect(requests).toHaveLength(31);
        expect([small, spy.mock.calls.length]).toEqual([3, 3]);
      } finally {
        spy.mockRestore();
      }
      const other = await seedOwner(node.prisma, tracker);
      expect(await outcome(node.reader.list(other.caller, owner.run.id))).toBe('ERR:404:not_found');
      expect(await outcome(node.reader.list(owner.caller, randomUUID()))).toBe('ERR:404:not_found');
    });
  });
});
