import { createSign } from 'node:crypto'
import { ExitCode, KitError } from '../errors'

/**
 * A GitHub App installation token minted with node:crypto: an RS256 JWT, the repo's installation,
 * then an access token limited to this repo and `contents: write`. The private key and the token
 * are never put in a message; `redact` removes them from anything that might carry them.
 */

const TIMEOUT_MS = 30_000

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

/** An RS256 JWT for the App: iat now-60 (clock skew), exp now+300, iss the App id. */
export function signJwt(appId: string, privateKeyPem: string, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 300, iss: appId }))
  try {
    const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKeyPem)
    return `${header}.${payload}.${b64url(signature)}`
  } catch {
    // The node error can quote parts of the PEM; say only what is wrong.
    throw new KitError(
      'CI_APP_PRIVATE_KEY_BASE64 is not a usable RSA private key',
      'Store the App private key (the .pem) base64-encoded, on one line',
      ExitCode.config,
    )
  }
}

export interface MintOptions {
  appId: string
  /** The PEM, base64-encoded. */
  privateKeyBase64: string
  /** `owner/name`. */
  repo: string
  apiUrl?: string
  fetch?: typeof fetch
  now?: () => number
}

export async function mintInstallationToken(opts: MintOptions): Promise<string> {
  const doFetch = opts.fetch ?? fetch
  const api = (opts.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const pem = Buffer.from(opts.privateKeyBase64.trim(), 'base64').toString('utf8')
  const jwt = signJwt(opts.appId, pem, Math.floor((opts.now?.() ?? Date.now()) / 1000))
  const headers = {
    authorization: `Bearer ${jwt}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'kit-accept',
  }
  const call = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    let res: Response
    try {
      res = await doFetch(`${api}${path}`, {
        method,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new KitError(`GitHub App token: ${method} ${path} failed to connect`, undefined, ExitCode.failed)
    }
    if (!res.ok) {
      throw new KitError(
        `GitHub App token: ${method} ${path} answered ${res.status}`,
        res.status === 404
          ? 'Is the App installed on this repo, and is CI_APP_ID the App id?'
          : 'Check CI_APP_ID and CI_APP_PRIVATE_KEY_BASE64',
        ExitCode.failed,
      )
    }
    return (await res.json()) as Record<string, unknown>
  }
  const name = opts.repo.split('/')[1]!
  const installation = await call('GET', `/repos/${opts.repo}/installation`)
  const id = installation.id
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new KitError('GitHub App token: the installation has no id', undefined, ExitCode.failed)
  }
  const made = await call('POST', `/app/installations/${id}/access_tokens`, {
    repositories: [name],
    permissions: { contents: 'write' },
  })
  const token = made.token
  if (typeof token !== 'string' || token === '') {
    throw new KitError('GitHub App token: the response has no token', undefined, ExitCode.failed)
  }
  return token
}

/** The workflow command that hides `token` in the job log (written to stderr: stdout carries results only). */
export const maskLine = (token: string): string => `::add-mask::${token}`

/** Remove every secret from text before it reaches a message or a log. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text
  for (const s of secrets) if (s) out = out.split(s).join('***')
  return out
}

/** `DELETE /installation/token`: the token stops working now. Best effort; never throws. */
export async function revokeInstallationToken(opts: {
  token: string
  apiUrl?: string
  fetch?: typeof fetch
}): Promise<boolean> {
  const api = (opts.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  try {
    const res = await (opts.fetch ?? fetch)(`${api}/installation/token`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${opts.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'kit-accept',
      },
    })
    return res.ok
  } catch {
    return false
  }
}
