import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { QuantReader, problems, type Feeds, type Order, type Pocket, type Signal } from '../src/quant_data.ts'
import { QuantMonitor, marketClock } from '../src/quant_monitor.ts'
import { orderStatus, quantAnswer, report } from '../src/quant_voice.ts'

const time = (hm: string) => Date.parse('2026-12-14T' + hm + ':00+08:00')
const now = time('10:00')
const order = (id: number, status = 'sent'): Order => ({
    id, status, action: 'buy', name: '样本甲', created_at: '2026-12-14 10:00:00',
})
const signal = (id: number): Signal => ({
    id, name: '样本乙', symbol: '000000', decision: 'blocked', ingested_at: '2026-12-14 10:00:00',
    detail: '小额买单，未达门槛，绝密信息', order_id: null,
})

function pocket(at = now): Pocket {
    const source = () => ({ last_ok: at / 1000 - 4, error: '' })
    const book = { e: 0, a: 123456, c: 500, pl: -80, td: 4, p: [{ n: '样本甲', g: -200 }] }
    return {
        state: {
            sid: 42, age: 5, poll: 60, src: '', ts: '10:00', ok: 1,
            rt: { ...book, dp: -10, blk: 6, hk: { n: 8, r: 341, v: 62000, rows: [{ n: '样本港' }] } },
            st: { ...book, pc: 1234, pl: 3500, hp: 200, tr: [{ d: '12-14', n: '样本甲', b: 1 }] },
            rk: { e: 0, w: 0, hp: [], a: { e: 0, p: 30 } },
            rv: { e: 0, d: 30, w: 78, dd: 500, n: 90 },
        },
        health: {
            read_only: true, age_sec: 5, poll_sec: 60,
            sources: { qmt: source(), spa: source(), paper: source(), signals: source(), orders: source() },
            slow: { risk: '', risk_a: '', review: '', market: '' }, quotes: { requested: 3, received: 3 },
        },
        watch: { sid: 42, st: [], rt: Array.from({ length: 6 }, (_, i) =>
            ['000000', '样本' + i, '突破', '12-14', 1000, 1050, 3, i === 3 ? 1 : 0]) },
    }
}

class FakeReader extends QuantReader {
    feeds: Feeds = { pocket: pocket(), orders: [], signals: [], pending: 0, system: { status: 'ok', timestamp: now } }
    async pending() { return this.feeds.pending! }
    async read() { return this.feeds }
    async pocket() { return this.feeds.pocket! }
    async ledger<K extends 'orders' | 'signals'>(key: K): Promise<Required<Feeds>[K]> {
        return (this.feeds as Required<Feeds>)[key]
    }
}

function device() {
    const reader = new FakeReader()
    const messages: string[] = []
    let clock = now
    const monitor = new QuantMonitor(reader, undefined, () => clock)
    const speak = async (text: string, valid: () => boolean) => {
        assert.equal(valid(), true)
        messages.push(text)
        return true
    }
    const tick = async (at = now) => {
        clock = at
        if (reader.feeds.system) reader.feeds.system.timestamp = clock
        await monitor.tick()
        await flush()
    }
    return { reader, monitor, messages, speak, tick }
}

test('Pocket and SPA use only loopback GETs and retry a split signal snapshot', async () => {
    const p = pocket()
    const paths: string[] = []
    let count = 0
    const reader = new QuantReader(async (url, init) => {
        assert.equal(init.method, 'GET')
        assert.equal(init.redirect, 'error')
        assert.equal(new URL(url).hostname, '127.0.0.1')
        paths.push(url)
        if (url.includes('3001')) {
            assert.deepEqual(init.headers, {})
            if (url.endsWith('/api/health')) return Response.json({ status: 'ok', timestamp: now })
            return Response.json({ success: true, data: { orders: [], signals: [] } })
        }
        if (url.endsWith('signals=1')) return Response.json({ ...p.watch, sid: 41 + count++ })
        return Response.json(url.endsWith('health') ? p.health : p.state)
    })
    assert.match((await quantAnswer('请读第七页第二组', reader, undefined, now))!, /样本3.*百分之5.*拦截.*样本5/)
    assert.equal(count, 2)
    assert.deepEqual(problems(await reader.read(), now), [])
    assert.equal(paths.length, 12)
})

