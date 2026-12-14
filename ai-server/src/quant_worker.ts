import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { Insights } from './quant_insights.js'

// Only the portfolio service samples the ledger and broker. The voice bridge
// consumes its atomic, private summary, preserving the original sample time.
const source=join(homedir(),'.openclaw/workspace/stock-portfolio-app/server/monitor/private/insights.json')

export function parseInsights(raw: string): Insights {
    const s=JSON.parse(raw) as Insights
    const finite=(n:unknown)=>Number.isFinite(n)
    const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
    const stat=(x:Insights['stats'][number])=>[1,3,5].includes(x.h)&&count(x.n)&&(!x.n||finite(x.avg))
    const cohort=(r:Insights['paper'])=>typeof r?.ready==='boolean'&&typeof r.warning==='boolean'&&
        [r.recent,r.baseline].every(w=>count(w?.n)&&(!r.ready||finite(w.excess5)))
    if(s?.schema!==1 || !count(s.checked) || typeof s.available!=='boolean' ||
        ![s.issues,s.matched,s.pairs,s.liveOnly,s.paperOnly,s.excludedOverlap].every(count) ||
        (s.pairs && !finite(s.avgBp)) || typeof s.fingerprint!=='string' ||
        !Array.isArray(s.types) || !s.types.every(t=>typeof t==='string') ||
        ![s.paper,s.released,s.intercepted].every(cohort) ||
        !Array.isArray(s.byType) || !s.byType.every(r=>cohort(r)&&typeof r.label==='string') ||
        !Array.isArray(s.stats) || s.stats.length!==3 || !s.stats.every(stat) ||
        !Array.isArray(s.reasons) || !s.reasons.every(r=>typeof r.reason==='string'&&stat(r.stats))) {
        throw new Error('Invalid portfolio summary')
    }
    return s
}

async function run(){
    process.on('disconnect',()=>process.exit(0))
    let previous=0, failed=false
    while(process.connected){
        try{
            const s=parseInsights(await readFile(source,'utf8'))
            if(s.checked>previous && s.checked<=Date.now()+60000){
                process.send?.(s)
                previous=s.checked
            }
            failed=false
        } catch {
            if(!failed) console.warn('[quant] Portfolio summary unavailable')
            failed=true
        }
        await pause(2000)
    }
}
if(require.main===module && process.send) void run()
