// One original per canonical address. Shares belong to their Shanghai day;
// a reading note belongs to the exact revision whose text it cites.
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {atomic,check,dbOpen,hash,home,root} from './db.mjs'
import {digest,safe,link} from './build.mjs'
import {guard,ingest,lookupRevision,verifySource} from './ingest.mjs'

const group='拾研收件箱'
export const start='2026-12-28T00:00:00+08:00'
const stamp=t=>new Date(t+28800000).toISOString().slice(0,19)+'+08:00'
const clock=()=>stamp(Date.now())
const dayStart=d=>d.slice(0,10)+'T00:00:00+08:00'
function time(s,precise=false){
 check(typeof s==='string'&&/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?\+08:00)?$/.test(s))
 const exact=s.length===10?dayStart(s):s.length===22?s.slice(0,16)+':00+08:00':s
 check((!precise||s===exact)&&stamp(Date.parse(exact))===exact&&exact>=start)
 return exact
}
function text(s,n=5000){
 check(typeof s==='string'&&s.trim()&&s.length<=n&&!s.includes('\0'))
 return s.trim()
}
export function identity(raw){
 const u=new URL(link(raw))
 check(u.protocol==='https:'&&!u.port&&/^[\w.-]+\.[a-z]{2,}$/i.test(u.hostname)&&!/\.(local|internal|localhost)$/.test(u.hostname))
 // An ordinary heading anchor may be discarded. SPA routes carry identity.
 check(!u.hash||/^#[\p{L}\p{N}_.-]+$/u.test(decodeURIComponent(u.hash)))
 u.hash=''
 const params=u.searchParams
 if(u.hostname==='mp.weixin.qq.com'&&u.pathname==='/s'){
  const keys=['__biz','mid','idx','sn']
  check(keys.every(k=>params.getAll(k).length===1))
  const values=keys.map(k=>params.get(k))
  check(/^[\w+=/-]+$/.test(values[0])&&values.slice(1,3).every(v=>/^\d+$/.test(v))&&/^[a-f0-9]{32}$/i.test(values[3]))
  u.search=new URLSearchParams(keys.map((k,i)=>[k,values[i]])).toString()
  return {url:u.href,key:'weixin:'+values.join(':')}
 }
 for(const k of [...params.keys()]){
  if(/^utm_|^(fbclid|gclid|spm)$/i.test(k))params.delete(k)
  else check(/^(id|p|v|article_id|story|post|page|lang|item|aid|docid)$/i.test(k)&&params.getAll(k).length===1&&/^[\w.-]+$/.test(params.get(k)))
 }
 params.sort()
 return {url:u.href,key:'web:'+hash(u.href)}
}
function privateFile(file){
 const s=fs.statSync(safe(file)),dir=fs.statSync(path.dirname(file))
 check([s,dir].every(x=>x.uid===process.getuid()&&!(x.mode&0o077)))
 return fs.readFileSync(file)
}
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const compact=s=>s.replace(/\s+/g,'')
function capture(x,url,dir){
 check(Array.isArray(x.body)&&x.body.length&&Number.isInteger(x.images)&&x.images>=0)
 const author=x.author?text(x.author):'',published=x.published?text(x.published):''
 const blocks=[]
 const html=x.body.map(r=>{
  if(typeof r==='string'||r.heading||r.code){
   const tag=typeof r==='string'?'p':r.heading?'h2':'pre'
   const value=text(typeof r==='string'?r:r.heading||r.code,200000)
   blocks.push({text:compact(value)})
   return '<'+tag+'>'+escape(value)+'</'+tag+'>'
  }
  check(typeof r.image==='string'&&/^[\w-]+\.(png|jpe?g|gif|webp)$/i.test(r.image))
  const data=privateFile(path.join(dir,r.image))
  const mime=path.extname(r.image).slice(1).toLowerCase().replace(/^jpg$/,'jpeg')
  blocks.push({image:hash(data)})
  return '<img alt="" src="data:image/'+mime+';base64,'+data.toString('base64')+'">'
 }).join('\n')
 check(blocks.length>x.images&&blocks.filter(b=>b.image).length===x.images)
 const head='<meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>'+escape(x.title)+'</title>'+
  '<link rel="canonical" href="'+escape(url)+'"><meta name="author" content="'+escape(author)+'">'+
  '<meta property="article:published_time" content="'+escape(published)+'"><style>img{max-width:100%}pre{white-space:pre-wrap}</style>'
 const body='<header><h1>'+escape(x.title)+'</h1>'+escape([author,published].filter(Boolean).join(' · '))+'</header>'
 return {html:'<!doctype html><html><head>'+head+'</head><body>'+body+'<article id="js_content">'+html+'</article></body></html>',
  canonicalize(raw){
   check(identity(raw).key===identity(url).key)
   return url
  },
  verify(m,reuse=false){
   check(m?.grade==='full'&&m.kind==='article'&&m.blocks.length===blocks.length&&m.title===x.title)
   check((!author||m.author===author)&&(!published||m.published===published))
   // SingleFile deliberately strips the query. The retained HTML must still
   // pass verifySource against the complete canonical URL before commit.
   const u=new URL(url)
   check(!reuse&&m.url===u.origin+u.pathname||identity(m.url).key===identity(url).key)
   blocks.forEach((b,i)=>{
    const got=m.blocks[i]
    if(b.image)check(got.type==='image'&&digest(home+'/'+got.src)===b.image)
    else check(got.type!=='image'&&compact(got.text)===b.text)
   })
  }}
}
const eventId=(shared,key)=>hash(JSON.stringify([group,shared,key]))
const ready=r=>r.status==='complete'&&r.grade==='full'&&r.state==='ready'
const binding=(db,event)=>db.prepare('SELECT s.*,b.identity,b.revision FROM wecom_share s LEFT JOIN wecom_binding b USING(event) WHERE event=?').get(event)

function articleAt(db,revision){
 const row=db.prepare('SELECT r.id,r.slug,r.data,v.current FROM revision r JOIN visible v USING(slug) WHERE r.id=?').get(revision)
 check(row)
 const data=JSON.parse(row.data)
 check(data.kind==='article')
 const source=identity(data.url||data.context.source_url)
 if(data.context.source_url)check(source.key===identity(data.context.source_url).key)
 return {...row,data,source}
}
// A v1 row has no binding. Recheck the event fingerprint against its original
// revisions. A current pointer alone is never evidence for a historical share.
function find(db,key,known,existing){
 if(known?.revision){
  check(known.identity===hash(key)&&(!existing||existing===known.revision))
  return articleAt(db,known.revision)
 }
 if(existing)return articleAt(db,existing)
 check(!known) // Unbound v1 events require an explicitly verified revision.
 const candidates=new Map()
 for(const r of db.prepare("SELECT r.id,r.slug,v.current,json_extract(r.data,'$.url') url,json_extract(r.data,'$.context.source_url') original FROM revision r LEFT JOIN visible v USING(slug) WHERE json_extract(r.data,'$.kind')='article' ORDER BY r.rowid DESC").iterate()){
  let match=false
  for(const url of [r.url,r.original]){
   if(!url)continue
   try{if(identity(url).key===key)match=true}catch{ /* unrelated non-public link */ }
  }
  if(!match)continue
  check(r.current)
  if(!candidates.has(r.slug))candidates.set(r.slug,r.id)
 }
 check(candidates.size<=1)
 if(!candidates.size)return
 return articleAt(db,candidates.values().next().value)
}
function verifyArticle(db,article){
 const {data:d,id,source}=article,receipt=lookupRevision(db,id)
 check(ready(receipt)&&d.complete&&d.blocks.some(b=>b.text?.trim()))
 const media=new Set(db.prepare('SELECT name FROM files WHERE revision=?').all(id).map(f=>f.name))
 const pictures=d.blocks.filter(b=>b.type==='image')
 check(d.download==='media/'+d.sha+'.bin'&&d.snapshot)
 const files=new Set([d.download,d.snapshot,...pictures.map(b=>b.src),...d.files])
 for(const name of files){
  check(/^media\/[a-f0-9]{64}\.[a-z0-9]+$/.test(name)&&media.has(name))
  check(digest(home+'/'+name)===name.slice(6,70))
 }
 verifySource(d,source.url,raw=>identity(raw).url)
 return {...receipt,images:pictures.length,blocks:d.blocks.length}
}
export function intact(db,row){
 try{
  const article=articleAt(db,row.revision)
  check(article.slug===row.slug&&row.identity===hash(article.source.key)&&row.event===eventId(row.shared,article.source.key))
  verifyArticle(db,article)
  return true
 }catch{return false}
}
export async function collect(db,x,dir,now=clock()){
 check(x.group===group&&time(x.shared)<=now&&text(x.title,1000)===x.title)
 const {url,key}=identity(x.url)
 if(x.canonical!=null)check(identity(x.canonical).key===key)
 const event=eventId(x.shared,key),known=binding(db,event)
 check(known||inWindow(x.shared,plan(db).from,now))
 let article=find(db,key,known,x.existing)
 if(article)check(article.source.key===key&&compact(article.data.title)===compact(x.title))
 if(known)check(known.slug===article?.slug)
 const reused=!!article&&ready(lookupRevision(db,article.id))
 if(reused){
  check(x.existing===article.id||Array.isArray(x.body))
  if(x.body)capture(x,url,dir).verify(article.data,true)
 }else{
  check(!known&&!x.existing&&(!article||article.current===article.id))
  const material=capture(x,url,dir)
  const tmp=fs.mkdtempSync(home+'/wecom-')
  try{
   const attachment='article.html'
   fs.writeFileSync(tmp+'/'+attachment,material.html,{flag:'wx'})
   const operation=article?
    {op:'supplement',target:article.slug,previous:article.id,attachment,event_id:hash('wecom:repair:'+article.id+hash(material.html))}:
    {event_id:hash('wecom:original:'+key),attachment,kind:'article',status:'complete',source_key:key,source_url:url,source_label:'企业微信 · '+group,
     forwarded_at:x.shared.length===10?null:x.shared,wecom_day:x.shared.slice(0,10),title:x.title,reason:null,message:null}
   const result=await ingest(db,operation,tmp,false,null,material)
   article=articleAt(db,result.revision)
  }finally{fs.rmSync(tmp,{recursive:true,force:true})}
 }
 check(article.source.key===key)
 const receipt=verifyArticle(db,article)
 return atomic(db,()=>{
  const {slug,id}=article
  check(db.prepare('SELECT 1 FROM visible WHERE slug=?').get(slug))
  // A correction can reuse the record number for another article. Compare
  // overlapping clock precision only within one proven public identity.
  const related=db.prepare('SELECT shared FROM wecom_share LEFT JOIN wecom_binding USING(event) WHERE event<>? AND (identity=? OR (identity IS NULL AND slug=?))')
  for(const row of related.iterate(event,hash(key),slug)){
   const latest=[time(x.shared),time(row.shared)].sort().at(-1)
   check(!inWindow(x.shared,latest,latest)||!inWindow(row.shared,latest,latest))
  }
  const added=db.prepare('INSERT OR IGNORE INTO wecom_share VALUES(?,?,?)').run(event,slug,x.shared).changes
  db.prepare('INSERT OR IGNORE INTO wecom_binding VALUES(?,?,?)').run(event,id,hash(key))
  const saved=binding(db,event)
  check(saved.slug===slug&&saved.revision===id&&saved.identity===hash(key))
  const noted=!!db.prepare('SELECT 1 FROM wecom_note WHERE revision=?').get(id)
  return {...receipt,event,added:Boolean(added),reused,noted,original:slug,lookup:article.current===id?slug:event}
 })
}

export function annotate(db,x){
 return atomic(db,()=>{
  const r=db.prepare('SELECT r.data FROM revision r JOIN visible v USING(slug) JOIN wecom_binding b ON b.revision=r.id JOIN wecom_share w ON w.event=b.event AND w.slug=r.slug WHERE r.id=?').get(x.revision)
  check(r)
  const d=JSON.parse(r.data)
  check(d.complete&&d.grade==='full'&&Array.isArray(x.sections)&&x.sections.length>0)
  const sections=x.sections.map(s=>{
   const b=d.blocks[s.block]
   check(Number.isInteger(s.block)&&b?.text.includes(text(s.quote,300))&&s.quote.trim().length>=6)
   return {heading:text(s.heading),body:text(s.body),block:s.block,quote:s.quote}
  })
  check(new Set(sections.map(s=>s.block)).size>=Math.min(2,d.blocks.filter(b=>b.text?.trim()).length))
  const note=JSON.stringify({title:text(x.title),lead:text(x.lead),sections,counterexample:text(x.counterexample),exercise:text(x.exercise)})
  const added=db.prepare('INSERT OR IGNORE INTO wecom_note VALUES(?,?)').run(x.revision,note).changes
  check(db.prepare('SELECT data FROM wecom_note WHERE revision=?').get(x.revision).data===note)
  return {revision:x.revision,added:Boolean(added)}
 })
}
export function plan(db){
 const last=db.prepare('SELECT id,start,until,status,visible,missing,undated FROM wecom_window ORDER BY id DESC LIMIT 1').get()
 const covered=db.prepare("SELECT id,until FROM wecom_window WHERE status='covered' ORDER BY id DESC LIMIT 1").get()
 const through=covered?.until||start
 let from=stamp(Math.max(Date.parse(start),Date.parse(through)-60000))
 // A date-only card can be anywhere on the overlapping day.
 if(db.prepare('SELECT 1 FROM wecom_share WHERE shared=?').get(from.slice(0,10)))from=dayStart(from)
 const gaps=db.prepare('SELECT * FROM wecom_window WHERE id>? ORDER BY id').all(covered?.id||0).map(row=>{
  const audit=JSON.parse(row.audit||'{}')
  const unbound=audit.unbound??Math.max(row.visible,row.missing+row.undated)
  return {window:row.id,from:row.start,until:row.until,status:row.status,missing:row.missing,undated:row.undated,
   unbound,events:audit.events||[],pending:audit.pending||[]}
 })
 return {group,from,through,prior:last?.id||0,last:last||null,gaps}
}
function inWindow(shared,from,until){
 const lower=time(shared)
 const span=shared.length===10?86400:shared.length===22?60:1
 return lower<=until&&Date.parse(lower)+span*1000>Date.parse(from)
}
export function eventsIn(db,from,until){
 return db.prepare('SELECT w.*,b.identity,b.revision,v.current,n.revision IS NOT NULL noted FROM wecom_share w LEFT JOIN visible v USING(slug) LEFT JOIN wecom_binding b USING(event) LEFT JOIN wecom_note n ON n.revision=b.revision WHERE substr(w.shared,1,10) BETWEEN ? AND ?').all(from.slice(0,10),until.slice(0,10))
  .filter(s=>inWindow(s.shared,from,until))
}
function reconcile(gaps,checks,known,until,now){
 check(Array.isArray(checks)&&gaps.length===checks.length)
 return gaps.map(gap=>{
  const c=checks.find(v=>v.window===gap.window)
  check(c&&until>=gap.until&&time(c.checked,true)>=gap.until&&c.checked<=now)
  check(['earlier_marker','group_start','date_filter'].includes(c.basis))
  check(Array.isArray(c.recovered)&&Array.isArray(c.excluded)&&c.recovered.length+c.excluded.length===gap.unbound)
  check(new Set(c.recovered).size===c.recovered.length)
  for(const event of c.recovered){
   const card=known.find(v=>v.event===event)
   check(card&&!gap.events.includes(event)&&inWindow(card.shared,gap.from,gap.until))
  }
  check(c.excluded.every(v=>['withdrawn','not_link','outside_scope','duplicate'].includes(v)))
  // Never persist free-form text or the whole input record.
  return {window:gap.window,basis:c.basis,checked:c.checked,recovered:c.recovered,excluded:c.excluded}
 })
}
export function closeWindow(db,x,now=clock()){
 const prior=plan(db)
 check(x.group===group&&x.from===prior.from&&x.prior===prior.prior&&time(x.until,true)<=now&&x.until>=prior.through)
 check(['covered','locked','offline','verification','incomplete','uncertain','partial'].includes(x.status))
 check([x.missing,x.undated,x.visible].every(n=>Number.isSafeInteger(n)&&n>=0))
 check(Array.isArray(x.events)&&x.events.length===new Set(x.events).size&&x.events.length<=x.visible)
 const known=eventsIn(db,x.from,x.until)
 const seen=new Set(x.events)
 check(known.filter(w=>seen.has(w.event)).length===seen.size)
 const pending=known.filter(s=>seen.has(s.event)&&(!s.noted||!intact(db,s)))
 const unbound=Math.max(x.visible-seen.size,x.undated+Math.max(0,x.missing-pending.length))
 const audit={events:x.events,pending:pending.map(s=>({event:s.event,day:s.shared.slice(0,10)})),unbound}
 if(x.status==='covered'){
  check(!x.missing&&!x.undated&&!pending.length&&known.length===seen.size&&x.visible===seen.size)
  audit.checks=reconcile(prior.gaps,x.checks??[],known,x.until,now)
 }
 return atomic(db,()=>{
  check(plan(db).prior===prior.prior)
  check(JSON.stringify(known)===JSON.stringify(eventsIn(db,x.from,x.until)))
  db.prepare('INSERT INTO wecom_window(start,until,status,visible,missing,undated,audit) VALUES(?,?,?,?,?,?,?)')
   .run(x.from,x.until,x.status,x.visible,x.missing,x.undated,JSON.stringify(audit))
  return plan(db)
 })
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const [cmd,file]=process.argv.slice(2)
 let db
 try{
  check(['plan','collect','note','close'].includes(cmd))
  const read=cmd==='plan'
  if(!read)check(file?.startsWith(root+'/wecom/')&&file.endsWith('.json'))
  const entry=read?null:JSON.parse(privateFile(file))
  db=new DatabaseSync(safe(home+'/reader.sqlite'),{readOnly:true})
  check(guard(db))
  const initial=plan(db)
  if(!read){
   db.close()
   db=dbOpen()
   check(guard(db))
  }
  const now=clock()
  const result=read?{...initial,now,known:eventsIn(db,initial.from,now).map(s=>({
   event:s.event,shared:s.shared,revision:s.revision,noted:!!s.noted,intact:intact(db,s),lookup:s.event,original:s.slug
  }))}:cmd==='collect'?await collect(db,entry,path.dirname(file)):
   cmd==='note'?annotate(db,entry):closeWindow(db,entry)
  console.log(JSON.stringify(result))
 }catch(e){
  console.error('企微处理未通过，保留原件和原回执。检查来源、时间、图文、引文、旧稿及并发状态。',e.code||'')
  process.exitCode=1
 }finally{if(db?.isOpen)db.close()}
}
