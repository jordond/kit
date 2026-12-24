import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cachedGradle,
  compactTree,
  compareImages,
  fileClass,
  INDEX_FILE,
  issueText,
  lacksTooling,
  olderThan,
  parseCliOutput,
  pickPreviews,
  type PreviewIndex,
  type RenderEntry,
  renderStatus,
  requireReplaceable,
  sourceClasses,
  usedGradleVersion,
} from '../../src/lib/compose-preview'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kit-compose-preview-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const entry = (...issues: RenderEntry['issues'] & {}): RenderEntry => ({
  previewId: 'p',
  methodFqn: 'a.BKt.P',
  issues,
})

test('olderThan compares version numbers, not text', () => {
  expect(olderThan('1.0.9', '1.1.0')).toBe(true)
  expect(olderThan('1.10.0', '1.9.0')).toBe(false)
  expect(olderThan('1.1', '1.1.0')).toBe(false)
})

test('parseCliOutput finds the document after build output that has braces of its own', () => {
  const out =
    'Build log: /x {1}\nw: { unused }\n{\n  "success": true,\n  "previews": [ { "methodFqn": "a.BKt.P" } ]\n}\n'
  const parsed = parseCliOutput(out)!
  expect(parsed.doc.previews).toEqual([{ methodFqn: 'a.BKt.P' }])
  expect(parsed.text).toContain('Build log: /x')
  expect(parseCliOutput('no document')).toBeUndefined()
  expect(parseCliOutput('{\n  "success": tr')).toBeUndefined()
})

test('fileClass: the JVM class of a file, with @file:JvmName', () => {
  expect(fileClass('x/homeScreen.kt', 'package app.ui\n')).toBe('app.ui.HomeScreenKt')
  expect(fileClass('H.kt', '@file:JvmName("Home")\n\npackage app.`in`.ui\n')).toBe('app.in.ui.Home')
  expect(fileClass('H.kt', '@file:[OptIn(X::class) JvmName("Home")]\npackage a\n')).toBe('a.Home')
  expect(fileClass('H.kt', 'fun x() = 1')).toBeUndefined()
})

test('fileClass: a file name that is not a Java identifier, named as the Kotlin compiler does', () => {
  const pkg = 'package app.ui\n'
  expect(fileClass('src/androidMain/HomePreviews.android.kt', pkg)).toBe('app.ui.HomePreviews_androidKt')
  expect(fileClass('my-screen.kt', pkg)).toBe('app.ui.My_screenKt')
  expect(fileClass('2fa.kt', pkg)).toBe('app.ui._2faKt')
  expect(fileClass('écran.kt', pkg)).toBe('app.ui.ÉcranKt')
  expect(fileClass('a\u0663b.kt', pkg)).toBe('app.ui.A_bKt')
  expect(fileClass('Home.android.kt', `@file:JvmName("Home")\n${pkg}`)).toBe('app.ui.Home')
})

test('pickPreviews: a name in any case, or the exact class of a file', () => {
  const all = ['a.HomeKt.Dark', 'a.HomeKt.Light', 'a.HomeKt2.Dark', 'b.PaywallKt.Preview']
  expect(pickPreviews(all, ['paywall'], new Set())).toEqual(['b.PaywallKt.Preview'])
  expect(pickPreviews(all, [], new Set(['a.HomeKt']))).toEqual(['a.HomeKt.Dark', 'a.HomeKt.Light'])
})

test('pickPreviews with sourceClasses: the previews of a platform file', () => {
  writeFileSync(join(dir, 'Home.android.kt'), 'package a\n')
  const all = ['a.HomeKt.Dark', 'a.Home_androidKt.Dark']
  expect(pickPreviews(all, [], sourceClasses(['Home.android.kt'], dir))).toEqual(['a.Home_androidKt.Dark'])
})

