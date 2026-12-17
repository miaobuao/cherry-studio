import { beforeEach, describe, expect, it, vi } from 'vitest'

import { restoreFromNutstore } from '../NutstoreService'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

describe('restoreFromNutstore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('propagates restore failures to the backup manager UI', async () => {
    const error = new Error('Unsupported backup version')
    mocks.ipcRequest.mockRejectedValue(error)

    await expect(restoreFromNutstore('backup.zip')).rejects.toBe(error)
  })
})
