import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { inferStackChanEmotion, isIgnorableShortTranscript, isIgnorableTimeoutTranscript, readBargeInConfig, readEnvInt, readSpeechSegmentationConfig, readTurnControlConfig, Session, splitStackChanSpeechText } from '../src/session.ts'
import type { LocalRmsVadConfig } from '../src/local_vad.ts'

class MockWebSocket {
    sent: Array<string | Buffer> = []
    onSend?: (data: string | Buffer) => void

    send(data: string | Buffer): void {
        this.sent.push(data)
        this.onSend?.(data)
    }
}

function createSession(t: TestContext, ws: MockWebSocket, deps: ConstructorParameters<typeof Session>[1]): Session {
    const session = new Session(ws as never, { registerDeviceSession: () => () => undefined, ...deps })
    t.after(() => session.close())
    return session
}

function jsonMessages(ws: MockWebSocket): Array<Record<string, unknown>> {
    return ws.sent
        .filter((item): item is string => typeof item === 'string')
        .map((item) => JSON.parse(item) as Record<string, unknown>)
}

function mcpMessages(ws: MockWebSocket): Array<Record<string, unknown>> {
    return jsonMessages(ws).filter((msg) => msg['type'] === 'mcp')
}

function mcpParams(msg: Record<string, unknown>): Record<string, unknown> {
    return ((msg['payload'] as Record<string, unknown>)['params'] as Record<string, unknown>)
}

function mcpId(msg: Record<string, unknown>): unknown {
    return (msg['payload'] as Record<string, unknown>)['id']
}

function ledMcpMessages(ws: MockWebSocket): Array<Record<string, unknown>> {
    return mcpMessages(ws).filter((msg) => mcpParams(msg)['name'] === 'self.robot.set_led_color')
}

async function waitFor(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
        if (predicate()) return
        await delay(10)
    }
    assert.fail('condition was not reached')
}

const testVadConfig: LocalRmsVadConfig = {
    enabled: true,
    rmsThreshold: 0.012,
    startSpeechMs: 60,
    endSilenceMs: 120,
    minSpeechMs: 120,
    preRollMs: 120,
}

function pcm60ms(amplitude: number): Buffer {
    const frame = Buffer.alloc(960 * 2)
    for (let i = 0; i < 960; i++) frame.writeInt16LE(amplitude, i * 2)
    return frame
}

function dataBytesFromWav(wav: Buffer): number {
    return wav.length - 44
}

test('Session bridges audio turn through Hermes STT, LLM, TTS, and streams Opus back', async (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        decodeOpusFrames: (frames) => {
            assert.equal(frames.length, 10)
            return Buffer.alloc(320)
        },
        transcribeWav: async (wav) => {
            assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
            return 'こんにちは'
        },
        hermes: {
            submitPrompt: async (prompt) => {
                assert.equal(prompt, 'こんにちは')
                return 'やあ'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            assert.equal(text, 'やあ')
            return Buffer.from('fake wav')
        },
        encodeWavToOpusFrames: (wav) => {
            assert.equal(wav.toString('utf8'), 'fake wav')
            return [Buffer.from([1]), Buffer.from([2])]
        },
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) {
        session.handleMessage(Buffer.from([i]))
    }
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    const messages = jsonMessages(ws)
    assert.equal(messages.find((msg) => msg['type'] === 'stt')?.['text'], 'こんにちは')
    const llmMessages = messages.filter((msg) => msg['type'] === 'llm')
    assert.equal(llmMessages[0]?.['emotion'], 'doubtful')
    assert.equal(llmMessages.at(-1)?.['emotion'], 'neutral')
    assert.ok(messages.some((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_start' && msg['text'] === 'やあ'))
    assert.deepEqual(ws.sent.filter(Buffer.isBuffer), [Buffer.from([1]), Buffer.from([2])])
})

test('Session shows a short chat bubble when STT is not configured', async (t) => {
    const ws = new MockWebSocket()
    let attempts = 0
    const session = createSession(t, ws, {
        postTtsCooldownMs: 0,
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => {
            if (++attempts > 1) return 'retry'
            throw new Error(
                'No STT provider available. Install faster-whisper for free local transcription, configure HERMES_LOCAL_STT_COMMAND or install a local whisper CLI, set GROQ_API_KEY for free Groq Whisper, set MISTRAL_API_KEY for Mistral Voxtral Transcribe.',
            )
        },
        hermes: {
            submitPrompt: async () => 'unused',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('error wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    const alert = jsonMessages(ws).find((msg) => msg['type'] === 'alert')
    assert.equal(alert?.['status'], 'HERMES AI ERROR')
    assert.equal(alert?.['message'], 'HERMES AI server error: STT server is not configured. Please check server settings.')
    assert.equal(session.getBridgeStatus().state, 'idle')

    // A new wake word can retry without reconnecting the device.
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'detect', text: 'Hi StackChan' }))
    session.handleMessage(Buffer.from([1]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => session.getBridgeStatus().readyForPrompt)
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'stt' && msg['text'] === 'retry'))
    assert.equal(attempts, 2)
})

test('Session resumes auto listening after a transient STT error', async (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        postTtsCooldownMs: 0,
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => { throw new Error('STT endpoint failed: HTTP 503') },
        synthesizeText: async () => Buffer.from('error wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([1]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => session.getBridgeStatus().readyForPrompt)
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'alert'))
})

test('Session limits empty recording windows without entering processing when VAD is disabled', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, enabled: false },
    })
    const { maxRecordingMs } = readTurnControlConfig()
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))

    t.mock.timers.tick(maxRecordingMs)
    assert.equal(session.getBridgeStatus().state, 'listening')
    t.mock.timers.tick(maxRecordingMs)
    assert.equal(session.getBridgeStatus().state, 'idle')
    assert.deepEqual(ledMcpMessages(ws).map((msg) => mcpParams(msg)['arguments']), [
        { red: 0, green: 32, blue: 0 },
        { red: 0, green: 0, blue: 0 },
    ])
})

