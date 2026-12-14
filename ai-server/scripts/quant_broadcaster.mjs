#!/usr/bin/env node
// Compatibility entry point. Only the session server may own the announcement queue.
import 'dotenv/config'

const port = Number(process.env.STACKCHAN_CONTROL_PORT ?? 8766)
try {
    const response = await fetch('http://127.0.0.1:' + port + '/internal/quant/status', {
        signal: AbortSignal.timeout(3000), redirect: 'error',
    })
    if (!response.ok) throw new Error('Quant monitor unavailable')
    const { result } = await response.json()
    console.log(JSON.stringify(result, null, 2))
    if (!result.enabled) {
        console.error('Set STACKCHAN_QUANT_ENABLED=true on the StackChan session server and restart it.')
        process.exitCode = 1
    }
} catch {
    console.error('Cannot read /internal/quant/status. Check the StackChan session server.')
    process.exitCode = 1
}
