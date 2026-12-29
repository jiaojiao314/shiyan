import fs from 'node:fs'
import {day,hash,root} from './db.mjs'
import {safe} from './build.mjs'
import {eventsIn,intact,plan,start} from './wecom.mjs'
import {matchesWork} from './douyin.mjs'

const groupLabels={confirmed:'当日新增',boundary_estimates:'零点估计',cross_day_unassigned:'收藏日期待定'}
const gaps={locked:'锁屏',offline:'未登录或离线',verification:'需要验证',incomplete:'列表不全',uncertain:'日期或来源待核',partial:'图文或解读待补'}
const valid=d=>/^\d{4}-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&day(d)===d
const move=(d,n)=>day(new Date(Date.parse(d)+n*86400000))
export function shareTime(s){
 return s.length===10?s+' · 时分未显示':s.split('+')[0].replace('T',' ')
}
function douyinDay(db,date){
 const works=new Map()
 const pinned=db.prepare("SELECT json_extract(r.data,'$.context.work_revisions') ids FROM visible v JOIN revision r ON r.id=v.current WHERE v.slug=? AND json_extract(r.data,'$.complete')=1").get(hash('douyin-digest:'+date))
 const byId=db.prepare('SELECT r.id,r.data FROM revision r JOIN visible USING(slug) WHERE r.id=?')
 const byWork=db.prepare('SELECT r.id,r.data FROM revision r JOIN visible USING(slug) WHERE r.slug=? ORDER BY r.rowid DESC')
 function add(r,item,label){
  if(!r)return false
  const a=JSON.parse(r.data),id=String(a.context.source_key).match(/^douyincollection:(\d+)$/)?.[1]
  if(!id||!a.complete||a.grade==='partial'||works.has(id))return false
  if(item&&(id!==item.id||!matchesWork(a,item,date,label)))return false
  works.set(id,{id:r.id,title:a.title,label:label||a.douyin?.label||'收藏日期待定',
   partial:a.douyin?.status==='partial'||a.douyin?.status==='failed'})
  return true
 }
 let status='全天覆盖待核对',missing=false
 const file=root+'/douyin/briefs/'+date+'.json'
 if(pinned?.ids){
  for(const id of JSON.parse(pinned.ids))if(!add(byId.get(id)))missing=true
 }else if(!fs.existsSync(file)){
  // A standalone, dated reading is useful without a finished daily brief.
  const select=db.prepare("SELECT r.id,r.data FROM revision r JOIN visible USING(slug) WHERE json_extract(r.data,'$.context.brief_date')=? ORDER BY r.rowid DESC")
  for(const r of select.iterate(date))add(r)
 }
 if(fs.existsSync(file))try{
  const b=JSON.parse(fs.readFileSync(safe(file),'utf8'))
  if(b.date!==date||b.needs_recovery||b.status&&!['prepared','recovered'].includes(b.status)||
   !Object.keys(groupLabels).every(k=>Array.isArray(b[k])))throw Error()
  status=b.coverage==='midnight_snapshots'?'日报有日界快照':'日报仅覆盖部分时段'
  for(const [k,label] of Object.entries(groupLabels)){
   for(const item of b[k]){
    if(!/^\d+$/.test(item.id)){missing=true;continue}
    if(pinned?.ids){
     if(works.has(item.id))works.get(item.id).label=label
     else missing=true
     continue
    }
    for(const r of byWork.iterate(hash('douyincollection:'+item.id)))if(add(r,item,label))break
    if(!works.has(item.id))missing=true
   }
  }
  if(b.missing_items?.length)missing=true
 }catch{missing=true}
 const list=[...works.values()]
 if(missing||list.some(a=>a.partial))status+=' · 有作品待补'
 return {status,list,confirmed:list.filter(a=>a.label==='当日新增').length}
}
export function dailySources(db,requested,today){
 const {through,gaps:open}=plan(db)
 const date=valid(requested)&&requested<=today?requested:today
 const times=eventsIn(db,date+'T00:00:00+08:00',date+'T23:59:59+08:00').sort((a,b)=>a.shared.localeCompare(b.shared))
 const wc=new Map(),pending=new Set()
 const title=db.prepare("SELECT json_extract(data,'$.title') title FROM revision WHERE id=?")
 let shares=0
 for(const row of times){
  if(!intact(db,row)){pending.add(row.event);continue}
  shares++
  if(!row.noted)pending.add(row.event)
  const id=row.revision
  if(!wc.has(id))wc.set(id,{id,title:title.get(id).title,revision:row.noted?id:null,updated:id!==row.current,
   time:row.shared.slice(11).split('+')[0]||'时分未显示'})
 }
 const cut=through.slice(0,10)
 const windows=open.filter(g=>g.from.slice(0,10)<=date&&date<=g.until.slice(0,10))
 for(const g of windows)for(const p of g.pending)if(p.day===date)pending.add(p.event)
 let status=date<start.slice(0,10)?'未纳入核对范围':date<cut?windows.length||pending.size?'当日仍需复核':'已核至当日结束':
  date===cut&&through!==start?'已核至 '+through.slice(11,19)+' · 余下时段待查':'当天尚未核完'
 const reasons=windows.map(g=>g.status==='partial'&&!g.unbound&&g.pending.length&&
  !g.pending.some(p=>p.day===date)?'跨日窗口尚未核完':gaps[g.status])
 for(const reason of new Set(reasons))status+=' · '+reason
 if(pending.size)status+=' · 当日待补 '+pending.size+' 条'
 const unbound=Math.max(0,...windows.map(g=>g.unbound))
 if(unbound)status+=' · 所涉窗口单轮最多 '+unbound+' 条未核销'
 // Failed scans can overlap. Never sum their observations as distinct shares.
 const undated=Math.max(0,...windows.map(g=>g.undated))
 return {date,today,previous:move(date,-1),next:date<today?move(date,1):null,
  wecom:{status,list:[...wc.values()],shares,undated},dy:douyinDay(db,date)}
}