test('Session speaks queued follow-up prompts when idle', async (t) => {
    const ws = new MockWebSocket()
    let promptSeen = ''
    const session = createSession(t, ws, {
        hermes: {
            submitPrompt: async (prompt) => {
                promptSeen = prompt
                return '続報です。'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            assert.equal(text, '続報です。')
            return Buffer.from('follow-up wav')
        },
        encodeWavToOpusFrames: (wav) => {
            assert.equal(wav.toString('utf8'), 'follow-up wav')
            return [Buffer.from([9])]
        },
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    await session.enqueueFollowup('サブエージェントの結果を伝えて')
    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    assert.equal(promptSeen, 'サブエージェントの結果を伝えて')
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_start' && msg['text'] === '続報です。'))
    assert.deepEqual(ws.sent.filter(Buffer.isBuffer), [Buffer.from([9])])
})

test('Session interrupts idle listening to speak a queued follow-up prompt', async (t) => {
    const ws = new MockWebSocket()
    let promptSeen = ''
    const session = createSession(t, ws, {
        // Provide a known silent frame. In arrival-gap mode an undecoded frame may be speech.
        localVadConfig: testVadConfig,
        decodeOpusFrame: () => pcm60ms(0),
        hermes: {
            submitPrompt: async (prompt) => {
                promptSeen = prompt
                return '確認できた。'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            assert.equal(text, '確認できた。')
            return Buffer.from('follow-up while listening wav')
        },
        encodeWavToOpusFrames: () => [Buffer.from([7])],
        postTtsCooldownMs: 20,
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([1]))
    await session.enqueueFollowup('結果を短く伝えて')

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    assert.equal(promptSeen, '結果を短く伝えて')
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_start' && msg['text'] === '確認できた。'))
    assert.deepEqual(ws.sent.filter(Buffer.isBuffer), [Buffer.from([7])])
    await waitFor(() => session.getBridgeStatus().readyForPrompt)
    assert.equal(session.getBridgeStatus().state, 'listening')
})

test('inferStackChanEmotion maps reply text to StackChan expressions', () => {
    assert.equal(inferStackChanEmotion('ありがとう、うまくできたよ'), 'happy')
    assert.equal(inferStackChanEmotion('ごめん、少し失敗しました'), 'sad')
    assert.equal(inferStackChanEmotion('うーん、確認します'), 'doubtful')
    assert.equal(inferStackChanEmotion('おやすみ、また明日'), 'sleepy')
    assert.equal(inferStackChanEmotion('了解しました。'), 'neutral')
})

test('isIgnorableShortTranscript ignores only narrow filler fragments', () => {
    assert.equal(isIgnorableShortTranscript('えっ'), true)
    assert.equal(isIgnorableShortTranscript(' あ。 '), true)
    assert.equal(isIgnorableShortTranscript('ハハ'), true)
    assert.equal(isIgnorableShortTranscript('フフ。'), true)
    assert.equal(isIgnorableShortTranscript('はい'), true)
    assert.equal(isIgnorableShortTranscript('うん'), true)
    assert.equal(isIgnorableShortTranscript('OK'), true)
    assert.equal(isIgnorableShortTranscript('チッ'), true)
    assert.equal(isIgnorableShortTranscript('フッ'), true)
    assert.equal(isIgnorableShortTranscript('くっ'), true)
    assert.equal(isIgnorableShortTranscript('こんにちは'), false)
})

test('isIgnorableTimeoutTranscript ignores timeout-only backchannels', () => {
    assert.equal(isIgnorableTimeoutTranscript('お'), true)
    assert.equal(isIgnorableTimeoutTranscript('うん'), true)
    assert.equal(isIgnorableTimeoutTranscript('はい'), true)
    assert.equal(isIgnorableTimeoutTranscript('ハハ'), true)
    assert.equal(isIgnorableTimeoutTranscript('チッ'), true)
    assert.equal(isIgnorableTimeoutTranscript('フッ'), true)
    assert.equal(isIgnorableTimeoutTranscript('くっ'), true)
    assert.equal(isIgnorableTimeoutTranscript('短く返事して'), false)
})

test('Session resumes listening after an ignored short transcript', async (t) => {
    const ws = new MockWebSocket()
    let llmCalled = false
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, enabled: false },
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => 'うん',
        hermes: {
            submitPrompt: async () => {
                llmCalled = true
                return 'unused'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('unused'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => session.getBridgeStatus().readyForPrompt)
    assert.equal(session.getBridgeStatus().state, 'listening')
    assert.equal(llmCalled, false)
})

test('readEnvInt uses fallback, parsed values, and clamping', () => {
    assert.equal(readEnvInt('MISSING', 10, 1, 20, {}), 10)
    assert.equal(readEnvInt('VALUE', 10, 1, 20, { VALUE: '12.6' }), 13)
    assert.equal(readEnvInt('VALUE', 10, 1, 20, { VALUE: 'nope' }), 10)
    assert.equal(readEnvInt('VALUE', 10, 1, 20, { VALUE: '-5' }), 1)
    assert.equal(readEnvInt('VALUE', 10, 1, 20, { VALUE: '99' }), 20)
})

test('readTurnControlConfig reads StackChan voice turn environment values', () => {
    assert.deepEqual(readTurnControlConfig({
        STACKCHAN_SILENCE_TIMEOUT_MS: '800',
        STACKCHAN_MAX_RECORDING_MS: '90000',
        STACKCHAN_MIN_FRAMES_FOR_STT: '0',
        STACKCHAN_POST_TTS_COOLDOWN_MS: '1750',
    }), {
        silenceTimeoutMs: 800,
        maxRecordingMs: 60000,
        minFramesForStt: 1,
        postTtsCooldownMs: 1750,
    })
})

test('readBargeInConfig and readSpeechSegmentationConfig clamp environment values', () => {
    assert.deepEqual(readBargeInConfig({
        STACKCHAN_BARGE_IN_ENABLED: 'false',
        STACKCHAN_BARGE_IN_RMS_THRESHOLD: '9',
        STACKCHAN_BARGE_IN_START_SPEECH_MS: '1',
        STACKCHAN_BARGE_IN_MIN_SPEECH_MS: '99999',
        STACKCHAN_BARGE_IN_IGNORE_TTS_START_MS: '-10',
    }), {
        enabled: false,
        rmsThreshold: 1,
        startSpeechMs: 60,
        minSpeechMs: 3000,
        ignoreTtsStartMs: 0,
    })
    assert.deepEqual(readSpeechSegmentationConfig({
        STACKCHAN_MAX_SPEECH_CHARS: '20',
        STACKCHAN_TTS_SEGMENT_MAX_CHARS: '9999',
        STACKCHAN_TTS_MAX_SEGMENTS: '0',
    }), {
        maxSpeechChars: 20,
        segmentMaxChars: 800,
        maxSegments: 1,
    })
})

test('Session forwards abort to Hermes interrupt and stops local capture state', async (t) => {
    const ws = new MockWebSocket()
    let interrupted = false
    const session = createSession(t, ws, {
        hermes: {
            submitPrompt: async () => 'unused',
            interrupt: async () => {
                interrupted = true
            },
            dispose: async () => undefined,
        },
    })

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([1]))
    session.handleMessage(JSON.stringify({ type: 'abort' }))

    await waitFor(() => interrupted)
    session.handleMessage(Buffer.from([2]))
    assert.equal(ws.sent.filter(Buffer.isBuffer).length, 0)
})

test('Session accepts wake word detect during post-TTS cooldown', async (t) => {
    const ws = new MockWebSocket()
    let transcribeCount = 0
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => `turn ${++transcribeCount}`,
        hermes: {
            submitPrompt: async (prompt) => `reply to ${prompt}`,
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))
    await delay(10)

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'detect', text: 'Hi StackChan' }))
    for (let i = 0; i < 5; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 5; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => jsonMessages(ws).filter((msg) => msg['type'] === 'stt').length === 2)
    assert.equal(transcribeCount, 2)
})

test('Session delays auto listen start during post-TTS cooldown and drops cooldown audio', async (t) => {
    const ws = new MockWebSocket()
    const decodedFrameCounts: number[] = []
    let transcribeCount = 0
    const session = createSession(t, ws, {
        postTtsCooldownMs: 40,
        decodeOpusFrames: (frames) => {
            decodedFrameCounts.push(frames.length)
            return Buffer.alloc(320)
        },
        transcribeWav: async () => `turn ${++transcribeCount}`,
        hermes: {
            submitPrompt: async (prompt) => `reply to ${prompt}`,
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([i]))
    await delay(60)
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => jsonMessages(ws).filter((msg) => msg['type'] === 'stt').length === 2)
    assert.deepEqual(decodedFrameCounts, [10, 10])
    assert.equal(transcribeCount, 2)
})

test('Session displays Hermes image media and strips image tags before TTS', async (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => '画像を見せて',
        hermes: {
            submitPrompt: async () => 'MEDIA:https://example.com/result.png\nこちらです',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            assert.equal(text, 'こちらです')
            return Buffer.from('fake wav')
        },
        encodeWavToOpusFrames: () => [Buffer.from([3])],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) {
        session.handleMessage(Buffer.from([i]))
    }
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => mcpMessages(ws).some((msg) => mcpParams(msg)['name'] === 'self.screen.preview_image_url'))
    const firstMcpMessage = mcpMessages(ws).find((msg) => mcpParams(msg)['name'] === 'self.screen.preview_image_url')
    assert.ok(firstMcpMessage)
    session.handleMessage(JSON.stringify({
        type: 'mcp',
        payload: {
            id: mcpId(firstMcpMessage),
            result: true,
        },
    }))

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    const messages = jsonMessages(ws)
    const mcpMessage = mcpMessages(ws).find((msg) => mcpParams(msg)['name'] === 'self.screen.preview_image_url')
    assert.ok(mcpMessage)
    assert.deepEqual(
        mcpParams(mcpMessage),
        {
            name: 'self.screen.preview_image_url',
            arguments: {
                url: 'https://example.com/result.png',
                duration_seconds: 6,
            },
        },
    )
    assert.ok(messages.some((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_start' && msg['text'] === 'こちらです'))
})

test('splitStackChanSpeechText segments Japanese, strips media, bounds long text, and falls back for image-only replies', () => {
    assert.deepEqual(splitStackChanSpeechText('一つ目です。二つ目です！'), ['一つ目です。', '二つ目です！'])
    assert.deepEqual(splitStackChanSpeechText('MEDIA:https://example.com/a.png\nこちらです。'), ['こちらです。'])
    assert.deepEqual(splitStackChanSpeechText('MEDIA:https://example.com/a.png'), ['画像を表示しました。'])

    const long = 'あ'.repeat(45)
    assert.deepEqual(splitStackChanSpeechText(long, {
        maxSpeechChars: 100,
        segmentMaxChars: 20,
        maxSegments: 8,
    }), ['あ'.repeat(20), 'あ'.repeat(20), 'あ'.repeat(5)])
})

test('Session synthesizes and streams TTS one sentence segment at a time', async (t) => {
    const ws = new MockWebSocket()
    const synthesized: string[] = []
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => '説明して',
        hermes: {
            submitPrompt: async () => '一つ目です。二つ目です！',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            synthesized.push(text)
            return Buffer.from(text)
        },
        encodeWavToOpusFrames: (wav) => [Buffer.from([wav.toString('utf8').startsWith('一') ? 1 : 2])],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => jsonMessages(ws).filter((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_end').length === 2)
    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))

    assert.deepEqual(synthesized, ['一つ目です。', '二つ目です！'])
    const ttsMessages = jsonMessages(ws).filter((msg) => msg['type'] === 'tts')
    assert.equal(ttsMessages.filter((msg) => msg['state'] === 'start').length, 1)
    assert.equal(ttsMessages.filter((msg) => msg['state'] === 'stop').length, 1)
    assert.deepEqual(
        ttsMessages.filter((msg) => msg['state'] === 'sentence_start').map((msg) => msg['text']),
        ['一つ目です。', '二つ目です！'],
    )
    assert.deepEqual(
        ttsMessages.filter((msg) => msg['state'] === 'sentence_end').map((msg) => msg['text']),
        ['一つ目です。', '二つ目です！'],
    )
    assert.deepEqual(ws.sent.filter(Buffer.isBuffer), [Buffer.from([1]), Buffer.from([2])])
})

test('Session prefetches the next TTS segment while streaming the current segment', async (t) => {
    const ws = new MockWebSocket()
    const events: string[] = []
    ws.onSend = (data) => {
        if (Buffer.isBuffer(data)) events.push(`frame:${data.toString('utf8')}`)
    }
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => '説明して',
        hermes: {
            submitPrompt: async () => '一つ目です。二つ目です！',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            events.push(`synth:${text}`)
            return Buffer.from(text)
        },
        encodeWavToOpusFrames: (wav) => wav.toString('utf8').startsWith('一')
            ? [Buffer.from('one-a'), Buffer.from('one-b')]
            : [Buffer.from('two')],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => events.includes('frame:one-a'))
    assert.ok(events.indexOf('synth:二つ目です！') < events.indexOf('frame:one-a'))
    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))
})

