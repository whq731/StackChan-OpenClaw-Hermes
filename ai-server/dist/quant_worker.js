"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseInsights = parseInsights;
const promises_1 = require("node:fs/promises");
const node_os_1 = require("node:os");
const node_path_1 = require("node:path");
const promises_2 = require("node:timers/promises");
// Only the portfolio service samples the ledger and broker. The voice bridge
// consumes its atomic, private summary, preserving the original sample time.
const source = (0, node_path_1.join)((0, node_os_1.homedir)(), '.openclaw/workspace/stock-portfolio-app/server/monitor/private/insights.json');
function parseInsights(raw) {
    const s = JSON.parse(raw);
    const finite = (n) => Number.isFinite(n);
    const count = (n) => Number.isSafeInteger(n) && n >= 0;
    const stat = (x) => [1, 3, 5].includes(x.h) && count(x.n) && (!x.n || finite(x.avg));
    const cohort = (r) => typeof r?.ready === 'boolean' && typeof r.warning === 'boolean' &&
        [r.recent, r.baseline].every(w => count(w?.n) && (!r.ready || finite(w.excess5)));
    if (s?.schema !== 1 || !count(s.checked) || typeof s.available !== 'boolean' ||
        ![s.issues, s.matched, s.pairs, s.liveOnly, s.paperOnly, s.excludedOverlap].every(count) ||
        (s.pairs && !finite(s.avgBp)) || typeof s.fingerprint !== 'string' ||
        !Array.isArray(s.types) || !s.types.every(t => typeof t === 'string') ||
        ![s.paper, s.released, s.intercepted].every(cohort) ||
        !Array.isArray(s.byType) || !s.byType.every(r => cohort(r) && typeof r.label === 'string') ||
        !Array.isArray(s.stats) || s.stats.length !== 3 || !s.stats.every(stat) ||
        !Array.isArray(s.reasons) || !s.reasons.every(r => typeof r.reason === 'string' && stat(r.stats))) {
        throw new Error('Invalid portfolio summary');
    }
    return s;
}
async function run() {
    process.on('disconnect', () => process.exit(0));
    let previous = 0, failed = false;
    while (process.connected) {
        try {
            const s = parseInsights(await (0, promises_1.readFile)(source, 'utf8'));
            if (s.checked > previous && s.checked <= Date.now() + 60000) {
                process.send?.(s);
                previous = s.checked;
            }
            failed = false;
        }
        catch {
            if (!failed)
                console.warn('[quant] Portfolio summary unavailable');
            failed = true;
        }
        await (0, promises_2.setTimeout)(2000);
    }
}
if (require.main === module && process.send)
    void run();
