import path from 'node:path'

import { net, safeStorage, shell } from 'electron'
import { isNil, partial } from 'es-toolkit/compat'
import { XMLParser } from 'fast-xml-parser'
import { type FileStat } from 'webdav'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import type { WebDavConfig } from '@shared/types/backup'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { createAuthSession, exchangeAuthToken, extractCallbackToken } from './sso/lib/index.mjs'

const logger = loggerService.withContext('NutstoreService')

const TOKEN_KEY = 'data.backup.nutstore.token'
const CREDENTIAL_PREFIX = 'v2:'
const SIGN_IN_TIMEOUT = 5 * 60 * 1000
const credentialsSchema = z.object({ username: z.string().min(1), access_token: z.string().min(1) })

interface SignInAttempt {
  abort: AbortController
  receive?: (token: string) => void
}

let activeSignIn: SignInAttempt | undefined

interface WebDAVResponse {
  multistatus: {
    response: Array<{
      href: string
      propstat: {
        prop: {
          displayname: string
          resourcetype: { collection?: any }
          getlastmodified?: string
          getcontentlength?: string
          getcontenttype?: string
        }
        status: string
      }
    }>
  }
}

export function consumeNutstoreCallback(url: URL): boolean {
  const isRoot = !url.hostname && (url.pathname === '' || url.pathname === '/')
  const isNutstore = url.hostname === 'nutstore-sync' && url.pathname === '/sso'
  if (
    url.protocol !== 'cherrystudio:' ||
    (!isNutstore && !(isRoot && (url.searchParams.has('token') || url.searchParams.has('s'))))
  ) {
    return false
  }

  const token = extractCallbackToken(url)
  if (token && activeSignIn?.receive) {
    const receive = activeSignIn.receive
    activeSignIn.receive = undefined
    receive(token)
  }
  return true
}

function canProtectCredentials() {
  return (
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  )
}

export async function signInToNutstore() {
  if (!canProtectCredentials()) throw new Error('Protected Nutstore credential storage is unavailable')

  activeSignIn?.abort.abort()
  const attempt: SignInAttempt = { abort: new AbortController() }
  activeSignIn = attempt
  const signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT)])
  try {
    const session = await createAuthSession({ app: 'cherrystudio' })
    if (signal.aborted) return null

    const callback = new Promise<string | null>((resolve) => {
      attempt.receive = resolve
      signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    await shell.openExternal(session.url)
    const token = await callback
    if (!token || signal.aborted) return null

    const response = await exchangeAuthToken({
      token,
      verifier: session.verifier,
      fetcher: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
      signal
    })
    const credentials = credentialsSchema.parse(response)
    if (signal.aborted) return null

    const encrypted = safeStorage.encryptString(JSON.stringify(credentials)).toString('base64')
    const preferences = application.get('PreferenceService')
    await preferences.setMultiple({
      [TOKEN_KEY]: `${CREDENTIAL_PREFIX}${encrypted}`,
      'data.backup.nutstore.path': preferences.get('data.backup.nutstore.path') || '/cherry-studio'
    })
    return credentials.username
  } catch {
    if (signal.aborted) return null
    throw new Error('Nutstore sign-in failed')
  } finally {
    if (activeSignIn === attempt) activeSignIn = undefined
    attempt.abort.abort()
  }
}

export async function signOutOfNutstore() {
  activeSignIn?.abort.abort()
  activeSignIn = undefined
  await application.get('PreferenceService').setMultiple({
    [TOKEN_KEY]: '',
    'data.backup.nutstore.path': '',
    'data.backup.nutstore.auto_sync': false
  })
}

function readCredentials(stored: string) {
  if (!stored.startsWith(CREDENTIAL_PREFIX) || !canProtectCredentials()) return null
  try {
    const encrypted = Buffer.from(stored.slice(CREDENTIAL_PREFIX.length), 'base64')
    return credentialsSchema.parse(JSON.parse(safeStorage.decryptString(encrypted)))
  } catch {
    logger.warn('Unable to read saved Nutstore credentials')
    return null
  }
}

export function getNutstoreAccount() {
  const stored = application.get('PreferenceService').get(TOKEN_KEY)
  return readCredentials(stored)?.username ?? null
}

export function hasNutstoreCredentials() {
  return getNutstoreAccount() !== null
}

export function getNutstoreWebdavConfig(): WebDavConfig {
  const preferences = application.get('PreferenceService')
  const credentials = readCredentials(preferences.get(TOKEN_KEY))
  if (!credentials) throw new Error('Nutstore credentials are unavailable')

  return {
    webdavHost: NUTSTORE_HOST,
    webdavUser: credentials.username,
    webdavPass: credentials.access_token,
    webdavPath: preferences.get('data.backup.nutstore.path') || '/cherry-studio'
  }
}

export async function getDirectoryContents(token: string, target: string): Promise<FileStat[]> {
  const contents: FileStat[] = []
  if (!target.startsWith('/')) {
    target = '/' + target
  }

  let currentUrl = `${NUTSTORE_HOST}${target}`

  while (true) {
    const response = await net.fetch(currentUrl, {
      method: 'PROPFIND',
      headers: {
        Authorization: `Basic ${token}`,
        'Content-Type': 'application/xml',
        Depth: '1'
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <propfind xmlns="DAV:">
          <prop>
            <displayname/>
            <resourcetype/>
            <getlastmodified/>
            <getcontentlength/>
            <getcontenttype/>
          </prop>
        </propfind>`
    })

    const text = await response.text()

    const result = parseXml<WebDAVResponse>(text)
    const items = Array.isArray(result.multistatus.response)
      ? result.multistatus.response
      : [result.multistatus.response]

    // 跳过第一个条目（当前目录）
    contents.push(...items.slice(1).map(partial(convertToFileStat, '/dav')))

    const linkHeader = response.headers.get('link')
    if (!linkHeader) {
      break
    }

    const nextLink = extractNextLink(linkHeader)
    if (!nextLink) {
      break
    }

    currentUrl = decodeURI(nextLink)
  }

  return contents
}

function extractNextLink(linkHeader: string): string | null {
  const matches = linkHeader.match(/<([^>]+)>;\s*rel="next"/)
  return matches ? matches[1] : null
}

function convertToFileStat(serverBase: string, item: WebDAVResponse['multistatus']['response'][number]): FileStat {
  const props = item.propstat.prop
  const isDir = !isNil(props.resourcetype?.collection)
  const href = decodeURIComponent(item.href)
  const filename = serverBase === '/' ? href : path.posix.join('/', href.replace(serverBase, ''))

  return {
    filename: filename.endsWith('/') ? filename.slice(0, -1) : filename,
    basename: path.basename(filename),
    lastmod: props.getlastmodified || '',
    size: props.getcontentlength ? parseInt(props.getcontentlength, 10) : 0,
    type: isDir ? 'directory' : 'file',
    etag: null,
    mime: props.getcontenttype
  }
}

function parseXml<T>(xml: string) {
  const parser = new XMLParser({
    attributeNamePrefix: '',
    removeNSPrefix: true
  })
  return parser.parse(xml) as T
}
