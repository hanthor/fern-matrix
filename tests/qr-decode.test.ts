import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const jsQR = vi.hoisted(() => vi.fn())
const fromBytes = vi.hoisted(() => vi.fn())
vi.mock('jsqr', () => ({ default: jsQR }))
vi.mock('../src/sdk/engine', () => ({
  loadSdk: async () => ({ QrCodeData: { fromBytes } }),
  exactBytes: (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
}))

beforeEach(() => { jsQR.mockReset(); fromBytes.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

describe('decodeQrLoginBytes', () => {
  it('returns the server name and hands the SDK exactly the scanned bytes', async () => {
    const { decodeQrLoginBytes } = await import('../src/qr')
    fromBytes.mockReturnValue({ serverName: () => 'example.org' })
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9])
    expect(await decodeQrLoginBytes(backing.subarray(2, 5))).toEqual({ serverName: 'example.org' })
    expect(new Uint8Array(fromBytes.mock.calls[0][0])).toEqual(new Uint8Array([1, 2, 3]))
  })
  it('treats a code without a server name as undefined', async () => {
    const { decodeQrLoginBytes } = await import('../src/qr')
    fromBytes.mockReturnValue({ serverName: () => null })
    expect(await decodeQrLoginBytes(new Uint8Array([1]))).toEqual({ serverName: undefined })
  })
  it('still succeeds when reading the server name throws', async () => {
    const { decodeQrLoginBytes } = await import('../src/qr')
    fromBytes.mockReturnValue({ serverName: () => { throw new Error('ffi') } })
    expect(await decodeQrLoginBytes(new Uint8Array([1]))).toEqual({})
  })
  it.each([
    ['InvalidPrefix', 'not a Matrix sign-in code'],
    ['InvalidVersion', 'not a Matrix sign-in code'],
    ['InvalidMode', 'not a Matrix sign-in code'],
    ['InvalidIntent', 'not a Matrix sign-in code'],
    ['InvalidType', 'not a Matrix sign-in code'],
    ['NotEnoughData', 'incomplete or damaged'],
    ['code is missing some fields', 'incomplete or damaged'],
    ['notenoughdata', 'incomplete or damaged'],
    ['NotUtf8', 'malformed'],
    ['UrlParse', 'malformed'],
    ['bad base64 input', 'malformed'],
  ])('maps SDK error %j to an actionable message', async (detail, expected) => {
    const { decodeQrLoginBytes } = await import('../src/qr')
    fromBytes.mockImplementation(() => { throw new Error(detail) })
    await expect(decodeQrLoginBytes(new Uint8Array([1]))).rejects.toThrow(expected)
  })
  it('truncates unknown error detail to 120 characters and accepts non-Error throws', async () => {
    const { decodeQrLoginBytes } = await import('../src/qr')
    fromBytes.mockImplementation(() => { throw new Error('x'.repeat(300)) })
    await expect(decodeQrLoginBytes(new Uint8Array([1]))).rejects.toThrow(`cannot be used for sign-in (${'x'.repeat(120)}).`)
    fromBytes.mockImplementation(() => { throw 'plain string' })
    await expect(decodeQrLoginBytes(new Uint8Array([1]))).rejects.toThrow('cannot be used for sign-in (plain string).')
  })
})

describe('decodeQrPixels', () => {
  const pixels = new Uint8ClampedArray(16)
  it('returns undefined when jsQR finds no code and forwards the dimensions', async () => {
    const { decodeQrPixels } = await import('../src/qr')
    jsQR.mockReturnValue(null)
    expect(decodeQrPixels(pixels, 2, 2)).toBeUndefined()
    expect(jsQR).toHaveBeenCalledWith(pixels, 2, 2)
  })
  it('prefers the raw binary payload over the text rendering', async () => {
    const { decodeQrPixels } = await import('../src/qr')
    jsQR.mockReturnValue({ data: 'text', binaryData: [0x4d, 0x41, 0xff, 0x00] })
    const bytes = decodeQrPixels(pixels, 2, 2)!
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect([...bytes]).toEqual([0x4d, 0x41, 0xff, 0x00])
  })
  it.each([[undefined], [[]]])('falls back to UTF-8 of the text when binaryData is %j', async binaryData => {
    const { decodeQrPixels } = await import('../src/qr')
    jsQR.mockReturnValue({ data: 'héllo', binaryData })
    expect([...decodeQrPixels(pixels, 2, 2)!]).toEqual([...new TextEncoder().encode('héllo')])
  })
})

describe('qrCameraError', () => {
  it.each([
    ['NotAllowedError', 'Camera access was denied'],
    ['NotFoundError', 'No camera was found'],
    ['NotReadableError', 'camera is busy'],
    ['AbortError', 'could not be started'],
  ])('maps DOMException %s', async (name, expected) => {
    const { qrCameraError } = await import('../src/qr')
    expect(qrCameraError(new DOMException('x', name))).toContain(expected)
  })
  it('does not trust the name of a plain Error', async () => {
    const { qrCameraError } = await import('../src/qr')
    const error = Object.assign(new Error('x'), { name: 'NotAllowedError' })
    expect(qrCameraError(error)).toContain('could not be started')
    expect(qrCameraError('NotAllowedError')).toContain('could not be started')
  })
  it('every message points the user at the screenshot upload', async () => {
    const { qrCameraError } = await import('../src/qr')
    for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'Other']) expect(qrCameraError(new DOMException('x', name))).toMatch(/screenshot/)
  })
})

