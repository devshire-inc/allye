/**
 * Task Service (contract §6.4). Transitions: start|stop|submit|request-changes|complete|cancel|reopen. No delete (D-21).
 */

import api from './api'
import { buildQuery, enc, extractData, extractPage, fetchAllPages } from './projects-api'
import { BOARD_PAGE_LIMIT } from '@/lib/projects/constants'
import type {
  BulkCreateTasksDto,
  BulkCreateTasksResult,
  BulkUpdateTasksDto,
  BulkUpdateTasksResult,
  CreateTaskDto,
  Paginated,
  Task,
  TaskAction,
  TaskCommentDto,
  TaskDependencies,
  TaskDetail,
  TaskFilterDto,
  TaskNextFilterDto,
  TaskNextResponse,
  TaskTransitionResult,
  UpdateTaskDto,
} from '@/types/projects.types'

class TaskService {
  /** One page; `signal` cancels it when the query it belongs to is superseded (ALY-179). */
  async listPage(filters: TaskFilterDto = {}, options: { signal?: AbortSignal } = {}): Promise<Paginated<Task>> {
    const url = `/api/tasks${buildQuery(filters)}`
    const response = options.signal ? await api.get(url, { signal: options.signal }) : await api.get(url)
    return extractPage<Task>(response)
  }

  /** All pages (limit 200); a failed page rejects the whole load with the original error. */
  async list(filters: TaskFilterDto = {}): Promise<Task[]> {
    return fetchAllPages((offset) => this.listPage({ ...filters, limit: BOARD_PAGE_LIMIT, offset }))
  }

  /** Next ready task by priority then position (`GET /tasks/next`). */
  async next(filters: TaskNextFilterDto = {}): Promise<TaskNextResponse> {
    const response = await api.get(`/api/tasks/next${buildQuery(filters)}`)
    const data = extractData<TaskNextResponse>(response)
    return { task: data?.task ?? null, reason: data?.reason }
  }

  async get(idOrKey: string): Promise<TaskDetail> {
    const response = await api.get(`/api/tasks/${enc(idOrKey)}`)
    return extractData<TaskDetail>(response)
  }

  async create(dto: CreateTaskDto): Promise<TaskDetail> {
    const response = await api.post('/api/tasks', dto)
    return extractData<TaskDetail>(response)
  }

  /** Not used by the v1 UI; included for completeness. */
  async bulkCreate(specIdOrKey: string, dto: BulkCreateTasksDto): Promise<BulkCreateTasksResult> {
    const response = await api.post(`/api/specs/${enc(specIdOrKey)}/tasks/bulk`, dto)
    return extractData<BulkCreateTasksResult>(response)
  }

  /** `POST /tasks/bulk-update`: per-task results (`ok` or the error of that task). */
  async bulkUpdate(dto: BulkUpdateTasksDto): Promise<BulkUpdateTasksResult> {
    const response = await api.post('/api/tasks/bulk-update', dto)
    const data = extractData<BulkUpdateTasksResult>(response)
    return { results: Array.isArray(data?.results) ? data.results : [] }
  }

  async update(idOrKey: string, dto: UpdateTaskDto): Promise<TaskDetail> {
    const response = await api.patch(`/api/tasks/${enc(idOrKey)}`, dto)
    return extractData<TaskDetail>(response)
  }

  async transition(idOrKey: string, action: TaskAction, body: TaskCommentDto = {}): Promise<TaskTransitionResult> {
    const response = await api.post(`/api/tasks/${enc(idOrKey)}/${action}`, body)
    return extractData<TaskTransitionResult>(response)
  }

  async dependencies(idOrKey: string): Promise<TaskDependencies> {
    const response = await api.get(`/api/tasks/${enc(idOrKey)}/dependencies`)
    return extractData<TaskDependencies>(response)
  }

  async addDependency(idOrKey: string, dependsOnTaskId: string): Promise<TaskDependencies> {
    const response = await api.post(`/api/tasks/${enc(idOrKey)}/dependencies`, { depends_on_task_id: dependsOnTaskId })
    return extractData<TaskDependencies>(response)
  }

  async removeDependency(idOrKey: string, dependsOnTaskId: string): Promise<TaskDependencies> {
    const response = await api.delete(`/api/tasks/${enc(idOrKey)}/dependencies/${enc(dependsOnTaskId)}`)
    return extractData<TaskDependencies>(response)
  }
}

export const taskService = new TaskService()
