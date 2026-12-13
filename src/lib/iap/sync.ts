import type { KitContext } from '../../cli/command'
import { requireProject } from '../../cli/command'
import pc from 'picocolors'
import { ExitCode, KitError } from '../errors'
import { emitJson } from '../log'
import { confirm, text } from '../prompt'
import { prodConfirmed } from '../release/creds'
import { redact } from '../secrets'
import { runSteps, type Step, type StepFlags } from '../steps'
import { appleAdapter } from './apple'
import { appleSubscriptionsAdapter } from './apple-subscriptions'
import { iapCreds } from './creds'
import { createClient, createPacer } from './http'
import { requireCatalog } from './load'
import {
  appleDesired,
  appleSubscriptionsDesired,
  type Catalog,
  pacificToday,
  playDesired,
  playSubscriptionsDesired,
  rcDesired,
  rcOfferingsDesired,
  type StoreTargets,
  storeTargets,
} from './model'
import { jsonDocument, planLines, type StoreReport, screenshotReport, statusLines } from './plan-print'
import { playAdapter } from './play'
import { playSubscriptionsAdapter } from './play-subscriptions'
import { revenuecatAdapter } from './revenuecat'
import { revenuecatOfferingsAdapter } from './revenuecat-offerings'
import {
  type Action,
  ActionRefused,
  type ActionResult,
  STORE_NAME,
  STORES,
  type Store,
  type StoreAdapter,
} from './types'

/**
 * `kit iap status` and `kit iap sync` (plan-4 §2, §4, §14): observe every selected store (reads
 * only), diff against the product file, print; `sync` then confirms and applies. A store is one or
 * more adapters (one-time products, subscriptions, offerings) printed as one block and applied in
 * that order. Apple and Play apply concurrently, RevenueCat after them. A store without credentials is skipped; a failed action
 * skips the rest of that product on that store; the summary names every failure.
 *
 * `--replace-screenshots` is the one delete: an App Store review screenshot that differs from the
 * file is deleted and uploaded again. It has the production gate (type "prod"; `--yes` does not
 * skip it), and a product Apple will not let go of is skipped with the reason.
 *
 * An App Store product staged in the app's draft review submission is taken out of it for a
 * localization or screenshot edit and put back in the same run; the confirmation says so.
 */

export interface IapRunOptions {
  mode: 'status' | 'sync'
  stores: string[]
  products: string[]
  /** Subscriptions: apply a changed price to new subscribers (never migrates existing ones). */
  allowPriceChange?: boolean
  /** App Store Connect: delete a review screenshot that differs from the file and upload the file's. */
  replaceScreenshots?: boolean
}

type AnyAdapter = StoreAdapter<unknown, unknown>

/** One adapter of a store (one-time products, subscriptions, offerings) and what it should hold. */
interface Part {
  /** What the part holds, for progress lines. */
  name: 'products' | 'subscriptions' | 'offerings'
  adapter: AnyAdapter
  desired: unknown[]
  observed?: unknown
}

/** One store: its parts run in order and print as one block. */
interface Unit {
  report: StoreReport
  parts: Part[]
  /** Which part applies each planned action. */
  owner: Map<Action, Part>
  /** Where the store's client reports each request; the running step points it at its tree line. */
  progress: (line: string) => void
}

function select(targets: StoreTargets, wanted: string[]): Store[] {
  const configured = STORES.filter((s) => targets[s])
  if (!configured.length) {
    throw new KitError(
      'iap configures no store',
      'Add iap.apple, iap.play or iap.revenuecat to kit.config.ts',
      ExitCode.config,
    )
  }
  if (!wanted.length) return configured
  for (const s of wanted) {
    if (!(STORES as readonly string[]).includes(s)) {
      throw new KitError(`Unknown store "${s}"`, `Use ${STORES.join(', ')}`, ExitCode.usage)
    }
    if (!configured.includes(s as Store)) {
      throw new KitError(
        `iap.${s} is not configured`,
        `Add it to kit.config.ts, or drop --store ${s}`,
        ExitCode.usage,
      )
    }
  }
  return configured.filter((s) => wanted.includes(s))
}

/** `--product` takes product, subscription and offering ids. */
function filterCatalog(catalog: Catalog, ids: string[]): Catalog {
  if (!ids.length) return catalog
  const known = new Set([
    ...catalog.products.map((p) => p.id),
    ...catalog.subscriptions.map((s) => s.id),
    ...catalog.offerings.map((o) => o.id),
  ])
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length) {
    throw new KitError(`Not in the product file: ${unknown.join(', ')}`, undefined, ExitCode.usage)
  }
  return {
    ...catalog,
    products: catalog.products.filter((p) => ids.includes(p.id)),
    subscriptions: catalog.subscriptions.filter((s) => ids.includes(s.id)),
    offerings: catalog.offerings.filter((o) => ids.includes(o.id)),
  }
}

