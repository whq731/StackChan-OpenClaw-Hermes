import { spawn } from 'child_process'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { randomUUID } from 'crypto'

type CommandResult = {
    stdout: string
    stderr: string
}

type TranscriptionResult = {
    success?: boolean
    transcript?: string
    text?: string
    result?: string
    error?: string
}

type TtsResult = {
    success?: boolean
    file_path?: string
    error?: string
}

const TEMP_ROOT = path.join(tmpdir(), 'stackchan-hermes')

function hermesRoot(): string {
    return process.env.HERMES_ROOT ?? path.resolve(process.cwd(), '..', 'hermes-agent')
}

function pythonCommand(): string {
    return process.env.HERMES_PYTHON ?? 'python3'
}

function run(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: options?.cwd,
            env: options?.env,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
        child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
        child.on('error', reject)
        child.on('close', (code) => {
            const result = {
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
            }
            if (code === 0) resolve(result)
            else reject(new Error(`${command} exited with code ${code}: ${result.stderr || result.stdout}`))
        })
    })
}

function hermesPythonEnv(): NodeJS.ProcessEnv {
    const root = hermesRoot()
    const localOnly = process.env.STACKCHAN_LOCAL_ONLY
    return {
        ...process.env,
        ...(localOnly ? { STACKCHAN_LOCAL_ONLY: localOnly, HERMES_LOCAL_ONLY: '1' } : {}),
        PYTHONPATH: [root, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
    }
}

function configuredSttUrl(): string {
    return process.env.HERMES_STT_URL ?? process.env.STACKCHAN_STT_URL ?? ''
}

function configuredSttFallbackUrl(): string {
    return process.env.HERMES_STT_FALLBACK_URL ?? ''
}

function configuredLocalTtsUrl(): string {
    return process.env.STACKCHAN_LOCAL_TTS_URL ?? ''
}

function readTimeoutMs(name: string, fallback: number): number {
    const value = Number(process.env[name] ?? fallback)
    if (!Number.isFinite(value)) return fallback
    return Math.max(500, Math.min(120_000, Math.round(value)))
}

async function transcribeWithOpenAiCompatibleStt(wav: Buffer, url: string): Promise<string> {
    const form = new FormData()
    form.append('model', process.env.HERMES_STT_MODEL ?? process.env.STACKCHAN_STT_MODEL ?? 'whisper-1')
    form.append('language', process.env.HERMES_STT_LANGUAGE ?? process.env.HERMES_LOCAL_STT_LANGUAGE ?? 'ja')
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'input.wav')

    const apiKey = process.env.HERMES_STT_API_KEY ?? process.env.WHISPER_API_KEY ?? ''
    const response = await fetch(url, {
        method: 'POST',
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined,
        body: form,
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`STT endpoint failed: HTTP ${response.status}: ${text}`)
    const result = JSON.parse(text) as TranscriptionResult
    return String(result.text ?? result.transcript ?? result.result ?? '').trim()
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    await mkdir(TEMP_ROOT, { recursive: true })
    const dir = path.join(TEMP_ROOT, randomUUID())
    await mkdir(dir, { recursive: true })
    try {
        return await fn(dir)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

function parseJson<T>(stdout: string, label: string): T {
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
    if (!line) throw new Error(`${label} produced no JSON output`)
    return JSON.parse(line) as T
}

export async function transcribeWithHermes(wav: Buffer): Promise<string> {
    const sttUrl = configuredSttUrl()
    if (sttUrl) {
        try {
            return await transcribeWithOpenAiCompatibleStt(wav, sttUrl)
        } catch (error) {
            const fallbackUrl = configuredSttFallbackUrl()
            if (!fallbackUrl) throw error
            console.warn('[stt] primary STT failed, falling back to local STT:', error instanceof Error ? error.message : error)
            return await transcribeWithOpenAiCompatibleStt(wav, fallbackUrl)
        }
    }

    return await withTempDir(async (dir) => {
        const inputPath = path.join(dir, 'input.wav')
        await writeFile(inputPath, wav)
        const script = [
            'import json, sys',
            'from tools.transcription_tools import transcribe_audio',
            'print(json.dumps(transcribe_audio(sys.argv[1]), ensure_ascii=False))',
        ].join('\n')
        const { stdout } = await run(pythonCommand(), ['-c', script, inputPath], {
            cwd: hermesRoot(),
            env: hermesPythonEnv(),
        })
        const result = parseJson<TranscriptionResult>(stdout, 'Hermes transcription')
        if (!result.success) throw new Error(result.error ?? 'Hermes transcription failed')
        return result.transcript ?? ''
    })
}

async function synthesizeWithLocalHttpTts(text: string, url: string, offline: boolean): Promise<Buffer> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8', ...(offline && { 'X-TTS-Offline': '1' }) },
        redirect: 'error',
        body: text,
        signal: AbortSignal.timeout(readTimeoutMs('STACKCHAN_LOCAL_TTS_TIMEOUT_MS', 15_000)),
    })
    if (!response.ok) {
        const detail = await response.text()
        throw new Error(`Local TTS endpoint failed: HTTP ${response.status}: ${detail}`)
    }

    if (offline && response.headers.get('X-TTS-Provider') !== 'macos') {
        throw new Error('Offline synthesis required')
    }
    const wav = Buffer.from(await response.arrayBuffer())
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('Local TTS endpoint did not return a valid WAV file')
    }
    return wav
}

