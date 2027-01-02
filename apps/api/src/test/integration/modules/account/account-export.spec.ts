import { Test, TestingModule } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AccountExportService, type ExportDocument } from '../../../../modules/account/account-export.service.js';
import { AccountRepository } from '../../../../modules/account/account.repository.js';
import { TenantPurgeService } from '../../../../modules/account/tenant-purge.service.js';
import type { StorageService } from '../../../../modules/storage/storage.service.js';
import {
  cleanupHookSeeds,
  seedCredentialWithToken,
  seedGrant,
  createHookSeedTracker,
  describeDb,
  seedUserTenantMembership,
  type HookSeedTracker,
} from '../../access/hook-credentials-db.harness.js';

/**
 * ALY-245.6 (AC-14..AC-19) on real PostgreSQL: the export of a populated account contains the caller's data and the
 * content of the tenant they solely own, none of the secret / vector columns, and nothing of another user. Skipped
 * without a loopback *_oauth_test database.
 */
describeDb('account export (ALY-245.6)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: AccountExportService;
  let tracker: HookSeedTracker;
  let signed: Array<[string, string, number]>;

  beforeAll(async () => {
    // `prisma db push` does not create the SQL functions of the migrations
    const { applyAgentRuns } = require('../../agent-runs/agent-runs-apply.cjs') as { applyAgentRuns(): Promise<{ present: boolean }> };
    expect(await applyAgentRuns()).toMatchObject({ present: true });
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
  }, 120_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    signed = [];
    const storage = {
      signDownloadUrl: async (bucket: string, path: string, ttl: number) => {
        signed.push([bucket, path, ttl]);
        return `https://signed.invalid/${bucket}/${path}`;
      },
    } as unknown as StorageService;
    service = new AccountExportService(prisma, new AccountRepository(), storage);
  });

  afterEach(async () => {
    const userIds = [...tracker.userIds];
    const tenantIds = [...tracker.tenantIds];
    await prisma.$transaction((tx) => new TenantPurgeService().purge(tx, tenantIds), { timeout: 30_000 });
    await prisma.oAuthProviderArtifact.deleteMany({ where: { interaction_user_id: { in: userIds } } });
    await prisma.userLlmProvider.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.authPat.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.memory.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.tenantUser.deleteMany({ where: { OR: [{ tenant_id: { in: tenantIds } }, { user_id: { in: userIds } }] } });
    await cleanupHookSeeds(prisma, tracker);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  /** A user with an owned tenant, populated and carrying secrets; every text value contains `tag`. */
  async function seedAccount(tag: string) {
    const m = await seedUserTenantMembership(prisma, tracker);
    const { userId, tenantId } = m;
    const team = await prisma.team.create({ data: { tenant_id: tenantId, name: `Team ${tag}`, prefix: 'TT' } });
    await prisma.teamMember.create({ data: { team_id: team.id, user_id: userId } });
    const project = await prisma.project.create({ data: { tenant_id: tenantId, team_id: team.id, name: `P ${tag}`, key: 'PRJ', created_by: userId } });
    const spec = await prisma.spec.create({ data: { tenant_id: tenantId, project_id: project.id, key: 'PRJ-1', title: `spec ${tag}`, owner_id: userId, created_by: userId } });
    const task = await prisma.task.create({ data: { tenant_id: tenantId, project_id: project.id, spec_id: spec.id, key: 'PRJ-1.1', title: `task ${tag}`, created_by: userId, assignee_id: userId } });
    await prisma.comment.create({ data: { tenant_id: tenantId, team_id: team.id, entity_type: 'task', entity_id: task.id, created_by: userId, content: `comment ${tag}` } });
    const space = await prisma.kbSpace.create({ data: { tenant_id: tenantId, kind: 'company' } });
    const page = await prisma.kbPage.create({
      data: { tenant_id: tenantId, space_id: space.id, position: 'a0', short_id: `k${tag}`, title: `Page ${tag}`, content_md: 'body', created_by: userId, updated_by: userId },
    });
    await prisma.attachment.create({
      data: { tenant_id: tenantId, team_id: team.id, entity_type: 'task', entity_id: task.id, storage_path: `${tenantId}/task/${task.id}/${tag}.txt`, filename: `${tag}.txt`, mime_type: 'text/plain', size_bytes: 1, created_by: userId },
    });
    await prisma.kbAttachment.create({
      data: { tenant_id: tenantId, page_id: page.id, storage_key: `kb/${tenantId}/${page.id}/ready/${tag}`, filename: `${tag}.pdf`, mime_type: 'application/pdf', size_bytes: 2, created_by: userId },
    });
    await prisma.authPat.create({ data: { user_id: userId, name: `pat-${tag}`, prefix: `PFX${tag}`, hash: `HASH${tag}` } });
    await prisma.passkey.create({
      data: {
        user_id: userId, rp_id: 'app.example.test', credential_id: `CREDENTIAL${tag}`, public_key: Buffer.from(`PUBLIC${tag}`), counter: 7n, transports: ['internal'],
        device_type: 'multiDevice', backed_up: true, name: `passkey-${tag}`, created_at: new Date('2027-01-02T10:00:00Z'), last_used_at: new Date('2027-01-03T10:00:00Z'),
      },
    });
    await prisma.userLlmProvider.create({ data: { user_id: userId, provider: 'openai', api_key_encrypted: `KEY${tag}` } });
    await prisma.memory.create({ data: { user_id: userId, title: `memory ${tag}`, content: 'c', tenant_id: tenantId } });
    // agent_runs.last_seq is a BigInt; an OAuth artifact of the user must stay out of the export
    const now = new Date();
    const grantId = await seedGrant(prisma, tracker, { userId, tenantId, createdAt: now, expiresAt: new Date(now.getTime() + 86_400_000) });
    const credential = await seedCredentialWithToken(prisma, { userId, tenantId, grantId, createdAt: now });
    await prisma.agentRun.create({
      data: {
        id: randomUUID(), tenant_id: tenantId, user_id: userId, hook_credential_id: credential.id, agent_kind: 'claude-code',
        client_session_hash: createHash('sha256').update(tag).digest('hex'), short_id: 'abcd1234', state: 'working', state_since: now,
        started_at: now, last_event_at: now, received_at: now, gates: [], last_seq: 9007199254740993n, event_window_started_at: now,
        event_window_count: 0, created_at: now,
      },
    });
    await prisma.oAuthProviderArtifact.create({
      data: { model: 'Interaction', id_hash: createHash('sha256').update(`int-${tag}`).digest('hex'), payload_ciphertext: `CIPHER${tag}`, interaction_user_id: userId },
    });
    return { ...m, taskId: task.id, tag };
  }

  const scan = (doc: ExportDocument) => JSON.stringify(doc);

  it('AC-15/16/18/19: populated owner exports own data and tenant content, no secrets, nothing of another user', async () => {
    const a = await seedAccount(`aa${randomUUID().slice(0, 6)}`);
    const b = await seedAccount(`bb${randomUUID().slice(0, 6)}`);
    const doc = await service.build(a.userId); // build() JSON.parses the streamed text: invalid JSON would throw here
    const text = scan(doc);

    expect(doc.meta).toEqual(expect.objectContaining({ userId: a.userId, version: 1, tenantIds: [a.tenantId] }));
    expect(doc.user).toEqual(expect.objectContaining({ id: a.userId, email: a.email }));
    expect(text).toContain(`memory ${a.tag}`);
    expect(text).toContain(`task ${a.tag}`);
    expect(text).toContain(`comment ${a.tag}`);
    expect(text).toContain(`Page ${a.tag}`);
    expect(doc.tenant.agent_runs).toEqual([expect.objectContaining({ last_seq: '9007199254740993' })]);
    expect(doc.personal).not.toHaveProperty('oauth_provider_artifacts');
    expect(text).not.toContain(`CIPHER${a.tag}`);
    expect(doc.personal.auth_pats).toEqual([expect.objectContaining({ name: `pat-${a.tag}` })]);

    // ALY-404 AC-23: name and dates of a passkey, never its key or identifier
    expect(doc.personal.passkeys).toEqual([
      expect.objectContaining({ name: `passkey-${a.tag}`, created_at: '2027-01-02T10:00:00.000Z', last_used_at: '2027-01-03T10:00:00.000Z' }),
    ]);
    for (const key of ['credential_id', 'public_key']) expect(doc.personal.passkeys[0]).not.toHaveProperty(key);
    expect(text).not.toContain(`CREDENTIAL${a.tag}`);

    // AC-15: secret values and key names
    for (const secret of [`HASH${a.tag}`, `PFX${a.tag}`, `KEY${a.tag}`]) expect(text).not.toContain(secret);
    for (const key of ['api_key_encrypted', 'token_hash', 'code_hash', 'payload_ciphertext', 'embedding', 'embedding_v2', 'search_vector', 'tsv']) {
      expect(text).not.toContain(`"${key}"`);
    }
    expect(doc.personal.auth_pats[0]).not.toHaveProperty('hash');
    expect(doc.personal.auth_pats[0]).not.toHaveProperty('prefix');

    // AC-16: metadata and a 60 s URL, no storage path
    expect(doc.attachments).toHaveLength(2);
    expect(doc.attachments.every((x) => x.expiresInSeconds === 60 && x.downloadUrl?.startsWith('https://signed.invalid/'))).toBe(true);
    expect(signed.map((s) => s[2])).toEqual([60, 60]);
    expect(text).not.toContain('storage_path');

    // AC-19: nothing of B (ids, emails, text)
    for (const needle of [b.userId, b.tenantId, b.email, b.tag]) expect(text).not.toContain(needle);
  });

  it('AC-18: a tenant that has another live member is not exported (personal data still is)', async () => {
    const a = await seedAccount(`sh${randomUUID().slice(0, 6)}`);
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({
      data: { tenant_id: a.tenantId, user_id: other.userId, email: other.email, name: 'Other', status: 'active' },
    });
    const doc = await service.build(a.userId);
    expect(doc.meta.tenantIds).toEqual([]);
    expect(doc.attachments).toEqual([]);
    expect(scan(doc)).not.toContain(`task ${a.tag}`);
    expect(scan(doc)).toContain(`memory ${a.tag}`);
    expect(scan(doc)).not.toContain(other.email);
  });
});