interface BuildInput {
  targets: StoreTargets
  /** The whole file: decides which parts a store has, and what offering packages point at. */
  full: Catalog
  /** What this run asked for (`--product`). */
  catalog: Catalog
  today: string
  allowPriceChange: boolean
  replaceScreenshots: boolean
}

function build(store: Store, input: BuildInput): Unit {
  const { targets, full, catalog, today, allowPriceChange, replaceScreenshots } = input
  const label = {
    apple: `${STORE_NAME.apple} (${targets.apple?.bundleId})`,
    play: `${STORE_NAME.play} (${targets.play?.packageName})`,
    revenuecat: `${STORE_NAME.revenuecat} (${targets.revenuecat?.projectId})`,
  }[store]
  const unit: Unit = {
    report: { store, label, rows: [], actions: [] },
    parts: [],
    owner: new Map(),
    progress: () => {},
  }
  const onProgress = (line: string) => unit.progress(line)
  const creds = iapCreds(store, targets)
  if (!creds.ok) {
    unit.report.skipped = creds.reason
    return unit
  }
  // A part that the file has nothing for is left out: no requests, no extra scopes.
  const part = (name: Part['name'], adapter: unknown, desired: unknown[], wanted: boolean) => {
    if (wanted) unit.parts.push({ name, adapter: adapter as AnyAdapter, desired })
  }
  const hasProducts = full.products.length > 0
  const hasSubscriptions = full.subscriptions.length > 0
  if (store === 'apple') {
    const client = createClient({ store, token: creds.token, onProgress })
    const bundleId = targets.apple!.bundleId
    part(
      'products',
      appleAdapter(client, { bundleId, today, replaceScreenshots }),
      appleDesired(catalog, today),
      hasProducts,
    )
    part(
      'subscriptions',
      appleSubscriptionsAdapter(client, { bundleId, today, allowPriceChange, replaceScreenshots }),
      appleSubscriptionsDesired(catalog),
      hasSubscriptions,
    )
  } else if (store === 'play') {
    const client = createClient({ store, token: creds.token, onProgress })
    const packageName = targets.play!.packageName
    part('products', playAdapter(client, { packageName }), playDesired(catalog, today), hasProducts)
    part(
      'subscriptions',
      playSubscriptionsAdapter(client, { packageName, allowPriceChange }),
      playSubscriptionsDesired(catalog),
      hasSubscriptions,
    )
  } else {
    // RevenueCat allows 60 project-configuration calls a minute, shared by every endpoint.
    const pace = Number(process.env.KIT_RC_PACE_MS ?? 1000)
    const client = createClient({ store, token: creds.token, pace: createPacer(pace), onProgress })
    const apps = { apple: !!targets.apple, play: !!targets.play, test: !!targets.revenuecat!.testStore }
    const ids = {
      projectId: targets.revenuecat!.projectId,
      bundleId: targets.apple?.bundleId,
      packageName: targets.play?.packageName,
      testStore: apps.test,
    }
    // Products first: offering packages attach the RevenueCat products this part creates.
    part(
      'products',
      revenuecatAdapter(client, ids),
      rcDesired(catalog, apps),
      hasProducts || hasSubscriptions,
    )
    part(
      'offerings',
      revenuecatOfferingsAdapter(client, { ...ids, products: rcDesired(full, apps) }),
      rcOfferingsDesired(catalog),
      full.offerings.length > 0,
    )
  }
  if (unit.parts[0]) unit.report.label = unit.parts[0].adapter.label
  return unit
}

const message = (e: unknown): string => redact(e instanceof Error ? e.message : String(e))

/**
 * Parts observe one after another (they share the store's client and its pacing). A part that
 * fails to read is reported on its own; the store's other parts still plan and apply. Under a
 * `--product` filter a part with nothing asked of it is not read at all.
 */
async function observe(unit: Unit, extras: boolean, say: Say = () => {}): Promise<void> {
  const errors: string[] = []
  for (const part of unit.parts) {
    if (!extras && !part.desired.length) continue
    say(`Reading ${part.name}`)
    try {
      part.observed = await part.adapter.observe(part.desired)
      const { rows, actions } = part.adapter.diff(part.desired, part.observed, { extras })
      const planned = part.adapter.prepare ? await part.adapter.prepare(actions, part.observed) : actions
      unit.report.rows.push(...rows)
      unit.report.actions.push(...planned)
      for (const a of planned) unit.owner.set(a, part)
    } catch (e) {
      const hint = e instanceof KitError ? e.hint : undefined
      const text = `${message(e)}${hint ? ` (${hint})` : ''}`
      errors.push(unit.parts.length > 1 ? `${part.adapter.label}: ${text}` : text)
    }
  }
  if (errors.length) unit.report.error = errors.join('; ')
}

