import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

const SOURCE = 'apps/client/shared/HomeScreen.kt'

/**
 * A fake Android CLI. It renders each `--fqn` to a file holding the source file's text, so an edit
 * changes the image; `Clock` draws its process id, and `Broken` fails.
 */
const ANDROID = (dir: string) => `
case "$1" in --version) echo "\${FAKE_VERSION:-1.1.17205650}"; exit 0 ;; esac
echo "Build log: /tmp/build.log"
if [ -n "$FAKE_BUILD_ERROR" ]; then
  echo "e: HomeScreen.kt:3 unresolved reference"
  printf '{\\n  "success": false,\\n  "globalError": "Build failed",\\n  "previews": []\\n}\\n'
  exit 1
fi
if [ "$2" = list ]; then
  printf '{\\n  "success": true,\\n  "previews": [{"methodFqn":"app.ui.HomeScreenKt.Dark"},{"methodFqn":"app.ui.HomeScreenKt.Dark"},{"methodFqn":"app.ui.Home_androidKt.Tablet"},{"methodFqn":"app.ui.OtherKt.Clock"},{"methodFqn":"app.ui.OtherKt.Broken"}]\\n}\\n'
  exit 0
fi
code=0; sep=""; out=""; results=""
for a in "$@"; do
  [ "$prev" = -o ] && out="$a"
  prev="$a"
  case "$a" in --fqn=*)
    f="\${a#--fqn=}"; img="$out/$f.png"
    mkdir -p "$out"
    case "$f" in *Clock) echo $$ > "$img" ;; *) cat "${dir}/${SOURCE}" > "$img" ;; esac
    issues="[]"
    case "$f" in *Broken) issues='[{"severity":"ERROR","message":"Cannot round NaN value."}]'; code=1 ;; esac
    results="$results$sep{\\"previewId\\":\\"$f\\",\\"methodFqn\\":\\"$f\\",\\"imagePath\\":\\"$img\\",\\"issues\\":$issues}"; sep="," ;;
  esac
done
printf '{\\n  "success": true,\\n  "results": [%s]\\n}\\n' "$results"
exit $code
`

let fx: Fixture
beforeEach(() => {
  fx = fixture('bun-workers', ['android'])
  mkdirSync(join(fx.dir, 'apps/client/shared'), { recursive: true })
  writeFileSync(join(fx.dir, SOURCE), 'package app.ui\n// one\n')
  fx.script('android', ANDROID(fx.dir))
})
afterEach(() => fx.cleanup())

const IMAGES = 'apps/client/build/kit-preview/images'

describe('preview of a gradle target', () => {
  test('--list prints each preview function once and renders nothing', async () => {
    const r = await fx.kit(['preview', 'client', '--list'])
    expect(r.stdout.trim().split('\n')).toEqual([
      'app.ui.HomeScreenKt.Dark',
      'app.ui.Home_androidKt.Tablet',
      'app.ui.OtherKt.Broken',
      'app.ui.OtherKt.Clock',
    ])
    expect(r.code).toBe(0)
    expect(existsSync(join(fx.dir, IMAGES))).toBe(false)
  })

  test('renders the previews of a file, given as a path or a bare name', async () => {
    for (const file of [SOURCE, 'HomeScreen.kt']) {
      const r = await fx.kit(['preview', 'client', file])
      expect(r.stderr).toContain('1 of 1 rendered')
      expect(r.stdout).toBe(`${IMAGES}/app.ui.HomeScreenKt.Dark.png\n`)
      expect(r.code).toBe(0)
    }
  })

  test('renders the previews of a platform file given as a bare name', async () => {
    const r = await fx.kit(['preview', 'client', 'Home.android.kt'])
    expect(r.stdout).toBe(`${IMAGES}/app.ui.Home_androidKt.Tablet.png\n`)
    expect(r.code).toBe(0)
  })

  test('a preview that throws fails the run and is named, with the rest still rendered', async () => {
    const r = await fx.kit(['preview', 'client', '--json'])
    expect(r.code).toBe(1)
    const doc = JSON.parse(r.stdout)
    expect(doc.ok).toBe(false)
    expect(doc.results.map((x: { status: string }) => x.status)).toEqual(['ok', 'ok', 'failed', 'ok'])
    expect(r.stderr).toContain('app.ui.OtherKt.Broken: Cannot round NaN value.')
  })

  test('--compare reports what an edit changed, not what never draws the same twice', async () => {
    expect((await fx.kit(['preview', 'client', 'Dark', 'Clock', '--out', 'before'])).code).toBe(0)
    writeFileSync(join(fx.dir, SOURCE), 'package app.ui\n// two\n')
    const r = await fx.kit(['preview', 'client', 'Dark', 'Clock', '--compare', 'before', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).comparison).toEqual({
      changed: ['app.ui.HomeScreenKt.Dark.png'],
      added: [],
      removed: [],
      unstable: ['app.ui.OtherKt.Clock.png'],
    })
  })

  test('a failed build is an error with its output, not an app without previews', async () => {
    const r = await fx.kit(['preview', 'client'], { env: { FAKE_BUILD_ERROR: '1' } })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Build failed')
    expect(r.stderr).toContain('unresolved reference')
  })

  test('an Android CLI without this command is a precondition error', async () => {
    const r = await fx.kit(['preview', 'client'], { env: { FAKE_VERSION: '0.9.1' } })
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('android update')
  })

  test('usage errors: no match, a missing file, a foreign --out, a bad --compare, web flags', async () => {
    mkdirSync(join(fx.dir, 'mine'))
    writeFileSync(join(fx.dir, 'mine/notes.txt'), 'keep')
    for (const [args, says] of [
      [['client', 'nosuch'], 'matches nosuch'],
      [['client', 'apps/No.kt'], 'apps/No.kt does not exist'],
      [['client', '--out', 'mine'], 'did not write'],
      [['client', '--compare', 'mine'], 'not a kit preview output'],
      [['client', '--no-image'], 'leaves nothing to write'],
      [['web', '--list'], 'gradle or kotlin target'],
    ] as const) {
      const r = await fx.kit(['preview', ...args])
      expect(r.stderr).toContain(says)
      expect(r.code).toBe(2)
    }
    expect(readFileSync(join(fx.dir, 'mine/notes.txt'), 'utf8')).toBe('keep')
  })

  test('--dry-run plans both commands and runs neither', async () => {
    const r = await fx.kit(['preview', 'client', '--dry-run', '--json'])
    const { plan } = JSON.parse(r.stdout)
    expect(
      plan.map((p: { cmd: string[]; cwd: string }) => `${p.cwd} ${p.cmd.slice(0, 4).join(' ')}`),
    ).toEqual(['apps/client android preview list :android', 'apps/client android preview render :android'])
    expect(existsSync(join(fx.dir, IMAGES))).toBe(false)
  })
})