describe('scanQrCamera permission failures', () => {
  it('wraps getUserMedia rejection in the actionable camera message', async () => {
    const { scanQrCamera } = await import('../src/qr')
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(new DOMException('no', 'NotAllowedError')) } })
    await expect(scanQrCamera({} as HTMLVideoElement, vi.fn())).rejects.toThrow('Camera access was denied')
  })
})

describe('decodeQrFile', () => {
  const file = {} as File
  const stubDocument = (context: unknown, size = { width: 3, height: 2 }) => {
    const canvas = { width: 0, height: 0, getContext: vi.fn(() => context) }
    vi.stubGlobal('document', { createElement: vi.fn(() => canvas) })
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ ...size, close: vi.fn() }))
    return canvas
  }
  it('rejects a file the browser cannot decode as an image', async () => {
    const { decodeQrFile } = await import('../src/qr')
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('bad')))
    await expect(decodeQrFile(file)).rejects.toThrow('not a readable image')
  })
  it('reports a browser without a 2d canvas context', async () => {
    const { decodeQrFile } = await import('../src/qr')
    stubDocument(null)
    await expect(decodeQrFile(file)).rejects.toThrow('cannot read images')
  })
  it('reports an image with no QR code, after releasing the bitmap', async () => {
    const { decodeQrFile } = await import('../src/qr')
    const data = new Uint8ClampedArray(24)
    const context = { drawImage: vi.fn(), getImageData: vi.fn(() => ({ data })) }
    stubDocument(context)
    jsQR.mockReturnValue(null)
    await expect(decodeQrFile(file)).rejects.toThrow('No QR code was found')
    expect((await (globalThis.createImageBitmap as ReturnType<typeof vi.fn>).mock.results[0].value).close).toHaveBeenCalledTimes(1)
  })
  it('sizes the canvas to the bitmap and returns the decoded payload', async () => {
    const { decodeQrFile } = await import('../src/qr')
    const data = new Uint8ClampedArray(24)
    const context = { drawImage: vi.fn(), getImageData: vi.fn(() => ({ data })) }
    const canvas = stubDocument(context, { width: 3, height: 2 })
    jsQR.mockReturnValue({ data: '', binaryData: [1, 2, 3] })
    expect([...await decodeQrFile(file)]).toEqual([1, 2, 3])
    expect(canvas.width).toBe(3)
    expect(canvas.height).toBe(2)
    expect(context.getImageData).toHaveBeenCalledWith(0, 0, 3, 2)
    expect(jsQR).toHaveBeenCalledWith(data, 3, 2)
  })
})
