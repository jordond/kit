import { z } from 'zod'
import { redact } from '../secrets'
import { type Client, StoreError } from './http'
import { ActionRefused } from './types'

/**
 * In-app purchases staged in a draft review submission. A first-time product is submitted with the
 * app's next version: once it is selected on the version page, App Store Connect puts its IAP
 * version in the app's draft `reviewSubmissions` (state READY_FOR_REVIEW, no `submittedDate`) as one
 * `reviewSubmissionItems`, and locks the version (localizations, review screenshot) although nothing
 * has gone to Apple. kit takes the item out, waits for the version to read PREPARE_FOR_SUBMISSION,
 * edits, and puts it back.
 *
 * Observed by hand, not documented by Apple: the items expose no relationship to the IAP version
 * (and GET on one is 403), but an item id is base64url of `<submissionId>|17|<inAppPurchaseVersionId>`;
 * `inAppPurchaseVersion` is accepted as the item's relationship on create. An id that does not
 * decode that way is treated as not staged. Subscriptions were not verified: their type code is
 * unknown, so they are not unstaged.
 */

export const DRAFT = 'PREPARE_FOR_SUBMISSION'
export const READY_FOR_REVIEW = 'READY_FOR_REVIEW'
/** Version and product states in which App Store Connect locks a version and its review screenshot. */
export const LOCKED = new Set([READY_FOR_REVIEW, 'WAITING_FOR_REVIEW', 'IN_REVIEW'])
/** The item type code seen in in-app purchase version item ids. */
const IAP_VERSION_CODE = '17'

/** Where an IAP version sits in a review submission. */
export interface ReviewPlacement {
  submissionId: string
  itemId: string
  /** The submission went to Apple (it has a `submittedDate`, or has left READY_FOR_REVIEW). */
  submitted: boolean
}

/** What an unstage-edit-restage action carries. */
export interface StagedPayload {
  submissionId: string
  itemId: string
  versionId: string
}

/** The plan's words for an edit that takes a product out of its draft submission and back. */
export const STAGED_SUFFIX = ' (unstage, edit, restage)'

const links = z.object({ next: z.string().nullish() }).optional()
const submissionsResponse = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      attributes: z.object({ state: z.string().nullish(), submittedDate: z.string().nullish() }).optional(),
    }),
  ),
  links,
})
const itemsResponse = z.object({ data: z.array(z.object({ id: z.string() })), links })
const versionsResponse = z.object({
  data: z.array(z.object({ id: z.string(), attributes: z.object({ state: z.string().nullish() }) })),
  links,
})

/** The IAP version id an item id names, or undefined when it is not one kit recognizes. */
export function itemVersion(itemId: string, submissionId: string): string | undefined {
  try {
    if (!/^[A-Za-z0-9_-]+={0,2}$/.test(itemId)) return undefined
    const parts = Buffer.from(itemId, 'base64url').toString('utf8').split('|')
    if (parts.length !== 3) return undefined
    const [sub, code, version] = parts
    if (sub !== submissionId || code !== IAP_VERSION_CODE || !version || !/^[\w-]+$/.test(version))
      return undefined
    return version
  } catch {
    return undefined
  }
}

async function pages<T extends { links?: { next?: string | null } }>(
  client: Client,
  path: string,
  query: Record<string, string | number>,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const out: T[] = []
  let next: string | undefined = path
  let q: typeof query | undefined = query
  while (next) {
    const page: T = await client.request('GET', next, { query: q, schema })
    out.push(page)
    next = page.links?.next ?? undefined
    q = undefined
  }
  return out
}

/** IAP version id → its place in one of the app's open review submissions. */
export async function reviewPlacements(client: Client, appId: string): Promise<Map<string, ReviewPlacement>> {
  const out = new Map<string, ReviewPlacement>()
  const submissions = (
    await pages(client, 'v1/reviewSubmissions', { 'filter[app]': appId, limit: 200 }, submissionsResponse)
  ).flatMap((p) => p.data)
  for (const s of submissions) {
    const state = s.attributes?.state ?? undefined
    if (state === 'COMPLETE') continue
    const submitted = !!s.attributes?.submittedDate || state !== READY_FOR_REVIEW
    const items = (
      await pages(client, `v1/reviewSubmissions/${s.id}/items`, { limit: 200 }, itemsResponse)
    ).flatMap((p) => p.data)
    for (const item of items) {
      const version = itemVersion(item.id, s.id)
      if (version) out.set(version, { submissionId: s.id, itemId: item.id, submitted })
    }
  }
  return out
}

