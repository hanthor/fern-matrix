import { describe, expect, it, vi } from 'vitest'
import { MatrixEngine } from '../src/sdk/engine'

vi.mock('../src/sdk/index', () => ({
  uniffiInitAsync: async () => {},
  initPlatform: () => {},
  LogLevel: { Warn: 3 },
  EncryptionState: { Encrypted: 'Encrypted', NotEncrypted: 'NotEncrypted', Unknown: 'Unknown' },
  UploadSource: { Data: class { constructor(public options: unknown) {} } },
}))

describe('engine media upload in a room created encrypted this session', () => {
  it('waits for the room to report encryption before sending media', async () => {
    const engine = new MatrixEngine({ account: vi.fn(), rooms() {}, error: vi.fn() })
    const internals = engine as unknown as {
      createdEncrypted: Set<string>
      timelineCache: Map<string, unknown>
      clients: Map<string, unknown>
    }
    let polls = 0
    const roomInfo = vi.fn(async () => ({ encryptionState: ++polls >= 2 ? 'Encrypted' : 'Unknown' }))
    internals.clients.set('a', { getRoom: () => ({ roomInfo }) })
    const sendFile = vi.fn(() => ({ join: async () => {}, cancel: () => {} }))
    internals.createdEncrypted.add('a/!room:matrix.invalid')
    internals.timelineCache.set('a/!room:matrix.invalid', { sendFile })

    const file = new File(['secret photo bytes'], 'photo.png', { type: 'image/png' })
    const operation = await engine.upload('a', '!room:matrix.invalid', file)
    await operation.done

    expect(sendFile).toHaveBeenCalledTimes(1)
    expect(polls).toBeGreaterThanOrEqual(2)
    expect(roomInfo).toHaveBeenCalled()
  })
})
