import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = join(dirname(fileURLToPath(import.meta.url)), '../scripts/sync_android_icons.py')

// The script resolves every path from its own location, so it runs from a copy
// inside a throwaway project root. A stub PIL (found through PYTHONPATH) records
// the requested size instead of resampling, so the test needs no imaging library.
const STUB_IMAGE = `import builtins

LANCZOS = 1

class _Image:
    def __init__(self, size=None):
        self.size = size

    def convert(self, mode):
        return self

    def resize(self, size, resample=None):
        return _Image(size)

    def save(self, dest):
        with builtins.open(dest, "w") as handle:
            handle.write("%dx%d" % self.size)

def open(path):
    return _Image()
`

let root: string
let res: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fern-android-icons-'))
  res = join(root, 'src-tauri/gen/android/app/src/main/res')
  mkdirSync(join(root, 'scripts'))
  copyFileSync(source, join(root, 'scripts/sync_android_icons.py'))
  mkdirSync(join(root, 'stubs/PIL'), { recursive: true })
  writeFileSync(join(root, 'stubs/PIL/__init__.py'), '')
  writeFileSync(join(root, 'stubs/PIL/Image.py'), STUB_IMAGE)
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

// The generated Android project already owns the drawable directories; the script
// only creates the mipmap ones, so a fixture has to scaffold them too.
function withIcon() {
  mkdirSync(join(res, 'drawable'), { recursive: true })
  mkdirSync(join(res, 'drawable-v24'), { recursive: true })
  mkdirSync(join(root, 'src-tauri/icons'), { recursive: true })
  writeFileSync(join(root, 'src-tauri/icons/icon.png'), 'png')
}
const run = () =>
  spawnSync('python3', [join(root, 'scripts/sync_android_icons.py')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: join(root, 'stubs') },
  })
const read = (path: string) => readFileSync(join(res, path), 'utf8')

describe('scripts/sync_android_icons.py', () => {
  it('fails with a message and writes nothing when the source icon is missing', () => {
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('source icon missing')
    expect(result.stderr).toContain('src-tauri/icons/icon.png')
    expect(existsSync(res)).toBe(false)
  })

  it.each([
    ['mdpi', 48, 108],
    ['hdpi', 72, 162],
    ['xhdpi', 96, 216],
    ['xxhdpi', 144, 324],
    ['xxxhdpi', 192, 432],
  ])('renders %s legacy icons at %ipx and the adaptive foreground at %ipx', (density, legacy, foreground) => {
    withIcon()
    expect(run().status).toBe(0)
    expect(read(`mipmap-${density}/ic_launcher.png`)).toBe(`${legacy}x${legacy}`)
    expect(read(`mipmap-${density}/ic_launcher_round.png`)).toBe(`${legacy}x${legacy}`)
    expect(read(`mipmap-${density}/ic_launcher_foreground.png`)).toBe(`${foreground}x${foreground}`)
  })

  it('writes a solid Fern green adaptive background covering the 108dp viewport', () => {
    withIcon()
    expect(run().status).toBe(0)
    const xml = read('drawable/ic_launcher_background.xml')
    expect(xml).toContain('android:fillColor="#477A62"')
    expect(xml).toContain('android:pathData="M0,0h108v108h-108z"')
    expect(xml).not.toContain('{green}')
  })

  it('writes the Fern leaf as the vector foreground fallback, with no unfilled placeholder', () => {
    withIcon()
    expect(run().status).toBe(0)
    const xml = read('drawable-v24/ic_launcher_foreground.xml')
    expect(xml).toContain('android:pathData="M33.75,75.94V47.25')
    expect(xml).toContain('android:fillColor="#E4F1E8"')
    expect(xml).not.toContain('{leaf}')
  })

  it('writes identical adaptive definitions for the square and round launcher', () => {
    withIcon()
    expect(run().status).toBe(0)
    const square = read('mipmap-anydpi-v26/ic_launcher.xml')
    expect(read('mipmap-anydpi-v26/ic_launcher_round.xml')).toBe(square)
    expect(square).toContain('<background android:drawable="@drawable/ic_launcher_background" />')
    expect(square).toContain('<foreground android:drawable="@mipmap/ic_launcher_foreground" />')
  })

  it('reports the synced icon on stdout and is safe to run twice', () => {
    withIcon()
    const first = run()
    expect(first.stdout).toContain('synced launcher icons from icon.png')
    const before = read('drawable/ic_launcher_background.xml')
    expect(run().status).toBe(0)
    expect(read('drawable/ic_launcher_background.xml')).toBe(before)
  })
})
