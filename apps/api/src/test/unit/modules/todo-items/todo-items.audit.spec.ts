import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { AUDITABLE_KEY } from '../../../../modules/audit/decorators/auditable.decorator.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsModule } from '../../../../modules/todo-items/todo-items.module.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { prismaErrorSummary } from '../../../../modules/todo-items/todo-errors.js';

/**
 * ALY-144.7 (BR-09, AC-15): a todo mutation writes nothing to audit logs or project activity feeds, and a failing
 * write logs only the Prisma code and meta.target.
 */
const MODULE_DIR = join(__dirname, '../../../../modules/todo-items');

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );

describe('todo-items audit and activity (AC-15, BR-09)', () => {
  it('no controller handler carries Auditable metadata', () => {
    const proto = TodoItemsController.prototype as unknown as Record<string, unknown>;
    const handlers = Object.getOwnPropertyNames(TodoItemsController.prototype).filter(
      (m) => m !== 'constructor' && typeof proto[m] === 'function',
    );
    expect(handlers.length).toBeGreaterThanOrEqual(13);
    for (const name of handlers) {
      expect([name, Reflect.getMetadata(AUDITABLE_KEY, proto[name] as object)]).toEqual([name, undefined]);
    }
    expect(Reflect.getMetadata(AUDITABLE_KEY, TodoItemsController)).toBeUndefined();
  });

  it('the module imports no audit or activity module', () => {
    const imports: Array<{ name?: string }> = Reflect.getMetadata('imports', TodoItemsModule) ?? [];
    expect(imports.map((m) => m?.name)).not.toEqual(expect.arrayContaining([expect.stringMatching(/audit|activity/i)]));
  });

  it('no source file of the module imports from the audit, activity or comments modules', () => {
    const offenders = sourceFiles(MODULE_DIR).filter((file) =>
      /^\s*import[^;]*from\s+['"][^'"]*\/(audit|activity|comments)[^'"]*['"]/m.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  describe('a failing write logs only the Prisma code and meta.target', () => {
    const SECRET = 'SECRET-TITLE-4f1c';
    const prismaFailure = () =>
      Object.assign(new Error(`Invalid \`prisma.todoItem.create()\` invocation: data: { title: "${SECRET}", content: "${SECRET}" }`), {
        name: 'PrismaClientKnownRequestError',
        code: 'P2003',
        meta: { target: ['todo_items_user_id_fkey'], title: SECRET },
      });
    let spies: jest.SpyInstance[];
    const logged = () => spies.flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c)));

    beforeEach(() => {
      spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation());
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    const build = () => {
      const failing = jest.fn().mockRejectedValue(prismaFailure());
      const repo: any = {
        create: failing, update: failing, remove: failing, updateStatus: failing, updatePriority: failing,
        findAll: failing, getStats: failing,
        findOne: jest.fn().mockResolvedValue({ id: 'todo-1', user_id: 'u', status: 'pending', tags: [], title: SECRET }),
      };
      return new TodoItemsService(repo);
    };

    it.each([
      ['create', (s: TodoItemsService) => s.create('u', { title: SECRET, content: SECRET })],
      ['update', (s: TodoItemsService) => s.update('u', 'todo-1', { title: SECRET })],
      ['updateStatus', (s: TodoItemsService) => s.updateStatus('u', 'todo-1', 'completed' as any)],
      ['remove', (s: TodoItemsService) => s.remove('u', 'todo-1')],
      ['search', (s: TodoItemsService) => s.search('u', SECRET)],
    ])('%s: the log has the code and target, the thrown error has no content', async (_name, call) => {
      const error: any = await call(build()).catch((e) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect(JSON.stringify([error.message, error.getResponse()])).not.toContain(SECRET);
      const lines = logged();
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join('\n')).toContain('P2003');
      expect(lines.join('\n')).toContain('todo_items_user_id_fkey');
      expect(lines.join('\n')).not.toContain(SECRET);
    });
  });

  describe('prismaErrorSummary', () => {
    it('recognises Prisma errors by code or class and nothing else', () => {
      expect(prismaErrorSummary({ code: 'P2002', meta: { target: ['a', 'b'] } })).toEqual({ code: 'P2002', target: 'a,b' });
      expect(prismaErrorSummary({ name: 'PrismaClientValidationError' })).toEqual({ code: 'unknown', target: 'none' });
      expect(prismaErrorSummary(new Error('x'))).toBeNull();
      expect(prismaErrorSummary({ code: 'ECONNRESET' })).toBeNull();
      expect(prismaErrorSummary(null)).toBeNull();
    });

    it('strips anything but identifier characters from the target', () => {
      expect(prismaErrorSummary({ code: 'P2002', meta: { target: 'a b"; DROP' } })).toEqual({ code: 'P2002', target: 'abDROP' });
    });
  });
});
