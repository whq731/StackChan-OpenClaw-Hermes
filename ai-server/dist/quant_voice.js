"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.orderStatus = orderStatus;
exports.healthText = healthText;
exports.report = report;
exports.answerPocket = answerPocket;
exports.quantAnswer = quantAnswer;
const quant_data_js_1 = require("./quant_data.js");
const missing = '这项数据暂时不可用，请稍后再问。';
const pct = (x) => (x < 0 ? '负' : '') + '百分之' + Math.abs(x);
const money = (x) => (x < 0 ? '负' : '') + Math.abs(x) + '元';
const name = (x) => typeof x === 'string' && /^[\p{Script=Han}a-zA-Z0-9*·.-]{1,12}$/u.test(x) ? x : '该标的';
const timestamp = (p) => '看板' + p.state.ts.replace(':', '点') + '分，';
const statuses = {
    pending_confirm: '待人工确认', confirmed: '已确认', pending: '待处理', sent: '已发送',
    submitted: '已提交', filled: '已成交', partial: '部分成交', rejected: '已拒绝',
    cancelled: '已撤销', canceled: '已撤销', expired: '已过期', error: '处理异常',
};
function orderStatus(o) {
    const status = Object.hasOwn(statuses, o.status) ? statuses[o.status] : '状态待核对';
    const simulated = /模拟成交|模拟撮合/.test(o.message ?? '') || o.execution_mode === 'paper';
    // The ledger also contains simulated orders. A missing mode proves nothing about the account.
    return (simulated ? '模拟委托' : '量化委托') + status;
}
function healthText(feeds, now) {
    const issues = (0, quant_data_js_1.problems)(feeds, now);
    return issues.length ? '量化数据需检查，' + issues.join('、') + '。' : '量化看板、委托和信号数据源正常。';
}
function riskText(p) {
    const r = (0, quant_data_js_1.risk)(p);
    const a = p.state.rk.a;
    const ratio = a?.e === 0 && p.health.slow.risk_a === '' && (0, quant_data_js_1.numeric)(a.p) ? 'A股仓位' + pct(a.p) : 'A股仓位暂不可用';
    return ratio + (r ? '，港股通风险提示' + r.warnings + '条，展示的红色标记' + r.red + '项。' : '，港股风险暂无数据。');
}
function report(kind, feeds, now) {
    const { pocket: p } = feeds;
    const beforeClose = new Date(now + 8 * 3600_000).getUTCHours() < 15 || (p && p.state.ts < '15:00');
    const title = kind === 'morning' ? '盘前晨报。' :
        beforeClose ? '当前快照尚未覆盖收盘，先报最新概况。' : 'A股收盘复盘。';
    const health = healthText(feeds, now);
    if (!p || !(0, quant_data_js_1.fresh)(p))
        return title + health;
    const { rt, st } = p.state;
    const lines = [title, timestamp(p), health, riskText(p)];
    if (kind === 'morning') {
        if ((0, quant_data_js_1.numeric)(feeds.pending))
            lines.push('当前有' + feeds.pending + '笔委托待确认。');
    }
    else {
        if ((0, quant_data_js_1.available)(p, 'qmt', now) && (0, quant_data_js_1.numeric)(rt.dp))
            lines.push('实盘持仓当日' + (rt.dp > 0 ? '盈利' : rt.dp < 0 ? '亏损' : '持平') + '。');
        if ((0, quant_data_js_1.available)(p, 'orders', now) && (0, quant_data_js_1.numeric)(rt.td))
            lines.push('今日看板委托' + rt.td + '笔。');
        if ((0, quant_data_js_1.available)(p, 'signals', now) && (0, quant_data_js_1.numeric)(rt.blk))
            lines.push('信号拦截' + rt.blk + '条。');
        if ((0, quant_data_js_1.available)(p, 'paper', now) && (0, quant_data_js_1.numeric)(st.td))
            lines.push('模拟成交' + st.td + '笔。');
    }
    return lines.join('');
}
function blockedReason(row) {
    const rules = [
        [/门槛|小额买单/, '委托金额未达门槛'], [/无持仓|可卖不足/, '没有足够的可卖持仓'],
        [/综合分|评分/, '评分未达阈值'], [/候选池/, '未进入候选池'], [/弱信号|weak/i, '信号强度不足'],
        [/无有效价格/, '缺少有效价格'], [/持仓数已达上限/, '持仓数量达到上限'],
        [/禁用|未启用/, '对应策略或买点未启用'], [/现金不足|资金不足/, '可用资金不足'],
    ];
    const reason = rules.find(([re]) => re.test(row.detail))?.[1] ?? '具体原因请查看原始信号流水';
    return name(row.name || row.symbol) + '的信号被拦截，' + reason + '。';
}
function explain(rows, q, lastIds) {
    const id = q.match(/(?:委托|订单)(?:号)?(\d+)/)?.[1];
    const blocked = rows.filter(row => row.decision === 'blocked');
    const named = blocked.filter(row => (row.name?.length >= 2 && q.includes(row.name)) || (row.symbol && q.includes(row.symbol)));
    const selected = id ? blocked.filter(row => row.order_id === Number(id)) :
        named.length ? named : lastIds ? blocked.filter(row => lastIds.includes(row.id)) :
            /最近|最新|上一条/.test(q) ? blocked.sort((a, b) => b.id - a.id).slice(0, 1) : blocked;
    if (!selected.length)
        return '近期流水里没有匹配到这条拦截记录。';
    if (selected.length > 1 || (!id && !named.length && lastIds && lastIds.length > 1))
        return '有多条拦截记录，请说标的名称，或问最新一条拦截原因。';
    return blockedReason(selected[0]);
}
function number(x) {
    return x ? Number(x) || '零一二三四五六七八九'.indexOf(x.replace('两', '二')) : 0;
}
function groupText(p, paper, group) {
    const rows = paper ? p.watch?.st : p.watch?.rt;
    if (!Array.isArray(rows))
        return missing;
    if (group < 1 || group > 4)
        return '请选择第一到第四组。';
    const items = rows.slice((group - 1) * 3, group * 3).map(row => {
        if (!Array.isArray(row) || ![0, 1].includes(row[7]))
            return '记录不完整';
        const [, stock, tag, , entry, last, , blocked] = row;
        const change = (0, quant_data_js_1.numeric)(entry) && (0, quant_data_js_1.numeric)(last) && entry > 0 && last > 0 ?
            '以来' + pct(Math.round((last / entry - 1) * 10000) / 100) : '，缺少报价';
        return name(stock) + '，' + name(tag) + change + (blocked ? '，已拦截' : '');
    });
    return (paper ? '模拟' : '实盘') + '买入信号跟踪第' + group + '组，' + (items.join('。') || '快照未列出记录') + '。';
}
function answerPocket(p, q, page, now) {
    if (!(0, quant_data_js_1.fresh)(p))
        return '看板快照过期或时间无效，暂不读数。';
    const { st, rt, rv } = p.state;
    const ready = (src) => (0, quant_data_js_1.available)(p, src, now);
    const paper = [2, 4, 6, 9].includes(page) || /模拟|纸上/.test(q);
    const book = paper ? st : rt;
    const prefix = timestamp(p);
    const mode = paper ? '模拟盘' : '实盘';
    if (paper && /港股|仓位|风险|风控/.test(q))
        return '模拟看板没有这一项，请查询模拟持仓或策略复盘。';
    if (page === 8 || /风险|风控|仓位/.test(q) && !/港股/.test(q))
        return prefix + riskText(p);
    if (page === 9 || /策略复盘|模拟.*复盘|胜率|回撤/.test(q)) {
        if (/实盘/.test(q))
            return '策略复盘仅提供模拟盘数据。';
        if (rv.e !== 0 || p.health.slow.review !== '' || ![rv.d, rv.n, rv.w, rv.dd].every(quant_data_js_1.numeric))
            return missing;
        return prefix + '模拟策略近' + rv.d + '天交易' + rv.n + '笔，胜率' + pct(rv.w) + '，最大回撤' + pct(rv.dd / 100) + '。';
    }
    if ([6, 7].includes(page) || /信号/.test(q)) {
        if (!ready(paper ? 'paper' : 'signals'))
            return missing;
        if (!paper && /拦截|拦了/.test(q))
            return (0, quant_data_js_1.numeric)(rt.blk) ? prefix + '今日看板拦截' + rt.blk + '条信号。' : missing;
        const group = number(q.match(/([\d一二三四五六七八九两]+)组/)?.[1] ?? '1');
        return prefix + groupText(p, paper, group);
    }
    if (page === 4 || paper && /成交|交易记录/.test(q)) {
        if (!ready('paper') || !Array.isArray(st.tr))
            return missing;
        return prefix + '模拟盘最近成交，' + (st.tr.slice(0, 3).map(x => x.d + (x.b ? '买入' : '卖出') + name(x.n)).join('，') || '快照未列出记录') + '。';
    }
    if (/港股/.test(q)) {
        const hk = rt.hk;
        if (!ready('spa') || !hk || ![hk.n, hk.r].every(quant_data_js_1.numeric))
            return missing;
        const stocks = /持仓/.test(q) && Array.isArray(hk.rows) ? hk.rows.slice(0, 3).map(x => name(x.n)).join('、') : '';
        return prefix + '港股通持有' + hk.n + '只，仓位' + pct(hk.r / 10) +
            (/市值/.test(q) && (0, quant_data_js_1.numeric)(hk.v) ? '，市值' + money(hk.v) : '') + (stocks ? '，包括' + stocks : '') + '。';
    }
    if (page === 1 || /总览|概览/.test(q)) {
        return prefix + (ready('qmt') && (0, quant_data_js_1.numeric)(rt.a) ? '实盘总资产' + money(rt.a) : '实盘暂不可用') +
            (ready('paper') && (0, quant_data_js_1.numeric)(st.a) ? '，模拟总资产' + money(st.a) : '，模拟盘暂不可用') + '。';
    }
    if (!ready(paper ? 'paper' : 'qmt'))
        return missing;
    if ([2, 3].includes(page) || /持仓/.test(q) && !/盈亏|浮盈|浮亏|收益/.test(q)) {
        if (!Array.isArray(book.p))
            return missing;
        const items = book.p.slice(0, 3).map(x => name(x.n) + ((0, quant_data_js_1.numeric)(x.g) ? pct(x.g / 100) : '暂无涨跌数据'));
        return prefix + mode + '持仓按成本计算，' + (items.join('，') || '快照未列出记录') + '。';
    }
    const say = (label, value) => (0, quant_data_js_1.numeric)(value) ? prefix + mode + label + money(value) + '。' : missing;
    if (/现金|可用/.test(q))
        return say('可用资金', book.c);
    if (/总资产|资产|余额/.test(q))
        return say('总资产', book.a);
    if (/持仓|浮盈|浮亏/.test(q) && !/今日|当日|今天/.test(q))
        return say('持仓盈亏', paper ? st.hp : rt.pl);
    if (paper && /今天|今日|当日/.test(q))
        return '模拟看板没有单日盈亏，可以查询累计收益。';
    if (!paper && /累计/.test(q))
        return '实盘看板只有持仓盈亏和当日持仓盈亏。';
    if (paper)
        return (0, quant_data_js_1.numeric)(st.pc) && (0, quant_data_js_1.numeric)(st.pl) ? prefix + '模拟累计盈亏' + money(st.pl) + '，收益率' + pct(st.pc / 100) + '。' : missing;
    if (!/盈亏|赚|亏|收益/.test(q) || /收益率/.test(q))
        return '请指定查询实盘当日盈亏、持仓，或模拟累计收益。';
    return say('当日持仓盈亏', rt.dp);
}
async function quantAnswer(text, reader, lastBlocked, now = Date.now()) {
    const q = text.toLowerCase().replace(/[\s，。？、,.?!！]/g, '');
    const page = number(q.match(/第?([一二三四五六七八九十两\d]+)页/)?.[1]);
    const why = /为什么|为啥|原因|怎么回事/.test(q);
    const followup = lastBlocked && /^(为什么|为啥|什么原因|怎么回事)$/.test(q);
    const topic = /被拦|拦截原因|盘后总结|量化|quantpocket|实盘|模拟盘|模拟.*(收益|盈亏|信号|复盘|持仓)|持仓|盈亏|总资产|港股通|待确认|委托|拦截.*信号|信号.*拦截|盘前晨报|收盘复盘|系统健康|今天.*(赚|亏).*(多少|钱)|风控提醒|风险提醒/;
    const command = /撤单|确认下单|确认交易|执行交易|全部清仓|确认.*(?:买入|卖出)|(?:买|卖).*([一二三四五六七八九十百千万两0-9]+股|一手)/;
    const imperative = /(?:帮我|给我|立刻|马上|直接|请|^)(买入|卖出|清仓|下单|确认订单|确认委托|加仓|减仓)|(?:量化|实盘|模拟盘).*(下单|清仓)/;
    if (command.test(q) || imperative.test(q)) {
        return '量化语音只提供查询和提醒，交易操作请在原系统处理。';
    }
    if (!followup && !topic.test(q) && !(page && /读|播|看板|口袋|第.*页.*组/.test(q)))
        return;
    if (page > 9 || page < 0)
        return '看板有九页，请说第一到第九页。';
    try {
        if (followup || why && /拦截|被拦/.test(q)) {
            return explain(await reader.ledger('signals'), q, /最近|最新/.test(q) ? undefined : lastBlocked);
        }
        if (/昨天|上周|本周|上个月|本月/.test(q))
            return '看板暂不支持按这个时间范围查询。';
        if (/健康|正常吗|在线吗|掉线|数据源/.test(q))
            return healthText(await reader.read(), now);
        if (/晨报|盘前|收盘复盘|盘后总结/.test(q))
            return report(/晨报|盘前/.test(q) ? 'morning' : 'close', await reader.read(), now);
        if (page === 5 || /待确认|订单|委托|实盘.*成交/.test(q)) {
            if (/模拟/.test(q))
                return '模拟盘可以查询最近成交，请说读第四页。';
            if (/待确认/.test(q))
                return '当前有' + await reader.pending() + '笔委托待人工确认。';
            const rows = await reader.ledger('orders');
            const id = q.match(/(?:委托|订单)(?:号)?(\d+)/)?.[1];
            const matches = /成交/.test(q) ? rows.filter(x => x.status === 'filled' || x.status === 'partial') : rows;
            const row = id ? rows.find(x => x.id === Number(id)) : matches.slice().sort((a, b) => b.id - a.id)[0];
            return row ? (id ? '指定' : '最近一笔') + orderStatus(row) + '，' + name(row.name) + '。' : '近期流水没有匹配的委托。';
        }
        if (/当前页|这一页|这页|这一行/.test(q))
            return '我看不到设备当前页，请说页码和组号。';
        if (!page && !/盈亏|仓位|持仓|风险|风控|收益|资产|现金|余额|可用|复盘|胜率|回撤|信号|概览|总览|港股|赚|亏|浮盈|成交/.test(q)) {
            return '可以问实盘盈亏、模拟收益、量化风险，或指定看板页码。';
        }
        const watch = [6, 7].includes(page) || /信号/.test(q) && !/拦截/.test(q);
        return answerPocket(await reader.pocket(watch), q, page, now);
    }
    catch {
        return '量化数据暂不可用或快照未对齐，请稍后再问。';
    }
}
