import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

let scratch: string
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'fern-build-scripts-')) })
afterEach(() => { rmSync(scratch, { recursive: true, force: true }) })

function write(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

// The scripts locate their inputs relative to import.meta.url, so each test runs a copy of the
// script inside a throwaway tree instead of touching the real dist/ or vendored SDK.
function copyScript(root: string, name: string) {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(join(repo, 'scripts', name), join(root, 'scripts', name))
}

const read = (path: string) => readFileSync(join(scratch, path), 'utf8')

describe('scripts/build-sw.mjs', () => {
  const MANIFEST = {
    name: 'Fern Matrix',
    start_url: '/',
    scope: '/',
    icons: [
      { src: '/icon-192.png', sizes: '192x192' },
      { src: '/icon-512.png', sizes: '512x512' },
    ],
  }

  function project(assets: string[] = ['index-abc.js', 'index-abc.css', 'inter.woff2', 'sdk.wasm', 'notes.txt']) {
    copyScript(scratch, 'build-sw.mjs')
    // Mirrors the placeholders in the real public/sw.js without depending on its other contents.
    write(join(scratch, 'public/sw.js'), "const BASE = '__FERN_BASE_PATH__'\nconst VERSION = '__FERN_BUILD__'\nconst APP_ASSETS = __FERN_ASSETS__\n")
    write(join(scratch, 'public/manifest.webmanifest'), JSON.stringify(MANIFEST))
    for (const file of assets) write(join(scratch, 'dist/assets', file), 'x')
  }
  const build = (base?: string) => {
    const env = { ...process.env }
    delete env.FERN_BASE_PATH
    if (base !== undefined) env.FERN_BASE_PATH = base
    return spawnSync(process.execPath, [join(scratch, 'scripts/build-sw.mjs')], { encoding: 'utf8', env })
  }
  const assetList = () => JSON.parse(/const APP_ASSETS = (.*)/.exec(read('dist/sw.js'))![1]) as string[]

  it('fills every placeholder and precaches the shell plus js/css/woff2 chunks only', () => {
    project()
    const result = build()
    expect(result.status, result.stderr).toBe(0)
    const sw = read('dist/sw.js')
    expect(sw).not.toMatch(/__FERN_/)
    expect(sw).toContain("const BASE = '/'")
    const assets = assetList()
    expect(assets).toEqual(expect.arrayContaining(['/index.html', '/fern.svg', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']))
    expect(assets).toEqual(expect.arrayContaining(['/assets/index-abc.js', '/assets/index-abc.css', '/assets/inter.woff2']))
    expect(assets).not.toContain('/assets/sdk.wasm')
    expect(assets).not.toContain('/assets/notes.txt')
    expect(result.stdout).toContain(`Offline shell: ${assets.length} public assets`)
  })

  it('prefixes every asset with FERN_BASE_PATH for subdirectory hosting', () => {
    project(['app.js'])
    expect(build('/fern/').status).toBe(0)
    expect(read('dist/sw.js')).toContain("const BASE = '/fern/'")
    expect(assetList()).toEqual(['/fern/index.html', '/fern/fern.svg', '/fern/manifest.webmanifest', '/fern/icon-192.png', '/fern/icon-512.png', '/fern/assets/app.js'])
  })

  it('derives the cache version from the chunk list so a changed chunk invalidates the cache', () => {
    project(['a.js'])
    build()
    const first = /const VERSION = '([0-9a-f]{12})'/.exec(read('dist/sw.js'))![1]
    expect(first).toBe(createHash('sha256').update('/assets/a.js').digest('hex').slice(0, 12))
    write(join(scratch, 'dist/assets/b.js'), 'x')
    build()
    const second = /const VERSION = '([0-9a-f]{12})'/.exec(read('dist/sw.js'))![1]
    expect(second).not.toBe(first)
  })

  it('rewrites the web manifest start_url, scope and icon paths to the base path', () => {
    project(['a.js'])
    expect(build('/fern/').status).toBe(0)
    const manifest = JSON.parse(read('dist/manifest.webmanifest'))
    expect(manifest.start_url).toBe('/fern/')
    expect(manifest.scope).toBe('/fern/')
    expect(manifest.icons.map((icon: { src: string }) => icon.src)).toEqual(['/fern/icon-192.png', '/fern/icon-512.png'])
    expect(manifest.icons[0].sizes).toBe('192x192')
    expect(manifest.name).toBe('Fern Matrix')
  })

  it('writes .nojekyll so GitHub Pages serves underscore-prefixed files', () => {
    project(['a.js'])
    build()
    expect(existsSync(join(scratch, 'dist/.nojekyll'))).toBe(true)
  })

  it('fails when dist/assets has not been built yet', () => {
    project([])
    rmSync(join(scratch, 'dist'), { recursive: true, force: true })
    const result = build()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/ENOENT/)
  })
})

describe('scripts/vendor-sdk.mjs', () => {
  const WASM = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  let source: string

  function aurora() {
    copyScript(scratch, 'vendor-sdk.mjs')
    source = join(scratch, 'aurora')
    write(join(source, 'src/generated/wasm-bindgen/index_bg.wasm'), WASM)
    write(join(source, 'src/generated/client.ts'), 'class Client {\n  async public run() {}\n  async public stop() {}\n}\n')
    write(join(source, 'src/generated/notes.txt'), 'async public untouched\n')
  }
  const vendor = (...args: string[]) => spawnSync(process.execPath, [join(scratch, 'scripts/vendor-sdk.mjs'), ...args], { encoding: 'utf8' })

  it('prints usage and copies nothing when no checkout path is given', () => {
    aurora()
    const result = vendor()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Usage: node scripts/vendor-sdk.mjs /path/to/aurora-checkout')
    expect(existsSync(join(scratch, 'src/sdk/generated'))).toBe(false)
  })

  it('copies the generated tree and reports the WASM sha256', () => {
    aurora()
    const result = vendor(source)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(scratch, 'src/sdk/generated/wasm-bindgen/index_bg.wasm'))).toEqual(WASM)
    expect(result.stdout).toContain(`WASM SHA256: ${createHash('sha256').update(WASM).digest('hex')}`)
    expect(result.stdout).toContain('docs/SDK-PROVENANCE.md')
  })

  it('rewrites "async public" to "public async" in .ts files only', () => {
    aurora()
    expect(vendor(source).status).toBe(0)
    expect(read('src/sdk/generated/client.ts')).toBe('class Client {\n  public async run() {}\n  public async stop() {}\n}\n')
    expect(read('src/sdk/generated/notes.txt')).toBe('async public untouched\n')
  })

  it('fails when the checkout has no generated bindings', () => {
    aurora()
    mkdirSync(join(scratch, 'empty'))
    const result = vendor(join(scratch, 'empty'))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/ENOENT/)
  })
})
