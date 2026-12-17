import { beforeEach, describe, expect, it, vi } from 'vitest'

const { nutstoreService } = vi.hoisted(() => ({
  nutstoreService: {
    getNutstoreWebdavConfig: vi.fn(() => ({ webdavUser: 'user', webdavPass: 'access' })),
    getDirectoryContents: vi.fn()
  }
}))
vi.mock('@main/services/nutstore/NutstoreService', () => nutstoreService)

import { nutstoreHandlers } from '../nutstore'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('nutstoreHandlers', () => {
  it('get_directory_contents lists the requested path with the WebDAV credential', async () => {
    const entries = [
      { filename: '/backups', basename: 'backups', lastmod: '', size: 0, type: 'directory' as const, etag: null }
    ]
    nutstoreService.getDirectoryContents.mockResolvedValue(entries)

    await expect(nutstoreHandlers['nutstore.get_directory_contents']('/cherry-studio', ctx)).resolves.toBe(entries)
    expect(nutstoreService.getDirectoryContents).toHaveBeenCalledWith(
      Buffer.from('user:access').toString('base64'),
      '/cherry-studio'
    )
  })
})