// Microsoft edge-tts intermittently returns HTTP 500 "No audio was received"
// for perfectly valid text. Retry a couple of times before giving up.
const LOCAL_TTS_RETRIES = Number(process.env.STACKCHAN_LOCAL_TTS_RETRIES ?? 2)
const LOCAL_TTS_RETRY_DELAY_MS = 600

async function synthesizeWithLocalHttpTtsWithRetry(text: string, url: string, offline: boolean): Promise<Buffer> {
    let lastError: unknown
    for (let attempt = 0; attempt <= LOCAL_TTS_RETRIES; attempt++) {
        try {
            return await synthesizeWithLocalHttpTts(text, url, offline)
        } catch (error) {
            lastError = error
            if (attempt < LOCAL_TTS_RETRIES) {
                await new Promise((resolve) => setTimeout(resolve, LOCAL_TTS_RETRY_DELAY_MS * (attempt + 1)))
            }
        }
    }
    throw lastError
}

export async function synthesizeWithHermes(text: string, offline = false): Promise<Buffer> {
    const localTtsUrl = configuredLocalTtsUrl()
    if (offline && (!localTtsUrl || new URL(localTtsUrl).origin !== 'http://127.0.0.1:18002')) {
        throw new Error('Quant speech requires the local offline TTS service')
    }
    if (localTtsUrl) return await synthesizeWithLocalHttpTtsWithRetry(text, localTtsUrl, offline)

    return await withTempDir(async (dir) => {
        const outputPath = path.join(dir, 'speech.wav')
        const script = [
            'import json, sys',
            'from tools.tts_tool import text_to_speech_tool',
            'result = text_to_speech_tool(sys.argv[1], output_path=sys.argv[2])',
            'print(result if isinstance(result, str) else json.dumps(result, ensure_ascii=False))',
        ].join('\n')
        const { stdout } = await run(pythonCommand(), ['-c', script, text, outputPath], {
            cwd: hermesRoot(),
            env: hermesPythonEnv(),
        })
        const result = parseJson<TtsResult>(stdout, 'Hermes TTS')
        if (!result.success || !result.file_path) throw new Error(result.error ?? 'Hermes TTS failed')
        if (result.file_path.toLowerCase().endsWith('.wav')) {
            return await readFile(result.file_path)
        }
        const wavPath = path.join(dir, 'converted.wav')
        await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', result.file_path, '-ac', '1', '-ar', '24000', wavPath])
        return await readFile(wavPath)
    })
}
