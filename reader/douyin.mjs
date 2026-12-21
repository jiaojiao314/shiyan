// One finished Douyin reading note per work, using the normal receive pipeline.
import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {root,home,dbOpen,check,hash} from './db.mjs'
import {safe,folder} from './build.mjs'
import {guard,ingest,lookup} from './ingest.mjs'

const base=path.join(root,'douyin')
const config=path.join(root,'douyin.local.json')
const native=path.join(base,'briefs')
const groups={confirmed:'当日新增',boundary_estimates:'零点估计',cross_day_unassigned:'收藏日期待定'}
const daily=/^\d{4}-\d\d-\d\d\.json$/
function owned(file){
 const stat=fs.lstatSync(file)
 check(stat.uid===process.getuid()&&!(stat.mode&0o022))
 return stat
}
function read(file){
 owned(safe(file))
 return JSON.parse(fs.readFileSync(file,'utf8'))
}
function source(){
 const briefs=fs.existsSync(native)?native:read(config).briefs
 check(typeof briefs==='string'&&path.isAbsolute(briefs)&&fs.realpathSync(briefs)===briefs&&owned(briefs).isDirectory())
 return briefs
}
function text(value){
 check(typeof value==='string'&&value.trim()&&!value.includes('\0'))
 return value.trim()
}
function note(item,date,label){
 const title=text(item.display_title)
 const url='https://www.douyin.com/video/'+item.id
 check(!item.url||item.url===url)
 const parts=['抖音收藏精读 · '+date+' · '+label,
  '作者：'+text(item.author)+(item.content_format?' · '+text(item.content_format):''),
  text(item.summary),'阅读依据：'+text(item.basis)]
 check(Array.isArray(item.sections)&&item.sections.length)
 for(const s of item.sections){
  const heading=text(s.heading)
  const time=text(s.time)
  parts.push('## '+(item.evidence?.coverage?'':time+'　')+heading,text(s.body))
  if(s.source){
   const link=new URL(text(s.source.url))
   check(link.protocol==='https:'&&!link.username&&!link.password)
   parts.push('参考：'+text(s.source.title)+'　'+link.href)
  }
 }
 if(item.limits)parts.push('## 阅读限制',text(item.limits))
 if(item.application)parts.push('## 放到你的项目里',text(item.application))
 parts.push('抖音原作：'+url)
 return {title,url,body:parts.join('\n\n')+'\n'}
}
const ready=r=>r.status==='complete'&&r.state==='ready'&&r.grade==='full'
async function collect(db,item,date,label,prepared){
 check(typeof item.id==='string'&&/^[0-9]{1,22}$/.test(item.id))
 const key='douyincollection:'+item.id
 const id=hash(key)
 const prev=lookup(db,id)
 if(ready(prev))return 'skipped'
 const {title,url,body}=note(item,date,label)
 return storeNote(db,{event_id:id,source_key:key,source_label:'抖音收藏',source_url:url,
  forwarded_at:prepared??null,title},body)
}
async function storeNote(db,fields,body){
 const dir=fs.mkdtempSync(path.join(home,'douyin-'))
 try{
  // Preserve literal Markdown image references and code fences in quoted text.
  const attachment=fields.event_id+(/!\[|<img\b|^ {0,3}(?:```|~~~)/im.test(body)?'.txt':'.md')
  fs.writeFileSync(path.join(dir,attachment),body,{mode:0o600,flag:'wx'})
  const id=fields.event_id
  const prev=lookup(db,id)
  let operation={...fields,kind:'text',status:'complete',attachment,message:null,reason:null}
  if(prev.status==='pending'){
   const old=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(prev.revision).data)
   check(old.sha===hash(body)&&old.context.source_key===fields.source_key&&old.context.digest===fields.digest)
   operation={op:'supplement',target:id,previous:prev.revision,attachment,
    event_id:hash('repair:'+prev.revision+old.sha)}
  }else check(prev.status==='unknown')
  const result=await ingest(db,operation,dir)
  check(ready(lookup(db,fields.event_id)))
  return result.status==='accepted'?'added':'skipped'
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
export async function syncDouyin(db){
 check(guard(db))
 const dir=source()
 const stats={added:0,skipped:0,deferred:0,failed:0}
 for(const file of fs.readdirSync(dir).filter(f=>daily.test(f)).sort()){
  try{
   const b=read(path.join(dir,file))
   check(b.date===file.slice(0,10)&&new Date(b.date).toISOString().slice(0,10)===b.date)
   if(b.needs_recovery || (b.status!=null&&!['prepared','recovered'].includes(b.status))){
    stats.deferred++
    continue
   }
   check(Object.keys(groups).every(group=>Array.isArray(b[group])))
   for(const [group,label] of Object.entries(groups)){
    for(const [i,item] of b[group].entries()){
     try{
      const result=await collect(db,item,b.date,label,b.prepared_at)
      stats[result]++
     }catch{
      stats.failed++
      console.error('抖音精读未收齐',file,group,i+1)
     }
    }
   }
  }catch{
   stats.failed++
   console.error('抖音日报读取失败',file)
  }
 }
 return stats
}
export function watchDouyin(db){
 if(!fs.existsSync(native)&&!fs.existsSync(config))return
 try{
  const dir=source()
  let timer,running=false,again=false
  async function sync(){
   if(running){again=true;return}
   running=true
   try{
    do{
     again=false
     console.log('抖音收藏',await syncDouyin(db))
    }while(again)
   }catch{console.error('抖音收藏同步失败，请检查来源目录和库权限')}
   finally{running=false}
  }
  const watcher=fs.watch(dir,(_,name)=>{
   if(name&&!daily.test(name))return
   clearTimeout(timer)
   timer=setTimeout(sync,1500)
  })
  watcher.on('error',()=>console.error('抖音日报监听中断，请检查目录后重启拾研'))
  sync()
 }catch{console.error('未能监听抖音收藏，请检查 douyin.local.json 和来源目录')}
}
function day(value){
 check(typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)&&new Date(value).toISOString().slice(0,10)===value)
 return value
}
function prose(value){
 const s=text(value)
 check(!/\b\d{1,2}:\d\d(?::\d\d)?\s*[-~–—至到]\s*\d{1,2}:\d\d/.test(s))
 return s
}
function dailyWorks(b,archived=false){
 const cli=fileURLToPath(new URL('../shiyan',import.meta.url))
 const report=JSON.parse(execFileSync(cli,['douyin','report',day(b.date)],{encoding:'utf8',maxBuffer:16*1024*1024}))
 check(report.coverage!=='unobserved'&&!b.needs_recovery&&!b.missing_items?.length)
 if(!report.windows.some(w=>w.to_time.slice(0,10)>b.date))
  throw Error('缺少日末快照，请在次日补采后再合稿')
 if(report.coverage!==b.coverage||!isDeepStrictEqual(report.windows,b.windows))
  throw Error('观测区间有变，请重新核对 report')
 check((archived&&!b.status)||['prepared','recovered'].includes(b.status))
 const ids=new Set()
 for(const [group,label] of Object.entries(groups)){
  const expected=new Set(report[group].filter(v=>v.kind==='视频').map(v=>v.id))
  check(Array.isArray(b[group]))
  for(const item of b[group]){
   check(item.kind==='视频'&&/^[0-9]{1,22}$/.test(item.id)&&expected.delete(item.id)&&!ids.has(item.id))
   if(!archived)text(item.evidence?.coverage)
   note(item,b.date,label)
   text(item.limits)
   ids.add(item.id)
  }
  check(expected.size===0)
 }
 return [...ids]
}
function reviewWorks(b){
 const from=day(b.from),to=day(b.date)
 check(from<=to)
 const ids=new Set()
 for(let t=Date.parse(from);t<=Date.parse(to);t+=86400000){
  const date=new Date(t).toISOString().slice(0,10)
  const brief=read(path.join(native,date+'.json'))
  check(brief.date===date)
  for(const id of dailyWorks(brief,true))ids.add(id)
 }
 check(Array.isArray(b.works)&&ids.size===b.works.length&&new Set(b.works).size===ids.size&&b.works.every(id=>ids.has(id)))
 return [...ids]
}
async function publish(db,b){
 check(guard(db))
 if(b.prepared_at!=null)check(typeof b.prepared_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(b.prepared_at)&&Number.isFinite(Date.parse(b.prepared_at)))
 const to=day(b.date), range=b.from?day(b.from)+' 至 '+to:to
 const ids=b.from?reviewWorks(b):dailyWorks(b)
 check(ids.length>0)
 const title=prose(b.headline)
 const parts=[prose(b.synthesis),'## 放到你的项目里',prose(b.personal),
  '## 哪些结论还要验证',prose(b.caution),'## 建议先做']
 check(Array.isArray(b.recommendations)&&b.recommendations.length>=1&&b.recommendations.length<=3)
 for(const r of b.recommendations)parts.push(prose(r.action)+'　'+prose(r.done_when))
 parts.push('## 阅读范围',range+' · '+ids.length+' 条精读。'+text(b.coverage_note))
 const key='douyin-digest:'+range
 const id=hash(key)
 const body=parts.join('\n\n')+'\n'
 const digest=hash(JSON.stringify([title,body,ids,b.from?null:b]))
 const prior=lookup(db,id)
 if(ready(prior)){
  const row=db.prepare('SELECT context FROM event WHERE id=?').get(id)
  if(JSON.parse(row.context).digest!==digest)throw Error('已有不同的综合稿，已保留原版')
  return {works:ids.length,revision:prior.revision,status:'duplicate'}
 }
 if(!b.from){
  folder(base)
  folder(native)
  const file=path.join(native,to+'.json')
  if(fs.existsSync(file)){
   check(hash(JSON.stringify(read(file)))===hash(JSON.stringify(b)))
  }else{
   const tmp=file+'.'+process.pid+'.tmp'
   fs.writeFileSync(tmp,JSON.stringify(b),{mode:0o600,flag:'wx'})
   try{fs.linkSync(tmp,file)}finally{fs.unlinkSync(tmp)}
  }
  for(const [group,label] of Object.entries(groups)){
   for(const item of b[group])await collect(db,item,to,label,b.prepared_at)
  }
 }
 const revisions=ids.map(w=>{
  const record=lookup(db,hash('douyincollection:'+w))
  check(ready(record))
  return record.revision
 })
 const status=await storeNote(db,{event_id:id,source_key:key,source_label:'抖音收藏综合研判',
  source_url:null,forwarded_at:b.prepared_at??null,title,digest,work_revisions:revisions},body)
 return {works:ids.length,status,revision:lookup(db,id).revision}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
 const db=dbOpen()
 try{
  const result=process.argv[2]==='publish'
   ?await publish(db,read(process.argv[3])):await syncDouyin(db)
  console.log(JSON.stringify(result))
  if(result.failed)process.exitCode=1
 }finally{db.close()}
}
