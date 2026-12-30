import { plainToInstance } from 'class-transformer';
import { UpdateTodoItemDto } from '../../../../../modules/todo-items/dto/update-todo-item.dto.js';
import {
  CreateTodoItemDto,
  TodoStatus,
  TodoPriority,
} from '../../../../../modules/todo-items/dto/create-todo-item.dto.js';

/**
 * Regression for Bug B: a partial PATCH must NOT inject defaults for fields
 * that were not sent. The global ValidationPipe uses transform:true, which
 * runs plainToInstance — so the DTO must not carry class field initializers.
 */
describe('UpdateTodoItemDto (partial update semantics)', () => {
  it('does not inject priority/status/tags when omitted', () => {
    const dto = plainToInstance(UpdateTodoItemDto, { status: 'in_progress' });

    expect(dto.status).toBe('in_progress');
    expect(dto.priority).toBeUndefined();
    expect(dto.tags).toBeUndefined();

    // Only the provided keys survive into the object spread used by the
    // repository (`const { dueDate, ...data } = dto`).
    expect(Object.keys(dto)).toEqual(['status']);
  });

  it('keeps explicitly provided values', () => {
    const dto = plainToInstance(UpdateTodoItemDto, {
      priority: 'high',
      tags: ['x'],
    });

    expect(dto.priority).toBe('high');
    expect(dto.tags).toEqual(['x']);
    expect(dto.status).toBeUndefined();
  });
});

/**
 * CreateTodoItemDto also no longer carries initializers — create defaults
 * come from Prisma (@default). Confirm create input stays sparse so Prisma
 * can apply its own defaults.
 */
describe('CreateTodoItemDto (no field initializers)', () => {
  it('does not pre-fill status/priority/tags from the DTO', () => {
    const dto = plainToInstance(CreateTodoItemDto, {
      title: 'T',
      content: 'C',
    });

    expect(dto.status).toBeUndefined();
    expect(dto.priority).toBeUndefined();
    expect(dto.tags).toBeUndefined();
    // Sanity: enums still import correctly.
    expect(TodoStatus.PENDING).toBe('pending');
    expect(TodoPriority.MEDIUM).toBe('medium');
  });
});
