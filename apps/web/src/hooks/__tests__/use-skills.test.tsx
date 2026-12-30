import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { SkillResolution, TSkill } from '@/types/skill'
import type { ExportFormat, InternalSkillFilters, InternalSkillScope, ReleasePageView, SkillPage, TSkillCreate, TSkillData, TSkillFork, TSkillImport, TSkillRevision, TSkillUpdate } from '@/types/skills.types'

const canonicalFixtureSource = import.meta.glob('./fixtures/tema-2210-canonical-skill-page.json', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>
const CANONICAL_FIXTURE = JSON.parse(
  canonicalFixtureSource['./fixtures/tema-2210-canonical-skill-page.json'],
) as { filters: InternalSkillFilters; officialPage: SkillPage; mixed: Array<{ id: string }> }

vi.mock('@/services/skills.service', () => ({
  skillsService: {
    list: vi.fn().mockResolvedValue({ skills: [], total: 0 }),
    listAuthorized: vi.fn().mockResolvedValue({ data: [], total: 0, limit: 20, offset: 0 }),
    getById: vi.fn().mockResolvedValue(null),
    resolve: vi.fn().mockResolvedValue({ selected: null, candidates: [], conflict: false }),
    listRevisions: vi.fn().mockResolvedValue([]),
    listReleases: vi.fn().mockResolvedValue({ data: [], total: 0, limit: 20, offset: 0 }),
    createRelease: vi.fn().mockResolvedValue({ release_id: 'release-1' }),
    publishRelease: vi.fn().mockResolvedValue({ release_id: 'release-1' }),
    deprecateRelease: vi.fn().mockResolvedValue({ release_id: 'release-1' }),
    revokeRelease: vi.fn().mockResolvedValue({ release_id: 'release-1' }),
    requestDistributionUpdate: vi.fn().mockResolvedValue({ status: 'pending', distributionId: 'distribution-1' }),
    requestDistributionRollback: vi.fn().mockResolvedValue({ status: 'pending', distributionId: 'rollback-1' }),
    create: vi.fn().mockResolvedValue({ id: '1', name: 'new-skill' }),
    update: vi.fn().mockResolvedValue({ id: '1', name: 'updated' }),
    delete: vi.fn().mockResolvedValue(undefined),
    trash: vi.fn().mockResolvedValue({ id: '1', is_active: false }),
    restoreRevision: vi.fn().mockResolvedValue({ id: '1', name: 'restored', scope: 'personal' }),
    fork: vi.fn().mockResolvedValue({ id: '2', name: 'forked' }),
    forkPersonal: vi.fn().mockResolvedValue({ id: '2', name: 'forked', scope: 'personal', lifecycleStatus: 'draft' }),
    exportSkill: vi.fn().mockResolvedValue('exported'),
    exportMerged: vi.fn().mockResolvedValue('merged'),
    importFromGithub: vi.fn().mockResolvedValue({ id: '3' }),
  },
}))

import { skillsService } from '@/services/skills.service'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import {
  useSkills,
  useAuthorizedSkills,
  usePersonalSkills,
  useSkill,
  useResolveSkill,
  useSkillRevisions,
  useSkillReleases,
  useCreateSkillRelease,
  usePublishSkillRelease,
  useDeprecateSkillRelease,
  useRevokeSkillRelease,
  useSkillDistributionUpdate,
  useRequestDistributionRollback,
  useCreateSkill,
  useUpdateSkill,
  useDeleteSkill,
  useForkSkill,
  useTrashSkill,
  useRestoreSkillRevision,
  useForkPersonalSkill,
  useExportSkill,
  useExportMergedSkills,
  useImportSkillFromGithub,
} from '@/hooks/use-skills'

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('use-skills', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useSkills', () => {
    it('fetches skills list', async () => {
      const data = { skills: [{ id: '1', name: 'Skill A' }], total: 1 }
      vi.mocked(skillsService.list).mockResolvedValueOnce(data as unknown as TSkillData)

      const { result } = renderHook(() => useSkills(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(skillsService.list).toHaveBeenCalledWith({})
      expect(result.current.data).toEqual(data)
    })

    it('passes filters to service', async () => {
      vi.mocked(skillsService.list).mockResolvedValueOnce({ skills: [], total: 0 } as unknown as TSkillData)

      const filters = { category: 'coding' } as unknown as Partial<InternalSkillFilters>
      renderHook(() => useSkills(filters), { wrapper: createWrapper() })

      await waitFor(() => expect(skillsService.list).toHaveBeenCalledWith(filters))
    })
  })

  describe('useAuthorizedSkills', () => {
    it('forwards owner aliases and server ordering through usePersonalSkills', async () => {
      vi.mocked(skillsService.listAuthorized).mockResolvedValueOnce({ data: [], total: 0, limit: 20, offset: 0 })

      renderHook(() => usePersonalSkills({ owner: 'team-1', orderBy: 'updated_at' }), { wrapper: createWrapper() })

      await waitFor(() => expect(skillsService.listAuthorized).toHaveBeenCalledWith(expect.objectContaining({
        owner: 'team-1', orderBy: 'updated_at',
      }), expect.any(AbortSignal)))
    })

    it('transports a persisted marketplace scope to the API service without local normalization', async () => {
      vi.mocked(skillsService.listAuthorized).mockResolvedValueOnce({ data: [], total: 0, limit: 20, offset: 0 })

      renderHook(() => usePersonalSkills({ scope: 'marketplace' as unknown as InternalSkillScope }), { wrapper: createWrapper() })

      await waitFor(() => expect(skillsService.listAuthorized).toHaveBeenCalledWith(expect.objectContaining({ scope: 'marketplace' }), expect.any(AbortSignal)))
    })

    it('forwards the canonical filters and preserves the API page envelope', async () => {
      const page: SkillPage = CANONICAL_FIXTURE.officialPage
      vi.mocked(skillsService.listAuthorized).mockResolvedValueOnce(page)

      const { result } = renderHook(() => useAuthorizedSkills({
        ...CANONICAL_FIXTURE.filters,
      }), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(skillsService.listAuthorized).toHaveBeenCalledWith(expect.objectContaining({
        scope: CANONICAL_FIXTURE.filters.scope,
        category: CANONICAL_FIXTURE.filters.category,
        ownerId: CANONICAL_FIXTURE.filters.ownerId,
        lifecycle: CANONICAL_FIXTURE.filters.lifecycle,
        runtime: CANONICAL_FIXTURE.filters.runtime,
        query: CANONICAL_FIXTURE.filters.query,
        limit: CANONICAL_FIXTURE.filters.limit,
        offset: 0,
        orderBy: CANONICAL_FIXTURE.filters.orderBy,
      }), expect.any(AbortSignal))
      expect(result.current.data?.pages[0]).toEqual(page)
    })

    it('uses total and offset for the next page without duplicate rows', async () => {
      const first: SkillPage = { data: [{ id: 'first' } as SkillPage['data'][number]], total: 2, limit: 1, offset: 0 }
      const second: SkillPage = { data: [{ id: 'second' } as SkillPage['data'][number]], total: 2, limit: 1, offset: 1 }
      vi.mocked(skillsService.listAuthorized)
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second)

      const { result } = renderHook(() => useAuthorizedSkills({ limit: 1 }), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      await act(async () => { await result.current.fetchNextPage() })
      await waitFor(() => expect(result.current.data?.pages).toHaveLength(2))

      expect(skillsService.listAuthorized).toHaveBeenNthCalledWith(1, expect.objectContaining({ limit: 1, offset: 0 }), expect.any(AbortSignal))
      expect(skillsService.listAuthorized).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, offset: 1 }), expect.any(AbortSignal))
      expect(result.current.data?.pages).toEqual([first, second])
    })

    it('aborts the previous query after two rapid search changes', async () => {
      vi.useFakeTimers()
      try {
        const requests: Array<{ query?: string; signal?: AbortSignal }> = []
        vi.mocked(skillsService.listAuthorized).mockImplementation((filters, signal) => {
          requests.push({ query: filters.query, signal })
          return new Promise((resolve) => {
            signal?.addEventListener('abort', () => resolve({ data: [], total: 0, limit: 20, offset: 0 }), { once: true })
          })
        })

        const { rerender } = renderHook(({ query }: { query: string }) => useAuthorizedSkills({ query, limit: 20 }), {
          initialProps: { query: 'first' },
          wrapper: createWrapper(),
        })
        await act(async () => { await Promise.resolve() })
        rerender({ query: 'second' })
        rerender({ query: 'latest' })
        await act(async () => { await vi.advanceTimersByTimeAsync(300) })
        await act(async () => { await Promise.resolve() })

        expect(requests.map((request) => request.query)).toEqual(['first', 'latest'])
        expect(requests[0]?.signal?.aborted).toBe(true)
        expect(requests[1]?.query).toBe('latest')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('useResolveSkill', () => {
    it('resolves a skill by slug and keeps the API resolution contract', async () => {
      const resolvedSkill: TSkill = {
        id: '1',
        name: 'Deploy',
        slug: 'deploy',
        content: '',
        scope: 'team',
        category: 'other',
        version: '1.0',
        authorId: 'author-1',
        isActive: true,
        downloads: 0,
        rating: 0,
        ratingCount: 0,
        forkCount: 0,
        installCount: 0,
        sourceType: 'custom',
        sourceRepo: null,
        sourcePath: null,
        sourceCommit: null,
        sourceUrl: null,
        importedAt: null,
        supportedAgents: [],
        createdAt: '',
        updatedAt: '',
        teamId: 'team-1',
      }
      const resolution: SkillResolution = {
        selected: resolvedSkill,
        candidates: [resolvedSkill],
        scope: 'team',
        owner: { type: 'team', id: 'team-1' },
        rule: 'team > organization > personal',
        reason: 'selected',
        conflict: false,
      }
      vi.mocked(skillsService.resolve).mockResolvedValueOnce(resolution)

      const { result } = renderHook(() => useResolveSkill('deploy'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(skillsService.resolve).toHaveBeenCalledWith('deploy')
      expect(result.current.data).toEqual(resolution)
    })
  })

  describe('useSkill', () => {
    it('fetches a single skill by id', async () => {
      const skill = { id: '1', name: 'Skill A' }
      vi.mocked(skillsService.getById).mockResolvedValueOnce(skill as TSkill)

      const { result } = renderHook(() => useSkill('1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(skillsService.getById).toHaveBeenCalledWith('1')
      expect(result.current.data).toEqual(skill)
    })

    it('does not fetch when id is undefined', async () => {
      renderHook(() => useSkill(undefined), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(skillsService.getById).not.toHaveBeenCalled()
    })
  })

  describe('useSkillRevisions', () => {
    it('fetches normalized revision history for a skill', async () => {
      const revisions = [{ id: 'rev-1', status: 'approved', isCurrent: true }]
      vi.mocked(skillsService.listRevisions).mockResolvedValueOnce(revisions as unknown as TSkillRevision[])

      const { result } = renderHook(() => useSkillRevisions('skill-1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(skillsService.listRevisions).toHaveBeenCalledWith('skill-1')
      expect(result.current.data).toEqual(revisions)
    })
  })

  describe('useSkillReleases', () => {
    it('fetches an API-ordered release page with caller filters unchanged', async () => {
      const page: ReleasePageView = {
        data: [
          { release_id: 'release-2', skill_id: 'skill-1', version: '2.0.0', content_hash: 'sha256:two', status: 'revoked', author_id: 'author-2', created_at: '2026-09-02T00:00:00Z', changelog: 'Security release', reason: 'Compromised', revoked_at: '2026-09-03T00:00:00Z', reason_at: '2026-09-03T00:00:00Z' },
          { release_id: 'release-1', skill_id: 'skill-1', version: '1.0.0', content_hash: 'sha256:one', status: 'published', author_id: 'author-1', created_at: '2026-09-01T00:00:00Z', changelog: 'Initial release', reason: null, published_at: '2026-09-01T00:00:00Z' },
        ], total: 2, limit: 2, offset: 0,
      }
      vi.mocked(skillsService.listReleases).mockResolvedValueOnce(page)

      const { result } = renderHook(() => useSkillReleases('skill-1', { status: 'revoked', limit: 2, offset: 0 }), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(skillsService.listReleases).toHaveBeenCalledWith('skill-1', { status: 'revoked', limit: 2, offset: 0 })
      expect(result.current.data).toEqual(page)
    })

    it('does not call the API without a skill ID', async () => {
      renderHook(() => useSkillReleases(undefined), { wrapper: createWrapper() })

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(skillsService.listReleases).not.toHaveBeenCalled()
    })
  })

  describe('release mutations', () => {
    it('forwards canonical release ids and invalidates through API-owned transport hooks', async () => {
      const { result } = renderHook(() => ({
        create: useCreateSkillRelease(), publish: usePublishSkillRelease(),
        deprecate: useDeprecateSkillRelease(), revoke: useRevokeSkillRelease(),
      }), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.create.mutateAsync({ skillId: 'skill-1', input: { content: '# Draft' } })
        await result.current.publish.mutateAsync({ skillId: 'skill-1', input: { releaseId: 'release-1', version: '2.0.0', changelog: 'Release notes' } })
        await result.current.deprecate.mutateAsync({ skillId: 'skill-1', input: { releaseId: 'release-1', reason: 'Superseded' } })
        await result.current.revoke.mutateAsync({ skillId: 'skill-1', input: { releaseId: 'release-1', reason: 'Compromised' } })
      })

      expect(skillsService.createRelease).toHaveBeenCalledWith('skill-1', { content: '# Draft' })
      expect(skillsService.publishRelease).toHaveBeenCalledWith('skill-1', { releaseId: 'release-1', version: '2.0.0', changelog: 'Release notes' })
      expect(skillsService.deprecateRelease).toHaveBeenCalledWith('skill-1', { releaseId: 'release-1', reason: 'Superseded' })
      expect(skillsService.revokeRelease).toHaveBeenCalledWith('skill-1', { releaseId: 'release-1', reason: 'Compromised' })
    })
  })

  describe('distribution rollback mutation', () => {
    it('forwards API-owned rollback request data without optimistic release overwrite', async () => {
      const { result } = renderHook(() => useRequestDistributionRollback(), { wrapper: createWrapper() })
      const input = { targetReleaseId: 'release-1', runtime: 'codex', runtimeVersion: '1.0.0', allowExperimental: false, target: 'workspace:/repo', observedHash: 'b'.repeat(64), idempotencyKey: 'rollback-1', reason: 'Known-good' }
      await act(async () => {
        await result.current.mutateAsync({ skillId: 'skill-1', input })
      })
      expect(skillsService.requestDistributionRollback).toHaveBeenCalledWith('skill-1', input)
    })
  })

  describe('distribution update mutation', () => {
    it('forwards API-owned request data and invalidates views without optimistic release overwrite', async () => {
      const { result } = renderHook(() => useSkillDistributionUpdate(), { wrapper: createWrapper() })
      const input = {
        releaseId: 'release-2', runtime: 'codex', target: 'workspace:/repo',
        baseReleaseId: 'release-1', observedHash: 'a'.repeat(64), idempotencyKey: 'request-1',
      }

      let response: { status: string; distributionId: string }
      await act(async () => {
        response = await result.current.mutateAsync({ skillId: 'skill-1', input })
      })

      expect(skillsService.requestDistributionUpdate).toHaveBeenCalledWith('skill-1', input)
      expect(response!).toMatchObject({ status: 'pending', distributionId: 'distribution-1' })
    })
  })

  describe('useCreateSkill', () => {
    it('creates a skill', async () => {
      const created = { id: '1', name: 'new' }
      vi.mocked(skillsService.create).mockResolvedValueOnce(created as TSkill)

      const { result } = renderHook(() => useCreateSkill(), { wrapper: createWrapper() })

      let response: TSkill | undefined
      await act(async () => {
        response = await result.current.mutateAsync({ name: 'new' } as TSkillCreate)
      })

      expect(skillsService.create).toHaveBeenCalledWith({ name: 'new' })
      expect(response).toEqual(created)
    })
  })

  describe('useUpdateSkill', () => {
    it('updates a skill with optimistic update', async () => {
      const updated = { id: '1', name: 'updated' }
      vi.mocked(skillsService.update).mockResolvedValueOnce(updated as TSkill)

      const { result } = renderHook(() => useUpdateSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ id: '1', data: { name: 'updated' } as TSkillUpdate })
      })

      expect(skillsService.update).toHaveBeenCalledWith('1', { name: 'updated' })
    })
  })

  describe('useDeleteSkill', () => {
    it('deletes a skill', async () => {
      vi.mocked(skillsService.delete).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useDeleteSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('1')
      })

      expect(skillsService.delete).toHaveBeenCalledWith('1')
    })
  })

  describe('simple library mutations', () => {
    it('uses non-destructive trash instead of the legacy delete hook', async () => {
      const { result } = renderHook(() => useTrashSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('1')
      })

      expect(skillsService.trash).toHaveBeenCalledWith('1')
      expect(skillsService.delete).not.toHaveBeenCalled()
    })

    describe('optimistic trash', () => {
      const listKey = ['skills', 'list', { q: 'a' }] as const
      const otherKey = ['skills', 'list', 'personal', { q: 'b' }] as const
      const detailKey = ['skills', 'detail', '1'] as const
      const seed = () => {
        const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        qc.setQueryData(listKey, [{ id: '1' }, { id: '2' }, { id: '3' }])
        qc.setQueryData(otherKey, [{ id: '1' }, { id: '4' }])
        qc.setQueryData(detailKey, { id: '1', name: 'one' })
        const wrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        )
        return { qc, wrapper }
      }

      it('removes the skill from every list before the request resolves', async () => {
        const { qc, wrapper } = seed()
        let resolve!: (v: unknown) => void
        vi.mocked(skillsService.trash).mockImplementationOnce(() => new Promise((r) => { resolve = r }) as never)
        const { result } = renderHook(() => useTrashSkill(), { wrapper })

        let promise!: Promise<unknown>
        act(() => { promise = result.current.mutateAsync('1') })
        await waitFor(() => expect(qc.getQueryData(listKey)).toEqual([{ id: '2' }, { id: '3' }]))
        expect(qc.getQueryData(otherKey)).toEqual([{ id: '4' }])
        expect(qc.getQueryData(detailKey)).toEqual({ id: '1', name: 'one' })
        await act(async () => { resolve({ id: '1', is_active: false }); await promise })
      })

      it('leaves the cache equal to its snapshot when the request is rejected', async () => {
        const { qc, wrapper } = seed()
        vi.mocked(skillsService.trash).mockRejectedValueOnce(new Error('boom'))
        // keep refetches from replacing the restored data
        qc.setQueryDefaults(['skills'], { queryFn: () => new Promise(() => {}) })
        const { result } = renderHook(() => useTrashSkill(), { wrapper })

        await act(async () => { await result.current.mutateAsync('1').catch(() => {}) })

        expect(qc.getQueryData(listKey)).toEqual([{ id: '1' }, { id: '2' }, { id: '3' }])
        expect(qc.getQueryData(otherKey)).toEqual([{ id: '1' }, { id: '4' }])
      })

      it('cancels in-flight list fetches so a late response cannot resurrect the skill', async () => {
        const { qc, wrapper } = seed()
        let resolve!: (v: unknown) => void
        vi.mocked(skillsService.trash).mockImplementationOnce(() => new Promise((r) => { resolve = r }) as never)
        let resolveFetch!: (v: unknown) => void
        const fetching = qc.fetchQuery({
          queryKey: listKey,
          staleTime: 0,
          queryFn: () => new Promise((r) => { resolveFetch = r }),
        }).catch(() => undefined)
        const cancelSpy = vi.spyOn(qc, 'cancelQueries')
        const { result } = renderHook(() => useTrashSkill(), { wrapper })

        let promise!: Promise<unknown>
        act(() => { promise = result.current.mutateAsync('1') })
        await waitFor(() => expect(qc.getQueryData(listKey)).toEqual([{ id: '2' }, { id: '3' }]))
        expect(cancelSpy).toHaveBeenCalled()
        resolveFetch([{ id: '1' }, { id: '2' }, { id: '3' }])
        await fetching
        expect(qc.getQueryData(listKey)).toEqual([{ id: '2' }, { id: '3' }])
        await act(async () => { resolve({ id: '1' }); await promise })
      })

      it('rolls back only its own id when overlapping trashes fail', async () => {
        const { qc, wrapper } = seed()
        qc.setQueryDefaults(['skills'], { queryFn: () => new Promise(() => {}) })
        let rejectA!: (e: unknown) => void
        let resolveB!: (v: unknown) => void
        vi.mocked(skillsService.trash)
          .mockImplementationOnce(() => new Promise((_r, rej) => { rejectA = rej }) as never)
          .mockImplementationOnce(() => new Promise((r) => { resolveB = r }) as never)
        const a = renderHook(() => useTrashSkill(), { wrapper })
        const b = renderHook(() => useTrashSkill(), { wrapper })

        let pa!: Promise<unknown>
        let pb!: Promise<unknown>
        act(() => { pa = a.result.current.mutateAsync('1').catch(() => {}) })
        await waitFor(() => expect(qc.getQueryData(listKey)).toEqual([{ id: '2' }, { id: '3' }]))
        act(() => { pb = b.result.current.mutateAsync('2') })
        await waitFor(() => expect(qc.getQueryData(listKey)).toEqual([{ id: '3' }]))

        await act(async () => { rejectA(new Error('boom')); await pa })
        expect(qc.getQueryData(listKey)).toEqual([{ id: '1' }, { id: '3' }])
        await act(async () => { resolveB({ id: '2' }); await pb })
      })
    })

    describe('optimistic trash on the infinite list shape', () => {
      const infKey = ['skills', 'list', { q: 'inf' }] as const
      const arrKey = ['skills', 'list', { q: 'arr' }] as const
      const detailKey = ['skills', 'detail', '1'] as const
      const infinite = () => ({
        pages: [
          { data: [{ id: '1' }, { id: '2' }], total: 4, offset: 0, limit: 2 },
          { data: [{ id: '3' }, { id: '4' }], total: 4, offset: 2, limit: 2 },
        ],
        pageParams: [0, 2],
      })
      const seed = () => {
        const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        qc.setQueryData(infKey, infinite())
        qc.setQueryData(arrKey, [{ id: '1' }, { id: '5' }])
        qc.setQueryData(detailKey, { id: '1' })
        qc.setQueryDefaults(['skills'], { queryFn: () => new Promise(() => {}) })
        const wrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        )
        return { qc, wrapper }
      }
      const pending = () => {
        const h = {} as { resolve: (v: unknown) => void; reject: (e: unknown) => void }
        const p = new Promise((res, rej) => { h.resolve = res; h.reject = rej })
        return Object.assign(h, { p })
      }

      it('filters every page, decrements total, keeps other fields, and keeps array lists working', async () => {
        const { qc, wrapper } = seed()
        const d = pending()
        vi.mocked(skillsService.trash).mockImplementationOnce(() => d.p as never)
        const { result } = renderHook(() => useTrashSkill(), { wrapper })
        let promise!: Promise<unknown>
        act(() => { promise = result.current.mutateAsync('1') })
        await waitFor(() => expect(qc.getQueryData(arrKey)).toEqual([{ id: '5' }]))
        expect(qc.getQueryData(infKey)).toEqual({
          pages: [
            { data: [{ id: '2' }], total: 3, offset: 0, limit: 2 },
            { data: [{ id: '3' }, { id: '4' }], total: 4, offset: 2, limit: 2 },
          ],
          pageParams: [0, 2],
        })
        await act(async () => { d.resolve({ id: '1' }); await promise })
      })

      it('cancels an in-flight infinite fetch so it cannot resurrect the skill', async () => {
        const { qc, wrapper } = seed()
        const d = pending()
        vi.mocked(skillsService.trash).mockImplementationOnce(() => d.p as never)
        let resolveFetch!: (v: unknown) => void
        const fetching = qc.fetchQuery({
          queryKey: infKey,
          staleTime: 0,
          queryFn: () => new Promise((r) => { resolveFetch = r }),
        }).catch(() => undefined)
        const { result } = renderHook(() => useTrashSkill(), { wrapper })
        let promise!: Promise<unknown>
        act(() => { promise = result.current.mutateAsync('1') })
        await waitFor(() => expect((qc.getQueryData(infKey) as ReturnType<typeof infinite>).pages[0].data).toEqual([{ id: '2' }]))
        resolveFetch(infinite())
        await fetching
        expect((qc.getQueryData(infKey) as ReturnType<typeof infinite>).pages[0].data).toEqual([{ id: '2' }])
        await act(async () => { d.resolve({ id: '1' }); await promise })
      })

      it('restores the id at its page and index when rejected, and invalidates lists but keeps the detail', async () => {
        const { qc, wrapper } = seed()
        const invalidate = vi.spyOn(qc, 'invalidateQueries')
        vi.mocked(skillsService.trash).mockRejectedValueOnce(new Error('boom'))
        const { result } = renderHook(() => useTrashSkill(), { wrapper })
        await act(async () => { await result.current.mutateAsync('1').catch(() => {}) })
        expect(qc.getQueryData(infKey)).toEqual(infinite())
        expect(qc.getQueryData(arrKey)).toEqual([{ id: '1' }, { id: '5' }])
        expect(qc.getQueryData(detailKey)).toEqual({ id: '1' })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['skills', 'list'] })
      })

      it('invalidates lists and removes the detail on success', async () => {
        const { qc, wrapper } = seed()
        const invalidate = vi.spyOn(qc, 'invalidateQueries')
        const { result } = renderHook(() => useTrashSkill(), { wrapper })
        await act(async () => { await result.current.mutateAsync('1') })
        expect(qc.getQueryData(detailKey)).toBeUndefined()
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['skills', 'list'] })
      })

      it('writes nothing when the cache was cleared between onMutate and rejection', async () => {
        const { qc, wrapper } = seed()
        const d = pending()
        vi.mocked(skillsService.trash).mockImplementationOnce(() => d.p as never)
        const { result } = renderHook(() => useTrashSkill(), { wrapper })
        let promise!: Promise<unknown>
        act(() => { promise = result.current.mutateAsync('1').catch(() => {}) })
        await waitFor(() => expect(qc.getQueryData(arrKey)).toEqual([{ id: '5' }]))
        qc.removeQueries({ queryKey: ['skills'] })
        await act(async () => { d.reject(new Error('boom')); await promise })
        expect(qc.getQueryData(infKey)).toBeUndefined()
        expect(qc.getQueryData(arrKey)).toBeUndefined()
        expect(qc.getQueryCache().find({ queryKey: infKey })).toBeUndefined()
        expect(qc.getQueryCache().find({ queryKey: arrKey })).toBeUndefined()
      })

      it.each([
        ['A fails, B succeeds', 'A'],
        ['B fails, A succeeds', 'B'],
      ])('overlapping trashes roll back only their own id (%s)', async (_title, failing) => {
        const { qc, wrapper } = seed()
        const a = pending()
        const b = pending()
        vi.mocked(skillsService.trash)
          .mockImplementationOnce(() => a.p as never)
          .mockImplementationOnce(() => b.p as never)
        const ha = renderHook(() => useTrashSkill(), { wrapper })
        const hb = renderHook(() => useTrashSkill(), { wrapper })
        let pa!: Promise<unknown>
        let pb!: Promise<unknown>
        act(() => { pa = ha.result.current.mutateAsync('1').catch(() => {}) })
        await waitFor(() => expect(qc.getQueryData(arrKey)).toEqual([{ id: '5' }]))
        act(() => { pb = hb.result.current.mutateAsync('3').catch(() => {}) })
        await waitFor(() => expect((qc.getQueryData(infKey) as ReturnType<typeof infinite>).pages[1].data).toEqual([{ id: '4' }]))

        const settle = async (h: ReturnType<typeof pending>, p: Promise<unknown>, fail: boolean) =>
          act(async () => { if (fail) h.reject(new Error('boom')); else h.resolve({}); await p })
        if (failing === 'A') {
          await settle(a, pa, true)
          await settle(b, pb, false)
        } else {
          await settle(b, pb, true)
          await settle(a, pa, false)
        }
        const data = qc.getQueryData(infKey) as ReturnType<typeof infinite>
        const ids = data.pages.map((p) => p.data.map((i) => i.id))
        expect(ids).toEqual(failing === 'A' ? [['1', '2'], ['4']] : [['2'], ['3', '4']])
        expect(data.pages.map((p) => p.total)).toEqual(failing === 'A' ? [4, 3] : [3, 4])
      })
    })

    it('restores a revision and returns the hydrated canonical skill resource', async () => {
      const restored = { id: '1', name: 'Restored', scope: 'personal' } as TSkill
      vi.mocked(skillsService.restoreRevision).mockResolvedValueOnce(restored)
      const { result } = renderHook(() => useRestoreSkillRevision(), { wrapper: createWrapper() })

      let response: TSkill | undefined
      await act(async () => {
        response = await result.current.mutateAsync({ skillId: '1', revisionId: 'revision-old' })
      })

      expect(skillsService.restoreRevision).toHaveBeenCalledWith('1', 'revision-old')
      expect(response).toBe(restored)
    })
  })

  describe('useForkSkill', () => {
    it('forks a skill', async () => {
      const forked = { id: '2', name: 'forked' }
      vi.mocked(skillsService.fork).mockResolvedValueOnce(forked as TSkill)

      const { result } = renderHook(() => useForkSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ id: '1', data: { name: 'forked' } as TSkillFork })
      })

      expect(skillsService.fork).toHaveBeenCalledWith('1', { name: 'forked' })
    })
  })

  describe('useForkPersonalSkill', () => {
    it('forks a personal skill from an explicit release', async () => {
      const { result } = renderHook(() => useForkPersonalSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ skillId: '1', sourceReleaseId: 'release-1', name: 'forked' })
      })

      expect(skillsService.forkPersonal).toHaveBeenCalledWith('1', 'release-1', 'forked')
    })
  })

  describe('useExportSkill', () => {
    it('exports a skill in given format', async () => {
      vi.mocked(skillsService.exportSkill).mockResolvedValueOnce('exported-data')

      const { result } = renderHook(() => useExportSkill(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ id: '1', format: 'claude' as ExportFormat })
      })

      expect(skillsService.exportSkill).toHaveBeenCalledWith('1', 'claude')
    })
  })

  describe('useExportMergedSkills', () => {
    it('exports merged skills', async () => {
      vi.mocked(skillsService.exportMerged).mockResolvedValueOnce('merged-data')

      const { result } = renderHook(() => useExportMergedSkills(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('claude')
      })

      expect(skillsService.exportMerged).toHaveBeenCalledWith('claude')
    })
  })

  describe('useImportSkillFromGithub', () => {
    it('imports a skill from github', async () => {
      vi.mocked(skillsService.importFromGithub).mockResolvedValueOnce([{ id: '3' } as TSkill])

      const { result } = renderHook(() => useImportSkillFromGithub(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ url: 'https://github.com/test/skill' } as TSkillImport)
      })

      expect(skillsService.importFromGithub).toHaveBeenCalledWith({ url: 'https://github.com/test/skill' })
    })
  })

})