test('stale, missing, invalid, mismatched and partially failed sources never masquerade as zero', async () => {
    const r = new FakeReader()
    const ask = (q: string) => quantAnswer(q, r, undefined, now)
    const p = r.feeds.pocket!
    p.state.age = 301
    assert.match((await ask('实盘盈亏'))!, /过期/)
    p.state.age = 0
    p.health.sources.qmt.error = 'fault'
    p.state.ok = 0
    p.state.src = 'qmt'
    p.state.rt.e = 1
    assert.match((await ask('实盘盈亏'))!, /不可用/)
    assert.match((await ask('港股通仓位'))!, /34.1/)
    assert.match((await ask('模拟盘累计收益'))!, /3500元/)
    p.state.st.pc = null as never
    assert.doesNotMatch((await ask('模拟盘收益'))!, /元/)
    p.health.slow.review = 'fault'
    assert.match((await ask('读第九页'))!, /不可用/)
    const broken = new QuantReader(async url => Response.json(url.endsWith('health') ? p.health :
        url.endsWith('signals=1') ? { ...p.watch, sid: 0 } : p.state))
    await assert.rejects(broken.pocket(true), /out of sync/)
    await assert.rejects(broken.ledger('orders'), /Invalid/)
})

test('explicit lookups distinguish books, units, report type and deny order actions', async () => {
    const r = new FakeReader()
    r.feeds.orders = [order(1, 'partial')]
    for (const [q, pattern] of [
        ['实盘今天盈亏多少', /当日持仓盈亏负10元/], ['实盘持仓盈亏', /负80元/],
        ['模拟盘浮盈', /200元/], ['模拟盘今天盈亏', /没有单日/],
        ['模拟累计收益', /百分之12.34/], ['读第一页', /实盘总资产.*模拟总资产/],
        ['读第二页', /模拟盘持仓/], ['读第三页', /实盘持仓/], ['读第四页', /最近成交/],
        ['读第五页', /部分成交/], ['读第六页第一组', /模拟买入信号/],
        ['读第八页', /A股仓位/], ['读第九页', /模拟策略近30天.*百分之5/],
        ['帮我下单买入', /只提供查询/], ['确认订单', /原系统/], ['实盘信号第2组', /样本3/],
        ['量化系统健康吗', /正常/], ['收盘复盘', /尚未覆盖收盘/],
    ] as const) assert.match((await quantAnswer(q, r, undefined, now))!, pattern, q)
    assert.equal(await quantAnswer('你会做饭吗', r), undefined)
    assert.equal(await quantAnswer('为什么', r), undefined)
    assert.doesNotMatch(report('close', r.feeds, now), /123456|3500|样本|负10元/)
})

test('first successful snapshots seed independently, even if empty. Status transitions deduplicate', async () => {
    const { monitor, reader, speak, messages, tick } = device()
    monitor.connect(speak)
    reader.feeds.orders = undefined
    await tick()
    reader.feeds.orders = []
    await tick()
    for (const status of ['rejected', 'rejected', 'sent', 'partial', 'filled', 'filled']) {
        reader.feeds.orders = [order(10, status), { ...order(3), created_at: '2026-12-13 10:00:00' }]
        await tick()
    }
    assert.equal(messages.length, 4)
    assert.match(messages[0], /拒绝/)
    assert.match(messages[1], /已发送/)
    assert.match(messages[2], /部分成交/)
    assert.match(messages[3], /已成交/)
    assert.doesNotMatch(messages.join(''), /实盘|元|股数|样本甲/)
    assert.match(orderStatus({ ...order(8, 'filled'), message: '模拟成交 买入' }), /模拟委托已成交/)
    assert.match(orderStatus(order(1, 'pending_confirm')), /待人工确认/)
    assert.match(orderStatus(order(1, 'unknown')), /待核对/)
})

test('blocked signal with no associated order supports brief followup. Untrusted details stay private', async () => {
    const { monitor, reader, speak, messages, tick } = device()
    monitor.connect(speak)
    await tick()
    reader.feeds.signals = [signal(17)]
    await tick()
    await tick()
    assert.deepEqual(messages, ['量化系统拦截了1条信号。'])
    const reply = (await monitor.answer('为什么？'))!
    assert.match(reply, /金额未达门槛/)
    assert.doesNotMatch(reply, /绝密/)
    assert.equal(await monitor.answer('为什么'), undefined)
    reader.feeds.signals.push(signal(18), signal(19))
    await tick()
    assert.equal(messages.length, 1)
    await tick(now + 120000)
    assert.match(messages[1], /2条信号/)
    assert.match((await monitor.answer('为什么'))!, /多条/)
})

test('health checks debounce, signal disappearance and recovery once, risk requires healthy source', async () => {
    const { monitor, reader, speak, messages, tick } = device()
    monitor.connect(speak)
    await tick()
    const p = reader.feeds.pocket!
    p.health.slow.risk = 'timeout'
    p.state.rk.w = 2
    await tick()
    assert.equal(messages.length, 0)
    await tick()
    await tick()
    assert.equal(messages.length, 1)
    assert.match(messages[0], /提醒.*港股风险/)
    p.health.slow.risk = ''
    await tick()
    await tick()
    await tick()
    assert.equal(messages.length, 3)
    assert.match(messages[1], /风险更新.*2条/)
    assert.match(messages[2], /恢复/)
    p.state.rk.w = 0
    await tick()
    assert.match(messages[3], /清零/)
})

