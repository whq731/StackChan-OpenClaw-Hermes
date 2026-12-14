"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.startAnalysis = startAnalysis;
const node_child_process_1 = require("node:child_process");
const node_path_1 = require("node:path");
// Read the portfolio summary independently of the audio event loop.
// The child exits with the parent IPC channel and can only submit numeric summaries.
function startAnalysis(quant) {
    const ts = __filename.endsWith('.ts');
    const child = (0, node_child_process_1.fork)((0, node_path_1.join)(__dirname, 'quant_worker.' + (ts ? 'ts' : 'js')), [], {
        execArgv: ts ? ['--import', 'tsx'] : [],
        env: { HOME: process.env.HOME, PATH: process.env.PATH, TZ: 'Asia/Shanghai',
            STACKCHAN_QUANT_HOLIDAYS: process.env.STACKCHAN_QUANT_HOLIDAYS },
    });
    child.on('message', data => {
        if (data && typeof data === 'object' && 'checked' in data && typeof data.checked === 'number') {
            quant.updateAnalysis(data);
        }
    });
    child.once('error', () => console.warn('[quant] Analysis worker unavailable'));
    child.once('close', () => {
        console.warn('[quant] Analysis worker stopped, retrying in 30 seconds');
        setTimeout(() => startAnalysis(quant), 30_000).unref();
    });
    return child;
}
