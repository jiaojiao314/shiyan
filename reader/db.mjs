import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {initSearchSchema,backfillFromReaderDb,INTERNAL_BOTS} from './v3_search.mjs'
import {initEditorialSchema} from './v3_editorial.mjs'
import {cleanMarkdownExcerpt} from './v3_ingest_guard.mjs'
process.umask(0o077)
const configuredRoot=process.env.SHIYAN_HOME
check(configuredRoot&&path.isAbsolute(configuredRoot))
export const root=path.normalize(configuredRoot)
const rootStat=fs.lstatSync(root)
check(root!==path.parse(root).root&&fs.realpathSync(root)===root&&rootStat.isDirectory()
 &&rootStat.uid===process.getuid()&&!(rootStat.mode&0o077))
check(fs.readFileSync(path.join(root,'.shiyan-local'),'utf8')==='shiyan-local-v1\n')
export const home=path.join(root,'reader')
export const key=()=>randomBytes(24).toString('hex')
export const hash=s=>createHash('sha256').update(s).digest('hex')
export const now=()=>new Date().toISOString()
export const day=(date=now())=>new Date(+new Date(date)+28800000).toISOString().slice(0,10)
export function dbOpen(){
 fs.mkdirSync(home,{recursive:true,mode:0o700})
 if(fs.realpathSync(home)!==home) throw Error('请使用非链接私有目录')
 for(const name of ['reader.sqlite','reader.sqlite-shm','reader.sqlite-wal','reader.sqlite-journal']){
  const file=home+'/'+name,stat=fs.lstatSync(file,{throwIfNoEntry:false})
  if(stat)check(stat.isFile()&&stat.nlink===1)
 }
 const db=new DatabaseSync(home+'/reader.sqlite')
 db.exec(`
 PRAGMA foreign_keys=ON;
 PRAGMA busy_timeout=5000;
 PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS source(slug TEXT PRIMARY KEY, first TEXT, current TEXT);
 CREATE TABLE IF NOT EXISTS revision(id TEXT PRIMARY KEY, slug TEXT REFERENCES source, created TEXT, data TEXT, changes TEXT);
 CREATE TABLE IF NOT EXISTS receipt(id TEXT PRIMARY KEY,slug TEXT REFERENCES source, received TEXT, message TEXT, sample INTEGER,revision TEXT REFERENCES revision);
 CREATE TABLE IF NOT EXISTS issue(id TEXT PRIMARY KEY,question TEXT,created TEXT,sample INTEGER);
 CREATE TABLE IF NOT EXISTS annotation(id TEXT PRIMARY KEY, revision TEXT REFERENCES revision, block TEXT, start INTEGER, stop INTEGER, quote TEXT, note TEXT, created TEXT, variant TEXT);
 CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY, issue TEXT REFERENCES issue, annotation TEXT REFERENCES annotation, side TEXT, created TEXT);
 CREATE TABLE IF NOT EXISTS judgment_version(id TEXT PRIMARY KEY,issue TEXT REFERENCES issue, verdict TEXT,scope TEXT,reason TEXT,review TEXT,created TEXT,sample INTEGER);
 CREATE TABLE IF NOT EXISTS publication(slot INTEGER PRIMARY KEY, name TEXT);
 CREATE TABLE IF NOT EXISTS progress(slug TEXT PRIMARY KEY REFERENCES source, block TEXT, created TEXT);
 CREATE TABLE IF NOT EXISTS grant_read(digest TEXT PRIMARY KEY,issue TEXT REFERENCES issue,since TEXT,until TEXT,expires TEXT);
 CREATE TABLE IF NOT EXISTS event(id TEXT PRIMARY KEY,slug TEXT REFERENCES source,context TEXT,link TEXT,legacy INTEGER);
 CREATE INDEX IF NOT EXISTS by_link ON event(link);
 CREATE INDEX IF NOT EXISTS by_source ON event(slug);
 CREATE TABLE IF NOT EXISTS operation(id TEXT PRIMARY KEY,digest TEXT,slug TEXT,revision TEXT,payload TEXT);
 CREATE TABLE IF NOT EXISTS hidden(slug TEXT PRIMARY KEY);
 CREATE VIEW IF NOT EXISTS visible AS SELECT s.* FROM source s WHERE s.slug NOT IN (SELECT slug FROM hidden) AND EXISTS(SELECT 1 FROM event e WHERE s.slug=e.slug);
 CREATE TABLE IF NOT EXISTS files(revision TEXT REFERENCES revision,name TEXT,PRIMARY KEY(revision,name));
 CREATE INDEX IF NOT EXISTS by_name ON files(name);
 CREATE TABLE IF NOT EXISTS wecom_share(event TEXT PRIMARY KEY, slug TEXT NOT NULL REFERENCES source, shared TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS wecom_binding(event TEXT PRIMARY KEY REFERENCES wecom_share, revision TEXT NOT NULL REFERENCES revision, identity TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS wecom_note(revision TEXT PRIMARY KEY REFERENCES revision, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS wecom_window(id INTEGER PRIMARY KEY, start TEXT NOT NULL, until TEXT NOT NULL,
  status TEXT NOT NULL, visible INTEGER NOT NULL, missing INTEGER NOT NULL, undated INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS job(id TEXT PRIMARY KEY,filename TEXT,target TEXT,previous TEXT,status TEXT,reason TEXT,created TEXT);
 CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY,value TEXT);
 CREATE TABLE IF NOT EXISTS reading(slug TEXT PRIMARY KEY REFERENCES source,done INTEGER,created TEXT);
 CREATE TABLE IF NOT EXISTS position(slug TEXT PRIMARY KEY REFERENCES source,revision TEXT,block TEXT,created TEXT);
 CREATE TABLE IF NOT EXISTS search_text(revision TEXT PRIMARY KEY,body TEXT);
 CREATE TABLE IF NOT EXISTS v3_device_token(
  device_id TEXT PRIMARY KEY,
  token_sha TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'inbox',
  created_at TEXT NOT NULL,
  revoked_at TEXT
 );
 CREATE TABLE IF NOT EXISTS v3_item(
  item_id TEXT PRIMARY KEY,
  slug TEXT UNIQUE REFERENCES source(slug),
  content_sha TEXT,
  canonical_url TEXT,
  source_kind TEXT,
  state TEXT NOT NULL CHECK(state IN ('lead','stored','ready','need')),
  reason TEXT NOT NULL,
  missing_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS v3_receipt(
  receipt_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES v3_item(item_id),
  kind TEXT NOT NULL CHECK(kind IN ('url','text','file','receive','dropin')),
  payload_fp TEXT NOT NULL,
  content_sha TEXT,
  note TEXT NOT NULL DEFAULT '',
  raw_meta_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL CHECK(state IN ('lead','stored','ready','need')),
  reason TEXT NOT NULL,
  missing_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(device_id, op_id)
 );
 CREATE TABLE IF NOT EXISTS v3_inbox_job(
  job_id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL REFERENCES v3_receipt(receipt_id),
  item_id TEXT NOT NULL REFERENCES v3_item(item_id),
  status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS v3_ro_bot_token(
  token_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL CHECK(bot_id IN ('reviewer')),
  token_sha TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
 );
 CREATE INDEX IF NOT EXISTS v3_item_sha ON v3_item(content_sha);
 CREATE INDEX IF NOT EXISTS v3_item_url ON v3_item(canonical_url);
 CREATE INDEX IF NOT EXISTS v3_receipt_item ON v3_receipt(item_id);
 CREATE INDEX IF NOT EXISTS v3_job_status ON v3_inbox_job(status);
 CREATE INDEX IF NOT EXISTS v3_ro_bot_token_bot ON v3_ro_bot_token(bot_id);
 `)
 initSearchSchema(db)
 initEditorialSchema(db)
 function ensureCols(table,cols){
  const have=new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name))
  for(const [col,def] of cols){
   if(!have.has(col))db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
  }
 }
 ensureCols('position',[['block_index','INTEGER'],['total_blocks','INTEGER'],['percent','INTEGER'],['excerpt','TEXT']])
 ensureCols('wecom_window',[['audit','TEXT']])
 ensureCols('annotation',[['source_slug','TEXT'],['anchor_kind',"TEXT DEFAULT 'text_span'"],['anchor_json','TEXT'],['previous_anchor_json','TEXT']])
 ensureCols('evidence',[['rationale',"TEXT DEFAULT ''"],['source_slug','TEXT'],['revision_id','TEXT']])
 ensureCols('judgment_version',[['evidence_ids_json',"TEXT DEFAULT '[]'"],['trigger_note',"TEXT DEFAULT ''"]])
 ensureCols('job',[
  ['stage',"TEXT DEFAULT 'queued'"],
  ['progress','INTEGER DEFAULT 0'],
  ['result_revision','TEXT'],
  ['result_slug','TEXT'],
  ['duplicate_of_revision','TEXT'],
  ['error_code','TEXT'],
  ['missing_json',"TEXT DEFAULT '[]'"],
  ['size_bytes','INTEGER'],
  ['source_channel',"TEXT DEFAULT 'web_upload'"],
  ['updated','TEXT'],
 ])
 db.exec(`
  UPDATE annotation SET source_slug=(SELECT r.slug FROM revision r WHERE r.id=annotation.revision) WHERE source_slug IS NULL;
  UPDATE evidence SET
   source_slug=COALESCE(source_slug,(SELECT a.source_slug FROM annotation a WHERE a.id=evidence.annotation)),
   revision_id=COALESCE(revision_id,(SELECT a.revision FROM annotation a WHERE a.id=evidence.annotation))
  WHERE source_slug IS NULL OR revision_id IS NULL;
 `)
 const nowSec=Math.floor(Date.now()/1000)
 const missingRev=db.prepare(`
  SELECT 1 FROM revision r JOIN visible v ON v.slug=r.slug
  WHERE NOT EXISTS (SELECT 1 FROM ev e WHERE e.revision_id=r.id)
  LIMIT 1
 `).get()
 const hiddenActive=db.prepare(`
  SELECT 1 FROM ev e JOIN revision r ON r.id=e.revision_id JOIN hidden h ON h.slug=r.slug
  WHERE e.gone IS NULL LIMIT 1
 `).get()
 const activePermits=db.prepare(`
  SELECT count(*) n FROM permit WHERE issue='shared' AND until_s>? AND bot IN ('reviewer')
 `).get(nowSec)?.n||0
 if(missingRev||hiddenActive||activePermits<INTERNAL_BOTS.length){
  backfillFromReaderDb(db,{issue:'shared',bots:INTERNAL_BOTS,grantBots:true,nowSec})
 }
 return db
}
export function searchBackfill(db){
 return backfillFromReaderDb(db,{issue:'shared',bots:INTERNAL_BOTS,grantBots:true})
}
export function atomic(db,fn){
 db.exec('BEGIN IMMEDIATE')
 try{let r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}
}
export function check(ok){if(!ok)throw Error('invalid')}
function field(v,n=5000){check(typeof v==='string'&&v.trim()&&v.length<=n&&!v.includes('\0'));return v}
export function computeBlockProgress(dataObj,blockId){
 let blocks=Array.isArray(dataObj?.blocks)?dataObj.blocks:[]
 if(dataObj?.douyin){
  const original=blocks.find(b=>b.id===blockId)?.dyOriginal
  blocks=blocks.filter(b=>b.dyOriginal===original)
 }
 const total_blocks=blocks.length
 const idx=blocks.findIndex(b=>b&&b.id===blockId)
 if(idx<0||total_blocks===0)return {block_index:0,total_blocks,percent:0,excerpt:''}
 const block_index=idx+1
 const percent=Math.min(100,Math.max(1,Math.round((block_index/total_blocks)*100)))
 const blk=blocks[idx]
 const rawText=blk.edited||blk.text||blk.raw||blk.caption||''
 const cleaned=cleanMarkdownExcerpt(String(rawText)).replace(/\s+/g,' ').trim()
 const excerpt=cleaned.length>64?cleaned.slice(0,64)+'…':cleaned
 return {block_index,total_blocks,percent,excerpt}
}
export function getIndexStatus(db){
 const queuedLocal=db.prepare("SELECT count(*) n FROM job WHERE status='queued'").get()?.n||0
 const queuedV3=db.prepare("SELECT count(*) n FROM v3_inbox_job WHERE status IN ('queued','running')").get()?.n||0
 const queued_jobs=Number(queuedLocal)+Number(queuedV3)
 const unindexed_revisions=Number(db.prepare(`
  SELECT count(*) n FROM visible s JOIN revision r ON r.id=s.current
  WHERE NOT EXISTS (SELECT 1 FROM ev e WHERE e.revision_id=r.id AND e.gone IS NULL)
 `).get()?.n||0)
 const rows=db.prepare('SELECT r.data FROM visible s JOIN revision r ON r.id=s.current').all()
 let complete_articles=0,pending_articles=0
 for(const row of rows){
  try{
   const d=JSON.parse(row.data)
   if(d.complete&&d.grade!=='partial')complete_articles+=1
   else pending_articles+=1
  }catch{}
 }
 return {
  state:(queued_jobs>0||unindexed_revisions>0)?'indexing':'ready',
  queued_jobs,
  unindexed_revisions,
  indexed_articles:rows.length,
  complete_articles,
  pending_articles,
 }
}
function safeJson(raw,fallback=null){
 if(raw==null||raw==='')return fallback
 if(typeof raw==='object')return raw
 try{return JSON.parse(raw)}catch{return fallback}
}
function fmtTimecodeMs(ms){
 if(typeof ms!=='number'||!Number.isFinite(ms)||ms<0)return '00:00'
 const sec=Math.floor(ms/1000),h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60),s=sec%60
 const mm=String(m).padStart(2,'0'),ss=String(s).padStart(2,'0')
 return h>0?`${String(h).padStart(2,'0')}:${mm}:${ss}`:`${mm}:${ss}`
}
function findRevisionBlock(parsed,blockId){
 const blocks=Array.isArray(parsed?.blocks)?parsed.blocks:[]
 const idx=blocks.findIndex(b=>b&&b.id===blockId)
 if(idx>=0)return {block:blocks[idx],index:idx,source:'blocks'}
 const lv=parsed?.long_video
 if(lv){
  const utts=Array.isArray(lv.utterances)?lv.utterances:[]
  const ui=utts.findIndex(u=>u&&u.block_id===blockId)
  if(ui>=0)return {block:utts[ui],index:ui,source:'lv_utterance'}
  const frames=Array.isArray(lv.frames)?lv.frames:[]
  const fi=frames.findIndex(f=>f&&f.frame_id===blockId)
  if(fi>=0)return {block:frames[fi],index:fi,source:'lv_frame'}
 }
 return null
}
function normalizeAnchorInput(parsed,r,x){
 const kind=x.anchor_kind||'text_span'
 check(['text_span','pdf_page','media_ms'].includes(kind))
 const incoming=safeJson(x.anchor_json,{})||{}
 const found=findRevisionBlock(parsed,x.block)
 check(found)
 const b=found.block
 if(kind==='text_span'){
  const variant=x.variant||'text'
  check(['text','raw','edited'].includes(variant))
  const s=String(b[variant]||b.text||'')
  const q=field(x.quote,20000)
  check(Number.isInteger(x.start)&&Number.isInteger(x.stop)&&x.start>=0&&x.stop<=s.length&&s.slice(x.start,x.stop)===q)
  const context_before=typeof incoming.context_before==='string'?incoming.context_before.slice(-80):s.slice(Math.max(0,x.start-40),x.start)
  const context_after=typeof incoming.context_after==='string'?incoming.context_after.slice(0,80):s.slice(x.stop,Math.min(s.length,x.stop+40))
  return {
   anchor_kind:'text_span',
   variant,
   start:x.start,
   stop:x.stop,
   quote:q,
   anchor:{
    type:'text_span',
    source_slug:r.slug,
    revision_id:x.revision,
    block_id:x.block,
    variant,
    start:x.start,
    stop:x.stop,
    quote:q,
    context_before,
    context_after,
   },
  }
 }
 if(kind==='pdf_page'){
  const pageNum=Number(incoming.page_number??b.page)
  check(Number.isInteger(pageNum)&&pageNum>0)
  const variant=x.variant||'text'
  check(['text','raw','edited'].includes(variant))
  const s=String(b[variant]||b.text||'')
  const q=field(x.quote||s.slice(0,140)||`第 ${pageNum} 页`,20000)
  const start=Number.isInteger(x.start)?x.start:0
  const stop=Number.isInteger(x.stop)?x.stop:0
  if(stop>start&&s.length>=stop){
   check(start>=0&&s.slice(start,stop)===q)
  }
  const region_index=Number.isInteger(incoming.region_index)?incoming.region_index:null
  const bbox=Array.isArray(incoming.bbox)&&incoming.bbox.length===4?incoming.bbox.map(Number):null
  const context_before=typeof incoming.context_before==='string'?incoming.context_before.slice(-80):(start>0?s.slice(Math.max(0,start-40),start):'')
  const context_after=typeof incoming.context_after==='string'?incoming.context_after.slice(0,80):(stop>0&&stop<s.length?s.slice(stop,Math.min(s.length,stop+40)):'')
  return {
   anchor_kind:'pdf_page',
   variant,
   start,
   stop,
   quote:q,
   anchor:{
    type:'pdf_page',
    source_slug:r.slug,
    revision_id:x.revision,
    block_id:x.block,
    page_number:pageNum,
    region_index,
    bbox,
    quote:q,
    context_before,
    context_after,
   },
  }
 }
 // media_ms
 const rawStartMs=incoming.start_ms??(b.start_ms!=null?b.start_ms:(b.pts_ms!=null?b.pts_ms:(b.start!=null?Math.round(Number(b.start)*1000):NaN)))
 const start_ms=Math.round(Number(rawStartMs))
 check(Number.isFinite(start_ms)&&start_ms>=0)
 const rawEndMs=incoming.end_ms??(b.end_ms!=null?b.end_ms:(b.end!=null?Math.round(Number(b.end)*1000):null))
 const end_ms=rawEndMs!=null&&Number.isFinite(Number(rawEndMs))?Math.round(Number(rawEndMs)):null
 if(end_ms!=null)check(end_ms>=start_ms)
 const timecode_label=typeof incoming.timecode_label==='string'&&incoming.timecode_label.trim()?incoming.timecode_label.trim().slice(0,32):fmtTimecodeMs(start_ms)
 const fallbackQuote=String(b.text||b.ocr_text||b.caption||`时点 ${timecode_label}`).trim()
 const q=field(x.quote||fallbackQuote,20000)
 return {
  anchor_kind:'media_ms',
  variant:x.variant||'text',
  start:0,
  stop:0,
  quote:q,
  anchor:{
   type:'media_ms',
   source_slug:r.slug,
   revision_id:x.revision,
   block_id:x.block,
   utterance_id:incoming.utterance_id||(found.source==='lv_utterance'?x.block:null),
   frame_id:incoming.frame_id||(found.source==='lv_frame'?x.block:null),
   start_ms,
   end_ms,
   timecode_label,
   quote:q,
  },
 }
}
export function evaluateAnchorHealth(db,mark,cache=null){
 const c=cache||{rev:new Map(),src:new Map(),hidden:new Set(db.prepare('SELECT slug FROM hidden').all().map(r=>r.slug))}
 const getRev=id=>{
  if(!id)return null
  if(!c.rev.has(id)){
   const row=db.prepare('SELECT id,slug,created,data FROM revision WHERE id=?').get(id)
   c.rev.set(id,row?{...row,parsed:safeJson(row.data,{})}:null)
  }
  return c.rev.get(id)
 }
 const getSrc=slug=>{
  if(!slug)return null
  if(!c.src.has(slug)){
   c.src.set(slug,db.prepare('SELECT slug,first,current FROM source WHERE slug=?').get(slug)||null)
  }
  return c.src.get(slug)
 }
 const revRow=getRev(mark.revision)
 const slug=mark.source_slug||revRow?.slug||null
 const srcRow=getSrc(slug)
 const anchorKind=mark.anchor_kind||'text_span'
 const anchor=safeJson(mark.anchor_json,null)
 const kindLabels={article:'网页',pdf:'PDF',video:'视频',audio:'音频',text:'文本'}
 const makeLocator=(parsed)=>{
  if(anchorKind==='pdf_page'){
   const pg=anchor?.page_number
   return pg?`PDF · 第 ${pg} 页`:'PDF 原页'
  }
  if(anchorKind==='media_ms'){
   const lbl=anchor?.timecode_label||(anchor?.start_ms!=null?fmtTimecodeMs(anchor.start_ms):'')
   const prefix=parsed?.kind==='audio'?'音频':'视频'
   return lbl?`${prefix} · ${lbl}`:prefix
  }
  const blocks=Array.isArray(parsed?.blocks)?parsed.blocks:[]
  const idx=blocks.findIndex(b=>b&&b.id===mark.block)
  const prefix=kindLabels[parsed?.kind]||'原文'
  return idx>=0?`${prefix} · 第 ${idx+1} 段`:`${prefix} · ${mark.block||'正文'}`
 }
 if(!slug||!srcRow||c.hidden.has(slug)||!revRow){
  return {
   status:'source_missing',
   reason:'原件已缺失或已撤回，无法回跳原文',
   old_revision_id:mark.revision,
   current_revision_id:null,
   old_has_snapshot:false,
   current_has_quote:false,
   locator_label:makeLocator(revRow?.parsed),
   supply_href:null,
  }
 }
 const revData=revRow.parsed
 const curRow=getRev(srcRow.current)
 const curData=curRow?.parsed||null
 const locator_label=makeLocator(revData)
 const hasBody=Boolean(revData.blocks?.length||revData.long_video?.utterances?.length||revData.long_video?.frames?.length)
 if(!revData.complete&&!hasBody){
  return {
   status:'source_missing',
   reason:'原件尚未补齐正文，暂无可核验段落',
   old_revision_id:mark.revision,
   current_revision_id:srcRow.current,
   old_has_snapshot:Boolean(revData.snapshot),
   current_has_quote:false,
   locator_label,
   supply_href:'/'+srcRow.current+'.html#supply',
  }
 }
 const validateOnData=(parsed)=>{
  if(!parsed)return {ok:false,reason:'目标版本正文不可读'}
  const found=findRevisionBlock(parsed,mark.block)
  if(anchorKind==='pdf_page'){
   const pageNum=Number(anchor?.page_number||0)
   const blocks=Array.isArray(parsed.blocks)?parsed.blocks:[]
   const pageBlock=(found&&found.block)||(pageNum?blocks.find(b=>b.type==='page'&&Number(b.page)===pageNum):null)
   if(!pageBlock)return {ok:false,reason:`PDF 第 ${pageNum||'?'} 页在新/当前版本中不存在`}
   if(mark.stop>mark.start&&pageBlock.text&&!String(pageBlock.text).includes(mark.quote)){
    return {ok:false,reason:'原 PDF 页内摘录文本已变化，需重新定位'}
   }
   return {ok:true}
  }
  if(anchorKind==='media_ms'){
   const startMs=Number(anchor?.start_ms)
   if(!Number.isFinite(startMs)||startMs<0)return {ok:false,reason:'音视频时间戳无效'}
   const lv=parsed.long_video
   if(lv){
    const utts=Array.isArray(lv.utterances)?lv.utterances:[]
    const frames=Array.isArray(lv.frames)?lv.frames:[]
    const maxMs=Math.max(0,...utts.map(u=>Number(u.end_ms||u.start_ms||0)),...frames.map(f=>Number(f.pts_ms||0)))
    if(!found&&(maxMs>0&&startMs>maxMs+2000))return {ok:false,reason:'音视频时间戳超出当前原片时长或片段已移除'}
    if(!found&&!utts.length&&!frames.length)return {ok:false,reason:'当前版本缺少音视频逐字稿与画面锚点'}
    return {ok:true}
   }
   const cues=(parsed.blocks||[]).filter(b=>b.type==='cue'||b.start!=null)
   const maxCueMs=Math.max(0,...cues.map(b=>Math.round(Number(b.end??b.start??0)*1000)))
   if(!found&&maxCueMs>0&&startMs>maxCueMs+2000)return {ok:false,reason:'音视频时间戳超出当前原片时长'}
   if(!found&&!cues.length)return {ok:false,reason:'当前版本缺少对应音视频片段'}
   return {ok:true}
  }
  // text_span
  if(!found)return {ok:false,reason:'原定位段落在当前版本中不存在'}
  const b=found.block
  const s=String(b[mark.variant||'text']||b.text||'')
  if(!mark.quote||!s.includes(mark.quote))return {ok:false,reason:'原定位段落内容已变动，无法精确匹配原引文'}
  return {ok:true}
 }
 const quoteExistsInData=(parsed)=>{
  if(!parsed||!mark.quote)return false
  const blocks=Array.isArray(parsed.blocks)?parsed.blocks:[]
  if(blocks.some(b=>['text','raw','edited','caption'].some(k=>typeof b[k]==='string'&&b[k].includes(mark.quote))))return true
  const utts=parsed.long_video?.utterances||[]
  return utts.some(u=>typeof u.text==='string'&&u.text.includes(mark.quote))
 }
 if(srcRow.current!==mark.revision){
  const curHasQuote=quoteExistsInData(curData)
  return {
   status:'revision_changed',
   reason:curHasQuote?'原件已换版（新版正文仍包含原引文，可一键查看或重新定位）':'原件已换版，新版正文未直接匹配到原引文，可回看旧版或手动重新定位',
   old_revision_id:mark.revision,
   current_revision_id:srcRow.current,
   old_has_snapshot:Boolean(revData.snapshot||hasBody),
   current_has_quote:curHasQuote,
   locator_label,
   supply_href:(!curData?.complete||curData?.grade==='partial')?'/'+srcRow.current+'.html#supply':null,
  }
 }
 const checkRes=validateOnData(revData)
 if(!checkRes.ok){
  return {
   status:'anchor_broken',
   reason:checkRes.reason,
   old_revision_id:mark.revision,
   current_revision_id:srcRow.current,
   old_has_snapshot:Boolean(revData.snapshot||hasBody),
   current_has_quote:quoteExistsInData(curData),
   locator_label,
   supply_href:(!revData.complete||revData.grade==='partial')?'/'+srcRow.current+'.html#supply':null,
  }
 }
 return {
  status:'valid',
  reason:'原件与锚点有效',
  old_revision_id:mark.revision,
  current_revision_id:srcRow.current,
  old_has_snapshot:Boolean(revData.snapshot||hasBody),
  current_has_quote:true,
  locator_label,
  supply_href:null,
 }
}
export function record(db,x){
 const t=now(),id=key()
 if(x.action==='issue'){
  db.prepare('INSERT INTO issue VALUES(?,?,?,?)').run(id,field(x.question,180),t,0)
  return id
 }
 if(x.action==='judge'){
  const issueId=field(x.issue)
  check(db.prepare('SELECT 1 FROM issue WHERE id=?').get(issueId))
  const evIds=Array.isArray(x.evidence_ids)
   ?x.evidence_ids.filter(v=>typeof v==='string'&&v.trim()&&v.length<=64&&!v.includes('\0')).slice(0,50)
   :[]
  const triggerNote=typeof x.trigger_note==='string'&&x.trigger_note.trim()?field(x.trigger_note,1000):''
  db.prepare('INSERT INTO judgment_version(id,issue,verdict,scope,reason,review,created,sample,evidence_ids_json,trigger_note) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(id,issueId,...['verdict','scope','reason','review'].map(k=>field(x[k])),t,0,JSON.stringify(evIds),triggerNote)
  return id
 }
 if(x.action==='read'){
  let targetSlug=x.slug
  if(!targetSlug&&x.revision){
   targetSlug=db.prepare('SELECT slug FROM revision WHERE id=? AND slug IN (SELECT slug FROM visible)').get(field(x.revision))?.slug
  }
  check(typeof x.done==='boolean'&&targetSlug&&db.prepare('SELECT 1 FROM visible WHERE slug=?').get(targetSlug))
  db.prepare('INSERT OR REPLACE INTO reading VALUES(?,?,?)').run(targetSlug,+x.done,t)
  return id
 }
 if(x.action==='link_evidence'){
  const annId=field(x.annotation)
  const ann=db.prepare('SELECT a.id,a.revision,a.source_slug,r.slug FROM annotation a LEFT JOIN revision r ON r.id=a.revision WHERE a.id=?').get(annId)
  const slug=ann?.source_slug||ann?.slug
  check(ann&&slug&&db.prepare('SELECT 1 FROM visible WHERE slug=?').get(slug))
  check(['pro','con','context'].includes(x.side))
  let issueId=x.issue?field(x.issue):null
  if(!issueId&&x.new_issue_question){
   issueId=key()
   db.prepare('INSERT INTO issue VALUES(?,?,?,?)').run(issueId,field(x.new_issue_question,180),t,0)
  }
  check(issueId&&db.prepare('SELECT 1 FROM issue WHERE id=?').get(issueId))
  const rationale=typeof x.rationale==='string'&&x.rationale.trim()?field(x.rationale,1000):''
  db.prepare('INSERT INTO evidence(id,issue,annotation,side,created,rationale,source_slug,revision_id) VALUES(?,?,?,?,?,?,?,?)')
   .run(id,issueId,annId,x.side,t,rationale,slug,ann.revision)
  return id
 }
 if(x.action==='relocate_anchor'){
  const annId=field(x.annotation)
  const existing=db.prepare('SELECT * FROM annotation WHERE id=?').get(annId)
  check(existing)
  const r=db.prepare('SELECT data,slug FROM revision WHERE id=? AND slug IN (SELECT slug FROM visible)').get(field(x.revision))
  check(r)
  const parsed=JSON.parse(r.data)
  const norm=normalizeAnchorInput(parsed,r,x)
  const prevHistory=safeJson(existing.previous_anchor_json,[])
  const prevArr=Array.isArray(prevHistory)?prevHistory:(prevHistory?[prevHistory]:[])
  const oldSnap=safeJson(existing.anchor_json,null)||{
   type:existing.anchor_kind||'text_span',
   source_slug:existing.source_slug||r.slug,
   revision_id:existing.revision,
   block_id:existing.block,
   variant:existing.variant||'text',
   start:existing.start,
   stop:existing.stop,
   quote:existing.quote,
  }
  prevArr.push({...oldSnap,relocated_at:t})
  db.prepare(`
   UPDATE annotation
   SET revision=?,block=?,start=?,stop=?,quote=?,variant=?,source_slug=?,anchor_kind=?,anchor_json=?,previous_anchor_json=?
   WHERE id=?
  `).run(x.revision,x.block,norm.start,norm.stop,norm.quote,norm.variant,r.slug,norm.anchor_kind,JSON.stringify(norm.anchor),JSON.stringify(prevArr),annId)
  db.prepare('UPDATE evidence SET source_slug=?,revision_id=? WHERE annotation=?').run(r.slug,x.revision,annId)
  return annId
 }
 const r=db.prepare('SELECT data,slug FROM revision WHERE id=? AND slug IN (SELECT slug FROM visible)').get(field(x.revision))
 check(r)
 const parsed=JSON.parse(r.data)
 if(x.action==='progress'){
  const b=parsed.blocks.find(b=>b.id===x.block)
  check(b)
  const meta=computeBlockProgress(parsed,b.id)
  db.prepare('INSERT OR REPLACE INTO position(slug,revision,block,created,block_index,total_blocks,percent,excerpt) VALUES(?,?,?,?,?,?,?,?)')
   .run(r.slug,x.revision,b.id,t,meta.block_index,meta.total_blocks,meta.percent,meta.excerpt)
  return id
 }
 check(x.action==='mark')
 const norm=normalizeAnchorInput(parsed,r,x)
 db.prepare('INSERT INTO annotation(id,revision,block,start,stop,quote,note,created,variant,source_slug,anchor_kind,anchor_json,previous_anchor_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)')
  .run(id,x.revision,x.block,norm.start,norm.stop,norm.quote,x.note?field(x.note):'',t,norm.variant,r.slug,norm.anchor_kind,JSON.stringify(norm.anchor))
 if(x.issue||x.new_issue_question){
  check(['pro','con','context'].includes(x.side))
  let issueId=x.issue?field(x.issue):null
  if(!issueId&&x.new_issue_question){
   issueId=key()
   db.prepare('INSERT INTO issue VALUES(?,?,?,?)').run(issueId,field(x.new_issue_question,180),t,0)
  }
  check(issueId&&db.prepare('SELECT 1 FROM issue WHERE id=?').get(issueId))
  const rationale=typeof x.rationale==='string'&&x.rationale.trim()?field(x.rationale,1000):''
  db.prepare('INSERT INTO evidence(id,issue,annotation,side,created,rationale,source_slug,revision_id) VALUES(?,?,?,?,?,?,?,?)')
   .run(key(),issueId,id,x.side,t,rationale,r.slug,x.revision)
 }
 return id
}
export function state(db){
 const rows=q=>db.prepare(q).all()
 const progressRows=rows(`
  SELECT p.slug,p.revision,p.block,p.created,p.block_index,p.total_blocks,p.percent,p.excerpt,
   r.data,d.done
  FROM position p
  JOIN visible s ON p.slug=s.slug
  JOIN revision r ON r.id=p.revision
  LEFT JOIN reading d ON d.slug=p.slug
  ORDER BY p.created DESC
 `).map(row=>{
  const a=JSON.parse(row.data)
  const computed=row.block_index==null||row.total_blocks==null||row.percent==null
   ?computeBlockProgress(a,row.block)
   :{block_index:Number(row.block_index),total_blocks:Number(row.total_blocks),percent:Number(row.percent),excerpt:row.excerpt||''}
  const complete=Boolean(a.complete&&a.grade!=='partial')
  return {
   slug:row.slug,
   revision:row.revision,
   block:row.block,
   created:row.created,
   title:a.title,
   author:a.author||a.context?.source_label||a.context?.legacy?.author||'',
   kind:a.kind||'article',
   complete,
   read:Boolean(row.done),
   block_index:computed.block_index,
   total_blocks:computed.total_blocks,
   percent:computed.percent,
   block_preview:row.excerpt||computed.excerpt,
   href:'/'+row.revision+'.html#block-'+encodeURIComponent(row.block),
  }
 })
 const healthCache={rev:new Map(),src:new Map(),hidden:new Set(rows('SELECT slug FROM hidden').map(r=>r.slug))}
 const marksRows=rows(`
  SELECT a.*,
   COALESCE(a.source_slug,r.slug) slug,
   json_extract(r.data,'$.title') title,
   COALESCE(json_extract(r.data,'$.author'),json_extract(r.data,'$.context.source_label'),'') author,
   COALESCE(json_extract(r.data,'$.kind'),'article') kind,
   e.issue,e.side,e.id evidence,COALESCE(e.rationale,'') rationale
  FROM annotation a
  LEFT JOIN revision r ON r.id=a.revision
  LEFT JOIN evidence e ON e.annotation=a.id
  LEFT JOIN issue i ON i.id=e.issue
  WHERE (r.slug IN (SELECT slug FROM visible) OR e.id IS NOT NULL)
   AND coalesce(i.sample,0)=0
  ORDER BY a.rowid DESC
 `).map(m=>{
  const health=evaluateAnchorHealth(db,m,healthCache)
  return {
   ...m,
   title:m.title||'原件已缺失',
   anchor_kind:m.anchor_kind||'text_span',
   anchor:safeJson(m.anchor_json,null),
   previous_anchor:safeJson(m.previous_anchor_json,null),
   anchor_health:health,
  }
 })
 const versionRows=rows('SELECT * FROM judgment_version WHERE sample=0 ORDER BY rowid DESC').map(v=>({
  ...v,
  evidence_ids:safeJson(v.evidence_ids_json,[]),
  trigger_note:v.trigger_note||'',
 }))
 return {
 issues:rows('SELECT * FROM issue WHERE sample=0 ORDER BY rowid DESC'),
 versions:versionRows,
 marks:marksRows,
 progress:progressRows,
 reading:rows('SELECT * FROM reading JOIN visible USING(slug)'),
 index_status:getIndexStatus(db),
 today:day()
 }
}
export function iso(s){check(typeof s==='string'&&new Date(s).toISOString()===s);return s}
export function query(db,token,method,p){
 const g=db.prepare('SELECT * FROM grant_read WHERE digest=?').get(hash(token))
 const at=iso(p.get('as_of'))
 check(g&&g.issue===p.get('issue')&&now()<g.expires&&at>=g.since&&at<=g.until&&at<=now())
 const args=[g.issue,g.since,at]
 if(method==='get_judgment')return db.prepare('SELECT verdict,scope,reason,review,created,sample FROM judgment_version WHERE sample=0 AND issue=? AND created BETWEEN ? AND ? ORDER BY rowid DESC LIMIT 1').get(...args)||null
 const sql='SELECT e.id,e.side,e.created,a.quote FROM evidence e JOIN annotation a ON a.id=e.annotation JOIN revision r ON r.id=a.revision JOIN visible s ON s.slug=r.slug WHERE e.issue=? AND e.created BETWEEN ? AND ?'
 if(method==='get_evidence')return db.prepare(sql+' AND e.id=?').get(...args,field(p.get('id')))||null
 check(method==='search')
 return db.prepare(sql+' AND instr(a.quote,?)>0 ORDER BY e.rowid DESC LIMIT 50').all(...args,field(p.get('query'),100))
}
