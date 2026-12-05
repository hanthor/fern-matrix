import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/set-sdk-workspace-member.py')
const entry = '    "bindings/wasm",\n'
const manifest = (members: string[]) =>
  `[workspace]\nresolver = "2"\nmembers = [\n${members.map((m) => `    "${m}",\n`).join('')}]\n`

let scratch: string
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'fern-sdk-member-')) })
afterEach(() => { rmSync(scratch, { recursive: true, force: true }) })

// A Cargo.toml at rust_modules/matrix-rust-sdk/, the only location the script agrees to edit.
function sdkCargo(content: string, dir = join(scratch, 'rust_modules/matrix-rust-sdk')) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'Cargo.toml')
  writeFileSync(path, content)
  return path
}
const run = (path: string, ...flags: string[]) => spawnSync('python3', [script, path, ...flags], { encoding: 'utf8' })

describe('scripts/set-sdk-workspace-member.py', () => {
  it('--enable adds bindings/wasm right after the xtask member, keeping its indentation', () => {
    const path = sdkCargo(manifest(['crates/matrix-sdk', 'xtask', 'testing/sdk-test']))
    const result = run(path, '--enable')
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(manifest(['crates/matrix-sdk', 'xtask', 'bindings/wasm', 'testing/sdk-test']))
  })

  it('--enable still finds a tab-indented xtask entry', () => {
    const path = sdkCargo('members = [\n\t"xtask",\n]\n')
    expect(run(path, '--enable').status).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe('members = [\n\t"xtask",\n    "bindings/wasm",\n]\n')
  })

  it('--enable refuses a workspace that already lists bindings/wasm and leaves it unchanged', () => {
    const content = manifest(['xtask', 'bindings/wasm'])
    const path = sdkCargo(content)
    const result = run(path, '--enable')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('bindings/wasm is already a workspace member')
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it.each([
    ['no', ['crates/matrix-sdk'], 0],
    ['two', ['xtask', 'crates/other', 'xtask'], 2],
  ])('--enable refuses a workspace with %s xtask members', (_label, members, found) => {
    const content = manifest(members)
    const path = sdkCargo(content)
    const result = run(path, '--enable')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Expected exactly one workspace xtask member, found ${found}`)
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it('without --enable removes bindings/wasm', () => {
    const path = sdkCargo(manifest(['crates/matrix-sdk', 'xtask', 'bindings/wasm']))
    expect(run(path).status).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(manifest(['crates/matrix-sdk', 'xtask']))
  })

  it('without --enable leaves a workspace that has no bindings/wasm byte-identical', () => {
    const content = manifest(['crates/matrix-sdk', 'xtask'])
    const path = sdkCargo(content)
    expect(run(path).status).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it('enabling then disabling restores the original manifest', () => {
    const content = manifest(['crates/matrix-sdk', 'xtask'])
    const path = sdkCargo(content)
    expect(run(path, '--enable').status).toBe(0)
    expect(readFileSync(path, 'utf8')).toContain(entry)
    expect(run(path).status).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it.each([[true], [false]])('refuses duplicate bindings/wasm entries (enable=%s) without editing', (enable) => {
    const content = manifest(['xtask', 'bindings/wasm', 'bindings/wasm'])
    const path = sdkCargo(content)
    const result = run(path, ...(enable ? ['--enable'] : []))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unexpected duplicate bindings/wasm workspace entries')
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it.each([
    ['a file not named Cargo.toml', 'rust_modules/matrix-rust-sdk', 'Cargo.lock'],
    ['a checkout not named matrix-rust-sdk', 'rust_modules/other-sdk', 'Cargo.toml'],
    ['a checkout outside rust_modules', 'vendor/matrix-rust-sdk', 'Cargo.toml'],
  ])('refuses to edit %s', (_label, dir, name) => {
    const content = manifest(['xtask'])
    const target = join(scratch, dir)
    mkdirSync(target, { recursive: true })
    const path = join(target, name)
    writeFileSync(path, content)
    const result = run(path, '--enable')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Refusing to edit anything except rust_modules/matrix-rust-sdk/Cargo.toml')
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it('fails on a Cargo.toml that does not exist', () => {
    const result = run(join(scratch, 'rust_modules/matrix-rust-sdk/Cargo.toml'), '--enable')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('FileNotFoundError')
  })
})
