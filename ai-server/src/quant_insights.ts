interface WindowSummary { n: number; excess5: number | null }
interface Cohort { ready: boolean; warning: boolean; recent: WindowSummary; baseline: WindowSummary }
interface Stat { h: number; n: number; avg: number | null }
export interface Insights {
    schema: 1; checked: number; asOf?: string; available: boolean; issues: number
    types: string[]; fingerprint: string; matched: number
    pairs: number; liveOnly: number; paperOnly: number; excludedOverlap: number; avgBp: number | null
    stats: Stat[]; reasons: { reason: string; stats: Stat }[]
    byType: (Cohort & { label: string })[]; released: Cohort; paper: Cohort; intercepted: Cohort
}
const shanghai = (ms: number) => new Date(ms+28800000).toISOString()
const signalsNames: Record<string,string> = {
    composite:'综合评分', ma_golden_cross:'均线金叉', macd_golden_cross:'MACD金叉',
    kdj_oversold:'KDJ超卖', kdj_golden:'KDJ金叉', td_low_9:'九转低位',
    capital_accelerate:'资金加速', capital_inflow:'资金流入', breakout_volume:'放量突破',
}

const number = (n: number) => String(Number(n.toFixed(2))).replace('-', '负')
const pct = (n: number | null) => n === null ? '暂无样本' : (n < 0 ? '负百分之' : '百分之') + number(Math.abs(n))
const date = (d: string) => d.slice(5).replace('-', '月') + '日'

export function analysisStatus(data: Insights | undefined, now: number) {
    if (!data || now - data.checked > 150_000 || data.checked > now + 60_000 ||
        shanghai(data.checked).slice(0,10) !== shanghai(now).slice(0,10)) return
    return data
}

export function actionAlerts(data: Insights | undefined, now: number) {
    const s = analysisStatus(data, now)
    const alerts: { category: string; version: string; text: string }[] = []
    if (!s || !s.available) {
        alerts.push({ category: 'connection', version: 'offline', text: '逐笔成交核对数据暂不可用，委托状态仍需核实。' })
    }
    if (!s) return alerts
    if (s.issues) {
        const type = s.types.slice(0,2).join('、')
        alerts.push({ category: 'execution', version: s.fingerprint,
            text: '委托核对发现' + s.issues + '项待查，' + type + '。请核对券商原始记录。' })
    }
    const weak = s.byType.filter(r => r.warning)
    if (s.asOf && now - Date.parse(s.asOf + 'T15:00:00+08:00') < 5 * 86400_000 &&
        (s.released.warning || s.paper.warning || weak.length)) {
        const names = [s.released.warning ? '放行信号' : '', s.paper.warning ? '模拟信号' : '',
            weak.length ? weak.length + '类分组信号' : ''].filter(Boolean).join('和')
        alerts.push({ category: 'decay', version: s.asOf + names,
            text: names + '近期五日超额表现走弱，请查看衰减报告。' })
    }
    return alerts
}

