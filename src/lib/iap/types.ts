/** Shared shapes of `kit iap`: stores, status rows and planned actions (plan-4 §4). */

export const STORES = ['apple', 'play', 'revenuecat'] as const
export type Store = (typeof STORES)[number]

export const STORE_NAME: Record<Store, string> = {
  apple: 'App Store Connect',
  play: 'Google Play',
  revenuecat: 'RevenueCat',
}

export type SyncState = 'missing' | 'in-sync' | 'differs' | 'extra'

export interface StatusRow {
  store: Store
  /** File id (or the store's id for `extra`). */
  id: string
  sync: SyncState
  /** For `differs`: which fields. */
  fields?: string[]
  /** `--replace-screenshots`: review screenshots the plan leaves alone, by Apple product id, and why. */
  skippedScreenshots?: { id: string; reason: string }[]
  /** The store's own state (MISSING_METADATA, ACTIVE, DRAFT, attached …). */
  storeState?: string
  notes?: string[]
}

export interface Action<P = unknown> {
  store: Store
  /** File id the action belongs to; actions of one id run in order and stop at the first failure. */
  id: string
  kind: string
  /** One short phrase for the plan (`create`, `price 4.99`). */
  summary: string
  /** What apply needs; never printed. */
  payload?: P
  /**
   * Apple: the product is staged in the app's draft review submission; apply takes it out for the
   * edit and puts it back.
   */
  unstage?: boolean
}

export interface ActionResult {
  id: string
  kind: string
  ok: boolean
  /** Not run: an earlier action of the same id failed, or the store refused it (`reason`). */
  skipped?: boolean
  /** Why the store refused the action; nothing changed, and the product's other actions still ran. */
  reason?: string
  error?: string
}

export interface Diff<A extends Action = Action> {
  rows: StatusRow[]
  actions: A[]
}

export interface StoreAdapter<Desired, Observed, A extends Action = Action> {
  store: Store
  /** Heading for the plan and status (`App Store Connect (com.example)`). */
  label: string
  /** Reads only. Throws for store-level failures (bad creds, app not found). */
  observe(desired: Desired[]): Promise<Observed>
  /** Pure. `extras: false` (a `--product` filter) leaves out store products the run did not ask about. */
  diff(desired: Desired[], observed: Observed, opts?: { extras: boolean }): Diff<A>
  /** Optional read-only pass over the plan (Apple: resolve price points); may turn actions into errors. */
  prepare?(actions: A[], observed: Observed): Promise<A[]>
  apply(action: A): Promise<void>
}

/** `--replace-screenshots`: delete the review screenshot in App Store Connect, then upload the file's. */
export const REPLACE_SCREENSHOT_KIND = 'replace-screenshot'

/** What a replace action carries, for one-time products and subscription plans alike. */
export interface ReplaceScreenshotPayload {
  /** The Apple product id the screenshot belongs to (a plan's, for a subscription). */
  productId: string
  /** The screenshot resource to delete. */
  screenshotId: string
  screenshot: { path: string; fileName: string; size: number; md5: string }
}

/**
 * Thrown by `apply` when the store refuses an action it is allowed to refuse (Apple: a review
 * screenshot of a product in review). Nothing changed: the action is skipped, not failed.
 */
export class ActionRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionRefused'
  }
}

/** An action that only fails: planned when the file asks for something the store cannot do. */
export const ERROR_KIND = 'error'

export function errorAction(store: Store, id: string, message: string): Action<{ message: string }> {
  return { store, id, kind: ERROR_KIND, summary: `error: ${message}`, payload: { message } }
}
