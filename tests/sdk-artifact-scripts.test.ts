import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')

let scratch: string
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'fern-sdk-artifacts-')) })
afterEach(() => { rmSync(scratch, { recursive: true, force: true }) })

function write(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

// Both scripts locate their inputs relative to import.meta.url, so each test runs a copy of the
// script inside a throwaway tree instead of touching the real vendored SDK.
function copyScript(root: string, name: string) {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(join(repo, 'scripts', name), join(root, 'scripts', name))
}

describe('scripts/verify-sdk.mjs', () => {
  const RUNTIME = { package: 'uniffi-bindgen-react-native', version: '0.29.3-1' }
  const GENERATED = 'export const a = 1\n'
  const INDEX = 'export * from "./generated/a"\n'
  const LICENSE = 'license text\n'

  let root: string
  const entry = (content: string) => ({ bytes: Buffer.byteLength(content), sha256: sha(content) })

  // A consistent tree: package.json, package-lock.json and sdk-lock.json agree, and every locked file matches.
  function tree(lockPatch: (lock: Record<string, any>) => void = () => {}) {
    root = join(scratch, 'verify')
    copyScript(root, 'verify-sdk.mjs')
    write(join(root, 'package.json'), JSON.stringify({ dependencies: { [RUNTIME.package]: RUNTIME.version } }))
    write(join(root, 'package-lock.json'), JSON.stringify({ packages: { [`node_modules/${RUNTIME.package}`]: { version: RUNTIME.version } } }))
    write(join(root, 'src/sdk/generated/a.ts'), GENERATED)
    write(join(root, 'src/sdk/index.ts'), INDEX)
    write(join(root, 'LICENSE.txt'), LICENSE)
    const lock: Record<string, any> = {
      schemaVersion: 1,
      runtime: RUNTIME,
      files: {
        'src/sdk/generated/a.ts': entry(GENERATED),
        'src/sdk/index.ts': entry(INDEX),
        'LICENSE.txt': entry(LICENSE),
      },
    }
    lockPatch(lock)
    write(join(root, 'scripts/sdk-lock.json'), JSON.stringify(lock))
  }
  const verify = () => spawnSync(process.execPath, [join(root, 'scripts/verify-sdk.mjs')], { encoding: 'utf8' })

  it('passes and reports the locked artifact count and runtime version', () => {
    tree()
    const result = verify()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Verified 3 locked SDK artifacts/notices and runtime 0.29.3-1.')
    expect(result.stdout).toContain('manual SDK rebuild workflow')
  })

  it('rejects an unsupported lock schema version', () => {
    tree(lock => { lock.schemaVersion = 2 })
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unsupported SDK lock schema')
  })

  it('rejects a package.json runtime that differs from the lock', () => {
    tree()
    write(join(root, 'package.json'), JSON.stringify({ dependencies: { [RUNTIME.package]: '0.30.0' } }))
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK runtime differs from the audited artifact lock')
  })

  it('rejects a package-lock.json runtime that differs from the lock', () => {
    tree()
    write(join(root, 'package-lock.json'), JSON.stringify({ packages: { [`node_modules/${RUNTIME.package}`]: { version: '0.30.0' } } }))
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK runtime differs from the audited artifact lock')
  })

  it('rejects a runtime missing from package-lock.json', () => {
    tree()
    write(join(root, 'package-lock.json'), JSON.stringify({ packages: {} }))
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK runtime differs from the audited artifact lock')
  })

  it('rejects an unlocked file added under generated/', () => {
    tree()
    write(join(root, 'src/sdk/generated/extra.ts'), 'export const extra = 1\n')
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK artifact file set differs from the audited lock')
  })

  it('rejects a locked generated file that is missing on disk', () => {
    tree(lock => { lock.files['src/sdk/generated/gone.ts'] = entry('export const gone = 1\n') })
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK artifact file set differs from the audited lock')
  })

  it('rejects a size mismatch before hashing', () => {
    tree()
    write(join(root, 'src/sdk/generated/a.ts'), GENERATED + '// padding\n')
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK artifact size mismatch: src/sdk/generated/a.ts')
  })

  it('rejects a same-size content change as a checksum mismatch', () => {
    tree()
    write(join(root, 'src/sdk/index.ts'), INDEX.replace('generated', 'g3n3rated'))
    expect(Buffer.byteLength(INDEX.replace('generated', 'g3n3rated'))).toBe(Buffer.byteLength(INDEX))
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SDK artifact checksum mismatch: src/sdk/index.ts')
  })

  it('rejects a symlink inside generated/', () => {
    tree()
    symlinkSync(join(root, 'LICENSE.txt'), join(root, 'src/sdk/generated/link.ts'))
    const result = verify()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected SDK entry: src/sdk/generated/link.ts')
  })
})

describe('scripts/stage-sdk-artifacts.mjs', () => {
  const WASM = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  const CARGO_LOCK = '# Cargo.lock\n'
  const WEB_MANIFEST = '[package]\nname = "web"\n'
  const PATCH = 'downgrade patch\n'
  const INDEX_WEB = 'import wasmPath from "./generated/wasm-bindgen/index_bg.wasm"\nexport { wasmPath }\n'

  let root: string
  let source: string
  let destination: string

  function aurora(overrides: { index?: string | null; wasmDir?: boolean } = {}) {
    root = join(scratch, 'stage')
    copyScript(root, 'stage-sdk-artifacts.mjs')
    write(join(root, 'LICENSE.txt'), 'license text\n')
    source = join(scratch, 'aurora')
    destination = join(scratch, 'candidate')
    if (overrides.wasmDir !== false) write(join(source, 'src/generated/wasm-bindgen/index_bg.wasm'), WASM)
    else mkdirSync(join(source, 'src/generated'), { recursive: true })
    write(join(source, 'src/generated/client.ts'), 'class Client {\n  async public run() {}\n}\n')
    write(join(source, 'src/generated/notes.txt'), 'async public untouched\n')
    if (overrides.index !== null) write(join(source, 'src/index.web.ts'), overrides.index ?? INDEX_WEB)
    write(join(source, 'rust_modules/matrix-rust-sdk/Cargo.lock'), CARGO_LOCK)
    write(join(source, 'rust_modules/matrix-rust-sdk/bindings/wasm/Cargo.toml'), WEB_MANIFEST)
    write(join(source, 'patches/0001-Downgrade-uniffi-to-0.29.4.patch'), PATCH)
  }
  const stage = (repetition = '1', ...extra: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/stage-sdk-artifacts.mjs'), source, destination, repetition, ...extra], {
      encoding: 'utf8',
      env: { ...process.env, FERN_YARN_VERSION: '4.9.0', FERN_RUSTC_VERSION: 'rustc 1.90', FERN_CARGO_VERSION: 'cargo 1.90' },
    })
  const buildInfo = () => JSON.parse(readFileSync(join(destination, 'build-info.json'), 'utf8'))

  it('prints usage when the repetition is not 1 or 2', () => {
    aurora()
    for (const repetition of ['0', '3', 'x']) {
      const result = stage(repetition)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('Usage: node scripts/stage-sdk-artifacts.mjs <aurora-checkout> <candidate-output> <repetition-1-or-2>')
    }
  })

  it('prints usage when the paths are missing', () => {
    aurora()
    const result = spawnSync(process.execPath, [join(root, 'scripts/stage-sdk-artifacts.mjs')], { encoding: 'utf8' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Usage: node scripts/stage-sdk-artifacts.mjs')
  })

  it('fails when the generator produced no wasm-bindgen directory', () => {
    aurora({ wasmDir: false })
    const result = stage()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('did not create the WASM bindings directory')
  })

  it('fails when the web wrapper never mentions the WASM file', () => {
    aurora({ index: 'export const nothing = 1\n' })
    const result = stage()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('The generated web initialization wrapper has no WASM import')
  })

  it('fails when the wrapper mentions the WASM file but has no rewritable import', () => {
    aurora({ index: "const wasmPath = 'index_bg.wasm'\n" })
    const result = stage()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Could not apply Fern's required Vite WASM URL import")
  })

  it('rejects a symlink in the generated output', () => {
    aurora()
    symlinkSync(join(source, 'src/generated/notes.txt'), join(source, 'src/generated/link.txt'))
    const result = stage()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected generated SDK symlink')
  })

  it('stages the SDK, rewrites the wrapper import and normalizes async public', () => {
    aurora()
    const result = stage('2')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Staged repetition 2: 5 SDK files, WASM SHA256 ${sha(WASM)}`)

    // Only .ts files get the modifier swap; other generated files are copied byte for byte.
    expect(readFileSync(join(destination, 'src/sdk/generated/client.ts'), 'utf8')).toBe('class Client {\n  public async run() {}\n}\n')
    expect(readFileSync(join(destination, 'src/sdk/generated/notes.txt'), 'utf8')).toBe('async public untouched\n')
    expect(readFileSync(join(destination, 'src/sdk/index.ts'), 'utf8')).toBe(
      'import wasmPath from "./generated/wasm-bindgen/index_bg.wasm?url"\nexport { wasmPath }\n',
    )
    expect(readFileSync(join(destination, 'LICENSE.txt'), 'utf8')).toBe('license text\n')
    expect(readFileSync(join(destination, 'Cargo.lock'), 'utf8')).toBe(CARGO_LOCK)
    expect(readFileSync(join(destination, 'web-Cargo.toml'), 'utf8')).toBe(WEB_MANIFEST)
  })

  it('rewrites single-quoted wrapper imports to the double-quoted ?url form', () => {
    aurora({ index: "import wasmPath from './generated/wasm-bindgen/index_bg.wasm'\n" })
    expect(stage().status).toBe(0)
    expect(readFileSync(join(destination, 'src/sdk/index.ts'), 'utf8')).toBe(
      'import wasmPath from "./generated/wasm-bindgen/index_bg.wasm?url"\n',
    )
  })

  it('records the build inputs and a checksum for every staged file', () => {
    aurora()
    expect(stage('1').status).toBe(0)
    const info = buildInfo()
    expect(info).toMatchObject({
      schemaVersion: 1,
      repetition: 1,
      yarnVersion: '4.9.0',
      rustcVersion: 'rustc 1.90',
      cargoVersion: 'cargo 1.90',
      rustSdkBuildPatch: 'absorbed-upstream',
      wasmSha256: sha(WASM),
      cargoLockSha256: sha(CARGO_LOCK),
      webManifestSha256: sha(WEB_MANIFEST),
      downgradePatchSha256: sha(PATCH),
      generatedFileCount: 5,
    })
    expect(Object.keys(info.files).sort()).toEqual([
      'LICENSE.txt',
      'client.ts',
      'notes.txt',
      'src/sdk/index.ts',
      'wasm-bindgen/index_bg.wasm',
    ])
    expect(info.files['wasm-bindgen/index_bg.wasm']).toEqual({ bytes: WASM.byteLength, sha256: sha(WASM) })
    // The recorded hash is of the staged (rewritten) file, not of the Aurora original.
    const client = readFileSync(join(destination, 'src/sdk/generated/client.ts'))
    expect(info.files['client.ts']).toEqual({ bytes: client.byteLength, sha256: sha(client) })
  })

  it('stores the repetition number and keeps the staged output identical across runs', () => {
    aurora()
    expect(stage('1').status).toBe(0)
    const first = readFileSync(join(destination, 'build-info.json'), 'utf8')
    expect(stage('2').status).toBe(0)
    const second = buildInfo()
    expect(second.repetition).toBe(2)
    expect({ ...JSON.parse(first), repetition: 2 }).toEqual(second)
  })
})