test('Session speaks stable LLM stream sentences before message completion', async (t) => {
    const ws = new MockWebSocket()
    const events: string[] = []
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => '説明して',
        hermes: {
            submitPrompt: async () => 'unused',
            streamPrompt: async function* () {
                events.push('delta:one')
                yield { type: 'delta', text: '一つ目です。' }
                events.push('delta:two')
                yield { type: 'delta', text: '二つ目です！' }
                events.push('complete')
                yield { type: 'complete' }
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => {
            events.push(`synth:${text}`)
            return Buffer.from(text)
        },
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => events.includes('complete'))
    assert.ok(events.indexOf('synth:一つ目です。') < events.indexOf('delta:two'))
    assert.deepEqual(
        jsonMessages(ws).filter((msg) => msg['type'] === 'tts' && msg['state'] === 'sentence_start').map((msg) => msg['text']),
        ['一つ目です。', '二つ目です！'],
    )
})

test('Session barge-in interrupts TTS, sends one stop, and accepts the next turn', async (t) => {
    const ws = new MockWebSocket()
    let interruptCount = 0
    let transcribeCount = 0
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, enabled: false },
        bargeInConfig: {
            enabled: true,
            rmsThreshold: 0.03,
            startSpeechMs: 180,
            minSpeechMs: 180,
            ignoreTtsStartMs: 0,
        },
        decodeOpusFrame: (frame) => frame[0] === 9 ? pcm60ms(3000) : pcm60ms(0),
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => `turn ${++transcribeCount}`,
        hermes: {
            submitPrompt: async (prompt) => prompt === 'turn 1' ? '長い返答です。続きがあります。' : '次の返答です。',
            interrupt: async () => { interruptCount += 1 },
            dispose: async () => undefined,
        },
        synthesizeText: async (text) => Buffer.from(text),
        encodeWavToOpusFrames: (wav) => wav.toString('utf8').startsWith('長い')
            ? [Buffer.from([1]), Buffer.from([2]), Buffer.from([3]), Buffer.from([4]), Buffer.from([5])]
            : [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))

    await waitFor(() => ws.sent.filter(Buffer.isBuffer).length >= 1)
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([9]))

    await waitFor(() => interruptCount === 1)
    const streamedBeforeSecondTurn = ws.sent.filter(Buffer.isBuffer).length
    assert.ok(streamedBeforeSecondTurn < 5)
    assert.equal(jsonMessages(ws).filter((msg) => msg['type'] === 'tts' && msg['state'] === 'stop').length, 1)

    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => transcribeCount === 2)
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'stt' && msg['text'] === 'turn 2'))
})

