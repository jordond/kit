import { describe, expect, test } from 'bun:test'
import { checkDownloadUrl, checkSidecar, fetchChecked } from '../../src/lib/deps/wrapper'
import { KitError } from '../../src/lib/errors'

const SHA = 'a'.repeat(64)
const res = (status: number, body = '', headers: Record<string, string> = {}) =>
  new Response(body, { status, headers })

describe('checkDownloadUrl', () => {
  test('https, or http to a local server', () => {
    expect(checkDownloadUrl('https://r.test/m').protocol).toBe('https:')
    expect(checkDownloadUrl('http://localhost:8080/m').protocol).toBe('http:')
    expect(checkDownloadUrl('http://127.0.0.1/m').protocol).toBe('http:')
    expect(() => checkDownloadUrl('http://r.test/m')).toThrow(KitError)
    expect(() => checkDownloadUrl('ftp://r.test/m')).toThrow(KitError)
    expect(() => checkDownloadUrl('not a url')).toThrow(KitError)
  })
})

describe('fetchChecked', () => {
  test('refuses a redirect that drops from https to http', async () => {
    const fetchFn = async () => res(302, '', { location: 'http://localhost/x' })
    await expect(fetchChecked('https://r.test/x', {}, fetchFn)).rejects.toThrow('Refusing a redirect')
  })

  test('refuses a redirect to a non-local http host, follows an https one', async () => {
    const seen: string[] = []
    const fetchFn = async (u: string) => {
      seen.push(u)
      return seen.length === 1 ? res(301, '', { location: '/y' }) : res(200, 'ok')
    }
    expect((await fetchChecked('https://r.test/x', {}, fetchFn)).status).toBe(200)
    expect(seen).toEqual(['https://r.test/x', 'https://r.test/y'])
    const bad = async () => res(302, '', { location: 'http://evil.test/x' })
    await expect(fetchChecked('http://localhost/x', {}, bad)).rejects.toThrow(KitError)
  })
})

describe('checkSidecar', () => {
  test('match, mismatch, absent and other failures', async () => {
    expect(await checkSidecar('https://r.test/d.tgz', SHA, async () => res(200, `${SHA}  d.tgz\n`))).toBe(
      'match',
    )
    await expect(
      checkSidecar('https://r.test/d.tgz', SHA, async () => res(200, `${'b'.repeat(64)}\n`)),
    ).rejects.toThrow('Checksum mismatch')
    expect(await checkSidecar('https://r.test/d.tgz', SHA, async () => res(404))).toBe('absent')
    await expect(checkSidecar('https://r.test/d.tgz', SHA, async () => res(503))).rejects.toThrow('HTTP 503')
    await expect(checkSidecar('https://r.test/d.tgz', SHA, async () => res(200, '<html>'))).rejects.toThrow(
      'does not hold a sha256',
    )
  })
})