async function apply(unit: Unit, say: Say = () => {}): Promise<void> {
  const results: ActionResult[] = []
  const failed = new Set<string>()
  const total = unit.report.actions.length
  for (const [i, action] of unit.report.actions.entries()) {
    say(`${i + 1}/${total} ${action.id}: ${action.summary}`)
    if (failed.has(action.id)) {
      results.push({ id: action.id, kind: action.kind, ok: false, skipped: true })
      continue
    }
    try {
      await unit.owner.get(action)!.adapter.apply(action)
      results.push({ id: action.id, kind: action.kind, ok: true })
    } catch (e) {
      // Refused by the store with nothing changed: skipped, and the product's other actions still run.
      if (e instanceof ActionRefused) {
        results.push({ id: action.id, kind: action.kind, ok: false, skipped: true, reason: message(e) })
        continue
      }
      failed.add(action.id)
      results.push({ id: action.id, kind: action.kind, ok: false, error: message(e) })
    }
  }
  unit.report.results = results
}

/** Sets a store's progress line: the running step's line, plus the request in flight when `detail`. */
type Say = (line: string) => void

/**
 * One tree line per store while `run` works on it. The store's client reports each request under
 * the current line when `detail` is on (a terminal, or --verbose); in CI one line per request is noise.
 * A store left with `report.error` (or `failed`) shows as failed; the report still carries it.
 */
function storeStep(
  unit: Unit,
  detail: boolean,
  run: (say: Say) => Promise<void>,
  failed: () => string | undefined,
): Step {
  return {
    title: unit.report.label,
    task: async (update) => {
      let current = ''
      unit.progress = detail ? (line) => update(`${current} ${pc.dim(`· ${line}`)}`) : () => {}
      try {
        await run((line) => {
          current = line
          update(line)
        })
      } finally {
        unit.progress = () => {}
      }
      const error = failed()
      if (error) throw new Error(error)
    },
  }
}

/**
 * The gate in front of the one delete `kit iap` sends, with the rule of a production release: type
 * "prod" at a terminal, which `--yes` does not skip and `--yes-prod` does; on GitHub Actions the `production`
 * environment's reviewers answer it. Only GITHUB_ACTIONS counts: CI=true can come from a shell.
 */
async function confirmReplace(
  ctx: Pick<KitContext, 'flags' | 'log'>,
  ids: string[],
  total: number,
): Promise<boolean> {
  const n = `${ids.length} review screenshot${ids.length === 1 ? '' : 's'}`
  ctx.log.warn(`Deletes ${n} in App Store Connect, then uploads the local file:`)
  for (const id of ids) ctx.log.info(`    ${id}`)
  if (prodConfirmed(ctx.flags)) return true
  const others = total - ids.length
  const rest = others ? ` and apply ${others} other change${others === 1 ? '' : 's'}` : ''
  const typed = await text({ ...ctx.flags, yes: false }, `Type "prod" to delete and replace ${n}${rest}`, {
    hint: 'Replacing review screenshots deletes in production: it needs a terminal (or --yes-prod, or CI with the production environment); --yes does not skip it',
  })
  return typed.trim() === 'prod'
}

