"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.numeric = exports.QuantReader = void 0;
exports.fresh = fresh;
exports.available = available;
exports.risk = risk;
exports.problems = problems;
class QuantReader {
    get;
    constructor(get = fetch) {
        this.get = get;
    }
    async json(path) {
        const key = path.startsWith('8890/') && process.env.STACKCHAN_POCKET_KEY;
        const response = await this.get('http://127.0.0.1:' + path, {
            method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2500),
            headers: key ? { 'X-Passport-Key': key } : {},
        });
        if (!response.ok)
            throw new Error('Quant data unavailable');
        return await response.json();
    }
    async pocket(signals = false) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const [state, health, watch] = await Promise.all([
                this.json('8890/state'),
                this.json('8890/health'),
                signals ? this.json('8890/state?signals=1') : undefined,
            ]);
            if (health?.read_only !== true || !state?.st || !state.rt || !state.rk || !state.rv ||
                !health.sources || !health.slow)
                throw new Error('Invalid Pocket data');
            if (!signals || (Number.isSafeInteger(state.sid) && state.sid > 0 && state.sid === watch?.sid)) {
                return { state, health, watch };
            }
        }
        throw new Error('Pocket snapshots out of sync');
    }
    async ledger(key) {
        const reply = await this.json('3001/api/real-quant/' + key + '?limit=' + (key === 'orders' ? 100 : 500));
        const rows = reply?.data?.[key];
        if (reply?.success !== true || !Array.isArray(rows) ||
            rows.some(row => !Number.isSafeInteger(row?.id) || row.id <= 0 ||
                (key === 'orders' ? typeof row.status : typeof row.decision) !== 'string')) {
            throw new Error('Invalid ledger');
        }
        return rows;
    }
    async pending() {
        const reply = await this.json('3001/api/real-quant/pending');
        const rows = reply?.data?.orders;
        if (reply?.success !== true || !Array.isArray(rows) || !rows.every(x => x.status === 'pending_confirm')) {
            throw new Error('Invalid pending orders');
        }
        return rows.length;
    }
    async read() {
        const [pocket, orders, signals, system, pending] = await Promise.all([
            this.pocket().catch(() => undefined),
            this.ledger('orders').catch(() => undefined),
            this.ledger('signals').catch(() => undefined),
            this.json('3001/api/health').catch(() => undefined),
            this.pending().catch(() => undefined),
        ]);
        return { pocket, orders, signals, system, pending };
    }
}
exports.QuantReader = QuantReader;
const labels = { qmt: 'A股账户', spa: '港股通', paper: '模拟账户', orders: '委托快照', signals: '信号快照' };
const tags = { qmt: 'qmt', spa: 'hk', paper: 'sim', orders: 'ord', signals: 'sig' };
const numeric = (x) => typeof x === 'number' && Number.isFinite(x);
exports.numeric = numeric;
function fresh({ state: s, health: h }) {
    const poll = Math.min(s.poll, h.poll_sec);
    return (0, exports.numeric)(s.poll) && (0, exports.numeric)(h.poll_sec) && poll > 0 && poll <= 900 &&
        [s.age, h.age_sec].every(age => (0, exports.numeric)(age) && age >= 0 && age <= 2 * poll + 180) &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(s.ts);
}
function available(p, source, now) {
    const { state: s, health: h } = p;
    const status = h.sources[source];
    const age = now / 1000 - status?.last_ok;
    if (!fresh(p) || !(0, exports.numeric)(status?.last_ok) || status.error !== '' ||
        age < -60 || age > 2 * Math.min(s.poll, h.poll_sec) + 180)
        return false;
    const failed = typeof s.src === 'string' ? s.src.split(',').filter(Boolean) : [];
    if (failed.includes(tags[source]) || (s.ok !== 1 && !failed.length))
        return false;
    // rt.e is a count across four independent sources. Keep healthy ones available.
    return source === 'paper' ? s.st.e === 0 :
        s.rt.e === 0 || (s.rt.e > 0 && s.rt.e === failed.filter(tag => tag !== 'sim').length);
}
function risk(p) {
    const { rk } = p.state;
    if (!fresh(p) || rk.e !== 0 || p.health.slow.risk !== '' ||
        !Number.isSafeInteger(rk.w) || rk.w < 0 || !Array.isArray(rk.hp) ||
        !rk.hp.every(row => row?.r === 0 || row?.r === 1))
        return;
    return { warnings: rk.w, red: rk.hp.filter(row => row.r === 1).length };
}
function problems({ pocket: p, orders, signals, system, pending }, now) {
    const issues = [];
    if (system?.status !== 'ok' || !(0, exports.numeric)(system.timestamp) || Math.abs(now - system.timestamp) > 120_000) {
        issues.push('量化服务健康检查');
    }
    else {
        const memory = system.memory;
        if (memory && (0, exports.numeric)(memory.rssMb) && (0, exports.numeric)(memory.limitHighMb) && memory.rssMb >= memory.limitHighMb) {
            issues.push('量化服务内存偏高');
        }
        // Expiry of the circuit timer only allows a retry. Success clears both counters.
        const source = system.externalSources?.eastMoney;
        if (source?.open || ((source?.openUntil ?? 0) > 0 && (source?.failCount ?? 0) > 0)) {
            issues.push('东方财富资金流数据尚未恢复');
        }
    }
    if (pending === undefined)
        issues.push('待确认列表');
    if (!orders)
        issues.push('委托流水');
    if (!signals)
        issues.push('信号流水');
    if (!p)
        issues.push('量化看板');
    else if (!fresh(p))
        issues.push('看板数据过期');
    else {
        for (const key of Object.keys(labels)) {
            if (!available(p, key, now))
                issues.push(labels[key]);
        }
        if (!risk(p))
            issues.push('港股风险');
        if (p.state.rk.a?.e !== 0 || p.health.slow.risk_a !== '')
            issues.push('A股风险');
        if (p.state.rv.e !== 0 || p.health.slow.review !== '')
            issues.push('模拟复盘');
        if (p.health.slow.market !== '')
            issues.push('指数');
        const q = p.health.quotes;
        if (!p.state.sid || !q || q.error || !(0, exports.numeric)(q.requested) || !(0, exports.numeric)(q.received) || q.received < q.requested)
            issues.push('信号行情');
    }
    return issues;
}