test('Session does not barge in when disabled or inside the TTS ignore window', async (t) => {
    async function runCase(bargeInEnabled: boolean, ignoreTtsStartMs: number): Promise<{ ws: MockWebSocket; interrupts: number }> {
        const ws = new MockWebSocket()
        let interrupts = 0
        const session = createSession(t, ws, {
            localVadConfig: { ...testVadConfig, enabled: false },
            bargeInConfig: {
                enabled: bargeInEnabled,
                rmsThreshold: 0.03,
                startSpeechMs: 180,
                minSpeechMs: 180,
                ignoreTtsStartMs,
            },
            decodeOpusFrame: (frame) => frame[0] === 9 ? pcm60ms(3000) : pcm60ms(0),
            decodeOpusFrames: () => Buffer.alloc(320),
            transcribeWav: async () => 'turn',
            hermes: {
                submitPrompt: async () => '長い返答です。',
                interrupt: async () => { interrupts += 1 },
                dispose: async () => undefined,
            },
            synthesizeText: async () => Buffer.from('wav'),
            encodeWavToOpusFrames: () => [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])],
        })

        session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
        session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
        for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
        session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
        await waitFor(() => ws.sent.filter(Buffer.isBuffer).length >= 1)
        for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([9]))
        await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))
        return { ws, interrupts }
    }

    const disabled = await runCase(false, 0)
    assert.equal(disabled.interrupts, 0)
    assert.deepEqual(disabled.ws.sent.filter(Buffer.isBuffer), [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])])

    const ignored = await runCase(true, 10_000)
    assert.equal(ignored.interrupts, 0)
    assert.deepEqual(ignored.ws.sent.filter(Buffer.isBuffer), [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])])
})