export async function runIap(
  ctx: Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>,
  opts: IapRunOptions,
): Promise<void> {
  const { root, config } = requireProject(ctx)
  const { iap, catalog: full } = requireCatalog(root, config, ctx.log)
  const targets = storeTargets(config, iap)
  const stores = select(targets, opts.stores)
  const catalog = filterCatalog(full, opts.products)
  const today = pacificToday()
  const allowPriceChange = !!opts.allowPriceChange
  const replaceScreenshots = !!opts.replaceScreenshots && stores.includes('apple')
  if (opts.replaceScreenshots && !replaceScreenshots) {
    ctx.log.info('--replace-screenshots does nothing here: only App Store Connect has review screenshots')
  }
  const json = (ok: boolean) => emitJson(jsonDocument(reports, ok, { replaceScreenshots }))
  const units = stores.map((s) =>
    build(s, { targets, full, catalog, today, allowPriceChange, replaceScreenshots }),
  )
  const say = (lines: string[]) => {
    if (!ctx.flags.json) for (const l of lines) ctx.log.info(l)
  }

  const flags: StepFlags = ctx.flags
  const detail = flags.verbose || (!!process.stderr.isTTY && !flags.ci)
  for (const u of units) if (u.report.skipped) ctx.log.warn(`${u.report.label}: skipped, ${u.report.skipped}`)
  const live = units.filter((u) => !u.report.skipped)
  if (!flags.json && live.length)
    ctx.log.step(`Reading ${live.length === 1 ? 'the store' : `${live.length} stores`}`)
  await runSteps(
    live.map((u) =>
      storeStep(
        u,
        detail,
        (say) => observe(u, !opts.products.length, say),
        () => u.report.error,
      ),
    ),
    flags,
    { concurrent: true },
  )
  const reports = units.map((u) => u.report)
  const storeFailed = reports.some((r) => r.error)

  if (opts.mode === 'status') {
    say(statusLines(reports))
    if (ctx.flags.json) json(!storeFailed)
    if (storeFailed) process.exitCode = ExitCode.failed
    return
  }

  const total = reports.reduce((n, r) => n + r.actions.length, 0)
  say(planLines(reports))
  const shots = replaceScreenshots ? reports.filter((r) => r.store === 'apple').map(screenshotReport) : []
  const replacing = shots.flatMap((s) => s.planned)
  for (const s of shots.flatMap((x) => x.skipped)) {
    ctx.log.warn(`${s.id}: review screenshot not replaced: ${s.reason}`)
  }
  if (replaceScreenshots && !replacing.length && !storeFailed && !shots.some((s) => s.skipped.length)) {
    ctx.log.info('No review screenshot to replace')
  }
  const unstaging = [...new Set(reports.flatMap((r) => r.actions.filter((a) => a.unstage).map((a) => a.id)))]
  const products = (n: number) => `${n} product${n === 1 ? '' : 's'}`
  if (!total || ctx.flags.dryRun) {
    if (ctx.flags.dryRun && unstaging.length) {
      ctx.log.info(
        `Would take ${products(unstaging.length)} out of the draft review submission for the edit and put ${unstaging.length === 1 ? 'it' : 'them'} back: ${unstaging.join(', ')}`,
      )
    }
    if (ctx.flags.dryRun && replacing.length) {
      ctx.log.info(
        `Would delete and replace ${replacing.length} review screenshot${replacing.length === 1 ? '' : 's'}: ${replacing.join(', ')}`,
      )
    }
    if (!total)
      ctx.log.success(
        reports.every((r) => r.skipped)
          ? 'Nothing to do: no store has credentials'
          : storeFailed
            ? 'Nothing to apply in the stores that answered'
            : 'Nothing to do: every store matches the file',
      )
    else ctx.log.info('Dry run: nothing applied')
    if (ctx.flags.json) json(!storeFailed)
    if (storeFailed) process.exitCode = ExitCode.failed
    return
  }
  if (unstaging.length) {
    ctx.log.warn(
      `${products(unstaging.length)} staged for review with the next app version ${unstaging.length === 1 ? 'leaves' : 'leave'} the draft review submission for the length of the edit, and ${unstaging.length === 1 ? 'goes' : 'go'} back in this run: ${unstaging.join(', ')}`,
    )
  }
  const go = replacing.length
    ? await confirmReplace(ctx, replacing, total)
    : await confirm(ctx.flags, `Apply ${total} change${total === 1 ? '' : 's'}?`)
  if (!go) {
    ctx.log.info('Nothing applied')
    return
  }

  const byStore = (s: Store) => units.filter((u) => u.report.store === s && u.report.actions.length)
  const applySteps = (us: Unit[]) =>
    us.map((u) =>
      storeStep(
        u,
        detail,
        (say) => apply(u, say),
        () => {
          const bad = (u.report.results ?? []).filter((x) => !x.ok && !x.skipped).length
          return bad ? `${bad} failed` : undefined
        },
      ),
    )
  if (!flags.json) ctx.log.step(`Applying ${total} change${total === 1 ? '' : 's'}`)
  // Apple and Play together; RevenueCat after, since its products point at theirs.
  await runSteps(applySteps([...byStore('apple'), ...byStore('play')]), flags, { concurrent: true })
  await runSteps(applySteps(byStore('revenuecat')), flags)

  let failures = 0
  for (const r of reports) {
    if (!r.results) continue
    const bad = r.results.filter((x) => !x.ok && !x.skipped)
    const refused = r.results.filter((x) => x.reason)
    const done = r.results.filter((x) => x.ok).length
    failures += bad.length
    const tail = refused.length ? `, ${refused.length} skipped` : ''
    if (!bad.length) ctx.log.success(`${r.label}: ${done} applied${tail}`)
    else {
      ctx.log.error(`${r.label}: ${done} applied, ${bad.length} failed${tail}`)
      for (const b of bad) ctx.log.info(`  ${b.id} (${b.kind}): ${b.error}`)
    }
    for (const s of refused) ctx.log.warn(`  ${s.id} (${s.kind}) skipped: ${s.reason}`)
  }
  const ok = !failures && !storeFailed
  if (ctx.flags.json) json(ok)
  if (!ok) process.exitCode = ExitCode.failed
}