test('offline queue supersedes old versions, retries failed audio, and expires delayed events', async () => {
    const { monitor, reader, messages, tick, speak } = device()
    await tick()
    reader.feeds.orders = [order(1)]
    await tick()
    reader.feeds.orders = [order(1, 'filled')]
    await tick()
    assert.equal(monitor.status().pending, 1)
    const off = monitor.connect(async () => false)
    assert.equal(monitor.status().failed, 0)
    await tick()
    assert.equal(monitor.status().failed, 1)
    off()
    const disconnect = monitor.connect(speak)
    await tick()
    assert.equal(messages.length, 1)
    assert.match(messages[0], /已成交/)
    disconnect()
    reader.feeds.orders = [order(2)]
    await tick()
    await tick(now + 121000)
    monitor.connect(speak)
    await flush()
    assert.equal(messages.length, 1)
    assert.equal(monitor.status().expired, 1)
})

test('paper callbacks redact amounts and the misleading legacy label cannot double-announce', async () => {
    const { monitor, messages, speak } = device()
    monitor.connect(speak)
    assert.equal(monitor.legacy('实盘量化建仓买入样本，三百股，价十')?.queued, false)
    assert.equal(monitor.legacy('多空辩论止盈卖出样本，三百股，赚一百元')?.queued, true)
    assert.equal(monitor.legacy('普通机器人消息'), undefined)
    await flush()
    assert.equal(monitor.legacy('多空辩论止盈卖出样本，三百股，赚一百元')?.queued, false)
    assert.deepEqual(messages, ['模拟盘，多空辩论卖出成交。'])
})

test('Shanghai windows are once daily across restarts, with no catch-up after expiry', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'quant-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    let clock = time('08:54')
    const reader = new FakeReader()
    const path = join(dir, 'state.json')
    const messages: string[] = []
    const run = async (hm: string) => {
        clock = time(hm)
        reader.feeds.pocket = pocket(clock)
        reader.feeds.pocket.state.ts = hm
        reader.feeds.system = { status: 'ok', timestamp: clock }
        const mon = new QuantMonitor(reader, path, () => clock)
        mon.connect(async msg => { messages.push(msg); return true })
        await mon.tick()
        await flush()
    }
    for (const hm of ['08:54', '08:55', '09:04', '15:14', '15:16', '15:20', '16:00']) await run(hm)
    assert.equal(messages.length, 2)
    assert.match(messages[0], /盘前晨报/)
    assert.match(messages[1], /收盘复盘/)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.doesNotMatch(readFileSync(path, 'utf8'), /样本|123456|3500元/)
    assert.equal(marketClock(time('08:55'), '2026-12-14').active, false)
    assert.equal(marketClock(Date.parse('2026-12-13T08:55:00+08:00')).active, false)
    const { tick, monitor, speak, messages: late } = device()
    monitor.connect(speak)
    await tick(time('09:11'))
    assert.equal(late.length, 0)
})

test('circuit timeout permits a retry but does not prove recovery, no recovery for undelivered alerts', async () => {
    const { monitor, reader, tick, speak, messages } = device()
    const source = { open: true, openUntil: now + 60000, failCount: 6 }
    reader.feeds.system!.externalSources = { eastMoney: source }
    await tick()
    await tick()
    assert.equal(monitor.status().pending, 1)
    source.open = false
    await tick(now + 61000)
    assert.match(monitor.status().issues.join(), /资金流/)
    source.failCount = 0
    source.openUntil = 0
    await tick(now + 70000)
    await tick(now + 85000)
    monitor.connect(speak)
    await flush()
    assert.deepEqual(messages, [])
    assert.equal(monitor.status().pending, 0)
})

test('polling is serialized and old creation times do not hide a live status transition', async () => {
    const { monitor, reader, tick, speak, messages } = device()
    const old = { ...order(1), created_at: '2026-12-11 09:00:00' }
    reader.feeds.orders = [old]
    let reads = 0
    reader.read = async () => { reads++; await flush(); return reader.feeds }
    monitor.connect(speak)
    await Promise.all([tick(), tick()])
    assert.equal(reads, 1)
    old.status = 'partial'
    await tick(now + 15000)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /部分成交/)
})

test('blocked signal associated with a rejected order produces only the order status', async () => {
    const { monitor, reader, tick, speak, messages } = device()
    monitor.connect(speak)
    await tick()
    reader.feeds.orders = [order(3, 'rejected')]
    reader.feeds.signals = [{ ...signal(1), order_id: 3 }]
    await tick()
    assert.equal(messages.length, 1)
    assert.match(messages[0], /拒绝/)
})
