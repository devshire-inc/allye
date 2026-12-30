/**
 * Epic Service (contract §6.2). Status is calculated by the API; only cancel/reopen are manual. No delete (D-21).
 */

import api from './api'
import { buildQuery, enc, extractData, extractPage, fetchAllPages } from './projects-api'
import { BOARD_PAGE_LIMIT } from '@/lib/projects/constants'
import type {
  CreateEpicDto,
  Epic,
  EpicCancelResult,
  EpicDetail,
  EpicFilterDto,
  EpicReasonDto,
  Paginated,
  UpdateEpicDto,
} from '@/types/projects.types'

class EpicService {
  async listPage(filters: EpicFilterDto): Promise<Paginated<Epic>> {
    const response = await api.get(`/api/epics${buildQuery(filters)}`)
    return extractPage<Epic>(response)
  }

  /** All pages of a project's epics; a failed page rejects the whole load with the original error. */
  async list(filters: EpicFilterDto): Promise<Epic[]> {
    return fetchAllPages((offset) => this.listPage({ ...filters, limit: BOARD_PAGE_LIMIT, offset }))
  }

  async get(idOrKey: string): Promise<EpicDetail> {
    const response = await api.get(`/api/epics/${enc(idOrKey)}`)
    return extractData<EpicDetail>(response)
  }

  async create(dto: CreateEpicDto): Promise<Epic> {
    const response = await api.post('/api/epics', dto)
    return extractData<Epic>(response)
  }

  async update(idOrKey: string, dto: UpdateEpicDto): Promise<Epic> {
    const response = await api.patch(`/api/epics/${enc(idOrKey)}`, dto)
    return extractData<Epic>(response)
  }

  async cancel(idOrKey: string, dto: EpicReasonDto = {}): Promise<EpicCancelResult> {
    const response = await api.post(`/api/epics/${enc(idOrKey)}/cancel`, dto)
    return extractData<EpicCancelResult>(response)
  }

  async reopen(idOrKey: string, dto: EpicReasonDto = {}): Promise<Epic> {
    const response = await api.post(`/api/epics/${enc(idOrKey)}/reopen`, dto)
    return extractData<Epic>(response)
  }
}

export const epicService = new EpicService()