/**
 * Why a locked version or product cannot be edited, for notes and skip reasons; undefined when
 * nothing in `states` locks it. A READY_FOR_REVIEW kit cannot place is not called "in review": it
 * may be staged in a submission kit could not read.
 */
export function lockReason(
  states: (string | undefined)[],
  what: string,
  submitted?: boolean,
): string | undefined {
  const locked = states.find((x) => x && LOCKED.has(x))
  if (!locked) return undefined
  if (locked !== READY_FOR_REVIEW || submitted)
    return `the product is ${locked}: App Store Connect locks ${what} while it is in review`
  return `the product is ${READY_FOR_REVIEW} and kit found it in no draft review submission it can take it out of: App Store Connect locks ${what} until it leaves the submission`
}

export interface StagedOptions {
  sleep: (ms: number) => Promise<void>
  pollMs?: number
  pollLimitMs?: number
}

const text = (e: unknown) => redact(e instanceof Error ? e.message : String(e))

/**
 * Take an IAP version out of its draft review submission, wait until it reads
 * PREPARE_FOR_SUBMISSION, run `edit`, and put it back, whether the edit worked or not. An edit
 * that fails is rethrown naming the product; a restage that fails names the product as left out
 * of the draft submission.
 */
export async function withUnstaged(
  client: Client,
  target: { productId: string; iapId: string; staged: StagedPayload },
  edit: () => Promise<void>,
  opts: StagedOptions,
): Promise<void> {
  const { productId, iapId, staged } = target
  const every = opts.pollMs ?? 2000
  const limit = opts.pollLimitMs ?? 60_000
  // Nothing changed if this fails: no restage.
  await client.request('DELETE', `v1/reviewSubmissionItems/${staged.itemId}`, { schema: z.unknown() })
  let failure: unknown
  try {
    // The version leaves READY_FOR_REVIEW a moment after the delete; edits before that are 409s.
    for (let waited = 0; ; waited += every) {
      const versions = (
        await pages(client, `v2/inAppPurchases/${iapId}/versions`, { limit: 50 }, versionsResponse)
      ).flatMap((p) => p.data)
      const state = versions.find((v) => v.id === staged.versionId)?.attributes.state ?? undefined
      if (state === DRAFT) break
      if (waited >= limit) {
        throw new Error(
          `the in-app purchase version is still ${state ?? 'missing'} ${limit / 1000} s after leaving the draft review submission`,
        )
      }
      await opts.sleep(every)
    }
    await edit()
  } catch (e) {
    failure = e
  }
  try {
    await restage(client, staged, every, opts.sleep)
  } catch (e) {
    throw new Error(
      `${productId} (App Store Connect id ${iapId}) is left out of the draft review submission: putting it back failed (${text(e)})${failure ? `, after the edit failed too (${text(failure)})` : ''}. Select it again under In-App Purchases on the app version page in App Store Connect`,
    )
  }
  if (failure) {
    const msg = text(failure)
    const why = `${msg.startsWith(productId) ? '' : `${productId}: `}${msg} (it is back in the draft review submission)`
    throw failure instanceof ActionRefused ? new ActionRefused(why) : new Error(why)
  }
}

/** Put the version back in the draft submission; a 409 right after an edit is retried a few times. */
async function restage(
  client: Client,
  staged: StagedPayload,
  every: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.request('POST', 'v1/reviewSubmissionItems', {
        body: {
          data: {
            type: 'reviewSubmissionItems',
            relationships: {
              reviewSubmission: { data: { type: 'reviewSubmissions', id: staged.submissionId } },
              inAppPurchaseVersion: { data: { type: 'inAppPurchaseVersions', id: staged.versionId } },
            },
          },
        },
        schema: z.unknown(),
      })
      return
    } catch (e) {
      if (!(e instanceof StoreError) || e.status !== 409 || attempt >= 5) throw e
      await sleep(every)
    }
  }
}
