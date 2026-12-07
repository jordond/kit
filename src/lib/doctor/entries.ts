import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installDir, KIT_DIR } from '../../config/load'
import type { KitConfig } from '../../config/schema'
import { AGENTS_FILE, agentGuide, agentPlan, applyAgents, currentBlock, guideFacts } from '../agents'
import { findChrome } from '../chrome'
import { compareVersions, kitCopyAt, pathKit } from '../kit-copy'
import { latestVersion } from '../kitref'
import {
  baseTsconfig,
  hasKitCode,
  isKitTarget,
  KIT_TARGET,
  KIT_TSCONFIG_FILE,
  kitToolsInstall,
  missingKitTools,
  parseTsconfig,
  pinsZod,
  repoTsconfig,
  repoViteConfig,
  tsconfigRepeatsBase,
  viteConfigRepeatsPreset,
  withKitTarget,
} from '../kit-target'
import { androidSdkDir, findSdkTool, hostAbi, installedSystemImages, SDK_TOOLS } from '../devices'
import { preferredSystemImage, systemImagePackage } from '../devices/pick'
import { findMaestro } from '../maestro/bin'
import { detectPackageManager, hasBin, installRoot, pmExec } from '../pm'
import { runQuiet } from '../proc'
import { verbSpec } from '../targets'
import { isWorker } from '../worker'
import { globalInstaller, newerThan, readUpdateState, updateCheckOff } from '../self-update'
import { checkGithubSecrets, plainExpressions } from '../env/github'
import { fillEnv } from '../env/init'
import { iapSecretNames } from '../iap/creds'
import { storeTargets } from '../iap/model'
import { onGitHubActions, releaseSecrets, renameHints } from '../release/creds'
import { checkXcconfigOwnership as xcconfigClash, xcconfigApplies } from '../release/builtin-preflights'
import { SCHEME_HINT, schemeState, strayScheme } from '../release/scheme'
import { androidVersionDrift, iosVersionDrift } from '../release/version'
import { parseToml, readToml } from '../toml'
import {
  type BunPins,
  type Check,
  bunPin,
  catalogPath,
  checkAdb,
  checkAndroidSdk,
  checkAndroidVersion,
  checkBun,
  checkCatalogKeys,
  checkChrome,
  checkCiPin,
  checkEmulator,
  checkEnvFile,
  checkIosScheme,
  checkIosVersion,
  checkXcconfigOwnership,
  checkJava,
  checkKitDir,
  checkKtlint,
  checkAgentGuide,
  checkLefthook,
  checkLeftovers,
  emptyGemfile,
  redundantInstalls,
  stubPackage,
  checkMaestro,
  checkMaestroJava,
  checkMise,
  checkPathKit,
  checkIapCredentials,
  checkGithubSecretNames,
  checkReleaseSecrets,
  checkRuby,
  checkSimulator,
  checkToolchain,
  checkUnreadable,
  checkWranglerLogin,
  checkXcode,
  LEFTHOOK_FILES,
  type Probe,
  parseJavaVersion,
  parseKtlintVersion,
  parseMiseTools,
} from './checks'
import { androidVersionFix, ciPinFix, iosVersionFix, pinVersion } from './fixes'

/**
 * What `kit doctor` probes in a repo: one entry per check, in report order. An entry reads the
 * machine and the repo and hands the result to its pure check (./checks.ts).
 */

/** `run` returns undefined for a check that does not apply to the repo. */
export interface Entry {
  id: string
  run: () => Check | undefined | Promise<Check | undefined>
}

/**
 * `<pm> install` for a worker whose wrangler is missing, resolved like the probe: the package
 * manager of the nearest lockfile walking up from the worker dir, run where that install lives.
 */
export function workerInstall(root: string, workerDir: string): { cmd: string[]; cwd: string } {
  const dir = join(root, workerDir)
  return {
    cmd: [detectPackageManager(dir, root), 'install'],
    cwd: relative(root, installRoot(dir, root)) || '.',
  }
}

export { hasBin }

/**
 * The checks for `root`. Probes run once per pass and are shared between checks; `refresh` drops
 * them, so entries run again after a fix see the machine as it is now.
 */
