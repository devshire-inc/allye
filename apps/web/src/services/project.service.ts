/**
 * Project Service — Projects + Apps + overview + task graph (contract §6.1).
 * `:id` accepts UUID or key; `:appId` accepts UUID or app name. No delete (D-21, D-32).
 */

import api from './api'
import { buildQuery, enc, extractData, extractPage, fetchAllPages } from './projects-api'
import { BOARD_PAGE_LIMIT } from '@/lib/projects/constants'
import type {
  CreateProjectAppDto,
  CreateProjectDto,
  Paginated,
  Project,
  ProjectApp,
  ProjectAppFilterDto,
  ProjectFilterDto,
  ProjectOverview,
  ProjectSummary,
  TaskGraph,
  TaskGraphFilterDto,
  UpdateProjectAppDto,
  UpdateProjectDto,
} from '@/types/projects.types'

class ProjectService {
  async listPage(filters: ProjectFilterDto = {}): Promise<Paginated<ProjectSummary>> {
    const response = await api.get(`/api/projects${buildQuery(filters)}`)
    return extractPage<ProjectSummary>(response)
  }

  /** All pages; a failed page rejects the whole load with the original error. */
  async list(filters: ProjectFilterDto = {}): Promise<ProjectSummary[]> {
    return fetchAllPages((offset) => this.listPage({ ...filters, limit: BOARD_PAGE_LIMIT, offset }))
  }

  async get(idOrKey: string): Promise<Project> {
    const response = await api.get(`/api/projects/${enc(idOrKey)}`)
    return extractData<Project>(response)
  }

  async create(dto: CreateProjectDto): Promise<Project> {
    const response = await api.post('/api/projects', dto)
    return extractData<Project>(response)
  }

  async update(idOrKey: string, dto: UpdateProjectDto): Promise<Project> {
    const response = await api.patch(`/api/projects/${enc(idOrKey)}`, dto)
    return extractData<Project>(response)
  }

  async archive(idOrKey: string): Promise<Project> {
    const response = await api.post(`/api/projects/${enc(idOrKey)}/archive`)
    return extractData<Project>(response)
  }

  async unarchive(idOrKey: string): Promise<Project> {
    const response = await api.post(`/api/projects/${enc(idOrKey)}/unarchive`)
    return extractData<Project>(response)
  }

  async overview(idOrKey: string): Promise<ProjectOverview> {
    const response = await api.get(`/api/projects/${enc(idOrKey)}/overview`)
    return extractData<ProjectOverview>(response)
  }

  async taskGraph(idOrKey: string, filters: TaskGraphFilterDto = {}): Promise<TaskGraph> {
    const response = await api.get(`/api/projects/${enc(idOrKey)}/task-graph${buildQuery(filters)}`)
    return extractData<TaskGraph>(response) ?? { nodes: [], edges: [] }
  }

  /** Non-archived apps unless `include_archived` is requested (D-32). */
  async listApps(idOrKey: string, filters: ProjectAppFilterDto = {}): Promise<ProjectApp[]> {
    const query = filters.include_archived ? buildQuery({ include_archived: true }) : ''
    const response = await api.get(`/api/projects/${enc(idOrKey)}/apps${query}`)
    return extractPage<ProjectApp>(response).items
  }

  async createApp(idOrKey: string, dto: CreateProjectAppDto): Promise<ProjectApp> {
    const response = await api.post(`/api/projects/${enc(idOrKey)}/apps`, dto)
    return extractData<ProjectApp>(response)
  }

  async updateApp(idOrKey: string, appIdOrName: string, dto: UpdateProjectAppDto): Promise<ProjectApp> {
    const response = await api.patch(`/api/projects/${enc(idOrKey)}/apps/${enc(appIdOrName)}`, dto)
    return extractData<ProjectApp>(response)
  }

  async archiveApp(idOrKey: string, appIdOrName: string): Promise<ProjectApp> {
    const response = await api.post(`/api/projects/${enc(idOrKey)}/apps/${enc(appIdOrName)}/archive`, {})
    return extractData<ProjectApp>(response)
  }

  async unarchiveApp(idOrKey: string, appIdOrName: string): Promise<ProjectApp> {
    const response = await api.post(`/api/projects/${enc(idOrKey)}/apps/${enc(appIdOrName)}/unarchive`, {})
    return extractData<ProjectApp>(response)
  }
}

export const projectService = new ProjectService()
