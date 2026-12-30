/**
 * Spec Service (contract §6.3). Transitions use the API route names (`back-to-draft`, `remove-approval`).
 */

import api from './api'
import { buildQuery, enc, extractData, extractPage, fetchAllPages } from './projects-api'
import { BOARD_PAGE_LIMIT } from '@/lib/projects/constants'
import type {
  ApproveSpecDto,
  CreateSpecDto,
  Paginated,
  SpecAction,
  SpecAnchor,
  SpecCoverage,
  SpecDependencies,
  SpecDetail,
  SpecDiff,
  SpecFilterDto,
  SpecReasonDto,
  SpecReviewer,
  SpecSummary,
  SpecTransitionResult,
  SpecVersion,
  SpecVersionSummary,
  UpdateSpecDto,
} from '@/types/projects.types'

/** Body per action: `submit` and `remove-approval` reject extra fields (400), so they send `{}`. */
export type SpecTransitionBody = ApproveSpecDto | SpecReasonDto

class SpecService {
  /** One page; `signal` cancels it when the query it belongs to is superseded (ALY-179). */
  async listPage(filters: SpecFilterDto = {}, options: { signal?: AbortSignal } = {}): Promise<Paginated<SpecSummary>> {
    const url = `/api/specs${buildQuery(filters)}`
    const response = options.signal ? await api.get(url, { signal: options.signal }) : await api.get(url)
    return extractPage<SpecSummary>(response)
  }

  /** All pages (limit 200); a failed page rejects the whole load with the original error. */
  async list(filters: SpecFilterDto = {}): Promise<SpecSummary[]> {
    return fetchAllPages((offset) => this.listPage({ ...filters, limit: BOARD_PAGE_LIMIT, offset }))
  }

  async get(idOrKey: string): Promise<SpecDetail> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}`)
    return extractData<SpecDetail>(response)
  }

  async create(dto: CreateSpecDto): Promise<SpecDetail> {
    const response = await api.post('/api/specs', dto)
    return extractData<SpecDetail>(response)
  }

  /** Sends `change_note` when present (required for `in_progress` content edits, D-27). */
  async update(idOrKey: string, dto: UpdateSpecDto): Promise<SpecDetail> {
    const response = await api.patch(`/api/specs/${enc(idOrKey)}`, dto)
    return extractData<SpecDetail>(response)
  }

  async transition(idOrKey: string, action: SpecAction, body: SpecTransitionBody = {}): Promise<SpecTransitionResult> {
    const payload = action === 'submit' || action === 'remove-approval' ? {} : body
    const response = await api.post(`/api/specs/${enc(idOrKey)}/${action}`, payload)
    return extractData<SpecTransitionResult>(response)
  }

  async versions(idOrKey: string): Promise<SpecVersionSummary[]> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/versions`)
    return extractData<SpecVersionSummary[]>(response) ?? []
  }

  async version(idOrKey: string, version: number): Promise<SpecVersion> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/versions/${version}`)
    return extractData<SpecVersion>(response)
  }

  async diff(idOrKey: string, from: number, to: number): Promise<SpecDiff> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/versions/${from}/diff/${to}`)
    return extractData<SpecDiff>(response)
  }

  async revert(idOrKey: string, version: number, changeNote?: string): Promise<SpecDetail> {
    const body = changeNote ? { change_note: changeNote } : {}
    const response = await api.post(`/api/specs/${enc(idOrKey)}/versions/${version}/revert`, body)
    return extractData<SpecDetail>(response)
  }

  async reviewers(idOrKey: string): Promise<SpecReviewer[]> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/reviewers`)
    return extractData<SpecReviewer[]>(response) ?? []
  }

  async addReviewers(idOrKey: string, userIds: string[]): Promise<SpecReviewer[]> {
    const response = await api.post(`/api/specs/${enc(idOrKey)}/reviewers`, { user_ids: userIds })
    return extractData<SpecReviewer[]>(response) ?? []
  }

  async removeReviewer(idOrKey: string, userId: string): Promise<SpecReviewer[]> {
    const response = await api.delete(`/api/specs/${enc(idOrKey)}/reviewers/${enc(userId)}`)
    return extractData<SpecReviewer[]>(response) ?? []
  }

  async anchors(idOrKey: string, includeDeprecated = false): Promise<SpecAnchor[]> {
    const query = includeDeprecated ? buildQuery({ include_deprecated: true }) : ''
    const response = await api.get(`/api/specs/${enc(idOrKey)}/anchors${query}`)
    return extractData<SpecAnchor[]>(response) ?? []
  }

  async coverage(idOrKey: string): Promise<SpecCoverage> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/coverage`)
    return extractData<SpecCoverage>(response)
  }

  async dependencies(idOrKey: string): Promise<SpecDependencies> {
    const response = await api.get(`/api/specs/${enc(idOrKey)}/dependencies`)
    return extractData<SpecDependencies>(response)
  }

  async addDependency(idOrKey: string, dependsOnSpecId: string): Promise<SpecDependencies> {
    const response = await api.post(`/api/specs/${enc(idOrKey)}/dependencies`, { depends_on_spec_id: dependsOnSpecId })
    return extractData<SpecDependencies>(response)
  }

  async removeDependency(idOrKey: string, dependsOnSpecId: string): Promise<SpecDependencies> {
    const response = await api.delete(`/api/specs/${enc(idOrKey)}/dependencies/${enc(dependsOnSpecId)}`)
    return extractData<SpecDependencies>(response)
  }
}

export const specService = new SpecService()
