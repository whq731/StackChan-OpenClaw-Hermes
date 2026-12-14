import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerInsights, type Insights } from '../src/quant_insights.ts'
import { parseInsights } from '../src/quant_worker.ts'
import { QuantReader } from '../src/quant_data.ts'
import { QuantMonitor } from '../src/quant_monitor.ts'

const now = Date.parse('2026-12-14T10:10:00+08:00')
function sample(): Insights {
    const stats=[1,3,5].map(h=>({h,n:1,avg:1}))
    const window={n:1,excess5:1}
    const cohort={ready:false,warning:false,recent:window,baseline:window}
    return { schema:1,checked:now,asOf:'2026-12-11',available:true,issues:0,types:[],fingerprint:'',matched:1,
        pairs:0,liveOnly:0,paperOnly:1,excludedOverlap:0,avgBp:null,stats,reasons:[],
        byType:[{label:'paper/kdj_oversold',...cohort}],released:cohort,paper:cohort,intercepted:cohort }
}

test('portfolio summary rejects invalid schema and incomplete data rather than speaking defaults', () => {
    const a=sample()
    assert.deepEqual(parseInsights(JSON.stringify(a)),a)
    for(const invalid of [{}, {...a,schema:2}, {...a,paper:{}}, {...a,stats:[]}, {...a,pairs:1}]){
        assert.throws(()=>parseInsights(JSON.stringify(invalid)))
    }
})

test('insight voice routes stay local and stale/unavailable evidence is explicit', () => {
    const a=sample()
    const ask=(q:string)=>answerInsights(q,a,now)!
    assert.match(ask('今天实盘委托有没有异常'),/逐笔/)
    assert.match(ask('实盘与模拟盘执行差异'),/暂无/)
    assert.match(ask('策略失效了吗'),/覆盖不足/)
    assert.match(ask('模拟盘信号衰减'),/模拟买入/)
    assert.match(ask('被拦截的信号三天后表现如何'),/3日/)
    assert.equal(ask('实盘盈亏'),undefined)
    assert.equal(ask('实盘和模拟盘的持仓'),undefined)
    assert.match(ask('模拟盘KDJ超卖信号衰减'),/模拟KDJ超卖/)
    assert.equal(ask('确认交易'),undefined)
    assert.match(answerInsights('策略衰减',a,now+200000)!,/尚未更新/)
})

test('ASR homophones are scoped to signal questions and respect the requested horizon', () => {
    const ask=(q:string)=>answerInsights(q,sample(),now)
    assert.equal(ask('贝兰杰的信号三天后表现如何。'),ask('被拦截的信号三天后表现如何'))
    assert.match(ask('蓝节信号5日收益')!,/5日/)
    assert.match(ask('被蓝节信号的后续收益。')!,/1日.*3日.*5日/)
    assert.equal(ask('贝兰杰的作品后来表现如何'),undefined)
    assert.equal(ask('蓝节信号是什么'),undefined)
})

test('analysis alerts require two distinct reads and deduplicate across restarts', async t => {
    const dir=mkdtempSync(join(tmpdir(),'stackchan-alert-'))
    t.after(()=>rmSync(dir,{force:true,recursive:true}))
    const path=join(dir,'state.json')
    const fake=new QuantReader()
    fake.read=async()=>({})
    const create=()=>new QuantMonitor(fake,path,()=>now,true)
    const messages:string[]=[]
    const speak=async (s:string)=>{if(s.includes('委托核对'))messages.push(s);return true}
    const m=create()
    m.connect(speak)
    const a=sample()
    Object.assign(a,{issues:1,types:['成交方向与委托方向冲突'],fingerprint:'dispute'})
    m.updateAnalysis({...a,checked:now-30000})
    await m.tick()
    await m.tick()
    await flush()
    assert.equal(messages.length,0)
    m.updateAnalysis(a)
    await m.tick()
    await flush()
    assert.equal(messages.length,1)
    const restart=create()
    restart.connect(speak)
    for(const checked of [now-30000,now]){
        restart.updateAnalysis({...a,checked})
        await restart.tick()
        await flush()
    }
    assert.equal(messages.length,1)
    assert.doesNotMatch(readFileSync(path,'utf8'),/600001|signal-a|deal-a/)
})

test('recheck unspoken anomalies after restart before emitting any stale alert', async t => {
    const dir=mkdtempSync(join(tmpdir(),'stackchan-recheck-'))
    t.after(()=>rmSync(dir,{force:true,recursive:true}))
    const path=join(dir,'state.json')
    const fake=new QuantReader()
    fake.read=async()=>({})
    const before=new QuantMonitor(fake,path,()=>now,true)
    const a=sample()
    Object.assign(a,{issues:1,types:['成交方向与委托方向冲突'],fingerprint:'dispute'})
    for(const checked of [now-30000,now]){
        before.updateAnalysis({...a,checked})
        await before.tick()
    }
    assert.match(readFileSync(path,'utf8'),/analysis:execution/)
    const after=new QuantMonitor(fake,path,()=>now,true)
    const messages:string[]=[]
    after.connect(async s=>{messages.push(s); return true})
    await after.tick()
    after.updateAnalysis(sample())
    await after.tick()
    await flush()
    assert.doesNotMatch(messages.join(),/委托核对/)
})