export function doctorEntries(
  root: string,
  config: KitConfig | undefined,
  opts: { strictCi?: boolean } = {},
): { entries: Entry[]; refresh: () => void } {
  const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : undefined)
  let probes = new Map<string, Promise<unknown>>()
  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    if (!probes.has(key)) probes.set(key, fn())
    return probes.get(key) as Promise<T>
  }
  const probe = (cmd: string[]): Promise<Probe> =>
    once(cmd.join(' '), async () => (Bun.which(cmd[0]!) ? await runQuiet(cmd, { cwd: root }) : undefined))

  const targets = Object.values(config?.targets ?? {})
  // The Kotlin toolchain provisions its own JDK and Android SDK: neither is required for it.
  const gradle = !!config?.gradle || targets.some((t) => t.kind === 'gradle')
  const toolchainRoot = config?.toolchain?.root
  const wrapperPath = toolchainRoot === undefined ? undefined : join(root, toolchainRoot, 'kotlin')
  const ios = !!config?.release?.ios
  const fastlane = ios || !!config?.release?.android
  // `kit app` and `kit device` drive these apps; adb, an emulator and a simulator are theirs alone.
  const iosDevice = ios || !!config?.app?.ios
  const androidDevice = !!config?.release?.android || !!config?.app?.android
  const worker = targets.find((t) => isWorker(root, t))
  // kotlin targets lint and format with ktlint unless both verbs are overridden or off.
  const ktlintUsed = targets.some(
    (t) =>
      t.kind === 'kotlin' &&
      (verbSpec(t, 'lint').run === undefined || verbSpec(t, 'format').run === undefined),
  )
  const lefthookFile = LEFTHOOK_FILES.find((f) => existsSync(join(root, f)))
  const miseFile = ['mise.toml', '.mise.toml'].find((f) => existsSync(join(root, f)))
  // The kit pin: `.kit/package.json` when the repo installs kit there, else the root package.json.
  const pkgFile = installDir(root) === '.' ? 'package.json' : `${installDir(root)}/package.json`
  const catalogFile = catalogPath(config)

  const java = () => probe(['java', '-version'])
  const ruby = () => probe(['ruby', '--version'])
  const ktlint = async () => (ktlintUsed ? await probe(['ktlint', '--version']) : undefined)
  const wrangler = async (): Promise<Probe | 'skip'> => {
    if (!worker) return 'skip'
    const dir = join(root, worker.dir)
    // Never let `bun x` download wrangler just to ask who is logged in.
    if (!hasBin(root, worker.dir, 'wrangler')) return undefined
    return await runQuiet(pmExec(detectPackageManager(dir, root), 'wrangler', 'whoami'), {
      cwd: dir,
    }).catch(() => undefined)
  }
  const mise = async (): Promise<Check> => {
    if (!miseFile) return checkMise(undefined, {})
    let tools: Record<string, string>
    try {
      tools = parseMiseTools(readToml(join(root, miseFile)).tools)
    } catch (e) {
      return checkUnreadable('mise', 'mise.toml versions', miseFile, e)
    }
    const [j, r] = await Promise.all([java(), ruby()])
    const detected: Record<string, string | undefined> = {
      bun: Bun.version,
      java: j?.code === 0 ? parseJavaVersion(j.output) : undefined,
      ruby: r?.output.match(/ruby (\d[\w.]*)/)?.[1],
    }
    if (tools.ktlint) {
      const k = await ktlint()
      detected.ktlint = k?.code === 0 ? parseKtlintVersion(k.output) : undefined
    }
    if (tools.node) detected.node = (await probe(['node', '--version']))?.output.trim().replace(/^v/, '')
    return checkMise(tools, detected, !!Bun.which('mise'))
  }
  // The pins the setup action reads, in its order: mise.toml, then package.json, else .kit/package.json.
  const bun = (): Check => {
    const pins: BunPins = {}
    try {
      if (miseFile) {
        pins.mise = parseMiseTools(readToml(join(root, miseFile)).tools).bun
        pins.miseFile = miseFile
      }
    } catch {
      // An unreadable mise.toml is the mise check's to report.
    }
    const manifest = ['package.json', `${KIT_DIR}/package.json`].find((f) => existsSync(join(root, f)))
    try {
      if (manifest) {
        pins.packageManager = bunPin(JSON.parse(read(manifest) ?? '{}') as Record<string, unknown>)
        pins.manifest = manifest
      }
    } catch {
      // Likewise the package-json check's.
    }
    // kit's launcher starts `bun` from PATH, so the running bun is the one a shell finds.
    return checkBun(Bun.version, pins)
  }
  const lefthook = async (): Promise<Check> => {
    let hook: string | undefined
    if (lefthookFile) {
      // --git-path follows worktrees and core.hooksPath.
      const r = await probe(['git', 'rev-parse', '--git-path', 'hooks/pre-commit'])
      const hookPath = r?.code === 0 ? resolve(root, r.output.trim()) : undefined
      if (hookPath && existsSync(hookPath)) hook = readFileSync(hookPath, 'utf8')
    }
    return checkLefthook(lefthookFile, !!Bun.which('lefthook'), hook, onGitHubActions())
  }
  const toolchain = (): Check => {
    const wrapper = wrapperPath && existsSync(wrapperPath) ? readFileSync(wrapperPath, 'utf8') : undefined
    let executable = false
    if (wrapperPath && wrapper !== undefined) {
      try {
        accessSync(wrapperPath, constants.X_OK)
        executable = true
      } catch {}
    }
    return checkToolchain(toolchainRoot, wrapper, executable)
  }
  const kitPin = (): { pin?: string; unreadable?: Check } => {
    const text = read(pkgFile)
    try {
      const pkg = (text ? JSON.parse(text) : {}) as {
        devDependencies?: Record<string, string>
        dependencies?: Record<string, string>
      }
      return { pin: pkg.devDependencies?.['@jordond/kit'] ?? pkg.dependencies?.['@jordond/kit'] }
    } catch (e) {
      return { unreadable: checkUnreadable('package-json', 'package.json', pkgFile, e) }
    }
  }
  const workflows = (): { file: string; text: string }[] => {
    const wfDir = join(root, '.github/workflows')
    return existsSync(wfDir)
      ? readdirSync(wfDir)
          .filter((f) => /\.ya?ml$/.test(f))
          .map((f) => ({ file: f, text: readFileSync(join(wfDir, f), 'utf8') }))
      : []
  }
  const ciPin = (): Check => {
    const wf = workflows()
    const { pin } = kitPin()
    const version = pinVersion(pin)
    return checkCiPin(wf, pin, opts.strictCi === true, () => (version ? ciPinFix(root, version) : undefined))
  }
  const leftovers = (): Check | undefined => {
    const findings: { detail: string; hint: string }[] = []
    const rel = (d: string) => (d === '.' || d === '' ? '' : `${d.replace(/\/+$/, '')}/`)
    try {
      if (fastlane) {
        const dirs = [
          ...new Set(
            ['.', config?.release?.fastlaneDir, config?.gradle?.root, config?.toolchain?.root].filter(
              (d): d is string => d !== undefined,
            ),
          ),
        ]
        for (const d of dirs) {
          const gemfile = `${rel(d)}Gemfile`
          const text = read(gemfile)
          if (text === undefined || !emptyGemfile(text)) continue
          const lock = existsSync(join(root, `${gemfile}.lock`)) ? ' and Gemfile.lock' : ''
          findings.push({
            detail: `${gemfile} declares no gems`,
            hint: `Delete ${gemfile}${lock}: kit runs fastlane from its own bundle`,
          })
        }
      }
      const installed = installDir(root)
      for (const t of targets) {
        if ((t.kind !== 'gradle' && t.kind !== 'kotlin') || t.dir === '.' || t.dir === installed) continue
        const file = `${rel(t.dir)}package.json`
        let pkg: unknown
        try {
          const text = read(file)
          if (text === undefined) continue
          pkg = JSON.parse(text)
        } catch {
          continue
        }
        if (!stubPackage(pkg)) continue
        const name = (pkg as { name?: unknown }).name
        findings.push({
          detail: `${file} is a stub (its scripts only echo)`,
          hint: `kit runs a ${t.kind} target without package scripts. Delete it if no workspace depends on \`${typeof name === 'string' ? name : t.dir}\`, then run the install to update the lockfile`,
        })
      }
      const has = {
        root: existsSync(join(root, 'package.json')),
        kit: existsSync(join(root, KIT_DIR, 'package.json')),
      }
      for (const { file, text } of workflows()) {
        let doc: unknown
        try {
          doc = Bun.YAML.parse(plainExpressions(text))
        } catch {
          continue
        }
        for (const step of redundantInstalls(doc, has)) {
          findings.push({
            detail: `.github/workflows/${file}: "${step}" repeats the setup action's install`,
            hint: "Delete the step: jordond/kit/.github/actions/setup has already installed there (install defaults to 'true')",
          })
        }
      }
    } catch {
      // A file that cannot be read or parsed is no finding.
    }
    return checkLeftovers(findings)
  }
  const catalog = (): Check => {
    try {
      const text = catalogFile ? read(catalogFile) : undefined
      return checkCatalogKeys(catalogFile, text === undefined ? undefined : parseToml(text))
    } catch (e) {
      return checkUnreadable('catalog', 'catalog keys', catalogFile ?? '', e)
    }
  }

  const kitCode = async (): Promise<Check | undefined> => {
    const tsconfigFile = repoTsconfig(root)
    const viteFile = repoViteConfig(root)
    if (!hasKitCode(root) && !tsconfigFile && !viteFile) return undefined
    const target = config ? withKitTarget(root, config).targets[KIT_TARGET] : undefined
    const tsconfig = tsconfigFile ? parseTsconfig(read(tsconfigFile) ?? '') : undefined
    let viteRepeats = false
    if (viteFile) {
      try {
        // The file as `vp` loads it; one that does not load here (vite-plus not installed) is the repo's.
        const mod = (await import(pathToFileURL(join(root, viteFile)).href)) as { default?: unknown }
        viteRepeats = viteConfigRepeatsPreset(mod.default, await import('../../vite'))
      } catch {}
    }
    const missing = missingKitTools(root, config)
    return checkKitDir({
      builtin: !!target && isKitTarget(target),
      missing,
      install: kitToolsInstall(root, missing),
      tsconfigRepeats: !!tsconfig && tsconfigRepeatsBase(tsconfig, baseTsconfig()),
      zodPin: !!tsconfig && pinsZod(tsconfig),
      viteRepeats: viteRepeats ? viteFile : undefined,
      fix: {
        description: `rewrite ${tsconfigFile ?? '.kit/tsconfig.json'} to extend @jordond/kit/tsconfig.json`,
        action: {
          edit: () => {
            if (tsconfigFile) writeFileSync(join(root, tsconfigFile), KIT_TSCONFIG_FILE)
            return undefined
          },
        },
      },
    })
  }

  const entries: Entry[] = [
    { id: 'bun', run: bun },
    {
      id: 'kit',
      run: async () => {
        const own = kitCopyAt(import.meta.dir)
        const onPath = pathKit()
        if (!own || !onPath) return undefined
        const same = realpathSync(onPath.dir) === realpathSync(own.dir)
        // A release newer than the global kit: asked of npm now, else what the last lookup found.
        const latest =
          updateCheckOff() || !globalInstaller(onPath.dir)
            ? undefined
            : newerThan(onPath.version, (await latestVersion(3_000)) ?? readUpdateState().latest)
        if (same && !latest) return undefined
        const older = !same && compareVersions(onPath.version, own.version) < 0
        return checkPathKit(onPath.version, own.version, older, latest)
      },
    },
    { id: 'java', run: async () => checkJava(await java(), gradle) },
    { id: 'ruby', run: async () => checkRuby(await ruby(), fastlane) },
    {
      id: 'xcode',
      run: async () =>
        checkXcode(
          process.platform === 'darwin' ? await probe(['xcodebuild', '-version']) : undefined,
          ios,
          process.platform,
        ),
    },
    {
      id: 'android-sdk',
      run: () =>
        checkAndroidSdk(
          process.env,
          config?.gradle ? read(join(config.gradle.root, 'local.properties')) : undefined,
          existsSync,
          gradle,
        ),
    },
    {
      id: 'adb',
      run: () =>
        config && androidDevice
          ? checkAdb(findSdkTool({ root, config }, 'adb', ...SDK_TOOLS.adb))
          : undefined,
    },
    {
      id: 'emulator',
      run: () => {
        if (!config || !androidDevice) return undefined
        const env = { root, config }
        const image = preferredSystemImage(installedSystemImages(androidSdkDir(root, config)), hostAbi())
        return checkEmulator({
          emulator: !!findSdkTool(env, 'emulator', ...SDK_TOOLS.emulator),
          avdmanager: !!findSdkTool(env, 'avdmanager', ...SDK_TOOLS.avdmanager),
          image: image && systemImagePackage(image),
          abi: hostAbi(),
        })
      },
    },
    {
      id: 'simulator',
      run: async () =>
        iosDevice
          ? checkSimulator(
              process.platform === 'darwin'
                ? await probe(['xcrun', 'simctl', 'list', 'runtimes', '-j'])
                : undefined,
              process.platform,
            )
          : undefined,
    },
    {
      id: 'maestro',
      run: async () => {
        if (!config?.maestro) return undefined
        const bin = findMaestro()
        // The installer puts maestro in ~/.maestro/bin, which a non-interactive shell may not have on PATH.
        return checkMaestro(
          bin ? await runQuiet([bin, '--version'], { cwd: root }).catch(() => undefined) : undefined,
          config.maestro.version,
        )
      },
    },
    {
      id: 'maestro-java',
      run: async () =>
        config?.maestro ? checkMaestroJava(await java(), checkJava(await java(), gradle)) : undefined,
    },
    {
      id: 'chrome',
      run: async () => {
        if (!config?.shots) return undefined
        const bin = findChrome(process.env)
        return checkChrome(
          bin ? await runQuiet([bin, '--version'], { cwd: root }).catch(() => undefined) : undefined,
        )
      },
    },
    { id: 'toolchain', run: () => (toolchainRoot !== undefined ? toolchain() : undefined) },
    {
      id: 'wrangler',
      run: async () =>
        checkWranglerLogin(await wrangler(), worker ? workerInstall(root, worker.dir) : undefined),
    },
    { id: 'ktlint', run: async () => (ktlintUsed ? checkKtlint(await ktlint(), true) : undefined) },
    { id: 'mise', run: mise },
    { id: 'lefthook', run: lefthook },
    { id: 'kit-dir', run: kitCode },
    {
      id: 'env',
      run: () =>
        checkEnvFile(read('.env.example'), read('.env'), {
          description: 'copy the missing keys from .env.example into .env (kit env)',
          action: {
            edit: () => {
              fillEnv(root)
              return undefined
            },
          },
          after: 'Set the values of the copied keys in .env',
        }),
    },
    {
      id: 'agents',
      run: () =>
        config
          ? checkAgentGuide(currentBlock(read(AGENTS_FILE)), agentGuide(config, guideFacts(root, config)), {
              description: 'kit agents sync',
              action: {
                edit: () => {
                  applyAgents(root, agentPlan(root, config))
                  return undefined
                },
              },
            })
          : undefined,
    },
    {
      id: 'ios-version',
      run: () =>
        config?.release?.ios?.xcconfig
          ? checkIosVersion(
              () => iosVersionDrift(root, config),
              (d) => iosVersionFix(root, d),
            )
          : undefined,
    },
    {
      id: 'ios-scheme',
      run: () =>
        config
          ? checkIosScheme(
              () => schemeState(root, config),
              SCHEME_HINT,
              () => strayScheme(root, config),
              !!config.toolchain,
            )
          : undefined,
    },
    {
      id: 'xcconfig-ownership',
      run: () =>
        config && xcconfigApplies(root, config)
          ? checkXcconfigOwnership(() => xcconfigClash(root, config))
          : undefined,
    },
    {
      id: 'android-version',
      run: () =>
        config?.toolchain && config.release?.android
          ? checkAndroidVersion(
              () => androidVersionDrift(root, config),
              (d) => androidVersionFix(root, d),
            )
          : undefined,
    },
    {
      id: 'release-secrets',
      run: () =>
        checkReleaseSecrets(releaseSecrets(config), process.env, onGitHubActions(), (m) =>
          renameHints(m, (old) => !!process.env[old]),
        ),
    },
    {
      id: 'github-secrets',
      run: async () => (config ? checkGithubSecretNames(await checkGithubSecrets(root, config)) : undefined),
    },
    {
      id: 'iap-credentials',
      run: () =>
        checkIapCredentials(
          config?.iap ? iapSecretNames(storeTargets(config, config.iap)) : undefined,
          process.env,
        ),
    },
    { id: 'ci-pin', run: ciPin },
    { id: 'leftovers', run: leftovers },
    { id: 'catalog', run: catalog },
    { id: 'package-json', run: () => kitPin().unreadable },
  ]
  return {
    entries,
    refresh: () => {
      probes = new Map()
    },
  }
}