describe('render results', () => {
  test('an exception fails; a framework class the renderer lacks only warns', () => {
    expect(renderStatus(entry())).toBe('ok')
    expect(renderStatus(entry({ severity: 'ERROR', message: 'Cannot round NaN value.' }))).toBe('failed')
    const gap = { severity: 'ERROR', message: 'android/view/inputmethod/InputConnectionWrapper' }
    expect(renderStatus(entry(gap))).toBe('warning')
    expect(renderStatus(entry(gap, { severity: 'ERROR', message: 'boom' }))).toBe('failed')
    expect(renderStatus(entry({ severity: 'WARNING', message: 'x' }))).toBe('warning')
  })
  test('missing ui-tooling is a failure that is recognised and named', () => {
    const r = entry({
      severity: 'ERROR',
      message: '',
      missingClasses: ['androidx.compose.ui.tooling.ComposeViewAdapter'],
    })
    expect(renderStatus(r)).toBe('failed')
    expect(lacksTooling(r)).toBe(true)
    expect(issueText(r)).toBe('missing androidx.compose.ui.tooling.ComposeViewAdapter')
  })
})

test('compareImages: bytes decide; a partial run removes only what it rendered', () => {
  const side = (name: string, images: Record<string, string>) => {
    const index: PreviewIndex = { results: [] }
    mkdirSync(join(dir, name))
    for (const [image, body] of Object.entries(images)) {
      writeFileSync(join(dir, name, image), body)
      index.results.push({ id: image, preview: image.split('_')[0]!, status: 'ok', image })
    }
    return { dir: join(dir, name), index }
  }
  const before = side('before', { 'A_0.png': '1', 'A_1.png': '1', 'B_0.png': '1', 'C_0.png': '1' })
  const after = side('after', { 'A_0.png': '2', 'B_0.png': '1', 'D_0.png': '1' })
  expect(compareImages(before, after, false)).toEqual({
    changed: ['A_0.png'],
    added: ['D_0.png'],
    removed: ['A_1.png', 'C_0.png'],
  })
  expect(compareImages(before, after, true).removed).toEqual(['A_1.png'])
})

test('compactTree keeps nodes with semantics, in dp, without repeating a wrapper', () => {
  const bounds = { left: 20, top: 40, width: 200, height: 100 }
  const text = {
    name: 'Text',
    bounds,
    semantics: { text: ['Hi'] },
    sourceLocation: { fileName: 'A.kt', lineNumber: 7 },
  }
  const button = {
    name: 'Button',
    bounds,
    semantics: { role: 'Button', isViewGroup: true },
    children: [{ name: 'Row', bounds, semantics: { role: 'Button' }, children: [text] }],
  }
  const tree = {
    width: 400,
    height: 800,
    densityDpi: 320,
    components: [{ name: 'Box', bounds, children: [button] }],
  }
  expect(compactTree(tree)).toBe(
    '200x400 dp\nButton role="Button" @10,20 100x50\n  Text text=["Hi"] @10,20 100x50 A.kt:7\n',
  )
})

test('requireReplaceable: only a new, empty or kit-made directory is emptied', () => {
  const out = join(dir, 'out')
  requireReplaceable(out, dir)
  mkdirSync(out)
  requireReplaceable(out, dir)
  writeFileSync(join(out, 'mine.txt'), '')
  expect(() => requireReplaceable(out, dir)).toThrow('out holds files kit preview did not write')
  writeFileSync(join(out, INDEX_FILE), '{"results":[]}')
  requireReplaceable(out, dir)
})

test('the toolchain project: the newest Gradle it ran, from the wrapper cache', () => {
  for (const v of ['9.8.0', '9.10.0', 'buildOutputCleanup'])
    mkdirSync(join(dir, '.gradle', v), { recursive: true })
  expect(usedGradleVersion(dir)).toBe('9.10.0')
  const bin = join(dir, 'home/wrapper/dists/gradle-9.10.0-bin/abc/gradle-9.10.0/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'gradle'), '')
  const env = { GRADLE_USER_HOME: join(dir, 'home') }
  expect(cachedGradle('9.10.0', env)).toBe(join(bin, 'gradle'))
  expect(cachedGradle('9.8.0', env)).toBeUndefined()
})
