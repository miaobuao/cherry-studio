import { createHash } from 'node:crypto'

import { net, safeStorage, shell } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import {
  consumeNutstoreCallback,
  getDirectoryContents,
  getNutstoreAccount,
  getNutstoreWebdavConfig,
  hasNutstoreCredentials,
  signInToNutstore,
  signOutOfNutstore
} from '../NutstoreService'

vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'kwallet6'),
    encryptString: vi.fn(),
    decryptString: vi.fn()
  }
}))

describe('Nutstore sign-in', () => {
  const tokenKey = 'data.backup.nutstore.token'
  const preferences = application.get('PreferenceService')
  const encrypted = Buffer.from('protected credentials fixture')
  const credentials = { username: 'nutstore-user', access_token: 'fixture-value' }

  beforeEach(async () => {
    vi.resetAllMocks()
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
    vi.mocked(safeStorage.encryptString).mockReturnValue(encrypted)
    vi.mocked(safeStorage.decryptString).mockReturnValue(JSON.stringify(credentials))
    await preferences.setMultiple({
      [tokenKey]: 'legacy-callback-value',
      'data.backup.nutstore.path': '/existing',
      'data.backup.nutstore.auto_sync': true
    })
  })

  afterEach(async () => {
    await signOutOfNutstore()
  })

  it('requires the legacy account to sign in again and keeps its backup configuration', async () => {
    expect(getNutstoreAccount()).toBeNull()
    expect(hasNutstoreCredentials()).toBe(false)
    vi.mocked(net.fetch).mockResolvedValue(Response.json({ ...credentials, userid: 'account-id' }))

    const signIn = signInToNutstore()
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledOnce())
    const signInUrl = new URL(vi.mocked(shell.openExternal).mock.calls[0][0])
    expect(signInUrl.pathname).toBe('/v1/cherrystudio/oauth')
    expect(consumeNutstoreCallback(new URL('cherrystudio://providers/sso?token=unrelated'))).toBe(false)
    consumeNutstoreCallback(new URL('cherrystudio://nutstore-sync/sso?token=callback'))
    consumeNutstoreCallback(new URL('cherrystudio://nutstore-sync/sso?token=duplicate'))

    await expect(signIn).resolves.toBe(credentials.username)
    expect(net.fetch).toHaveBeenCalledOnce()
    const [exchangeUrl, request] = vi.mocked(net.fetch).mock.calls[0]
    expect(String(exchangeUrl)).toBe('https://webdav-connect.jianguoyun.net.cn/auth/exchange')
    const { token, verifier } = JSON.parse(String(request?.body))
    expect(token).toBe('callback')
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(signInUrl.searchParams.get('challenge'))
    expect(safeStorage.encryptString).toHaveBeenCalledWith(JSON.stringify(credentials))
    expect(preferences.get(tokenKey)).toBe(`v2:${encrypted.toString('base64')}`)
    expect(getNutstoreAccount()).toBe(credentials.username)
    expect(hasNutstoreCredentials()).toBe(true)
    expect(getNutstoreWebdavConfig()).toMatchObject({
      webdavUser: credentials.username,
      webdavPass: credentials.access_token,
      webdavPath: '/existing'
    })
    expect(preferences.get('data.backup.nutstore.auto_sync')).toBe(true)
  })

  it('discards an exchange result that arrives after sign-out', async () => {
    const exchange = Promise.withResolvers<Response>()
    vi.mocked(net.fetch).mockReturnValue(exchange.promise)
    const signIn = signInToNutstore()
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledOnce())
    consumeNutstoreCallback(new URL('cherrystudio://?token=callback'))
    await vi.waitFor(() => expect(net.fetch).toHaveBeenCalledOnce())

    await signOutOfNutstore()
    exchange.resolve(Response.json({ ...credentials, userid: 'account-id' }))

    await expect(signIn).resolves.toBeNull()
    expect(preferences.get(tokenKey)).toBe('')
    expect(getNutstoreAccount()).toBeNull()
  })
})

function buildPropfindXml(
  directoryHref: string,
  entries: Array<{ href: string; name: string; isDir: boolean; contentLength?: number; contentType?: string }>
): string {
  const responseXml = [
    `<D:response>
      <D:href>${directoryHref}</D:href>
      <D:propstat>
        <D:prop>
          <D:displayname/>
          <D:resourcetype><D:collection/></D:resourcetype>
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>`,
    ...entries.map(
      (entry) => `<D:response>
      <D:href>${entry.href}</D:href>
      <D:propstat>
        <D:prop>
          <D:displayname>${entry.name}</D:displayname>
          <D:resourcetype>${entry.isDir ? '<D:collection/>' : ''}</D:resourcetype>
          ${entry.contentLength !== undefined ? `<D:getcontentlength>${entry.contentLength}</D:getcontentlength>` : ''}
          ${entry.contentType ? `<D:getcontenttype>${entry.contentType}</D:getcontenttype>` : ''}
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>`
    )
  ].join('\n')

  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${responseXml}
</D:multistatus>`
}

describe('getDirectoryContents', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  it('follows Link rel="next" pagination across pages when using a Fetch Response', async () => {
    const page1Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-a/', name: 'folder-a', isDir: true }
    ])
    const page2Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-b/', name: 'folder-b', isDir: true }
    ])

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(page1Xml, {
          status: 207,
          headers: { Link: '<https://dav.jianguoyun.com/dav/backups?page=2>; rel="next"' }
        })
      )
      .mockResolvedValueOnce(new Response(page2Xml, { status: 207 }))

    const entries = await getDirectoryContents('token-123', '/backups')

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(net.fetch).toHaveBeenNthCalledWith(
      1,
      `${NUTSTORE_HOST}/backups`,
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(net.fetch).toHaveBeenNthCalledWith(
      2,
      'https://dav.jianguoyun.com/dav/backups?page=2',
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/folder-a', basename: 'folder-a', type: 'directory' }),
      expect.objectContaining({ filename: '/backups/folder-b', basename: 'folder-b', type: 'directory' })
    ])
  })

  it('reads lowercase link headers with multiple relations and stops when rel="next" is absent', async () => {
    const page1Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-a/', name: 'folder-a', isDir: true }
    ])
    const page2Xml = buildPropfindXml('/dav/backups/', [
      {
        href: '/dav/backups/backup.zip',
        name: 'backup.zip',
        isDir: false,
        contentLength: 512,
        contentType: 'application/zip'
      }
    ])

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(page1Xml, {
          status: 207,
          headers: {
            link: '<https://dav.jianguoyun.com/dav/backups?page=1>; rel="prev", <https://dav.jianguoyun.com/dav/backups?page=2>; rel="next"'
          }
        })
      )
      .mockResolvedValueOnce(
        new Response(page2Xml, {
          status: 207,
          headers: { link: '<https://dav.jianguoyun.com/dav/backups?page=1>; rel="prev"' }
        })
      )

    const entries = await getDirectoryContents('token-123', 'backups')

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/folder-a', basename: 'folder-a', type: 'directory' }),
      expect.objectContaining({
        filename: '/backups/backup.zip',
        basename: 'backup.zip',
        type: 'file',
        size: 512,
        mime: 'application/zip'
      })
    ])
  })

  it('returns entries from a single page when no Link header is present', async () => {
    const singlePageXml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/only-folder/', name: 'only-folder', isDir: true }
    ])

    vi.mocked(net.fetch).mockResolvedValueOnce(new Response(singlePageXml, { status: 207 }))

    const entries = await getDirectoryContents('token-123', '/backups')

    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/only-folder', basename: 'only-folder', type: 'directory' })
    ])
  })
})
