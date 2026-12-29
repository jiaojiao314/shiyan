import fs from 'node:fs'
import {parse,serialize} from 'parse5'
import {intact} from './wecom.mjs'
import {transform} from '@astrojs/compiler'
import {experimental_AstroContainer as Container} from 'astro/container'
import {check,day,home,computeBlockProgress,getIndexStatus} from './db.mjs'
import {link} from './build.mjs'
import {destination} from './ingest.mjs'
import {cleanMarkdownExcerpt} from './v3_ingest_guard.mjs'
import {getV3ItemInfoBySlug} from './v3_inbox.mjs'
import {dailySources,shareTime} from './daily.mjs'

// Compile trusted templates only. The SQLite read transaction supplies the entire
// page model, so a commit cannot mix old detail, new navigation or search data.
async function compile(filename){
 const source=fs.readFileSync(new URL('./src/'+filename+'.astro',import.meta.url),'utf8')
 const {code}=await transform(source,{filename:filename+'.astro',resolvePath:p=>p,internalURL:import.meta.resolve('astro/runtime/server/index.js')})
 return (await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))).default
}
const Page=await compile('pages/[...page]'),Detail=await compile('Detail'),Edition=await compile('Edition')
const container=await Container.create({astroConfig:{logLevel:'silent'}})
const isoTime=t=>{
 if(!t)return ''
 const d=new Date(t)
 return Number.isFinite(+d)?d.toISOString():''
}
const parseRow=r=>{
 const a=JSON.parse(r.data),c=a.context,l=c.legacy
 const publicUrl=link(a.url)||link(c?.source_url)||link(l?.url)||''
 const isDouyin=a.kind==='text'&&/^douyincollection:\d{1,22}$/.test(c.source_key)
 const isWecomText=a.asset_type==='wecom_text'||(a.kind==='text'&&/企微|企业微信/.test(String(a.author||c?.source_label||'')))
 return {...a,complete:a.complete&&a.grade!=='partial',id:r.id,current:r.current,created:r.created,legacy:l,
  author:(isDouyin&&c.work_author)||a.author||c.source_label||l?.author,published:a.published||l?.published,
  receivedDate:day(r.created),sortTime:isoTime(c.forwarded_at)||isoTime(r.created)||r.created,
  read:!!r.done,oldUrl:link(l?.url),publicUrl,isWecomText,isDouyin,date:c.wecom_day||day(c.forwarded_at||r.created),receipts:[c]}
}
function loadLatestEditorial(db){
 const row=db.prepare('SELECT * FROM v3_editorial_draft ORDER BY published_at DESC, rowid DESC LIMIT 1').get()
 if(!row)return null
 const body=JSON.parse(row.body_json)
 const figures=JSON.parse(row.figures_json)
 const crossPeriod=JSON.parse(row.cross_period_json)
 const jobRow=db.prepare('SELECT input_json FROM v3_editorial_job WHERE job_id=?').get(row.job_id)
 const s2Row=db.prepare("SELECT artifact_json FROM v3_editorial_step WHERE job_id=? AND step='S2' ORDER BY round DESC LIMIT 1").get(row.job_id)
 const input=jobRow?JSON.parse(jobRow.input_json):null
 const s2=s2Row?JSON.parse(s2Row.artifact_json):null
 const evById=new Map((input?.evidence||[]).map(e=>[e.evidence_id,e]))
 const imgById=new Map((input?.images||[]).map(p=>[p.image_id,p]))
 const factById=new Map((s2?.facts||[]).map(f=>[f.id,f]))
 const pairs=(s2?.pairs||[]).map(p=>{
  const lf=factById.get(p.left),rf=factById.get(p.right)
  return {
   ...p,
   left_claim:lf?.claim||p.left,
   right_claim:rf?.claim||p.right,
   left_quotes:(lf?.refs||[]).map(id=>evById.get(id)?.quote).filter(Boolean),
   right_quotes:(rf?.refs||[]).map(id=>evById.get(id)?.quote).filter(Boolean),
  }
 })
 const enrichedFigures=(figures||[]).map(f=>{
  const pic=imgById.get(f.image_id)
  return {...f,observed:pic?.observed||'',pts_ms:pic?.pts_ms??null,src:pic?.src||''}
 })
 return {
  job_id:row.job_id,
  tier:row.tier,
  push:Boolean(row.push),
  title:row.title,
  body,
  figures:enrichedFigures,
  pairs,
  cross_period:(crossPeriod||[]).map(cp=>{
   const f=factById.get(cp.fact_id)
   return {...cp,claim:f?.claim||'',quotes:(f?.refs||[]).map(id=>evById.get(id)?.quote).filter(Boolean)}
  }),
  evidence:Object.fromEntries(evById),
  published_at:row.published_at,
 }
}
function buildPendingExplain(a){
 const strip=s=>cleanMarkdownExcerpt(String(s||'')).replace(/\s+/g,' ').trim()
 let missingWhat=''
 if(Array.isArray(a.v3_missing)&&a.v3_missing.length)missingWhat=strip(a.v3_missing.join('；'))
 else if(a.grade==='partial')missingWhat='原件已留存，但部分正文或配图提取不全'
 else if(typeof a.coverage==='string'&&a.coverage.trim())missingWhat=strip(a.coverage)
 else if(a.legacy)missingWhat='仅有历史摘录，缺少完整原件'
 else missingWhat='尚未收到完整原件'
 const impact=a.grade==='partial'
  ?'部分插图或段落缺失，引用前需核对原站'
  :'正文未收录，无法全文检索与逐段批注'
 return {missingWhat,impact}
}
function model(db,name,params){
 const today=day(),indexStatus=getIndexStatus(db)
 const props={today,Detail,Edition,cleanExcerpt:cleanMarkdownExcerpt,name,current:[],pending:[],resumeItems:[],editorial:null,indexStatus}
 if(['issues','search'].includes(name))return props
 const attachV3=(a,exact=false)=>{
  if(exact&&a.id!==a.current)return a
  const info=getV3ItemInfoBySlug(db,a.slug)
  if(!info)return a
  const related=exact?info.receipts.filter(r=>r.receipt_id===a.v3_receipt?.receipt_id):info.receipts
  const receipts=related.length
   ?related.map(r=>({source_label:r.source_label,forwarded_at:r.forwarded_at,message:r.note||null,time_anchor:r.time_anchor}))
   :a.receipts
  return {...a,v3_state:info.state,v3_reason:info.reason,v3_missing:info.missing,item_id:info.item_id,receipts}
 }
 const posMap=new Map()
 for(const p of db.prepare('SELECT slug,revision,block,created,block_index,total_blocks,percent,excerpt FROM position').all()){
  posMap.set(p.slug,p)
 }
 const attachProgress=a=>{
  const p=posMap.get(a.slug)
  if(!p)return a
  const computed=(p.block_index==null||p.total_blocks==null||p.percent==null)
   ?computeBlockProgress(a,p.block)
   :{block_index:Number(p.block_index),total_blocks:Number(p.total_blocks),percent:Number(p.percent),excerpt:p.excerpt||''}
  return {
   ...a,
   progress:{
    revision:p.revision,
    block:p.block,
    created:p.created,
    block_index:computed.block_index,
    total_blocks:computed.total_blocks,
    percent:computed.percent,
    excerpt:p.excerpt||computed.excerpt,
    href:'/'+p.revision+'.html#block-'+encodeURIComponent(p.block),
   },
  }
 }
 const rows=db.prepare(`SELECT r.*,s.current,d.done FROM visible s JOIN revision r ON r.id=s.current
 LEFT JOIN reading d ON s.slug=d.slug ORDER BY r.rowid DESC`).all().map(r=>{
  const item=attachProgress(attachV3(parseRow(r)))
  if(!item.complete||item.grade==='partial')Object.assign(item,buildPendingExplain(item))
  return item
 })
 const byLegacy=new Map(rows.filter(a=>a.legacy).map(a=>[String(a.legacy.id),a]))
 // A historical citation always targets a revision that contains its old anchors.
 const history=new Map()
 for(const row of db.prepare(`SELECT r.slug,r.id,r.data FROM revision r JOIN visible s USING(slug)
 JOIN event e USING(slug) WHERE e.legacy IS NOT NULL AND json_type(r.data,'$.context.legacy.history')='array' ORDER BY r.rowid DESC`).iterate()){
  if(!history.has(row.slug))history.set(row.slug,{id:row.id,legacy:JSON.parse(row.data).context.legacy})
 }
 const stories=a=>(a.legacy?.stories||[]).filter(s=>Object.keys(s.deps||{}).every(k=>byLegacy.has(k))&&s.parts.every(p=>p.refs.every(r=>byLegacy.has(String(r.item)))))
  .map(s=>({...s,parts:s.parts.map(p=>({...p,refs:p.refs.map(r=>{
   const row=byLegacy.get(String(r.item))
   return {...r,href:'/'+(history.get(row.slug)?.id||row.id)+'.html#e-'+r.version+'-'+r.id}
  })}))}))
 if(name==='read'||params.has('id')){
  const old=byLegacy.get(params.get('id'))
  const id=params.has('id')?(history.get(old?.slug)?.id||old?.id):params.get('revision')
  check(id)
  const r=db.prepare('SELECT r.*,s.current,d.done FROM revision r JOIN visible s USING(slug) LEFT JOIN reading d USING(slug) WHERE r.id=?').get(id)
  check(r)
  const exact=!!db.prepare('SELECT 1 FROM wecom_share WHERE slug=?').get(r.slug)
  const a=attachV3(parseRow(r),exact)
  const shares=db.prepare('SELECT w.*,b.identity,b.revision FROM wecom_share w JOIN wecom_binding b USING(event) WHERE w.slug=? AND b.revision=? ORDER BY w.shared').all(a.slug,a.id)
  if(shares.length){
   a.wecomMissing=!shares.every(s=>intact(db,s))
   a.shares=shares.map(s=>({date:s.shared.slice(0,10),time:shareTime(s.shared)}))
   const note=db.prepare('SELECT data FROM wecom_note WHERE revision=?').get(a.id)
   if(note)a.wecomNote=JSON.parse(note.data)
  }
  if(Array.isArray(a.context.work_revisions)&&a.context.source_key?.startsWith('douyin-digest:')){
   const byRevision=db.prepare("SELECT r.id,json_extract(r.data,'$.title') AS title FROM revision r JOIN visible v ON v.slug=r.slug WHERE r.id=?")
   a.douyinWorks=a.context.work_revisions.filter(id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id))
    .map(id=>byRevision.get(id)).filter(Boolean)
  }
  a.stories=stories(a)
  a.edition=params.get('edition')
  a.versions=db.prepare('SELECT id,created,changes FROM revision WHERE slug=? ORDER BY rowid DESC').all(a.slug)
  if((!a.complete||a.grade==='partial')&&a.id===a.current)a.folder=destination(a.slug,a.id)
  if(!exact&&a.context.source_key)a.receipts.push(...rows.filter(b=>b.slug!==a.slug&&b.context.source_key===a.context.source_key).map(b=>({source_label:b.context.source_label,forwarded_at:b.context.forwarded_at,href:'/'+b.id+'.html'})))
  return {...props,name:'read',a}
 }
 props.pending=[...rows].filter(a=>!a.complete||a.grade==='partial').sort((a,b)=>Number(!!a.legacy)-Number(!!b.legacy)||b.created.localeCompare(a.created))
 props.current=[...rows].sort((a,b)=>Number(a.read)-Number(b.read)||b.created.localeCompare(a.created))
 props.resumeItems=[...rows]
  .filter(a=>a.complete&&a.grade!=='partial'&&!a.read&&a.progress)
  .sort((a,b)=>String(b.progress.created).localeCompare(String(a.progress.created)))
  .slice(0,3)
 if(name==='index'){
  props.editorial=loadLatestEditorial(db)
  props.sources=dailySources(db,params.get('day'),today)
  props.inspect=params.get('inspect')==='1'
 }
 props.stories=rows.flatMap(a=>{const old=history.get(a.slug)||a;return stories(old).map(s=>({...s,article:old.id}))}).sort((a,b)=>String(b.date).localeCompare(String(a.date)))
 props.jobs=db.prepare("SELECT id,status,stage,progress,reason,error_code,missing_json,result_revision,duplicate_of_revision,size_bytes,source_channel,created,updated,filename FROM job WHERE status!='done' AND (target IS NULL OR target IN (SELECT slug FROM visible) OR status IN ('failed','review')) ORDER BY rowid DESC LIMIT 20").all().map(j=>({...j,filename:String(j.filename||'').split('/').at(-1).replace(/^[a-f0-9]{48}-/,'')}))
 props.drop=home+'/Drop-in'
 props.later=params.get('view')==='later'
 return props
}
export async function render(db,name,params){
 db.exec('BEGIN')
 let props
 try{props=model(db,name,params)}finally{db.exec('COMMIT')}
 const html=await container.renderToString(Page,{props,partial:false})
 if(params.get('inspect')!=='1')return html
 // Keep validation read-only even after following dates, history or citations.
 const doc=parse(html)
 function visit(node){
  const href=node.tagName==='a'&&node.attrs.find(a=>a.name==='href')
  if(href&&/^\/(?![\/\\]|media\/)/.test(href.value)){
   const url=new URL(href.value,'http://localhost')
   url.searchParams.set('inspect','1')
   href.value=url.pathname+url.search+url.hash
  }
  node.childNodes?.forEach(visit)
 }
 visit(doc)
 return serialize(doc)
}
