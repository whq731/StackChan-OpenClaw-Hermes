import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import { readLocalTtsOutputConfig, resolveLocalTtsOutputTarget } from '../src/local_audio_output.js'

test('local TTS uses the Mac default output only when enabled and afplay is available', async (t) => {
    const config = readLocalTtsOutputConfig({ STACKCHAN_LOCAL_TTS_OUTPUT_ENABLED: 'true' })
    const access = t.mock.method(fs, 'access', async () => {})
    assert.equal(await resolveLocalTtsOutputTarget({ ...config, enabled: false }), null)
    assert.equal(access.mock.callCount(), 0)

    assert.equal(await resolveLocalTtsOutputTarget(config), 'mac-default')
    assert.equal(access.mock.calls[0].arguments[0], '/usr/bin/afplay')

    access.mock.mockImplementation(async () => { throw new Error('afplay unavailable') })
    assert.equal(await resolveLocalTtsOutputTarget(config), null)
})

test('readLocalTtsOutputConfig clamps local and fallback volumes', () => {
    assert.deepEqual(readLocalTtsOutputConfig({
        STACKCHAN_LOCAL_TTS_OUTPUT_ENABLED: 'true',
        STACKCHAN_LOCAL_TTS_OUTPUT_TARGET_NAME: ' Red speaker ',
        STACKCHAN_LOCAL_TTS_OUTPUT_VOLUME: '3',
        STACKCHAN_LOCAL_TTS_FALLBACK_M5_VOLUME: '120',
    }), {
        enabled: true,
        targetName: 'Red speaker',
        volume: 1,
        fallbackM5Volume: 100,
    })
})
