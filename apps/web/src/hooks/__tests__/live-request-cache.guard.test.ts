import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClientProvider, dehydrate } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { useLiveRequests } from '@/hooks/use-live-requests'
import { queryKeys } from '@/lib/query-keys'
import api from '@/services/api'
import { createTestQueryClient } from '@/test/query-client'
import { LIVE_RUN_UUID, makeLiveRequestSecret, makePermissionRequest, makeQuestionRequest } from '@/test/fixtures/live-requests'

// AC-18 (cache part): the requests cache carries no nonce or hash, and nothing may persist or inspect the query cache.

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))

const WEB_ROOT = resolve(__dirname, '../../..')
const SRC = join(WEB_ROOT, 'src')
const FORBIDDEN_PACKAGE = /react-query-devtools|react-query-persist|query-(sync|async)-storage-persister|query-persist-client/
const FORBIDDEN_SOURCE = new RegExp(`${FORBIDDEN_PACKAGE.source}|persistQueryClient|ReactQueryDevtools|dehydrate\\(`)

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) ? [path] : []
  })
}

function dependencyNames(path: string): string[] {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string> | undefined>
  return [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((group) => Object.keys(group ?? {}))
}

describe('live requests cache guard (AC-18)', () => {
  it('no query persister or react-query devtools in the package manifests', () => {
    const names = [...dependencyNames(join(WEB_ROOT, 'package.json')), ...dependencyNames(join(WEB_ROOT, '../../package.json'))]
    expect(names.length).toBeGreaterThan(0)
    expect(names.filter((name) => FORBIDDEN_PACKAGE.test(name))).toEqual([])
  })

  it('no query persister, devtools or dehydration in the sources of src', () => {
    const files = sourceFiles(SRC)
    expect(files.length).toBeGreaterThan(100)
    expect(files.filter((file) => FORBIDDEN_SOURCE.test(readFileSync(file, 'utf8')))).toEqual([])
  })

  it('what a persister would read of the requests query carries no nonce or hash', async () => {
    const rows = [makePermissionRequest(), makeQuestionRequest({ id: '4a3d0b2f-6c8e-4d9f-a012-3b4c5d6e7f80' })]
    vi.mocked(api.get).mockResolvedValueOnce({ data: { data: { requests: rows } } } as never)
    const queryClient = createTestQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children)
    const { result, unmount } = renderHook(() => useLiveRequests(LIVE_RUN_UUID), { wrapper })
    await waitFor(() => expect(result.current.requests).toHaveLength(2))

    const { nonce, hash } = makeLiveRequestSecret()
    expect(result.current.secretOf(rows[0].id)).toEqual({ nonce, hash })
    const data = JSON.stringify(queryClient.getQueryData(queryKeys.live.requests(LIVE_RUN_UUID)))
    const everything = JSON.stringify(dehydrate(queryClient, { shouldDehydrateQuery: () => true }))
    for (const text of [data, everything]) {
      expect(text).toContain(rows[0].id)
      expect(text).not.toContain(nonce)
      expect(text).not.toContain(hash)
      expect(text).not.toContain('"nonce"')
      expect(text).not.toContain('"hash"')
    }
    unmount()
  })
})
