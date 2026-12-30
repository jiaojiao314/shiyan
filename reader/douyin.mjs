// One finished Douyin reading note per work, using the normal receive pipeline.
import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {root,home,dbOpen,check,hash} from './db.mjs'
import {loadOriginal,originalBlocks,profile,checkBasis} from './douyin-original.mjs'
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
const kinds=['视频','图文','原生长文']
function verifyOriginal(item){
 const {version,profile_hash,quote}=item.original
 const original=loadOriginal(item.id,version)
 checkBasis(item.id,version,profile_hash)
 check(original.kind===item.kind)
 const lines=[...original.paragraphs,...original.images.map(i=>i.text)]
 if(item.kind!=='视频')lines.push(original.caption)
 if(lines.some(Boolean))check(lines.some(line=>line?.includes(text(quote))))
 else check(!quote)
 if('lead' in item){
  text(item.lead)
  const ends=item.original.breaks
  if(ends!==undefined){
   check(!original.images.length&&Array.isArray(ends)&&ends.length>0&&ends.at(-1)===original.paragraphs.length)
   check(ends.every((n,i)=>Number.isInteger(n)&&n>(ends[i-1]??0)))
  }
 }else{
  text(item.relation)
  text(item.application)
 }
 text(item.limits)
 text(item.evidence?.coverage)
 return original
}
function legacyWork(item){
 return !('lead' in item)&&!('original' in item)&&!('relation' in item)&&(item.kind==null||item.kind==='视频')
}
function validateWork(item,allowLegacy){
 check(typeof item.id==='string'&&/^[0-9]{1,22}$/.test(item.id))
 if(allowLegacy&&legacyWork(item))return null
 check(kinds.includes(item.kind)&&item.original)
 return verifyOriginal(item)
}
function note(item,date,label,original){
 const title=text(item.display_title)
 const workUrl=original?.work_url||'https://www.douyin.com/'+(item.kind==='图文'?'note':item.kind==='原生长文'?'article':'video')+'/'+item.id
 const url=item.url||workUrl
 check(['video','note','article'].some(k=>url==='https://www.douyin.com/'+k+'/'+item.id))
 const essay=!!original&&'lead' in item
 if(essay)check(url===workUrl)
 const references=[]
 const parts=essay?[text(item.lead)]:['抖音收藏精读 · '+date+' · '+label,
  '作者：'+text(item.author)+(item.content_format?' · '+text(item.content_format):''),
  ...(item.original?['## 作者原意',(()=>{
   const summary=text(item.summary)
   return /^ {0,3}(?:```|~~~)/.test(summary)?'原始标记：'+summary:summary
  })(),'## 与我的关系',text(item.relation),
   '## 应用建议',text(item.application),'## 依据与缺口',text(item.limits),'## 精读']: [(()=>{
    const summary=text(item.summary)
    return /^ {0,3}(?:```|~~~)/.test(summary)?'原始标记：'+summary:summary
   })()]),
  '阅读依据：'+text(item.basis)]
 check(Array.isArray(item.sections)&&item.sections.length)
 for(const s of item.sections){
  const heading=text(s.heading)
  const time=item.original?'':text(s.time)
  parts.push('## '+(item.evidence?.coverage?'':time+'　')+heading,text(s.body))
  if(s.source){
   const title=text(s.source.title),href=text(s.source.url)
   check(!/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(title+href))
   const link=new URL(href)
   check(link.protocol==='https:'&&!link.username&&!link.password)
   const label='参考：'+title
   if(essay)references.push({label,url:link.href,index:parts.length})
   parts.push(label+'　'+link.href)
  }
 }
 if(essay)parts.push('阅读范围　'+text(item.basis)+'　'+text(item.limits))
 if(!item.original&&item.limits)parts.push('## 阅读限制',text(item.limits))
 if(!item.original&&item.application)parts.push('## 放到你的项目里',text(item.application))
 parts.push('抖音原作：'+url)
 // Keep a generated citation distinct even when the prose quotes it verbatim.
 for(const ref of references){
  const label=ref.label
  let n=1
  while(parts.some((p,i)=>i!==ref.index&&p.includes(parts[ref.index]))){
   ref.label=label+'（'+n+++'）'
   parts[ref.index]=ref.label+'　'+ref.url
  }
 }
 // The date and collection window label belong to the receipt, not the analysis.
 const workDigest=original?hash(JSON.stringify([item.id,item.original.version,item.original.profile_hash,title,url,...(essay?[text(item.author),item.original.breaks,...parts]:parts.slice(1))])):null
 return {title,url,workDigest,body:parts.join('\n\n')+'\n',references}
}
// A brief can be installed before all its revisions. Rebuild the publisher's
// fingerprint without opening a profile, loading a source, or starting a job.
export function matchesWork(a,item,date,label){
 const ref=item.original
 if(ref&&(a.douyin?.version!==ref.version||a.context.profile_hash!==ref.profile_hash||
    a.context.brief_date>date))return false
 const {workDigest,body}=note(item,date,label,ref?{work_url:a.url||a.context.source_url}:null)
 return ref&&a.context.work_digest?a.context.work_digest===workDigest:a.sha===hash(body)
}