export function answerInsights(text: string, data: Insights | undefined, now: number): string | undefined {
    // Only interpret observed ASR homophones immediately before a signal reference.
    // Leave general conversation and the global STT model untouched.
    const q = text.replace(/[\s，。？、,.?!！]/g,'').toLowerCase()
        .replace(/(?:[被贝]?[蓝兰拦][截节杰])(?=的?(?:买入|卖出)?信号)/g,'拦截')
    if (/下单|确认交易|帮我买|帮我卖|撤单|清仓|加仓|减仓/.test(q)) return
    const compare = /(?=.*实盘)(?=.*模拟)(?=.*(?:执行|差异|价差|偏差|对比|差别|比较|成交差))|执行差异|成交价差|执行偏差|成交偏差/.test(q)
    const decay = /策略.*(失效|退化|衰减|走弱|有效性)|信号.*(衰减|失效|走弱|有效性)|因子.*(失效|衰减|退化)/.test(q)
    const blocked = /拦截|被拦/.test(q) && /收益|后续|后来|表现|涨跌|追踪|跟踪|涨了|复盘|回撤|几天|天后|日后|t\+?\d/.test(q)
    const execution = /(?:成交|委托|实盘|订单|交易).*(异常|对账|核对|未成|超时|冲突|差错|不一致)|异常.*(?:成交|委托|订单)|逐笔成交|执行监控/.test(q)
    if (!compare && !decay && !blocked && !execution) return
    const s = analysisStatus(data, now)
    if (!s) return '量化分析尚未更新，暂不读数。'
    if (compare) {
        const basis = '近两百个自然日，同日同股同方向，'
        const summary = s.pairs ? '已核实' + s.pairs + '组，实盘相对模拟的平均成本差' +
            number(s.avgBp!) + '个基点，正值代表实盘成本更高。' : '暂无能核实的配对，不能估算价差。'
        return basis + summary + '仅实盘' + s.liveOnly + '组，仅模拟' + s.paperOnly +
            '组。另有' + s.excludedOverlap + '组重合记录因成交证据不足或冲突被排除。'
    }
    if (execution) {
        const status = s.available ? '今日匹配到' + s.matched + '笔逐笔成交。' : '当日逐笔成交数据不可用。'
        return status + (s.issues ? '发现' + s.issues + '项待核，' + s.types.slice(0,3).join('、') + '，请查看券商原始记录。' :
            s.available ? '已核对范围内暂未发现异常。' : '无法判断是否有成交差异。')
    }
    if (!s.asOf) return '历史行情还没有就绪。'
    const prefix = '行情截至' + date(s.asOf) + '。'
    if (decay) {
        const type = Object.entries(signalsNames).find(([,name])=>q.includes(name.toLowerCase()))
        const candidates = type && s.byType.filter(r=>r.label.endsWith('/'+type[0]) &&
            r.label.startsWith('paper/') === /模拟/.test(q))
        if (type && candidates?.length !== 1) return prefix + '该来源的信号缺少唯一可核对的样本组。'
        const [cohort, row] = type && candidates
            ? [(/模拟/.test(q) ? '模拟' : '实盘通道') + type[1],candidates[0]] as const
            : /模拟/.test(q) ? ['模拟买入信号',s.paper] as const :
            /拦截/.test(q) ? ['拦截买入信号',s.intercepted] as const : ['实盘通道放行买入信号',s.released] as const
        const span = '近二十和此前四十个已到期交易日'
        if (!row.ready) return prefix + cohort + span + '分别有' + row.recent.n + '和' + row.baseline.n + '个有效样本，覆盖不足，暂不判断衰减。'
        return prefix + cohort + '相对沪深三百的五日平均超额收益，近二十个已到期交易日为' +
            pct(row.recent.excess5) + '，此前四十日为' + pct(row.baseline.excess5) + '。' +
            (row.warning ? '触发走弱观察，尚不能判定策略失效。' : '未达到走弱提醒条件。')
    }
    if (/卖出|卖单|回撤|具体|哪只|哪一只|\d{6}/.test(q)) return '逐条跟踪和回撤数据请查看本地拦截信号明细。'
    const period = q.match(/([一三五135])(?:个交易日|天|日)|t\+?([135])/)
    const h = period?.[1] ?? period?.[2]
    const values = h ? s.stats.filter(x => x.h === (Number(h) || '零一二三四五'.indexOf(h))) : s.stats
    const reason = s.reasons.find(x => q.includes(x.reason))
    if (reason && h && !['五','5'].includes(h)) return '按原因细分目前提供五日口径，请问五日表现。'
    const list = reason ? [reason.stats] : values
    return prefix + (reason?.reason ?? '') + '被拦截买入信号，从基准日收盘算，' +
        list.map(x => x.h + '日' + (x.n ? x.n + '个样本平均' + pct(x.avg) : '暂无到期有效样本')).join('，') +
        '。这是价格变化，不代表可实现收益。'
}
