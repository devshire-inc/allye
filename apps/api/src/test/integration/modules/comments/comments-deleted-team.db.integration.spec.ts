import { TestingModule } from '@nestjs/testing';
import { ActivityEntityType, ActivityEventType } from '@prisma/client';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { ActivityEventsRepository } from '../../../../modules/activity-events/infrastructure/activity-events.repository.js';
import { CommentsService } from '../../../../modules/comments/comments.service.js';
import { CommentsRepository } from '../../../../modules/comments/infrastructure/comments.repository.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { StorageRepository } from '../../../../modules/storage/storage.repository.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asMember,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';

/**
 * ALY-361 AC-05 and AC-06 on real PostgreSQL with the real services; only the file store and the event stream are
 * stood in. The author still names both teams, like a request that began before the deletion. Old rows of the closed
 * spec carry team B, which stays open: the team of the project decides. A skipped run is never evidence.
 */
// ciOnly
describeDb('comments, activity and files of a deleted team are closed (ALY-361 AC-06)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let comments: CommentsService;
  let activity: ActivityEventsService;
  let storage: StorageService;
  let specId: string;
  let ids: Record<'onSpec' | 'onDocument' | 'openDocument', string>;
  let files: Record<'spec' | 'comment' | 'documentComment' | 'document' | 'openDocument', string>;
  const removed: string[] = [];

  const author = () => asMember(seed, seed.owner, seed.teamA, [seed.teamA, seed.teamB]);
  const manager = () => asMember(seed, seed.manager, seed.teamB, [seed.teamA, seed.teamB]);
  const deleteTeamA = () => prisma.team.update({ where: { id: seed.teamA }, data: { deleted_at: new Date() } });
  const rows = async () => {
    const where = { tenant_id: seed.tenantId };
    const orderBy = { id: 'asc' } as const;
    return {
      comments: await prisma.comment.findMany({ where, orderBy }),
      files: await prisma.attachment.findMany({ where, orderBy }),
      events: await prisma.activityEvent.count({ where }),
    };
  };
  const answer = (run: Promise<unknown>) => run.then(() => 'answered', (error) => error.status);

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    const access = moduleRef.get(ProjectAccessService, { strict: false });
    const stream = { emitEvent: async () => undefined };
    activity = new ActivityEventsService(new ActivityEventsRepository(prisma), stream as never, access);
    const config = { get: (name: string) => (name === 'SUPABASE_URL' ? 'http://127.0.0.1:1' : 'fake') };
    storage = new StorageService(config as never, new StorageRepository(prisma), access, {} as never);
    const bucket = { remove: async (paths: string[]) => (removed.push(...paths), { data: [], error: null }) };
    Object.assign(storage, { supabase: { storage: { from: () => bucket } } });
    comments = new CommentsService(new CommentsRepository(prisma), activity, stream as never, prisma, access, storage);
  });

  beforeEach(async () => {
    removed.length = 0;
    seed = await seedProjectsTenant(prisma);
    const tenant_id = seed.tenantId;
    const created_by = seed.owner;
    const project = await prisma.project.create({ data: { tenant_id, team_id: seed.teamA, name: 'Closed', key: 'CLOSED', created_by } });
    const spec = await prisma.spec.create({
      data: { tenant_id, project_id: project.id, key: 'CLOSED-1', title: 'Secret title', type: 'functional', owner_id: created_by, created_by },
    });
    specId = spec.id;
    const comment = async (entity_type: ActivityEntityType, entity_id: string, team_id: string) =>
      (await prisma.comment.create({ data: { tenant_id, team_id, entity_type, entity_id, content: 'text', created_by } })).id;
    ids = {
      onSpec: await comment(ActivityEntityType.spec, specId, seed.teamB),
      onDocument: await comment(ActivityEntityType.document, 'old-document', seed.teamA),
      openDocument: await comment(ActivityEntityType.document, 'old-document', seed.teamB),
    };
    const file = async (entity_type: string, entity_id: string, team_id: string) =>
      (await prisma.attachment.create({
        data: {
          tenant_id, team_id, entity_type, entity_id, created_by, filename: 'f.png', mime_type: 'image/png', size_bytes: 10,
          storage_path: `${tenant_id}/${entity_type}/${entity_id}/f.png`,
        },
      })).id;
    files = {
      spec: await file('spec', specId, seed.teamB),
      comment: await file('comment', ids.onSpec, seed.teamB),
      documentComment: await file('comment', ids.onDocument, seed.teamA),
      document: await file('document', 'old-document', seed.teamA),
      openDocument: await file('comment', ids.openDocument, seed.teamB),
    };
    for (const team_id of [seed.teamA, seed.teamB]) {
      await prisma.activityEvent.create({
        data: { tenant_id, team_id, entity_type: 'spec', entity_id: specId, user_id: created_by, event_type: ActivityEventType.created },
      });
    }
  });

  afterEach(async () => {
    await prisma.attachment.deleteMany({ where: { tenant_id: seed.tenantId } });
    await cleanupProjectsTenant(prisma, seed);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('every read, change and deletion answers 404 and removes nothing', async () => {
    const target = { entity_type: ActivityEntityType.spec, entity_id: specId } as never;
    await expect(comments.listComments(target, author())).resolves.toHaveLength(1);
    await expect(activity.getActivity(target, manager())).resolves.toHaveLength(2);
    await expect(storage.authorizeAttachmentRead(author(), files.comment)).resolves.toMatchObject({ id: files.comment });
    const before = await rows();

    await deleteTeamA();
    for (const ctx of [author(), manager()]) {
      const requests: Record<string, () => Promise<unknown>> = {
        'list comments': () => comments.listComments(target, ctx),
        'add a comment': () => comments.createComment({ entity_type: 'spec', entity_id: specId, content: 'new' } as never, ctx),
        'read activity': () => activity.getActivity(target, ctx),
        'list files': () => storage.listAttachments(ctx, 'spec', specId),
        'list files of the comment': () => storage.listAttachments(ctx, 'comment', ids.onSpec),
      };
      for (const [name, id] of Object.entries({ onSpec: ids.onSpec, onDocument: ids.onDocument })) {
        requests[`edit ${name}`] = () => comments.updateComment(id, { content: 'changed' } as never, ctx);
        requests[`resolve ${name}`] = () => comments.resolveComment(id, ctx);
        requests[`react ${name}`] = () => comments.toggleReaction(id, '👍', ctx);
        requests[`delete ${name}`] = () => comments.deleteComment(id, ctx);
      }
      for (const name of ['spec', 'comment', 'documentComment', 'document'] as const) {
        requests[`open file ${name}`] = () => storage.authorizeAttachmentRead(ctx, files[name]);
        requests[`delete file ${name}`] = () => storage.deleteAttachment(ctx, files[name]);
      }
      for (const [name, run] of Object.entries(requests)) expect([name, await answer(run())]).toEqual([name, 404]);
    }
    expect(await rows()).toEqual(before);
    expect(removed).toEqual([]);

    // an old comment of an open team, and its file, work as before
    await expect(answer(comments.resolveComment(ids.openDocument, author()))).resolves.toBe('answered');
    await expect(answer(storage.deleteAttachment(author(), files.openDocument))).resolves.toBe('answered');
    expect(removed).toHaveLength(1);
  });

  it('recent activity: none of the deleted team, and no key or title of its items in an open one', async () => {
    const both = [seed.teamA, seed.teamB];
    const recent = (teamId: string) => activity.getRecentTeamActivity(teamId, seed.tenantId, 10, both);
    expect((await recent(seed.teamB)).map((event) => event.item?.title)).toEqual(['Secret title']);

    await deleteTeamA();
    await expect(recent(seed.teamA)).resolves.toEqual([]);
    const open = await recent(seed.teamB);
    expect(open).toHaveLength(1);
    expect(open[0].item).toBeNull();
    expect(JSON.stringify(open)).not.toMatch(/Secret title|CLOSED/);
  });
});