const ready=r=>r.status==='complete'&&r.state==='ready'&&r.grade==='full'
async function collect(db,item,date,label,prepared,allowLegacy){
 const original=validateWork(item,allowLegacy)
 const {title,url,body,workDigest,references}=note(item,date,label,original)
 const key='douyincollection:'+item.id
 const id=hash(key)
 const prev=lookup(db,id)
 const ref=item.original
 if(ready(prev)){
  if(!ref)return 'skipped'
  const last=JSON.parse(db.prepare('SELECT context FROM event WHERE id=?').get(id).context)
  if(last.work_digest===workDigest||last.brief_date>date)return 'skipped'
  if(!last.work_digest&&last.original_version===ref.version&&last.profile_hash===ref.profile_hash&&
   db.prepare("SELECT 1 FROM revision WHERE id=? AND json_extract(data,'$.sha')=?").get(prev.revision,hash(body)))return 'skipped'
  check(last.brief_date!==date)
 }
 return storeNote(db,{event_id:id,source_key:key,source_label:'抖音收藏',source_url:url,
  forwarded_at:prepared??null,title,...(ref?{work_digest:workDigest,work_author:item.author,original_version:ref.version,profile_hash:ref.profile_hash,brief_date:date}:{})},
  body,original?originalBlocks(original,ref.version,item.lead?{breaks:ref.breaks,label,references}:null):null)
}
async function storeNote(db,fields,body,original=null){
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
   check(old.context.original_version===fields.original_version&&old.context.work_digest===fields.work_digest)
   check(old.sha===hash(body)&&old.context.source_key===fields.source_key&&old.context.digest===fields.digest)
   operation={op:'supplement',target:id,previous:prev.revision,attachment,
    event_id:hash('repair:'+prev.revision+old.sha)}
  }else if(ready(prev)&&original){
   operation={...operation,op:'correct',target:id,previous:prev.revision,event_id:hash('douyin:'+id+prev.revision+fields.work_digest)}
  }else check(prev.status==='unknown')
  const result=await ingest(db,operation,dir,false,original)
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
   const legacy=Object.keys(groups).every(g=>b[g].every(legacyWork))
   // Old video-only briefs and external archives may lack local snapshots.
   // Validate every group of a new native brief before any item is imported.
   if(dir===native&&!legacy&&'windows' in b)dailyWorks(b,new Map(),true)
   for(const [group,label] of Object.entries(groups)){
    for(const [i,item] of b[group].entries()){
     try{
      const result=await collect(db,item,b.date,label,b.prepared_at,legacy)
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
 try{
  if(!fs.existsSync(native)&&!fs.existsSync(config)){
   const dir=fs.existsSync(base)?base:root
   check(fs.realpathSync(dir)===dir&&owned(dir).isDirectory())
   const watcher=fs.watch(dir,()=>{
    if(!fs.existsSync(native)&&!fs.existsSync(config)&&!(dir===root&&fs.existsSync(base)))return
    watcher.close()
    watchDouyin(db)
   })
   watcher.on('error',()=>console.error('抖音来源监听中断'))
   return
  }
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
function dailyWorks(b,entries,archived=false){
 const cli=fileURLToPath(new URL('../shiyan',import.meta.url))
 const report=JSON.parse(execFileSync(cli,['douyin','report',day(b.date)],{encoding:'utf8',maxBuffer:16*1024*1024}))
 check(report.coverage!=='unobserved'&&!b.needs_recovery&&!b.missing_items?.length)
 if(!report.windows.some(w=>w.to_time.slice(0,10)>b.date))
  throw Error('缺少日末快照，请在次日补采后再合稿')
 if(report.coverage!==b.coverage||!isDeepStrictEqual(report.windows,b.windows))
  throw Error('观测区间有变，请重新核对 report')
 check((archived&&!b.status)||['prepared','recovered'].includes(b.status))
 const ids=new Set()
 // Old, already filed briefs intentionally covered videos only.
 const legacy=archived&&Object.keys(groups).every(g=>b[g].every(legacyWork))
 for(const [group,label] of Object.entries(groups)){
  const expected=new Set(report[group].filter(v=>!legacy||(v.snapshot_kind??v.kind)==='视频').map(v=>v.id))
  check(Array.isArray(b[group]))
  for(const item of b[group]){
   check(expected.delete(item.id)&&!ids.has(item.id))
   const original=validateWork(item,legacy)
   const {workDigest,body}=note(item,b.date,label,original)
   if(!archived)text(item.evidence?.coverage)
   text(item.limits)
   entries.set(item.id,{date:b.date,workDigest,sha:hash(body),ref:item.original})
   ids.add(item.id)
  }
  check(expected.size===0)
 }
 return [...ids]
}
function reviewWorks(b,entries){
 const from=day(b.from),to=day(b.date)
 check(from<=to)
 const ids=new Set()
 for(let t=Date.parse(from);t<=Date.parse(to);t+=86400000){
  const date=new Date(t).toISOString().slice(0,10)
  const brief=read(path.join(native,date+'.json'))
  check(brief.date===date)
  for(const id of dailyWorks(brief,entries,true))ids.add(id)
 }
 check(Array.isArray(b.works)&&ids.size===b.works.length&&new Set(b.works).size===ids.size&&b.works.every(id=>ids.has(id)))
 return [...ids]
}
async function publish(db,b){
 check(guard(db))
 if(b.prepared_at!=null)check(typeof b.prepared_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(b.prepared_at)&&Number.isFinite(Date.parse(b.prepared_at)))
 const to=day(b.date), range=b.from?day(b.from)+' 至 '+to:to
 const archived=fs.existsSync(path.join(native,to+'.json'))&&!b.from&&isDeepStrictEqual(read(path.join(native,to+'.json')),b)
 const entries=new Map()
 const ids=b.from?reviewWorks(b,entries):dailyWorks(b,entries,archived)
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
   for(const group of Object.keys(groups))for(const item of b[group]){
    if(item.original)check(item.original.profile_hash===profile().profile_hash)
   }
   const tmp=file+'.'+process.pid+'.tmp'
   fs.writeFileSync(tmp,JSON.stringify(b),{mode:0o600,flag:'wx'})
   try{fs.linkSync(tmp,file)}finally{fs.unlinkSync(tmp)}
  }
  for(const [group,label] of Object.entries(groups)){
   for(const item of b[group]){
    await collect(db,item,to,label,b.prepared_at,archived)
   }
  }
 }
 const revisions=[]
 for(const w of ids){
  const {date,workDigest,sha,ref}=entries.get(w)
  const slug=hash('douyincollection:'+w)
  if(workDigest){
   const row=db.prepare(`SELECT r.id FROM revision r JOIN visible s USING(slug)
    WHERE r.slug=? AND json_extract(r.data,'$.douyin.version')=?
    AND json_extract(r.data,'$.context.profile_hash')=?
    AND coalesce(json_extract(r.data,'$.context.brief_date'),'')<=?
    AND (json_extract(r.data,'$.context.work_digest')=? OR
      (json_extract(r.data,'$.context.work_digest') IS NULL AND json_extract(r.data,'$.sha')=?))
    ORDER BY r.rowid DESC LIMIT 1`).get(slug,ref.version,ref.profile_hash,date,workDigest,sha)
   check(row)
   revisions.push(row.id)
   continue
  }
  // A legacy work has no version reference. Follow its dated digest, or
  // match the exact dated attachment. The current revision may be newer.
  const row=db.prepare(`SELECT r.id FROM revision r JOIN visible v USING(slug)
   WHERE r.slug=? AND json_extract(r.data,'$.complete')=1
   AND json_extract(r.data,'$.context.original_version') IS NULL
   AND r.id IN (SELECT j.value FROM visible d JOIN revision a ON a.id=d.current,
    json_each(a.data,'$.context.work_revisions') j WHERE d.slug=?)`).get(slug,hash('douyin-digest:'+date))
   ??db.prepare(`SELECT r.id FROM revision r JOIN visible v USING(slug)
    WHERE r.slug=? AND json_extract(r.data,'$.complete')=1 AND json_extract(r.data,'$.sha')=?`).get(slug,sha)
  if(row)revisions.push(row.id)
  else parts.push(date+' · 作品 '+w+' 未找到当期精读修订，无法核对原依据。')
 }
 const status=await storeNote(db,{event_id:id,source_key:key,source_label:'抖音收藏综合研判',
  source_url:null,forwarded_at:b.prepared_at??null,title,digest,work_revisions:revisions},parts.join('\n\n')+'\n')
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
