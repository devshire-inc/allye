import { isAxiosError } from 'axios'
import { z } from 'zod'
import api from './api'

const deviceSchema = z.object({
  id: z.string().min(1).max(256),
  deviceName: z.string(),
  clientKind: z.string(),
  clientName: z.string(),
  tenantId: z.string().min(1),
  tenantName: z.string(),
  createdAt: z.string().datetime({ offset: true }),
  lastUsedAt: z.string().datetime({ offset: true }).nullable(),
  expiresAt: z.string().datetime({ offset: true }),
})

const devicesEnvelopeSchema = z.object({ data: z.object({ items: z.array(deviceSchema) }) })

export type HookDevice = z.infer<typeof deviceSchema>

export class HookCredentialsError extends Error {
  constructor(message = 'The devices response is not valid. Try again.') {
    super(message)
    this.name = 'HookCredentialsError'
  }
}

class HookCredentialsService {
  async list(): Promise<HookDevice[]> {
    const response = await api.get<unknown>('/api/hook-credentials')
    const parsed = devicesEnvelopeSchema.safeParse(response.data)
    if (!parsed.success) throw new HookCredentialsError()
    return parsed.data.data.items
  }

  /** 204 revokes; 404 means it is already gone, which is success too. */
  async revoke(id: string): Promise<void> {
    const parsedId = z.string().min(1).max(256).safeParse(id)
    if (!parsedId.success) throw new HookCredentialsError('The selected device is invalid.')
    try {
      await api.delete(`/api/hook-credentials/${encodeURIComponent(parsedId.data)}`)
    } catch (cause) {
      if (isAxiosError(cause) && cause.response?.status === 404) return
      throw cause
    }
  }
}

export const hookCredentialsService = new HookCredentialsService()
