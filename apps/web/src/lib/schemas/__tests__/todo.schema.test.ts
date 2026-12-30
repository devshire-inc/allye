// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  TodoStatusSchema,
  TodoPrioritySchema,
  TodoCategorySchema,
  CreateTodoSchema,
  UpdateTodoSchema,
  UpdateTodoStatusSchema,
  TodoFilterSchema,
} from '../todo.schema'

// ---------------------------------------------------------------------------
// Enum schemas
// ---------------------------------------------------------------------------

describe('TodoStatusSchema', () => {
  it.each(['pending', 'in_progress', 'completed', 'cancelled'])('should accept "%s"', (val) => {
    expect(TodoStatusSchema.safeParse(val).success).toBe(true)
  })

  it('should reject invalid status', () => {
    expect(TodoStatusSchema.safeParse('done').success).toBe(false)
  })
})

describe('TodoPrioritySchema', () => {
  it.each(['low', 'medium', 'high', 'urgent'])('should accept "%s"', (val) => {
    expect(TodoPrioritySchema.safeParse(val).success).toBe(true)
  })

  it('should reject "critical" (not in todo priorities)', () => {
    expect(TodoPrioritySchema.safeParse('critical').success).toBe(false)
  })
})

describe('TodoCategorySchema', () => {
  it.each(['work', 'personal', 'study', 'health', 'finance', 'shopping', 'travel', 'other'])(
    'should accept "%s"',
    (val) => {
      expect(TodoCategorySchema.safeParse(val).success).toBe(true)
    }
  )

  it('should reject invalid category', () => {
    expect(TodoCategorySchema.safeParse('hobby').success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// CreateTodoSchema
// ---------------------------------------------------------------------------

describe('CreateTodoSchema', () => {
  it('should accept minimal valid input', () => {
    const r = CreateTodoSchema.safeParse({ title: 'Buy milk' })
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.data.status).toBe('pending')
      expect(r.data.priority).toBe('medium')
    }
  })

  it('should accept full valid input', () => {
    const r = CreateTodoSchema.safeParse({
      title: 'Complete project',
      description: 'Finish all tasks',
      status: 'in_progress',
      priority: 'high',
      category: 'work',
      tags: ['important'],
      dueDate: '2025-12-31',
    })
    expect(r.success).toBe(true)
  })

  it('should accept ISO datetime dueDate', () => {
    const r = CreateTodoSchema.safeParse({
      title: 'Test',
      dueDate: '2025-12-31T00:00:00Z',
    })
    expect(r.success).toBe(true)
  })

  it('should reject missing title', () => {
    expect(CreateTodoSchema.safeParse({}).success).toBe(false)
  })

  it('should reject empty title', () => {
    expect(CreateTodoSchema.safeParse({ title: '' }).success).toBe(false)
  })

  it('should reject invalid dueDate format', () => {
    const r = CreateTodoSchema.safeParse({ title: 'Test', dueDate: 'not-a-date' })
    expect(r.success).toBe(false)
  })

  it('should reject category exceeding 100 chars', () => {
    const r = CreateTodoSchema.safeParse({ title: 'Test', category: 'a'.repeat(101) })
    expect(r.success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// UpdateTodoSchema
// ---------------------------------------------------------------------------

describe('UpdateTodoSchema', () => {
  it('should accept empty object (all optional)', () => {
    expect(UpdateTodoSchema.safeParse({}).success).toBe(true)
  })

  it('should accept partial update', () => {
    const r = UpdateTodoSchema.safeParse({ title: 'Updated', priority: 'urgent' })
    expect(r.success).toBe(true)
  })

  it('should accept null dueDate (to clear)', () => {
    const r = UpdateTodoSchema.safeParse({ dueDate: null })
    expect(r.success).toBe(true)
  })

  it('should reject invalid dueDate string', () => {
    const r = UpdateTodoSchema.safeParse({ dueDate: 'bad-date' })
    expect(r.success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// UpdateTodoStatusSchema
// ---------------------------------------------------------------------------

describe('UpdateTodoStatusSchema', () => {
  it('should accept valid status', () => {
    const r = UpdateTodoStatusSchema.safeParse({ status: 'completed' })
    expect(r.success).toBe(true)
  })

  it('should reject missing status', () => {
    expect(UpdateTodoStatusSchema.safeParse({}).success).toBe(false)
  })

  it('should reject invalid status', () => {
    expect(UpdateTodoStatusSchema.safeParse({ status: 'done' }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// TodoFilterSchema
// ---------------------------------------------------------------------------

describe('TodoFilterSchema', () => {
  it('should accept empty filter', () => {
    expect(TodoFilterSchema.safeParse({}).success).toBe(true)
  })

  it('should accept full filter', () => {
    const r = TodoFilterSchema.safeParse({
      status: ['pending', 'in_progress'],
      priority: ['high'],
      category: ['work'],
      tags: ['important'],
      search: 'test',
      dueDate: { from: '2025-01-01', to: '2025-12-31' },
    })
    expect(r.success).toBe(true)
  })

  it('should reject search exceeding 200 chars', () => {
    expect(TodoFilterSchema.safeParse({ search: 'a'.repeat(201) }).success).toBe(false)
  })

  it('should reject invalid status in array', () => {
    expect(TodoFilterSchema.safeParse({ status: ['invalid'] }).success).toBe(false)
  })

  it('should reject invalid priority in array', () => {
    expect(TodoFilterSchema.safeParse({ priority: ['invalid'] }).success).toBe(false)
  })
})
