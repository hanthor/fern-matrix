import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const compare = join(root, 'scripts/compare-sdk-builds.mjs')

const CLOSURE = 'wasm_bindgen__convert__closures_____invoke__'
const GLUE_JS = 'wasm-bindgen/index.js'
const GLUE_DTS = 'wasm-bindgen/index.d.ts'
const WASM_DTS = 'wasm-bindgen/index_bg.wasm.d.ts'
const WASM = 'wasm-bindgen/index_bg.wasm'

type Info = Record<string, unknown> & { files: Record<string, { bytes: number; sha256: string }>; wasmSha256: string }

// Stable glue, a closure export whose name differs per build, then the tail the script ignores.
const glue = (suffix: string) => `export const stable = 1\nfunction ${CLOSURE}${suffix}() {}\n`
const dts = (suffix: string) => `export const stable: number\ndeclare function ${CLOSURE}${suffix}(): void\n`

const baseInfo = (): Info => ({
  auroraCommit: 'a', rustSdkCommit: 'b', generatorCommit: 'c', nodeVersion: 'v24', yarnVersion: '4',
  rustcVersion: '1.90', cargoVersion: '1.90', wasmBindgenVersion: '0.2.105', binaryenVersion: '123',
  cargoLockSha256: 'lock', webManifestSha256: 'manifest', downgradePatchSha256: 'patch',
  rustSdkBuildPatch: 'absorbed-upstream', wasmSha256: 'wasm-1',
  files: {
    'index.ts': { bytes: 10, sha256: 'ts' },
    [GLUE_JS]: { bytes: 30, sha256: 'js-1' },
    [GLUE_DTS]: { bytes: 40, sha256: 'dts-1' },
    [WASM_DTS]: { bytes: 50, sha256: 'wasm-dts-1' },
    [WASM]: { bytes: 60, sha256: 'wasm-1' },
  },
})

let scratch: string
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'fern-sdk-compare-')) })
afterEach(() => { rmSync(scratch, { recursive: true, force: true }) })

// Writes a staged build directory: build-info.json plus the glue files the script reads back.
function build(name: string, info: Info, glueFiles: Record<string, string> = {}) {
  const dir = join(scratch, name)
  mkdirSync(join(dir, 'src/sdk/generated/wasm-bindgen'), { recursive: true })
  writeFileSync(join(dir, 'build-info.json'), JSON.stringify(info))
  const files = { [GLUE_JS]: glue('a'), [GLUE_DTS]: dts('a'), [WASM_DTS]: dts('a'), ...glueFiles }
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, 'src/sdk/generated', path), content)
  return dir
}
const run = (...args: string[]) => spawnSync(process.execPath, [compare, ...args], { encoding: 'utf8' })
const second = (change: (info: Info) => void) => {
  const info = structuredClone(baseInfo())
  change(info)
  return info
}

describe('scripts/compare-sdk-builds.mjs', () => {
  it('requires both build directories', () => {
    const result = run(build('one', baseInfo()))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Usage: node scripts/compare-sdk-builds.mjs <build-1-dir> <build-2-dir>')
  })

  it('fails when a build has no build-info.json', () => {
    const one = build('one', baseInfo())
    const two = join(scratch, 'empty')
    mkdirSync(two)
    const result = run(one, two)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('build-info.json')
  })

  it('reports a byte-for-byte match when the WASM hashes agree', () => {
    const result = run(build('one', baseInfo()), build('two', baseInfo()))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Two clean builds match byte-for-byte: 5 generated SDK files; Cargo.lock lock; WASM wasm-1.')
  })

  it('accepts differing WASM and closure-export glue and says the checksums need validating', () => {
    const info = second(i => {
      i.wasmSha256 = 'wasm-2'
      i.files[WASM] = { bytes: 60, sha256: 'wasm-2' }
      i.files[GLUE_JS] = { bytes: 30, sha256: 'js-2' }
      i.files[GLUE_DTS] = { bytes: 40, sha256: 'dts-2' }
      i.files[WASM_DTS] = { bytes: 50, sha256: 'wasm-dts-2' }
    })
    const result = run(
      build('one', baseInfo()),
      build('two', info, { [GLUE_JS]: glue('b'), [GLUE_DTS]: dts('b'), [WASM_DTS]: dts('b') }),
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('The WASM hashes differ (wasm-1 vs wasm-2)')
    expect(result.stdout).toContain('must be validated by the app build and live integration suite')
  })

  it.each([
    'auroraCommit', 'rustSdkCommit', 'generatorCommit', 'nodeVersion', 'yarnVersion',
    'rustcVersion', 'cargoVersion', 'wasmBindgenVersion', 'binaryenVersion',
  ])('rejects a changed toolchain input: %s', (key) => {
    const result = run(build('one', baseInfo()), build('two', second(i => { i[key] = 'changed' })))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Build inputs differ: ${key}`)
  })

  it.each(['cargoLockSha256', 'webManifestSha256', 'downgradePatchSha256', 'rustSdkBuildPatch'])(
    'rejects a source input that changed between runs: %s',
    (key) => {
      const result = run(build('one', baseInfo()), build('two', second(i => { i[key] = 'changed' })))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(`Source build input changed between runs: ${key}`)
    },
  )

  it('rejects differing generated file sets', () => {
    const info = second(i => { i.files['extra.ts'] = { bytes: 1, sha256: 'x' } })
    const result = run(build('one', baseInfo()), build('two', info))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Two source rebuilds produced different SDK file sets')
  })

  it('rejects a stable file whose hash changed', () => {
    const info = second(i => { i.files['index.ts'] = { bytes: 10, sha256: 'ts-changed' } })
    const result = run(build('one', baseInfo()), build('two', info))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Pinned source builds changed stable generated files:\nindex.ts')
  })

  it('rejects a size change even in a file whose hash may vary', () => {
    const info = second(i => { i.files[GLUE_JS] = { bytes: 31, sha256: 'js-2' } })
    const result = run(build('one', baseInfo()), build('two', info))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`stable generated files:\n${GLUE_JS}`)
  })

  it('rejects a closure glue file whose stable section changed', () => {
    const info = second(i => { i.files[GLUE_JS] = { bytes: 30, sha256: 'js-2' } })
    const result = run(
      build('one', baseInfo()),
      build('two', info, { [GLUE_JS]: `export const stable = 2\nfunction ${CLOSURE}b() {}\n` }),
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Pinned source builds changed the stable WASM glue surface: ${GLUE_JS}`)
  })

  it('rejects a declaration file whose non-closure lines changed', () => {
    const info = second(i => { i.files[GLUE_DTS] = { bytes: 40, sha256: 'dts-2' } })
    const result = run(
      build('one', baseInfo()),
      build('two', info, { [GLUE_DTS]: `export const stable: string\ndeclare function ${CLOSURE}b(): void\n` }),
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`changed the stable WASM glue surface: ${GLUE_DTS}`)
  })

  it('fails when the closure export section cannot be found', () => {
    const result = run(build('one', baseInfo()), build('two', baseInfo(), { [GLUE_JS]: 'export const stable = 1\n' }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Could not identify generated closure export section in ${GLUE_JS}`)
  })

  it('fails when the WASM is missing from both file sets', () => {
    const info = baseInfo()
    delete info.files[WASM]
    const result = run(build('one', info), build('two', structuredClone(info)))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Generated WASM is missing from the staged output: ${WASM}`)
  })
})