test('Session auto LED follows listen and speaking states', async (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => 'こんにちは',
        hermes: {
            submitPrompt: async () => '返答',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    assert.deepEqual(mcpParams(ledMcpMessages(ws)[0])['arguments'], { red: 0, green: 32, blue: 0 })
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => ledMcpMessages(ws).some((msg) => {
        const args = mcpParams(msg)['arguments'] as Record<string, unknown>
        return args['blue'] === 40
    }))
})

test('Session manual LED tool hold suppresses automatic LED updates', async (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        autoLedConfig: { enabled: true, manualHoldMs: 8000 },
        hermes: {
            submitPrompt: async () => 'unused',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })

    const ledPromise = session.callRobotTool('self.robot.set_led_color', { red: 10, green: 0, blue: 0 })
    const manualLedMessage = ledMcpMessages(ws)[0]
    assert.ok(manualLedMessage)
    session.handleMessage(JSON.stringify({ type: 'mcp', payload: { id: mcpId(manualLedMessage), result: true } }))
    await ledPromise

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    assert.equal(ledMcpMessages(ws).length, 1)
})

test('Session does not send automatic LED payloads when disabled', (t) => {
    const ws = new MockWebSocket()
    const session = createSession(t, ws, {
        autoLedEnabled: false,
        hermes: {
            submitPrompt: async () => 'unused',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    assert.equal(ledMcpMessages(ws).length, 0)
})

test('Session local VAD processes a turn without listen stop', async (t) => {
    const ws = new MockWebSocket()
    let transcribedBytes = 0
    const session = createSession(t, ws, {
        localVadConfig: testVadConfig,
        decodeOpusFrame: (frame) => frame[0] === 1 ? pcm60ms(1600) : pcm60ms(0),
        transcribeWav: async (wav) => {
            transcribedBytes = dataBytesFromWav(wav)
            return '発話'
        },
        hermes: {
            submitPrompt: async () => '返答',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([1]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([0]))

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'stt' && msg['text'] === '発話'))
    assert.ok(transcribedBytes > 0)
    assert.ok(jsonMessages(ws).some((msg) => msg['type'] === 'tts' && msg['state'] === 'stop'))
})

test('Session local VAD recovers after a transient streaming decode failure', async (t) => {
    const ws = new MockWebSocket()
    let decodeCalls = 0
    let transcribeCount = 0
    const session = createSession(t, ws, {
        localVadConfig: testVadConfig,
        decodeOpusFrame: (frame) => {
            decodeCalls += 1
            if (decodeCalls === 1) throw new Error('bad opus frame')
            return frame[0] === 1 ? pcm60ms(1600) : pcm60ms(0)
        },
        transcribeWav: async () => {
            transcribeCount += 1
            return '復帰'
        },
        hermes: {
            submitPrompt: async () => '返答',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([9]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([1]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([0]))

    await waitFor(() => jsonMessages(ws).some((msg) => msg['type'] === 'stt' && msg['text'] === '復帰'))
    assert.equal(transcribeCount, 1)
})

test('Session local VAD ends speech from silent PCM even while frames continue arriving', async (t) => {
    const ws = new MockWebSocket()
    let transcribeCount = 0
    const session = createSession(t, ws, {
        localVadConfig: testVadConfig,
        decodeOpusFrame: (frame) => frame[0] === 1 ? pcm60ms(1600) : pcm60ms(0),
        transcribeWav: async () => {
            transcribeCount += 1
            return '終わった'
        },
        hermes: {
            submitPrompt: async () => 'はい',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([1]))
    for (let i = 0; i < 8; i++) session.handleMessage(Buffer.from([0]))

    await waitFor(() => transcribeCount === 1)
})

test('Session local VAD keeps only pre-roll silence before speech', async (t) => {
    const ws = new MockWebSocket()
    let transcribedBytes = 0
    const session = createSession(t, ws, {
        localVadConfig: testVadConfig,
        decodeOpusFrame: (frame) => frame[0] === 1 ? pcm60ms(1600) : pcm60ms(0),
        transcribeWav: async (wav) => {
            transcribedBytes = dataBytesFromWav(wav)
            return 'プリロール'
        },
        hermes: {
            submitPrompt: async () => 'ok',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([0]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([1]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([0]))

    await waitFor(() => transcribedBytes > 0)
    const oneFrameBytes = 960 * 2
    assert.ok(transcribedBytes <= oneFrameBytes * 8)
    assert.ok(transcribedBytes >= oneFrameBytes * 5)
})

test('Session abort clears local VAD buffers before the next turn', async (t) => {
    const ws = new MockWebSocket()
    const transcribedBytes: number[] = []
    let interrupted = false
    const session = createSession(t, ws, {
        localVadConfig: testVadConfig,
        decodeOpusFrame: (frame) => frame[0] === 1 ? pcm60ms(1600) : pcm60ms(0),
        transcribeWav: async (wav) => {
            transcribedBytes.push(dataBytesFromWav(wav))
            return '次'
        },
        hermes: {
            submitPrompt: async () => 'ok',
            interrupt: async () => { interrupted = true },
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([1]))
    session.handleMessage(JSON.stringify({ type: 'abort' }))
    await waitFor(() => interrupted)

    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 2; i++) session.handleMessage(Buffer.from([1]))
    for (let i = 0; i < 3; i++) session.handleMessage(Buffer.from([0]))

    await waitFor(() => transcribedBytes.length === 1)
    assert.ok(transcribedBytes[0] <= 960 * 2 * 6)
})

test('Session falls back to arrival-gap silence timer when local VAD is disabled', async (t) => {
    const ws = new MockWebSocket()
    let transcribeCount = 0
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, enabled: false },
        decodeOpusFrames: (frames) => {
            assert.equal(frames.length, 10)
            return Buffer.alloc(320)
        },
        transcribeWav: async () => {
            transcribeCount += 1
            return 'fallback'
        },
        hermes: {
            submitPrompt: async () => 'ok',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
        synthesizeText: async () => Buffer.from('fake wav'),
        encodeWavToOpusFrames: () => [],
    })

    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 10; i++) session.handleMessage(Buffer.from([i]))

    await delay(1350)
    await waitFor(() => transcribeCount === 1)
})

test('Session preserves live input and drains announcements before returning to zero-cooldown listening', async t => {
    const ws = new MockWebSocket()
    const spoken: string[] = []
    let decoded = 0
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, enabled: false },
        postTtsCooldownMs: 0,
        decodeOpusFrames: frames => { decoded = frames.length; return Buffer.alloc(320) },
        transcribeWav: async () => '普通问题',
        hermes: {
            submitPrompt: async () => { await hold; return '正常回答。' },
            interrupt: async () => undefined, dispose: async () => undefined,
        },
        synthesizeText: async text => { spoken.push(text); return Buffer.from('wav') },
        encodeWavToOpusFrames: () => [Buffer.from([9])],
    })
    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    for (let i = 0; i < 5; i++) session.handleMessage(Buffer.from([i]))
    await session.enqueueSay('第一条。')
    assert.equal(session.getBridgeStatus().state, 'listening')
    for (let i = 0; i < 5; i++) session.handleMessage(Buffer.from([i]))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => jsonMessages(ws).some(m => m.type === 'stt'))
    await session.enqueueSay('第二条。')
    assert.equal(session.getBridgeStatus().sayQueued, 2)
    release()
    await waitFor(() => spoken.length === 3 && session.getBridgeStatus().readyForPrompt)
    assert.equal(decoded, 10)
    assert.deepEqual(spoken, ['正常回答。', '第一条。', '第二条。'])
    assert.equal(session.getBridgeStatus().sayQueued, 0)
})

test('Quant replies bypass the model, preserve VAD pre-roll and discard expired notices', async t => {
    const ws = new MockWebSocket()
    const spoken: [string, boolean | undefined][] = []
    let calls = 0
    let send!: (text: string, valid: () => boolean) => Promise<boolean>
    const session = createSession(t, ws, {
        localVadConfig: { ...testVadConfig, startSpeechMs: 120 },
        postTtsCooldownMs: 0,
        quant: {
            connect: fn => { send = fn; return () => {} },
            answer: async text => text.includes('实盘') ? '实盘持仓盈亏负十元。' : undefined,
        },
        decodeOpusFrame: () => pcm60ms(9000),
        transcribeWav: async () => '实盘持仓盈亏',
        hermes: {
            submitPrompt: async () => { calls++; return '错误路径。' },
            interrupt: async () => undefined, dispose: async () => undefined,
        },
        synthesizeText: async (text, offline) => { spoken.push([text, offline]); return Buffer.from('wav') },
        encodeWavToOpusFrames: () => [Buffer.from([9])],
    })
    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([1]))
    let valid = true
    const expired = send('过期提醒。', () => valid)
    assert.equal(session.getBridgeStatus().state, 'listening')
    valid = false
    for (let i = 0; i < 4; i++) session.handleMessage(Buffer.from([2]))
    const next = send('量化提醒。', () => true)
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'stop' }))
    await waitFor(() => spoken.length === 2 && session.getBridgeStatus().readyForPrompt)
    assert.equal(await expired, false)
    assert.equal(await next, true)
    assert.equal(calls, 0)
    assert.deepEqual(spoken, [['实盘持仓盈亏负十元。', true], ['量化提醒。', true]])
})

test('Quant delivery never reports success for failed synthesis, empty frames or a disconnected queue', async t => {
    const ws = new MockWebSocket()
    let send!: (text: string, valid: () => boolean) => Promise<boolean>
    let fail = true
    const session = createSession(t, ws, {
        quant: {
            connect: fn => { send = fn; return () => {} },
            answer: async () => undefined,
        },
        synthesizeText: async () => {
            if (fail) throw new Error('test synthesis failure')
            return Buffer.from('wav')
        },
        encodeWavToOpusFrames: () => [],
    })
    session.handleMessage(JSON.stringify({ type: 'hello', version: 1 }))
    assert.equal(await send('合成失败。', () => true), false)
    fail = false
    assert.equal(await send('零帧。', () => true), false)
    session.handleMessage(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }))
    session.handleMessage(Buffer.from([8]))
    const pending = send('待播。', () => true)
    session.close()
    assert.equal(await pending, false)
})
