"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuantMonitor = void 0;
exports.marketClock = marketClock;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const quant_data_js_1 = require("./quant_data.js");
const quant_insights_js_1 = require("./quant_insights.js");
const quant_voice_js_1 = require("./quant_voice.js");
const minute = 60_000;
function recent(timestamp, now) {
    if (!timestamp)
        return false;
    const date = timestamp.replace(' ', 'T');
    const diff = now - Date.parse(date + (/Z|[+-]\d\d:\d\d$/.test(date) ? '' : '+08:00'));
    return diff >= -minute && diff < 3 * minute;
}
function marketClock(now, holidays = process.env.STACKCHAN_QUANT_HOLIDAYS ?? '') {
    const local = new Date(now + 8 * 3600_000);
    const day = local.toISOString().slice(0, 10);
    const time = local.getUTCHours() * 60 + local.getUTCMinutes();
    const weekday = local.getUTCDay();
    const active = weekday > 0 && weekday < 6 && !holidays.split(',').map(s => s.trim()).includes(day)
        && time >= 510 && time < 990;
    return { day, time, active };
}
// Only generic announcement strings, status versions and IDs go to disk. Never store the payload.
class QuantMonitor {
    reader;
    path;
    clock;
    analysisEnabled;
    state = { pending: [], issues: '', reports: {} };
    speaker;
    running = false;
    sending = false;
    lastCheck;
    lastOrdersCheck;
    issues = [];
    analysis;
    observed = new Map();
    lastObservation = 0;
    startedAt;
    repeats = 0;
    blocked;
    counters = { sent: 0, failed: 0, expired: 0 };
    saved = '';
    storageOk = true;
    constructor(reader, path, clock = Date.now, analysisEnabled = false) {
        this.reader = reader;
        this.path = path;
        this.clock = clock;
        this.analysisEnabled = analysisEnabled;
        this.startedAt = this.clock();
        if (!path)
            return;
        try {
            const data = JSON.parse((0, node_fs_1.readFileSync)(path, 'utf8'));
            if (data.version === 1 && Array.isArray(data.pending) && data.reports) {
                this.state = data;
                // Execution and decay alerts must be confirmed again by this worker.
                this.state.pending = this.state.pending.filter(x => !x.key.startsWith('analysis:'));
                // An older pending alert has no delivery receipt. Recheck before announcing.
                if (this.state.pending.some(x => x.key === 'health' && x.health === undefined)) {
                    this.state.issues = '';
                    this.remove('health');
                }
            }
        }
        catch (err) {
            if (err.code !== 'ENOENT')
                console.warn('[quant] Invalid checkpoint, seeding silently');
        }
    }
    save() {
        if (!this.path)
            return;
        const data = JSON.stringify({ ...this.state, version: 1 });
        if (this.saved === data)
            return;
        try {
            (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(this.path), { recursive: true });
            const temp = this.path + '.' + process.pid + '.tmp';
            (0, node_fs_1.writeFileSync)(temp, data, { mode: 0o600 });
            (0, node_fs_1.renameSync)(temp, this.path);
            this.saved = data;
            this.storageOk = true;
        }
        catch {
            if (this.storageOk)
                console.warn('[quant] Cannot persist announcement checkpoint');
            this.storageOk = false;
        }
    }
    updateAnalysis(summary) {
        this.analysis = summary;
    }
    status() {
        const a = (0, quant_insights_js_1.analysisStatus)(this.analysis, this.clock());
        const analysis = this.analysisEnabled ? {
            active: !!a, checked: a?.checked, asOf: a?.asOf, dealsAvailable: a?.available,
            issues: a?.types, releasedReady: a?.released.ready, paperReady: a?.paper.ready,
            hasVerifiedPairs: !!a?.pairs,
        } : undefined;
        return {
            analysis,
            enabled: true, readOnly: true, connected: !!this.speaker, lastCheck: this.lastCheck,
            issues: this.issues, storageOk: this.storageOk, pending: this.state.pending.length,
            ordersSeeded: !!this.state.orders, signalsSeeded: this.state.signalId !== undefined,
            ...this.counters, reports: this.state.reports,
        };
    }
    async answer(text) {
        const now = this.clock();
        const ids = this.blocked && now < this.blocked.until ? this.blocked.ids : undefined;
        const analysis = this.analysisEnabled ? (0, quant_insights_js_1.answerInsights)(text, this.analysis, now) : undefined;
        const reply = analysis ?? await (0, quant_voice_js_1.quantAnswer)(text, this.reader, ids, now);
        this.blocked = undefined;
        return reply;
    }
    connect(speak) {
        this.speaker = speak;
        // A hello often precedes the wake/listen frames. Let that turn start and
        // reconcile the offline queue at the next poll instead of speaking over it.
        return () => {
            if (this.speaker === speak)
                this.speaker = undefined;
        };
    }
    remove(key) {
        this.state.pending = this.state.pending.filter(item => item.key !== key);
    }
    queue(key, text, expires, ids) {
        this.remove(key);
        this.state.pending.push({ key, text, expires, ids });
    }
    // The legacy "实盘量化" text is emitted by simBuy/simSell without an order ID.
    // Consume it here. The ledger is authoritative for this stream, including simulations.
    legacy(text) {
        const match = text.match(/^(实盘量化|量化因子|多空辩论|国企整合)(建仓买入|(?:止盈|止损|风控|卖出)卖出).+，.+股，/);
        if (!match)
            return;
        if (match[1] === '实盘量化')
            return { queued: false, reason: 'ledger_managed' };
        const now = this.clock();
        if (!marketClock(now).active)
            return { queued: false, reason: 'quiet_hours' };
        const key = 'paper:' + (0, node_crypto_1.createHash)('sha256').update(text).digest('hex').slice(0, 20);
        const seen = this.state.paperUntil ??= {};
        if ((seen[key] ?? 0) > now || this.state.pending.some(item => item.key === key)) {
            return { queued: false, reason: 'duplicate' };
        }
        seen[key] = now + minute;
        this.queue(key, '模拟盘，' + match[1] + (match[2] === '建仓买入' ? '买入' : '卖出') + '成交。', now + 2 * minute);
        this.save();
        void this.drain();
        return { queued: true, reason: 'paper' };
    }
    events(feeds, now, active) {
        const { orders, signals } = feeds;
        const state = this.state;
        if (orders) {
            const previous = state.orders;
            const versions = {};
            for (const o of orders) {
                const version = (0, quant_voice_js_1.orderStatus)(o);
                versions[o.id] = version;
                if (!previous || previous[o.id] === version)
                    continue;
                const key = 'order:' + o.id;
                this.remove(key);
                // Some status transitions retain the original creation time. Only trust an
                // observed transition without a fresh timestamp across consecutive live polls.
                const changedLive = previous[o.id] !== undefined && this.lastOrdersCheck !== undefined &&
                    now - this.lastOrdersCheck < minute;
                if (!active || (!changedLive && !recent(o.processed_at || o.created_at, now)))
                    continue;
                const direction = o.action === 'buy' ? '买入' : o.action === 'sell' ? '卖出' : '';
                this.queue(key, '一笔' + direction + version + '。', now + 2 * minute);
            }
            state.orders = versions;
            this.lastOrdersCheck = now;
        }
        if (signals) {
            const cursor = state.signalId;
            state.signalId = Math.max(cursor ?? 0, ...signals.map(s => s.id));
            if (active && cursor !== undefined) {
                const ids = signals.filter(s => s.id > cursor && s.decision === 'blocked' && recent(s.ingested_at, now)
                    && !(s.order_id && orders?.some(o => o.id === s.order_id && ['rejected', 'error'].includes(o.status))))
                    .map(s => s.id);
                if (ids.length) {
                    const pending = state.pending.find(item => item.key === 'blocked');
                    const batch = [...(pending?.ids ?? []), ...ids];
                    this.queue('blocked', '量化系统拦截了' + batch.length + '条信号。', pending?.expires ?? now + 3 * minute, batch);
                }
            }
        }
    }
    alerts(feeds, now, active) {
        const issues = (0, quant_data_js_1.problems)(feeds, now);
        const current = issues.join('、');
        this.repeats = current === this.issues.join('、') ? this.repeats + 1 : 1;
        this.issues = issues;
        const state = this.state;
        const pending = state.pending.find(x => x.key === 'health');
        if (pending && pending.health !== current)
            this.remove('health');
        if (this.repeats >= 2 && current !== state.issues && pending?.health !== current && active) {
            const text = current ? '量化监控提醒，' + current + '。' : '量化数据源已恢复。';
            state.pending.push({ key: 'health', text, expires: now + 3 * minute, health: current });
        }
        const r = feeds.pocket && (0, quant_data_js_1.risk)(feeds.pocket);
        if (!r) {
            this.remove('risk');
            return;
        }
        const red = feeds.pocket.state.rk.hp.filter(x => x.r === 1).map(x => x.n).sort();
        const version = r.warnings + '/' + (0, node_crypto_1.createHash)('sha256').update(JSON.stringify(red)).digest('hex').slice(0, 16);
        if (active && state.risk !== undefined && state.risk !== version) {
            const text = r.warnings || r.red ?
                '港股通风险更新，提示' + r.warnings + '条，展示的红色标记' + r.red + '项。' :
                '港股通看板风险提示和红色标记均已清零。';
            this.queue('risk', text, now + 3 * minute);
        }
        if (active || state.risk === undefined)
            state.risk = version;
    }
    analysisAlerts(now) {
        if (!this.analysisEnabled)
            return;
        const { active, day, time } = marketClock(now);
        if (!active || time < 570) {
            this.observed.clear();
            return;
        }
        const fresh = (0, quant_insights_js_1.analysisStatus)(this.analysis, now);
        if (!fresh && now - this.startedAt < 120_000)
            return;
        const observation = fresh?.checked ?? now;
        if (observation === this.lastObservation)
            return;
        this.lastObservation = observation;
        const events = (0, quant_insights_js_1.actionAlerts)(fresh, now);
        for (const name of ['connection', 'execution', 'decay']) {
            const key = 'analysis:' + name;
            const event = events.find(e => e.category === name);
            const version = event ? day + '/' + event.version : '';
            const pending = this.state.pending.find(n => n.key === key);
            if (pending && pending.version !== version)
                this.remove(key);
            const same = this.observed.get(key) === version;
            this.observed.set(key, version);
            if (!event || !same || this.state.announced?.[key] === version || pending?.version === version)
                continue;
            this.state.pending.push({ key, version, text: event.text, expires: now + 3 * minute });
        }
    }
    reports(feeds, now) {
        const { active, day, time } = marketClock(now);
        if (!active)
            return;
        for (const [kind, start] of [['morning', 535], ['close', 915]]) {
            if (time < start || time >= start + 15 || this.state.reports[kind] === day)
                continue;
            // Allow a brief data outage to clear. Never label a pre-close snapshot as a close.
            const p = feeds.pocket;
            const beforeClose = kind === 'close' && p && (p.state.ts < '15:00' || time - p.state.age / 60 < 900);
            if ((!p || beforeClose || this.issues.length) && time < start + 10)
                continue;
            const end = Date.parse(day + 'T00:00:00+08:00') + (start + 15) * minute;
            const body = beforeClose ? '收盘复盘。尚未拿到收盘后的看板数据。' : (0, quant_voice_js_1.report)(kind, feeds, now);
            const a = (0, quant_insights_js_1.analysisStatus)(this.analysis, now);
            const note = kind === 'close' && a?.issues ? '另有' + a.issues + '项委托异常待核。' : '';
            this.queue(kind, body + note, end);
            this.state.reports[kind] = day;
        }
    }
    expire(now) {
        const seen = this.state.paperUntil;
        if (seen)
            for (const [key, until] of Object.entries(seen))
                if (until <= now)
                    delete seen[key];
        const previous = this.state.pending.length;
        this.state.pending = this.state.pending.filter(item => item.expires > now && marketClock(now).active);
        this.counters.expired += previous - this.state.pending.length;
    }
    async drain() {
        if (this.sending || !this.speaker)
            return;
        this.sending = true;
        try {
            while (this.speaker) {
                const now = this.clock();
                this.expire(now);
                const item = this.state.pending.find(x => x.key !== 'blocked' || now - (this.state.blockedAt ?? 0) >= 2 * minute);
                if (!item)
                    break;
                const speaker = this.speaker;
                const valid = () => this.speaker === speaker && this.state.pending.includes(item) &&
                    this.clock() < item.expires && marketClock(this.clock()).active;
                const sent = await speaker(item.text, valid).catch(() => false);
                if (!this.state.pending.includes(item))
                    continue;
                if (!sent) {
                    this.counters.failed++;
                    break; // Retry on the next poll, only while this version is still relevant.
                }
                if (item.health !== undefined)
                    this.state.issues = item.health;
                if (item.version)
                    (this.state.announced ??= {})[item.key] = item.version;
                this.counters.sent++;
                this.remove(item.key);
                if (item.ids) {
                    this.state.blockedAt = this.clock();
                    this.blocked = { ids: item.ids, until: this.clock() + 2 * minute };
                }
                else
                    this.blocked = undefined;
                this.save();
            }
        }
        finally {
            this.sending = false;
            this.save();
        }
    }
    async tick() {
        if (this.running)
            return;
        this.running = true;
        try {
            const feeds = await this.reader.read();
            const now = this.clock();
            const { active } = marketClock(now);
            this.expire(now);
            this.events(feeds, now, active);
            this.alerts(feeds, now, active);
            this.analysisAlerts(now);
            this.reports(feeds, now);
            this.lastCheck = now;
            this.save();
            void this.drain();
        }
        finally {
            this.running = false;
        }
    }
    start() {
        const poll = async () => {
            try {
                await this.tick();
            }
            catch {
                console.warn('[quant] Poll failed');
            }
            setTimeout(poll, marketClock(this.clock()).active ? 15_000 : 90_000).unref();
        };
        void poll();
    }
}
exports.QuantMonitor = QuantMonitor;
