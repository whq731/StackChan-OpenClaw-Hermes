import { fork } from 'node:child_process'
import { join } from 'node:path'
import type { QuantMonitor } from './quant_monitor.js'

// Read the portfolio summary independently of the audio event loop.
// The child exits with the parent IPC channel and can only submit numeric summaries.
export function startAnalysis(quant: QuantMonitor) {
    const ts = __filename.endsWith('.ts')
    const child = fork(join(__dirname, 'quant_worker.' + (ts ? 'ts' : 'js')), [], {
        execArgv: ts ? ['--import','tsx'] : [],
        env: { HOME: process.env.HOME, PATH: process.env.PATH, TZ: 'Asia/Shanghai',
            STACKCHAN_QUANT_HOLIDAYS: process.env.STACKCHAN_QUANT_HOLIDAYS },
    })
    child.on('message', data => {
        if (data && typeof data === 'object' && 'checked' in data && typeof data.checked === 'number') {
            quant.updateAnalysis(data as Parameters<QuantMonitor['updateAnalysis']>[0])
        }
    })
    child.once('error', () => console.warn('[quant] Analysis worker unavailable'))
    child.once('close', () => {
        console.warn('[quant] Analysis worker stopped, retrying in 30 seconds')
        setTimeout(() => startAnalysis(quant),30_000).unref()
    })
    return child
}