describe('useAuthorizedSkills team scope (ALY-156)', () => {
  const listAuthorized = vi.mocked(skillsService.listAuthorized)
  const filters: Partial<InternalSkillFilters> = { scope: 'team', limit: 20, offset: 0 }
  const page = (ids: string[]): SkillPage => ({ data: ids.map((id) => ({ id }) as SkillPage['data'][number]), total: ids.length, limit: 20, offset: 0 })

  function setup() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    return { client, wrapper }
  }
  const listKeys = (client: QueryClient) => client.getQueryCache().findAll({ queryKey: queryKeys.skills.lists() }).map((q) => q.queryKey)
  const rowIds = (data: { pages: SkillPage[] } | undefined) => data?.pages.flatMap((p) => p.data.map((s) => s.id))

  // The store starts unset in every test (src/test/setup.ts resets it after RTL cleanup).
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('requests and keys the library with the ready team (AC-08)', async () => {
    teamScopeStore.setReady('team-a', true)
    listAuthorized.mockImplementation(async () => page(['a1']))
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useAuthorizedSkills(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listAuthorized.mock.calls).toEqual([[{ scope: 'team', limit: 20, offset: 0, team_id: 'team-a', orderBy: 'updated_at' }, expect.any(AbortSignal)]])
    expect(listKeys(client)).toStrictEqual([queryKeys.skills.list({ scope: 'team', limit: 20, offset: 0, team_id: 'team-a', query: undefined })])
  })

  it('scope all asks with the team and no scope, and keeps the personal and organization skills (AC-08, BR-02)', async () => {
    teamScopeStore.setReady('team-a', true)
    const rows = [{ id: 'mine', scope: 'personal' }, { id: 'org', scope: 'organization' }, { id: 'a1', scope: 'team' }] as SkillPage['data']
    listAuthorized.mockImplementation(async () => ({ data: rows, total: 3, limit: 20, offset: 0 }))
    const { wrapper } = setup()
    const { result } = renderHook(() => useAuthorizedSkills({ limit: 20, offset: 0, officialOnly: false, orderBy: 'updated_at' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const [sent] = listAuthorized.mock.calls[0]!
    expect(sent).toMatchObject({ team_id: 'team-a' })
    expect(sent).not.toHaveProperty('scope')
    expect(rowIds(result.current.data)).toEqual(['mine', 'org', 'a1'])
  })

  it('usePersonalSkills still lists the personal skills under a selected team (BR-02)', async () => {
    teamScopeStore.setReady('team-a', true)
    listAuthorized.mockImplementation(async () => ({ data: [{ id: 'mine', scope: 'personal' }] as SkillPage['data'], total: 1, limit: 20, offset: 0 }))
    const { wrapper } = setup()
    const { result } = renderHook(() => usePersonalSkills({ scope: 'personal' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listAuthorized.mock.calls[0]![0]).toMatchObject({ scope: 'personal' })
    expect(rowIds(result.current.data)).toEqual(['mine'])
  })

  it('sends no request while the team is pending, then requests the ready team (D-16)', async () => {
    teamScopeStore.setPending()
    listAuthorized.mockImplementation(async (sent) => page([`${sent.team_id}-1`]))
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useAuthorizedSkills(filters), { wrapper })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(listAuthorized).not.toHaveBeenCalled()
    expect(result.current.isPending).toBe(true)
    expect(result.current.fetchStatus).toBe('idle')
    expect(listKeys(client).some((key) => 'team_id' in (key[2] as object))).toBe(false)

    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listAuthorized.mock.calls.map(([sent]) => sent.team_id)).toEqual(['team-a'])
    expect(rowIds(result.current.data)).toEqual(['team-a-1'])
  })

  it.each([
    ['unset', () => teamScopeStore.reset()],
    ['ready without a team', () => teamScopeStore.setReady(null, false)],
  ])('with the team %s sends exactly the params and key of before (AC-17)', async (_label, arrange) => {
    arrange()
    listAuthorized.mockImplementation(async () => page(['s1']))
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useAuthorizedSkills(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listAuthorized.mock.calls[0]![0]).toStrictEqual({ scope: 'team', limit: 20, offset: 0, query: undefined, orderBy: 'updated_at' })
    expect(listKeys(client)).toStrictEqual([queryKeys.skills.list({ scope: 'team', limit: 20, offset: 0, query: undefined })])
  })

  it('a switch from A to B refetches with B and never shows A rows while B loads (AC-13)', async () => {
    teamScopeStore.setReady('team-a', true)
    let releaseB: (value: SkillPage) => void = () => undefined
    listAuthorized.mockImplementation((sent) =>
      sent.team_id === 'team-b' ? new Promise<SkillPage>((resolve) => { releaseB = resolve }) : Promise.resolve(page(['a1'])),
    )
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useAuthorizedSkills(filters), { wrapper })
    await waitFor(() => expect(rowIds(result.current.data)).toEqual(['a1']))

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(listAuthorized).toHaveBeenLastCalledWith(expect.objectContaining({ team_id: 'team-b' }), expect.any(AbortSignal)))
    expect(result.current.data).toBeUndefined()
    expect(result.current.isPending).toBe(true)

    await act(async () => releaseB(page(['b1'])))
    await waitFor(() => expect(rowIds(result.current.data)).toEqual(['b1']))
    expect(listKeys(client).map((key) => (key[2] as { team_id?: string }).team_id)).toContain('team-b')
  })
})
