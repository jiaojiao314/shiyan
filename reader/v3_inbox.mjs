import {fileURLToPath} from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {randomBytes,randomUUID} from 'node:crypto'
import {parse,serialize} from 'parse5'
import {home,hash,now,atomic,check} from './db.mjs'
import {folder,safe,digest,convert} from './build.mjs'
import {syncRevisionToEv} from './v3_search.mjs'
import {
 OP_ID_RE,
 MAX_JSON_BYTES,
 V3Error,
 parseStrictJson,
 decodeUtf8Strict,
 validateJsonSubmission,
 parseMultipartSubmission,
 inspectUploadedFile,
 safeFetchWithRedirects,
 canonicalizeUrl,
 cleanMarkdownExcerpt,
} from './v3_ingest_guard.mjs'

export const V3_STATES=new Set(['lead','stored','ready','need'])
export const V3_REASONS=new Set([
 'queued','extracting','verified','card_only','auth_required',
 'expired','missing_media','unreadable','incomplete','blocked',
])

const VERIFICATION_RE=/环境异常|完成验证|访问验证|人机验证|安全验证|滑块验证|拖动(?:下方)?滑块|向右滑动(?:完成)?(?:拼图|验证)?|拼图验证|行为验证|请输入验证码|验证后(?:即可)?继续|请在微信客户端打开|请在微信中打开|访问过于频繁|操作频繁|请求过于频繁|verify you are human|just a moment|checking your browser|attention required|captcha|wappoc_appmsgcaptcha|secitptpage|请先登录|登录后查看|扫码登录|立即登录|login required|sign in to continue/i
const VERIFY_URL_RE=/wappoc_appmsgcaptcha|secitptpage|waf_verify|captcha|challenge/i
const VERIFY_NODE_IDS=new Set(['captcha','js_verify','verify_container','challenge-form','cf-challenge-running','nc_1_n1z'])
const VERIFY_NODE_CLASSES=/\b(?:g-recaptcha|h-captcha|cf-turnstile|geetest_holder|tcaptcha-transform|yidun_popup)\b/i
const LOGIN_PATH_RE=/\/(?:login|signin|passport|auth|verify|captcha|challenge)(?:[/?#]|$)/i
const INCOMPLETE_RE=/阅读全文|展开全文|前往(?:客户端|app)查看完整|仅显示开头|试读结束|完整内容请|data-incomplete\s*=\s*["']?true/i

const NON_CONTENT_TAGS=new Set(['style','script','noscript','template','svg','math','iframe','object','embed','applet'])

// Parse HTML with parse5, strip <style>/<script>/<noscript>/comments, decode entities,
// and scan full title + body text + known verification widgets (no raw 4000-byte slice bypass).
export function isVerificationOrLoginHtml(rawHtml,sourceUrl=''){
 if(sourceUrl&&VERIFY_URL_RE.test(sourceUrl))return true
 if(typeof rawHtml!=='string'||!rawHtml)return false
 const doc=parse(rawHtml)
 let hasVerifyWidget=false
 let titleText=''
 const bodyParts=[]
 function walk(node,inTitle=false){
  if(!node||hasVerifyWidget)return
  if(node.nodeName==='#comment')return
  if(node.nodeName==='#text'){
   const val=node.value||''
   if(inTitle)titleText+=' '+val
   else bodyParts.push(val)
   return
  }
  const tag=(node.tagName||'').toLowerCase()
  if(NON_CONTENT_TAGS.has(tag))return
  for(const a of node.attrs||[]){
   const name=a.name.toLowerCase()
   if(name==='id'&&VERIFY_NODE_IDS.has(a.value.toLowerCase())){hasVerifyWidget=true;return}
   if(name==='class'&&VERIFY_NODE_CLASSES.test(a.value)){hasVerifyWidget=true;return}
  }
  const nextTitle=inTitle||tag==='title'
  for(const c of node.childNodes||[])walk(c,nextTitle)
 }
 walk(doc,false)
 if(hasVerifyWidget)return true
 const fullText=(titleText+' '+bodyParts.join(' ')).replace(/\s+/g,' ').trim()
 return VERIFICATION_RE.test(fullText)
}

export function initV3Schema(db){
 db.exec(`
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
 CREATE INDEX IF NOT EXISTS v3_item_sha ON v3_item(content_sha);
 CREATE INDEX IF NOT EXISTS v3_item_url ON v3_item(canonical_url);
 CREATE INDEX IF NOT EXISTS v3_receipt_item ON v3_receipt(item_id);
 CREATE INDEX IF NOT EXISTS v3_job_status ON v3_inbox_job(status);
 `)
}

// Device Bearer Token Management
export function createDeviceToken(db,{deviceId,label,scope='inbox'}){
 if(typeof deviceId!=='string'||!/^[A-Za-z0-9._-]{2,64}$/.test(deviceId)){
  throw new V3Error('INVALID_INPUT',null,'invalid device_id')
 }
 if(typeof label!=='string'||!label.trim()||label.length>120){
  throw new V3Error('INVALID_INPUT',null,'invalid label')
 }
 if(typeof scope!=='string'||!['inbox','*'].includes(scope)){
  throw new V3Error('INVALID_INPUT',null,'invalid scope')
 }
 const token='sy_'+randomBytes(24).toString('hex')
 const tokenSha=hash(token)
 const createdAt=now()
 atomic(db,()=>{
  db.prepare(`INSERT INTO v3_device_token(device_id,token_sha,label,scope,created_at,revoked_at)
   VALUES(?,?,?,?,?,NULL)
   ON CONFLICT(device_id) DO UPDATE SET token_sha=excluded.token_sha,label=excluded.label,scope=excluded.scope,created_at=excluded.created_at,revoked_at=NULL`)
   .run(deviceId,tokenSha,label.trim(),scope,createdAt)
 })
 return {device_id:deviceId,label:label.trim(),scope,token,created_at:createdAt}
}

export function listDeviceTokens(db){
 return db.prepare('SELECT device_id,label,scope,created_at,revoked_at FROM v3_device_token ORDER BY created_at DESC').all()
}

export function revokeDeviceToken(db,deviceId){
 const t=now()
 const r=db.prepare('UPDATE v3_device_token SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL').run(t,deviceId)
 return {device_id:deviceId,revoked:r.changes>0,revoked_at:r.changes>0?t:null}
}

export function authenticateDevice(db,req,requiredScope='inbox'){
 const auth=req.headers.authorization
 if(typeof auth!=='string'||!auth.startsWith('Bearer ')){
  throw new V3Error('UNAUTHORIZED',null,'missing bearer token')
 }
 const token=auth.slice(7).trim()
 if(!token||token.length<16||token.length>200||/\s/.test(token)){
  throw new V3Error('UNAUTHORIZED',null,'malformed bearer token')
 }
 const row=db.prepare('SELECT device_id,label,scope,revoked_at FROM v3_device_token WHERE token_sha=?').get(hash(token))
 if(!row||row.revoked_at){
  throw new V3Error('UNAUTHORIZED',null,'invalid or revoked token')
 }
 if(row.scope!==requiredScope&&row.scope!=='*'){
  throw new V3Error('FORBIDDEN',null,'insufficient token scope')
 }
 return {device_id:row.device_id,label:row.label,scope:row.scope}
}

// Atomic content-addressed media storage
export function storeMediaBuffer(buf,ext){
 const sha=hash(buf)
 const cleanExt=ext.startsWith('.')?ext.toLowerCase():'.'+ext.toLowerCase()
 const rel='media/'+sha+cleanExt
 const dest=path.join(home,rel)
 folder(path.join(home,'media'))
 if(fs.existsSync(dest)){
  check(digest(dest)===sha)
  return {rel,sha}
 }
 const tmp=path.join(home,'media','.'+randomBytes(16).toString('hex'))
 try{
  fs.writeFileSync(tmp,buf,{flag:'wx',mode:0o600})
  check(digest(tmp)===sha)
  fs.renameSync(tmp,dest)
 }catch(e){
  try{fs.rmSync(tmp,{force:true})}catch{}
  throw e
 }
 return {rel,sha}
}

export function storeMediaTempFile(tmpPath,expectedSha,ext){
 const cleanExt=ext.startsWith('.')?ext.toLowerCase():'.'+ext.toLowerCase()
 const rel='media/'+expectedSha+cleanExt
 const dest=path.join(home,rel)
 folder(path.join(home,'media'))
 if(fs.existsSync(dest)){
  check(digest(dest)===expectedSha)
  try{fs.rmSync(tmpPath,{force:true})}catch{}
  return {rel,sha:expectedSha}
 }
 check(digest(tmpPath)===expectedSha)
 fs.chmodSync(tmpPath,0o600)
 fs.renameSync(tmpPath,dest)
 return {rel,sha:expectedSha}
}

function normalizeMissing(state,missing){
 const arr=Array.isArray(missing)?missing.map(s=>String(s).trim()).filter(Boolean).slice(0,30).map(s=>s.slice(0,120)):[]
 if(state==='ready')return []
 if(state==='need'&&!arr.length)return ['原件或内容未完整提取，需人工补件']
 return arr
}

export function formatReceiptResponse(row){
 const missing=normalizeMissing(row.state,typeof row.missing_json==='string'?JSON.parse(row.missing_json):row.missing)
 return {
  op_id:row.op_id,
  receipt_id:row.receipt_id,
  item_id:row.item_id,
  version:Number(row.version),
  state:row.state,
  reason:row.reason,
  missing,
  updated_at:row.updated_at,
 }
}

function buildSearchBody(data){
 const parts=[data.title||'']
 for(const b of data.blocks||[]){
  for(const k of ['text','raw','edited','caption']){
   if(typeof b[k]==='string'&&b[k])parts.push(b[k])
  }
 }
 return parts.join('\n')
}

function upsertSourceRevision(db,{slug,data,action,url='',files=[]}){
 const t=now()
 const prev=db.prepare('SELECT current FROM source WHERE slug=?').get(slug)?.current||null
 const revId=hash(JSON.stringify([slug,prev,action,t,randomBytes(8).toString('hex')]))
 db.prepare('INSERT INTO source VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,t,revId)
 db.prepare('INSERT INTO revision VALUES(?,?,?,?,?)').run(revId,slug,t,JSON.stringify(data),action)
 db.prepare('INSERT INTO event VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET context=excluded.context,link=excluded.link')
  .run(slug,slug,JSON.stringify(data.context||{}),url||'',null)
 db.prepare('INSERT INTO search_text VALUES(?,?)').run(revId,buildSearchBody(data))
 for(const f of files){
  if(f)db.prepare('INSERT OR IGNORE INTO files VALUES(?,?)').run(revId,f)
 }
 syncRevisionToEv(db,{slug,revisionId:revId,created:t,data,issue:'shared'})
 return revId
}

function computePayloadFp(submission){
 if(submission.kind==='url'){
  return hash(JSON.stringify({kind:'url',note:submission.note||'',url:submission.url}))
 }
 if(submission.kind==='text'){
  return hash(JSON.stringify({kind:'text',note:submission.note||'',text:submission.text}))
 }
 if(submission.kind==='file'){
  return hash(JSON.stringify({content_sha:submission.file.sha256,kind:'file',note:submission.note||''}))
 }
 throw new V3Error('INVALID_INPUT',submission.op_id||null,'unknown kind')
}

function isLeadCardText(text){
 const firstLine=String(text||'').replace(/^\uFEFF/,'').split(/\r?\n/).find(l=>l.trim().length>0)||''
 return firstLine.trim().startsWith('[线索卡]')
}

// Parse plain text / Markdown into reader blocks preserving tables, headings, code, and final text.
export function parseMarkdownOrTextBlocks(text,isMarkdown=true){
 const clean=String(text||'').replace(/^\uFEFF/,'')
 const lines=clean.split(/\r?\n/)
 const blocks=[]
 let para=[]
 let fence=null
 let codeLines=[]
 let idx=0
 const nextId=()=>'b'+(++idx)
 const flushPara=()=>{
  if(!para.length)return
  blocks.push({id:nextId(),type:'paragraph',text:para.join('\n')})
  para=[]
 }
 const flushCode=()=>{
  blocks.push({id:nextId(),type:'paragraph',text:codeLines.join('\n'),code:true})
  codeLines=[]
 }
 for(let li=0;li<lines.length;li++){
  const line=lines[li]
  if(fence){
   if(line.trim().startsWith(fence)&&!line.trim().replaceAll(fence[0],'').length){
    flushCode()
    fence=null
   }else{
    codeLines.push(line)
   }
   continue
  }
  const fMatch=isMarkdown&&/^ {0,3}(`{3,}|~{3,})/.exec(line)
  if(fMatch){
   flushPara()
   fence=fMatch[1]
   continue
  }
  const hMatch=isMarkdown&&/^ {0,3}#{1,6}\s+(.+)$/.exec(line)
  if(hMatch){
   flushPara()
   blocks.push({id:nextId(),type:'heading',text:hMatch[1].trim()})
   continue
  }
  // Markdown table block detection: header row + separator row
  if(isMarkdown&&line.includes('|')&&li+1<lines.length&&/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[li+1])){
   flushPara()
   const tableLines=[line]
   li++
   tableLines.push(lines[li])
   while(li+1<lines.length&&lines[li+1].includes('|')&&lines[li+1].trim()){
    li++
    tableLines.push(lines[li])
   }
   const parseRow=r=>r.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(c=>c.trim())
   const headers=parseRow(tableLines[0])
   const rows=tableLines.slice(2).map(parseRow)
   blocks.push({id:nextId(),type:'paragraph',text:tableLines.join('\n'),table:{headers,rows}})
   continue
  }
  if(!line.trim()){
   flushPara()
  }else{
   para.push(line)
  }
 }
 if(fence&&codeLines.length)flushCode()
 flushPara()
 if(!blocks.length&&clean.trim()){
  blocks.push({id:nextId(),type:'paragraph',text:clean.trim()})
 }
 const firstHeading=blocks.find(b=>b.type==='heading')?.text
 const firstLine=cleanMarkdownExcerpt(blocks[0]?.text||'').split('\n')[0]?.slice(0,80)||'未命名文本'
 return {title:firstHeading||firstLine,blocks}
}

function appendItemHistory(db,itemId,entry){
 const rows=db.prepare('SELECT receipt_id,raw_meta_json FROM v3_receipt WHERE item_id=? ORDER BY created_at ASC').all(itemId)
 for(const r of rows){
  const meta=JSON.parse(r.raw_meta_json||'{}')
  meta.history=Array.isArray(meta.history)?meta.history:[]
  meta.history.push(entry)
  db.prepare('UPDATE v3_receipt SET raw_meta_json=? WHERE receipt_id=?').run(JSON.stringify(meta),r.receipt_id)
 }
}

function transitionItem(db,itemId,{state,reason,missing=[],dataPatch=null,files=[],action='extract',canonicalUrl=undefined}){
 check(V3_STATES.has(state)&&V3_REASONS.has(reason))
 const cleanMissing=normalizeMissing(state,missing)
 const t=now()
 const item=db.prepare('SELECT * FROM v3_item WHERE item_id=?').get(itemId)
 check(item)
 const nextVer=item.version+1
 const newCanonical=canonicalUrl!==undefined?canonicalUrl:item.canonical_url
 db.prepare('UPDATE v3_item SET state=?,reason=?,missing_json=?,version=?,canonical_url=?,updated_at=? WHERE item_id=?')
  .run(state,reason,JSON.stringify(cleanMissing),nextVer,newCanonical,t,itemId)
 db.prepare('UPDATE v3_receipt SET state=?,reason=?,missing_json=?,version=?,updated_at=? WHERE item_id=?')
  .run(state,reason,JSON.stringify(cleanMissing),nextVer,t,itemId)
 appendItemHistory(db,itemId,{state,reason,version:nextVer,at:t})

 if(dataPatch&&item.slug){
  const curRow=db.prepare('SELECT r.data FROM source s JOIN revision r ON r.id=s.current WHERE s.slug=?').get(item.slug)
  const oldData=curRow?JSON.parse(curRow.data):{slug:item.slug,context:{},blocks:[]}
  const merged={
   ...oldData,
   ...dataPatch,
   slug:item.slug,
   item_id:itemId,
   v3_state:state,
   v3_reason:reason,
   v3_missing:cleanMissing,
   v3_version:nextVer,
   complete:state==='ready',
   grade:state==='ready'?(dataPatch.grade||'full'):(dataPatch.grade??oldData.grade??null),
   context:{
    ...(oldData.context||{}),
    ...(dataPatch.context||{}),
    status:state==='ready'?'complete':'pending',
    reason:state==='ready'?null:(cleanMissing[0]||reason),
   },
  }
  upsertSourceRevision(db,{
   slug:item.slug,
   data:merged,
   action,
   url:merged.url||newCanonical||'',
   files:[...(oldData.files||[]),...files],
  })
 }
 return db.prepare('SELECT * FROM v3_item WHERE item_id=?').get(itemId)
}

// Submit to /api/v3/inbox (returns {httpStatus, receipt, jobId})
export function submitInbox(db,{deviceId,deviceLabel='设备',submission}){
 const opId=submission.op_id
 const note=submission.note||''
 const payloadFp=computePayloadFp(submission)

 // 1. Fast check for existing (device_id, op_id) BEFORE touching media
 const existingOp=db.prepare(`
  SELECT r.*, i.state AS item_state, i.reason AS item_reason, i.missing_json AS item_missing_json,
         i.version AS item_version, i.updated_at AS item_updated_at
  FROM v3_receipt r JOIN v3_item i ON i.item_id=r.item_id
  WHERE r.device_id=? AND r.op_id=?
 `).get(deviceId,opId)
 if(existingOp){
  if(submission.kind==='file'&&submission.file?.tmpPath){
   try{fs.rmSync(submission.file.tmpPath,{force:true})}catch{}
  }
  if(existingOp.payload_fp!==payloadFp){
   throw new V3Error('OP_CONFLICT',opId,'same op_id with modified payload or note')
  }
  return {
   httpStatus:200,
   receipt:formatReceiptResponse({
    op_id:existingOp.op_id,
    receipt_id:existingOp.receipt_id,
    item_id:existingOp.item_id,
    version:existingOp.item_version,
    state:existingOp.item_state,
    reason:existingOp.item_reason,
    missing_json:existingOp.item_missing_json,
    updated_at:existingOp.item_updated_at,
   }),
   jobId:null,
  }
 }

 // 2. Prepare file/text bytes atomically outside DB lock
 let fileMeta=null
 let storedMedia=null
 let contentSha=null
 let canonicalInfo={canonical:'',timeAnchor:null}

 if(submission.kind==='file'){
  try{
   fileMeta=inspectUploadedFile(submission.file.tmpPath,submission.file.filename,opId)
   contentSha=submission.file.sha256
   storedMedia=storeMediaTempFile(submission.file.tmpPath,contentSha,fileMeta.ext)
  }catch(e){
   try{fs.rmSync(submission.file.tmpPath,{force:true})}catch{}
   throw e
  }
 }else if(submission.kind==='text'){
  const buf=Buffer.from(submission.text,'utf8')
  contentSha=hash(buf)
  if(!isLeadCardText(submission.text)){
   storedMedia=storeMediaBuffer(buf,'.txt')
  }
 }else if(submission.kind==='url'){
  canonicalInfo=canonicalizeUrl(submission.url)
 }

 // 3. Single atomic SQLite transaction for receipt + item + source/revision + unique job
 return atomic(db,()=>{
  // Re-check inside lock for concurrent same (device_id, op_id)
  const dup=db.prepare(`
   SELECT r.*, i.state AS item_state, i.reason AS item_reason, i.missing_json AS item_missing_json,
          i.version AS item_version, i.updated_at AS item_updated_at
   FROM v3_receipt r JOIN v3_item i ON i.item_id=r.item_id
   WHERE r.device_id=? AND r.op_id=?
  `).get(deviceId,opId)
  if(dup){
   if(dup.payload_fp!==payloadFp)throw new V3Error('OP_CONFLICT',opId,'concurrent op conflict')
   return {
    httpStatus:200,
    receipt:formatReceiptResponse({
     op_id:dup.op_id,receipt_id:dup.receipt_id,item_id:dup.item_id,
     version:dup.item_version,state:dup.item_state,reason:dup.item_reason,
     missing_json:dup.item_missing_json,updated_at:dup.item_updated_at,
    }),
    jobId:null,
   }
  }

  const t=now()
  const receiptId=randomUUID()

  // Cross-op deduplication lookup
  let item=null
  if(submission.kind==='file'&&contentSha){
   item=db.prepare('SELECT * FROM v3_item WHERE content_sha=?').get(contentSha)
  }else if(submission.kind==='text'&&!isLeadCardText(submission.text)&&contentSha){
   item=db.prepare('SELECT * FROM v3_item WHERE content_sha=?').get(contentSha)
  }else if(submission.kind==='url'&&canonicalInfo.canonical){
   item=db.prepare('SELECT * FROM v3_item WHERE canonical_url=?').get(canonicalInfo.canonical)
  }

  let jobId=null
  const isCard=submission.kind==='text'&&isLeadCardText(submission.text)

  if(item){
   // Reuse existing item & media! Create independent v3_receipt preserving this op's note.
   const rawMeta={
    kind:submission.kind,
    filename:submission.file?.filename||null,
    url:submission.url||null,
    time_anchor:canonicalInfo.timeAnchor,
    device_label:deviceLabel,
    history:[{state:item.state,reason:item.reason,version:item.version,at:t,reused:true}],
   }
   db.prepare(`INSERT INTO v3_receipt(receipt_id,device_id,op_id,item_id,kind,payload_fp,content_sha,note,raw_meta_json,state,reason,missing_json,version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(receiptId,deviceId,opId,item.item_id,submission.kind,payloadFp,contentSha,note,
     JSON.stringify(rawMeta),item.state,item.reason,item.missing_json,item.version,t,t)
   return {
    httpStatus:201,
    receipt:formatReceiptResponse({
     op_id:opId,receipt_id:receiptId,item_id:item.item_id,
     version:item.version,state:item.state,reason:item.reason,
     missing_json:item.missing_json,updated_at:item.updated_at,
    }),
    jobId:null,
   }
  }

  // Brand-new logical item
  const itemId=randomUUID()
  const slug=hash('v3-item:'+itemId) // 64-hex slug compatible with existing v2 routes & regexes
  const initialState=(submission.kind==='url'||isCard)?'lead':'stored'
  const initialReason=initialState==='lead'?'queued':'extracting'
  const sourceKind=submission.kind==='file'?fileMeta.kind:(submission.kind==='url'?'article':'text')
  const isWecomText=submission.kind==='text'&&!isCard&&(/企微|企业微信|wecom/i.test(deviceLabel)||/企微|企业微信|wecom/i.test(deviceId)||/企微|企业微信/i.test(note))
  const assetType=isWecomText?'wecom_text':null
  const title=submission.kind==='file'
   ?(path.basename(submission.file.filename,path.extname(submission.file.filename))||'未命名文件')
   :(submission.kind==='url'?submission.url:(isCard?submission.text.replace(/^\[线索卡\]\s*/,'').split(/\r?\n/)[0].slice(0,80)||'线索卡':parseMarkdownOrTextBlocks(submission.text,true).title))

  const initialData={
   slug,
   item_id:itemId,
   v3_state:initialState,
   v3_reason:initialReason,
   v3_missing:[],
   v3_version:1,
   title,
   kind:sourceKind,
   asset_type:assetType,
   author:isWecomText?'企微文字消息':'',
   url:submission.url||canonicalInfo.canonical||'',
   download:storedMedia?.rel||'',
   ext:fileMeta?.ext||(storedMedia?'.txt':''),
   sha:contentSha||'',
   files:storedMedia?[storedMedia.rel]:[],
   complete:false,
   grade:null,
   blocks:[],
   coverage:initialState==='lead'?'已收线索，等待提取':'已存原件，正在处理',
   time_anchor:canonicalInfo.timeAnchor,
   context:{
    event_id:slug,
    source_key:canonicalInfo.canonical||null,
    source_url:submission.url||null,
    source_label:isWecomText?'企微文字消息':deviceLabel,
    forwarded_at:t,
    message:note||null,
    title,
    kind:sourceKind,
    status:'pending',
    reason:initialState==='lead'?'已收线索，等待提取':'已存原件，正在处理',
   },
  }

  upsertSourceRevision(db,{
   slug,
   data:initialData,
   action:'receive',
   url:canonicalInfo.canonical||submission.url||'',
   files:storedMedia?[storedMedia.rel]:[],
  })

  db.prepare(`INSERT INTO v3_item(item_id,slug,content_sha,canonical_url,source_kind,state,reason,missing_json,version,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,'[]',1,?,?)`)
   .run(itemId,slug,contentSha,canonicalInfo.canonical||null,sourceKind,initialState,initialReason,t,t)

  const rawMeta={
   kind:submission.kind,
   url:submission.url||null,
   text:submission.kind==='text'?submission.text:null,
   is_lead_card:isCard,
   filename:submission.file?.filename||null,
   file_meta:fileMeta,
   stored_media:storedMedia?.rel||null,
   time_anchor:canonicalInfo.timeAnchor,
   device_label:deviceLabel,
   history:[{state:initialState,reason:initialReason,version:1,at:t}],
  }

  db.prepare(`INSERT INTO v3_receipt(receipt_id,device_id,op_id,item_id,kind,payload_fp,content_sha,note,raw_meta_json,state,reason,missing_json,version,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,'[]',1,?,?)`)
   .run(receiptId,deviceId,opId,itemId,submission.kind,payloadFp,contentSha,note,
    JSON.stringify(rawMeta),initialState,initialReason,t,t)

  jobId=randomUUID()
  db.prepare(`INSERT INTO v3_inbox_job(job_id,receipt_id,item_id,status,attempts,error,created_at,updated_at)
   VALUES(?,?,?,'queued',0,NULL,?,?)`)
   .run(jobId,receiptId,itemId,t,t)

  return {
   httpStatus:201,
   receipt:formatReceiptResponse({
    op_id:opId,receipt_id:receiptId,item_id:itemId,
    version:1,state:initialState,reason:initialReason,missing_json:'[]',updated_at:t,
   }),
   jobId,
  }
 })
}

export function getInboxReceipt(db,{deviceId,opId}){
 if(typeof opId!=='string'||!OP_ID_RE.test(opId)){
  throw new V3Error('INVALID_INPUT',null,'invalid op_id')
 }
 const row=db.prepare(`
  SELECT r.op_id, r.receipt_id, r.item_id,
         i.version, i.state, i.reason, i.missing_json, i.updated_at
  FROM v3_receipt r JOIN v3_item i ON i.item_id=r.item_id
  WHERE r.device_id=? AND r.op_id=?
 `).get(deviceId,opId)
 if(!row)throw new V3Error('NOT_FOUND',opId,'receipt not found')
 return formatReceiptResponse(row)
}

// Sanitize fetched HTML using parse5 into isolated snapshot.html + ordered blocks + localized media
const STRIP_TAGS=new Set(['script','noscript','link','meta','base','iframe','object','embed','applet','svg','math','form','template','input','button','textarea','select'])
const BLOCK_TAGS=new Set(['h1','h2','h3','h4','h5','h6','p','div','section','article','blockquote','li','pre','tr','figure','figcaption'])

function attrMap(node){
 const m=Object.create(null)
 for(const a of node.attrs||[])m[a.name.toLowerCase()]=a.value
 return m
}

function textOf(node){
 if(!node)return ''
 if(node.nodeName==='#text')return node.value||''
 return (node.childNodes||[]).map(textOf).join('')
}

function detectImageExt(buf){
 if(buf.length>=8&&buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47)return '.png'
 if(buf.length>=3&&buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff)return '.jpg'
 if(buf.length>=6&&buf.subarray(0,6).toString('ascii').startsWith('GIF8'))return '.gif'
 if(buf.length>=12&&buf.subarray(0,4).toString('ascii')==='RIFF'&&buf.subarray(8,12).toString('ascii')==='WEBP')return '.webp'
 return null
}

async function extractHtmlArticle(html,{baseUrl,fetcher,resolver}){
 const doc=parse(html)
 const blocks=[]
 const files=[]
 const missingImages=[]
 let title=''
 let idx=0
 const nextId=()=>'b'+(++idx)
 const imgQueue=[] // collect {node, srcCandidates, caption}

 function walkMeta(n){
  if(!n)return
  if(n.tagName==='title'&&!title)title=textOf(n).trim()
  for(const c of n.childNodes||[])walkMeta(c)
 }
 walkMeta(doc)

 // Strip dangerous tags before extraction
 function sanitizeTree(n){
  if(n.childNodes){
   n.childNodes=n.childNodes.filter(c=>!STRIP_TAGS.has(c.tagName))
   for(const c of n.childNodes)sanitizeTree(c)
  }
 }
 sanitizeTree(doc)

 // Locate main body
 function findNode(n,pred){
  if(!n)return null
  if(pred(n))return n
  for(const c of n.childNodes||[]){
   const found=findNode(c,pred)
   if(found)return found
  }
  return null
 }
 const mainRoot=
  findNode(doc,n=>attrMap(n).id==='js_content')||
  findNode(doc,n=>n.tagName==='article')||
  findNode(doc,n=>n.tagName==='main')||
  findNode(doc,n=>n.tagName==='body')||
  doc

 // Extract ordered blocks & collect image nodes
 function extractBlocks(n){
  if(!n)return
  if(n.nodeName==='#text')return
  const tag=n.tagName
  if(tag==='figure'){
   const img=findNode(n,c=>c.tagName==='img')
   const figcap=findNode(n,c=>c.tagName==='figcaption')
   const caption=figcap?textOf(figcap).trim():(img?attrMap(img).alt||'':'')
   if(img){
    const block={id:nextId(),type:'image',text:caption,caption,src:''}
    blocks.push(block)
    imgQueue.push({node:img,block,caption})
   }
   return
  }
  if(tag==='img'){
   const a=attrMap(n)
   const caption=(a.alt||a.title||'').trim()
   const block={id:nextId(),type:'image',text:caption,caption,src:''}
   blocks.push(block)
   imgQueue.push({node:n,block,caption})
   return
  }
  if(/^h[1-6]$/.test(tag)){
   const t=textOf(n).replace(/\s+/g,' ').trim()
   if(t){
    if(!title&&tag==='h1')title=t
    blocks.push({id:nextId(),type:'heading',text:t})
   }
   return
  }
  if(tag==='p'||tag==='blockquote'||tag==='pre'||tag==='li'){
   // Check if contains nested img
   const hasImg=!!findNode(n,c=>c.tagName==='img')
   if(!hasImg){
    const t=textOf(n).replace(/\s+/g,' ').trim()
    if(t)blocks.push({id:nextId(),type:'paragraph',text:t})
    return
   }
  }
  if(n.childNodes&&n.childNodes.length){
   // If leaf container has direct text and no child block elements
   const hasChildBlock=n.childNodes.some(c=>BLOCK_TAGS.has(c.tagName)||c.tagName==='img')
   if(!hasChildBlock&&BLOCK_TAGS.has(tag)){
    const t=textOf(n).replace(/\s+/g,' ').trim()
    if(t)blocks.push({id:nextId(),type:'paragraph',text:t})
    return
   }
   for(const c of n.childNodes)extractBlocks(c)
  }
 }
 extractBlocks(mainRoot)

 // Resolve and localize every image (data URI or data-src / data-original / src)
 for(let i=0;i<imgQueue.length;i++){
  const {node,block,caption}=imgQueue[i]
  const a=attrMap(node)
  const candidates=[a['data-src'],a['data-original'],a.src].filter(Boolean)
  let resolved=null
  for(const cand of candidates){
   const dm=/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(cand)
   if(dm){
    const buf=Buffer.from(dm[2],'base64')
    const ext=detectImageExt(buf)
    if(ext){
     const stored=storeMediaBuffer(buf,ext)
     resolved={rel:stored.rel,dataUri:`data:image/${ext.slice(1).replace('jpg','jpeg')};base64,${buf.toString('base64')}`}
     break
    }
   }else if(baseUrl&&!/^data:/i.test(cand)){
    try{
     const abs=new URL(cand,baseUrl).href
     const {response}=await safeFetchWithRedirects(abs,{fetcher,resolver})
     if(response.status>=200&&response.status<300){
      const raw=response.arrayBuffer?Buffer.from(await response.arrayBuffer()):Buffer.from(response.body||'')
      const ext=detectImageExt(raw)
      if(ext){
       const stored=storeMediaBuffer(raw,ext)
       resolved={rel:stored.rel,dataUri:`data:image/${ext.slice(1).replace('jpg','jpeg')};base64,${raw.toString('base64')}`}
       break
      }
     }
    }catch{}
   }
  }
  if(resolved){
   block.src=resolved.rel
   files.push(resolved.rel)
   node.attrs=[{name:'src',value:resolved.dataUri},{name:'alt',value:caption}]
  }else{
   missingImages.push(caption?`图片缺失（${caption}）`:`第 ${i+1} 张图片下载或解码失败`)
   node.attrs=[]
  }
 }

 // Strip unsafe attributes from snapshot DOM
 function cleanAttrs(n){
  if(n.attrs){
   n.attrs=n.attrs.filter(a=>{
    if(n.tagName==='img'&&a.name==='src')return /^data:image\//.test(a.value)
    return ['class','id','style','alt','title','width','height','colspan','rowspan','lang'].includes(a.name)
   })
  }
  for(const c of n.childNodes||[])cleanAttrs(c)
 }
 cleanAttrs(doc)

 const snapshotHtml=serialize(doc)
 const snapStored=storeMediaBuffer(Buffer.from(snapshotHtml,'utf8'),'.html')
 files.push(snapStored.rel)
 const cover=blocks.find(b=>b.src)?.src||''
 return {title:title||'未命名网页',blocks,files,snapshot:snapStored.rel,cover,missingImages}
}

// Run PyMuPDF (-IB) + macOS Vision OCR fallback for scanned PDF pages
const PD_PYTHON=fileURLToPath(new URL('../capture/.venv/bin/python',import.meta.url))
const VISION_SWIFT=new URL('./vision_ocr.swift',import.meta.url).pathname

function runVisionOcr(imagePath){
 const runtimeDir=folder(path.join(home,'runtime'))
 const tmpDir=folder(path.join(runtimeDir,'tmp'))
 const cacheDir=folder(path.join(runtimeDir,'cache'))
 const r=spawnSync('/usr/bin/swift',[VISION_SWIFT,imagePath],{
  encoding:'utf8',
  timeout:60000,
  env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',HOME:runtimeDir,TMPDIR:tmpDir,XDG_CACHE_HOME:cacheDir},
 })
 if(r.status!==0||!r.stdout)return []
 try{
  const parsed=JSON.parse(r.stdout)
  return Array.isArray(parsed.regions)?parsed.regions:[]
 }catch{return []}
}

function extractPdfViaPyMuPdf(pdfPath,workDir,ocrFn=runVisionOcr){
 const runtimeDir=folder(path.join(home,'runtime'))
 const tmpDir=folder(path.join(runtimeDir,'tmp'))
 const cacheDir=folder(path.join(runtimeDir,'cache'))
 const script=`
import json, sys, os
import pymupdf as pdf
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
doc = pdf.open(src)
if not doc.is_pdf:
    print(json.dumps({"error": "not_pdf"}))
    sys.exit(2)
if doc.needs_pass:
    print(json.dumps({"encrypted": True}))
    sys.exit(0)
pages = []
for i, page in enumerate(doc, 1):
    full = os.path.join(out, f"page-{i}.png")
    thumb = os.path.join(out, f"thumb-{i}.png")
    w, h = page.rect.width, page.rect.height
    scale = min(2.5, 6500 / max(w, h))
    page.get_pixmap(matrix=pdf.Matrix(scale, scale)).save(full)
    with Image.open(full) as im:
        im.thumbnail((480, 480))
        im.save(thumb)
    regions = []
    for x, y, r, b, text, _, kind in page.get_text("blocks"):
        if kind or not text.strip():
            continue
        box = pdf.Rect(x, y, r, b) * page.rotation_matrix
        bbox = [round(max(0, min(1, v / n)), 6) for v, n in zip(box, (w, h, w, h))]
        if bbox[0] < bbox[2] and bbox[1] < bbox[3]:
            regions.append({"text": text.strip(), "bbox": bbox})
    pages.append({"page": i, "src": full, "thumb": thumb, "text": page.get_text().strip(), "regions": regions})
print(json.dumps({"encrypted": False, "title": doc.metadata.get("title") or "", "pages": pages}, ensure_ascii=False))
`
 const env={
  PATH:'/usr/bin:/bin',
  LANG:'en_US.UTF-8',
  PYTHONDONTWRITEBYTECODE:'1',
  HOME:runtimeDir,
  TMPDIR:tmpDir,
  XDG_CACHE_HOME:cacheDir,
 }
 const r=spawnSync(PD_PYTHON,['-IB','-c',script,pdfPath,workDir],{encoding:'utf8',timeout:120000,env})
 if(r.status!==0||!r.stdout)return {error:'pdf_extract_failed'}
 const parsed=JSON.parse(r.stdout)
 if(parsed.encrypted)return {encrypted:true}
 const blocks=[]
 const files=[]
 const missing=[]
 for(const p of parsed.pages){
  const fullStored=storeMediaBuffer(fs.readFileSync(p.src),'.png')
  const thumbStored=storeMediaBuffer(fs.readFileSync(p.thumb),'.png')
  files.push(fullStored.rel,thumbStored.rel)
  let regions=p.regions||[]
  let text=p.text||''
  let ocrUsed=false
  if(!text.trim()||!regions.length){
   const ocrRegions=ocrFn(p.src)
   if(ocrRegions.length){
    regions=ocrRegions
    text=ocrRegions.map(r=>r.text).join('\n')
    ocrUsed=true
   }
  }
  if(!text.trim()){
   missing.push(`第 ${p.page} 页无文字层且 OCR 未提取到文本`)
  }
  blocks.push({
   id:'p'+p.page,
   type:'page',
   page:p.page,
   src:fullStored.rel,
   thumb:thumbStored.rel,
   text,
   regions,
   caption:`第 ${p.page} 页`+(ocrUsed?' · OCR':''),
  })
 }
 return {encrypted:false,title:parsed.title||'',blocks,files,cover:blocks[0]?.src||'',missing}
}

// Parse WebVTT / SRT / plain subtitle
export function parseSubtitleText(raw){
 const clean=String(raw||'').replace(/^\uFEFF/,'').trim()
 const cues=[]
 const timeRe=/(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})/
 const toSec=(h,m,s,ms)=>Number(h||0)*3600+Number(m)*60+Number(s)+Number(ms)/1000
 const blocks=clean.split(/\r?\n\s*\r?\n/)
 let idx=0
 for(const chunk of blocks){
  const lines=chunk.split(/\r?\n/).map(l=>l.trim()).filter(Boolean)
  const ti=lines.findIndex(l=>timeRe.test(l))
  if(ti<0)continue
  const m=timeRe.exec(lines[ti])
  const start=toSec(m[1],m[2],m[3],m[4])
  const end=toSec(m[5],m[6],m[7],m[8])
  const text=lines.slice(ti+1).join(' ').trim()
  if(end>start&&text){
   cues.push({id:'c'+(++idx),type:'cue',start,end,rawTime:{start,end},text,raw:text,edited:''})
  }
 }
 return {timed:cues.length>0,cues,plainText:clean}
}

// Async background processor for v3_inbox_job
export function createInboxProcessor(db,options={}){
 let running=false
 let pending=false
 let idleResolvers=[]

 const notifyIdle=()=>{
  const list=idleResolvers
  idleResolvers=[]
  for(const fn of list)fn()
 }

 async function processOne(job){
  const receipt=db.prepare('SELECT * FROM v3_receipt WHERE receipt_id=?').get(job.receipt_id)
  const item=db.prepare('SELECT * FROM v3_item WHERE item_id=?').get(job.item_id)
  if(!receipt||!item)return
  const meta=JSON.parse(receipt.raw_meta_json||'{}')

  // Case 1: Lead card ([线索卡]) -> always lead -> need(card_only)
  if(meta.kind==='text'&&meta.is_lead_card){
   const cardText=String(meta.text||'').replace(/^\[线索卡\]\s*/,'').trim()
   const title=cardText.split(/\r?\n/)[0]?.slice(0,80)||'线索卡'
   atomic(db,()=>{
    transitionItem(db,item.item_id,{
     state:'need',
     reason:'card_only',
     missing:['仅有线索卡描述，缺少原件或全文'],
     dataPatch:{
      title,
      kind:'video',
      blocks:[],
      coverage:'仅有线索卡描述，未生成逐字稿，需补原件',
      context:{message:receipt.note||cardText},
     },
    })
   })
   return
  }

  // Case 2: Explicit plain text -> stored -> ready
  if(meta.kind==='text'){
   const parsed=parseMarkdownOrTextBlocks(meta.text,true)
   atomic(db,()=>{
    transitionItem(db,item.item_id,{
     state:'ready',
     reason:'verified',
     missing:[],
     dataPatch:{
      title:parsed.title,
      kind:'text',
      blocks:parsed.blocks,
      grade:'full',
      coverage:null,
     },
    })
   })
   return
  }

  // Case 3: URL -> SSRF-guarded fetch -> lead -> stored -> ready | need
  if(meta.kind==='url'){
   let fetched
   try{
    fetched=await safeFetchWithRedirects(meta.url,{
     fetcher:options.fetcher||null,
     resolver:options.resolver||null,
    })
   }catch(e){
    const isOffline=e?.code==='OFFLINE_BLOCKED'
    const isSsrf=e instanceof V3Error&&e.code==='FORBIDDEN'
    atomic(db,()=>{
     transitionItem(db,item.item_id,{
      state:'need',
      reason:'blocked',
      missing:[isOffline?'当前离线环境禁止外网抓取，请使用快捷指令上传原件或补件':(isSsrf?'目标地址位于私网或受限网络范围，已拒绝抓取':'链接抓取失败或不可达，请补件')],
      dataPatch:{coverage:isOffline?'离线环境未自动抓取，待补原件':'抓取受限，待补原件'},
     })
    })
    return
   }

   const {finalUrl,response}=fetched
   const finalCanon=canonicalizeUrl(finalUrl)
   const status=response.status
   const bodyText=typeof response.text==='function'?await response.text():String(response.body||'')
   const contentType=(response.headers?.get?response.headers.get('content-type'):(response.headers?.['content-type']||''))||''

   // Check short-link -> canonical URL merge onto existing v3_item (BI02!)
   let activeItemId=item.item_id
   if(finalCanon.canonical&&finalCanon.canonical!==item.canonical_url){
    const existingCanon=db.prepare('SELECT * FROM v3_item WHERE canonical_url=? AND item_id<>?').get(finalCanon.canonical,item.item_id)
    if(existingCanon){
     atomic(db,()=>{
      const curMeta=JSON.parse(receipt.raw_meta_json||'{}')
      curMeta.resolved_url=finalUrl
      curMeta.merged_into=existingCanon.item_id
      db.prepare('UPDATE v3_receipt SET item_id=?,state=?,reason=?,missing_json=?,version=?,raw_meta_json=?,updated_at=? WHERE receipt_id=?')
       .run(existingCanon.item_id,existingCanon.state,existingCanon.reason,existingCanon.missing_json,existingCanon.version,JSON.stringify(curMeta),now(),receipt.receipt_id)
      db.prepare('UPDATE v3_inbox_job SET item_id=? WHERE job_id=?').run(existingCanon.item_id,job.job_id)
      if(item.slug){
       db.prepare('INSERT OR IGNORE INTO hidden VALUES(?)').run(item.slug)
       const goneSec=Math.floor(Date.now()/1000)
       db.prepare('UPDATE ev SET gone=CASE WHEN ?>known THEN ? ELSE known+1 END WHERE revision_id IN (SELECT id FROM revision WHERE slug=?) AND gone IS NULL').run(goneSec,goneSec,item.slug)
      }
      db.prepare('DELETE FROM v3_item WHERE item_id=?').run(item.item_id)
     })
     return
    }
   }

   // HTTP 410 / expired media link (SP03) -> need(expired), zero retry loop!
   if(status===410||(status===403&&/expired|过期|失效|timeout/i.test(bodyText))){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'expired',
      missing:['媒体或页面链接已过期失效，请重新保存原件后补件'],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{url:finalUrl,coverage:'链接已过期失效，不循环重试，待补原件'},
     })
    })
    return
   }

   // Login redirect or HTTP 401/403 auth wall (BI04, WB03)
   const finalPath=new URL(finalUrl).pathname
   if(status===401||status===403||LOGIN_PATH_RE.test(finalPath)){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'auth_required',
      missing:['目标页面需要登录或验证，未绕过'],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{url:finalUrl,blocks:[],coverage:'登录受限，待手动保存原件后补件'},
     })
    })
    return
   }

   if(status<200||status>=300){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'blocked',
      missing:[`目标页面返回 HTTP ${status}，未获取正文`],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{url:finalUrl,blocks:[],coverage:`抓取失败（HTTP ${status}）`},
     })
    })
    return
   }

   // Verification / captcha / login page even on HTTP 200 (WX03, BI04, WB03, >5KB style + login wall)
   if(isVerificationOrLoginHtml(bodyText,finalUrl)){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'auth_required',
      missing:['页面返回人机验证或登录拦截页，未获取正文'],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{url:finalUrl,blocks:[],coverage:'返回验证拦截页，无假正文'},
     })
    })
    return
   }

   // Video seed / playback pages (Bilibili, YouTube, WeChat Channels cover-only) -> lead -> need(missing_media)
   const host=new URL(finalUrl).hostname.toLowerCase()
   const isVideoSeed=/(?:^|\.)(?:youtube\.com|youtu\.be|bilibili\.com|b23\.tv|channels\.weixin\.qq\.com)$/i.test(host)
    ||/data-media-missing\s*=\s*["']?true|video-cover-only/i.test(bodyText)
   if(isVideoSeed){
    const titleMatch=/<title[^>]*>([\s\S]*?)<\/title>/i.exec(bodyText)
    const pageTitle=titleMatch?titleMatch[1].replace(/\s+/g,' ').trim():finalUrl
    const partMatch=new URL(finalUrl).searchParams.get('p')
    const anchorNote=finalCanon.timeAnchor!=null?`（时间锚点 ${finalCanon.timeAnchor} 秒）`:''
    const missMsg=/youtube|youtu\.be/i.test(host)
     ?`仅保存 YouTube 播放页链接${anchorNote}，缺少授权原片`
     :(/bilibili|b23\.tv/i.test(host)
      ?`仅获取 B 站播放页标题${partMatch?`（分 P ${partMatch}）`:''}，缺少授权原片`
      :'仅有视频封面与描述，缺少原视频文件')
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'missing_media',
      missing:[missMsg],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{
       title:pageTitle+(partMatch?` [P${partMatch}]`:''),
       kind:'video',
       url:finalUrl,
       frames:[],
       blocks:[],
       time_anchor:finalCanon.timeAnchor??meta.time_anchor??null,
       coverage:missMsg,
      },
     })
    })
    return
   }

   // Incomplete preview-only article (WX04)
   if(INCOMPLETE_RE.test(bodyText)){
    const titleMatch=/<title[^>]*>([\s\S]*?)<\/title>/i.exec(bodyText)
    const pageTitle=titleMatch?titleMatch[1].replace(/\s+/g,' ').trim():item.canonical_url||finalUrl
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'incomplete',
      missing:['仅获取开头预览与分享缩略图，缺少正文尾段'],
      canonicalUrl:finalCanon.canonical||item.canonical_url,
      dataPatch:{
       title:pageTitle,
       url:finalUrl,
       blocks:[],
       coverage:'仅含开头预览，缺少正文尾段，待补完整快照',
      },
     })
    })
    return
   }

   // Valid HTML page -> transition lead -> stored -> extract -> ready | need
   const rawHtmlStored=storeMediaBuffer(Buffer.from(bodyText,'utf8'),'.bin')
   atomic(db,()=>{
    transitionItem(db,activeItemId,{
     state:'stored',
     reason:'extracting',
     missing:[],
     canonicalUrl:finalCanon.canonical||item.canonical_url,
     files:[rawHtmlStored.rel],
     dataPatch:{url:finalUrl,download:rawHtmlStored.rel,ext:'.html',sha:rawHtmlStored.sha},
    })
   })

   const extracted=await extractHtmlArticle(bodyText,{
    baseUrl:finalUrl,
    fetcher:options.fetcher||null,
    resolver:options.resolver||null,
   })
   if(!extracted.blocks.length){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'incomplete',
      missing:['网页未提取到有效正文内容'],
      files:extracted.files,
      dataPatch:{title:extracted.title,url:finalUrl,snapshot:extracted.snapshot,blocks:[]},
     })
    })
    return
   }
   if(extracted.missingImages.length){
    atomic(db,()=>{
     transitionItem(db,activeItemId,{
      state:'need',
      reason:'missing_media',
      missing:extracted.missingImages,
      files:extracted.files,
      dataPatch:{
       title:extracted.title,
       url:finalUrl,
       snapshot:extracted.snapshot,
       cover:extracted.cover,
       blocks:extracted.blocks,
       grade:'partial',
       coverage:extracted.missingImages.join('；'),
      },
     })
    })
    return
   }
   atomic(db,()=>{
    transitionItem(db,activeItemId,{
     state:'ready',
     reason:'verified',
     missing:[],
     files:extracted.files,
     dataPatch:{
      title:extracted.title,
      url:finalUrl,
      snapshot:extracted.snapshot,
      cover:extracted.cover,
      blocks:extracted.blocks,
      grade:'full',
      coverage:null,
     },
    })
   })
   return
  }

  // Case 4: File upload (stored -> ready | need)
  if(meta.kind==='file'){
   const fm=meta.file_meta||{}
   const storedPath=path.join(home,meta.stored_media)

   // Text / Markdown file (WB02)
   if(fm.kind==='text'){
    const rawText=fs.readFileSync(storedPath,'utf8')
    const parsed=parseMarkdownOrTextBlocks(rawText,fm.ext==='.md')
    atomic(db,()=>{
     transitionItem(db,item.item_id,{
      state:'ready',
      reason:'verified',
      missing:[],
      dataPatch:{
       title:parsed.title,
       kind:'text',
       blocks:parsed.blocks,
       grade:'full',
       coverage:null,
      },
     })
    })
    return
   }

   // HTML file (isolated snapshot)
   if(fm.kind==='article'){
    const rawHtml=fs.readFileSync(storedPath,'utf8')
    if(isVerificationOrLoginHtml(rawHtml)){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'auth_required',
       missing:['上传 HTML 为安全验证或登录拦截页，未提取正文'],
       dataPatch:{blocks:[],coverage:'验证拦截页，无假正文'},
      })
     })
     return
    }
    const extracted=await extractHtmlArticle(rawHtml,{
     baseUrl:'',
     fetcher:options.fetcher||null,
     resolver:options.resolver||null,
    })
    if(!extracted.blocks.length){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'incomplete',
       missing:['正文内容为空，未能提取有效段落或图片'],
       files:extracted.files,
       dataPatch:{
        title:extracted.title,
        snapshot:extracted.snapshot,
        blocks:[],
        coverage:'正文内容为空',
       },
      })
     })
     return
    }
    if(extracted.missingImages.length){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'missing_media',
       missing:extracted.missingImages,
       files:extracted.files,
       dataPatch:{
        title:extracted.title,
        snapshot:extracted.snapshot,
        cover:extracted.cover,
        blocks:extracted.blocks,
        grade:'partial',
       },
      })
     })
     return
    }
    atomic(db,()=>{
     transitionItem(db,item.item_id,{
      state:'ready',
      reason:'verified',
      missing:[],
      files:extracted.files,
      dataPatch:{
       title:extracted.title,
       snapshot:extracted.snapshot,
       cover:extracted.cover,
       blocks:extracted.blocks,
       grade:'full',
       coverage:null,
      },
     })
    })
    return
   }

   // PDF file (PD01, PD02, PD03)
   if(fm.kind==='pdf'){
    if(fm.encrypted){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'unreadable',
       missing:['加密 PDF 无解锁权限，已保留原件未尝试破解'],
       dataPatch:{kind:'pdf',original:meta.stored_media,blocks:[],coverage:'加密 PDF，已保留原件未尝试破解'},
      })
     })
     return
    }
    const workDir=folder(path.join(home,'runtime','pdf-'+randomBytes(8).toString('hex')))
    let res
    try{
     res=options.pdfExtractor
      ?await options.pdfExtractor(storedPath,workDir)
      :extractPdfViaPyMuPdf(storedPath,workDir,options.ocrExtractor||runVisionOcr)
    }finally{
     try{fs.rmSync(workDir,{recursive:true,force:true})}catch{}
    }
    if(res?.encrypted){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'unreadable',
       missing:['加密 PDF 无解锁权限，已保留原件未尝试破解'],
       dataPatch:{kind:'pdf',original:meta.stored_media,blocks:[],coverage:'加密 PDF，已保留原件未尝试破解'},
      })
     })
     return
    }
    if(!res||res.error||!res.blocks?.length){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'unreadable',
       missing:['PDF 解析失败或无有效页面'],
       dataPatch:{kind:'pdf',original:meta.stored_media,blocks:[]},
      })
     })
     return
    }
    if(res.missing?.length){
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'unreadable',
       missing:res.missing,
       files:res.files||[],
       dataPatch:{
        title:res.title||path.basename(meta.filename||'PDF', '.pdf'),
        kind:'pdf',
        original:meta.stored_media,
        cover:res.cover||'',
        blocks:res.blocks,
        grade:'partial',
       },
      })
     })
     return
    }
    atomic(db,()=>{
     transitionItem(db,item.item_id,{
      state:'ready',
      reason:'verified',
      missing:[],
      files:res.files||[],
      dataPatch:{
       title:res.title||path.basename(meta.filename||'PDF','.pdf'),
       kind:'pdf',
       original:meta.stored_media,
       cover:res.cover||'',
       blocks:res.blocks,
       grade:'full',
       coverage:null,
      },
     })
    })
    return
   }

   // Image upload (PNG / JPEG)
   if(fm.kind==='image'){
    const regions=(options.ocrExtractor||runVisionOcr)(storedPath)
    const text=regions.map(r=>r.text).join('\n')
    atomic(db,()=>{
     transitionItem(db,item.item_id,{
      state:'ready',
      reason:'verified',
      missing:[],
      dataPatch:{
       title:path.basename(meta.filename||'图片',path.extname(meta.filename||'')),
       kind:'article',
       cover:meta.stored_media,
       blocks:[{id:'b1',type:'image',src:meta.stored_media,caption:meta.filename||'图片',text,regions}],
       grade:'full',
       coverage:null,
      },
     })
    })
    return
   }

   // Video / Audio upload
   if(fm.kind==='video'||fm.kind==='audio'){
    try{
     const material=await convert(storedPath,receipt.content_sha)
     const isReady=material.complete&&material.grade!=='partial'
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:isReady?'ready':'need',
       reason:isReady?'verified':'incomplete',
       missing:isReady?[]:['音视频转写或关键帧不完整'],
       files:material.files||[],
       dataPatch:{
        ...material,
        title:material.title||path.basename(meta.filename||'音视频',fm.ext),
       },
      })
     })
    }catch{
     atomic(db,()=>{
      transitionItem(db,item.item_id,{
       state:'need',
       reason:'unreadable',
       missing:['音视频解码或转写失败，已保留原件待补件'],
       dataPatch:{kind:fm.kind,original:meta.stored_media,blocks:[]},
      })
     })
    }
   }
  }
 }

 const kick=async()=>{
  pending=true
  if(running)return
  running=true
  try{
   while(pending){
    pending=false
    const jobs=db.prepare("SELECT * FROM v3_inbox_job WHERE status='queued' ORDER BY rowid ASC").all()
    for(const j of jobs){
     db.prepare("UPDATE v3_inbox_job SET status='running',attempts=attempts+1,updated_at=? WHERE job_id=?").run(now(),j.job_id)
     try{
      await processOne(j)
      db.prepare("UPDATE v3_inbox_job SET status='done',error=NULL,updated_at=? WHERE job_id=?").run(now(),j.job_id)
     }catch(err){
      db.prepare("UPDATE v3_inbox_job SET status='failed',error=?,updated_at=? WHERE job_id=?").run(String(err?.message||err),now(),j.job_id)
     }
    }
   }
  }finally{
   running=false
   notifyIdle()
  }
 }

 const drain=async()=>{
  await kick()
  while(running){
   await new Promise(resolve=>idleResolvers.push(resolve))
  }
 }

 return {kick,drain}
}

// Targeted supplement by item_id (WX05 snapshot, SP04 authorized video, SP05 untimed subtitle, YT03/YT04 timed/reviewed subtitle)
export async function supplementV3Item(db,itemId,payload,options={}){
 const item=db.prepare('SELECT * FROM v3_item WHERE item_id=? OR slug=?').get(itemId,itemId)
 if(!item)throw new V3Error('NOT_FOUND',null,'item not found')

 // Step 1: Always pass through stored state first
 atomic(db,()=>{
  transitionItem(db,item.item_id,{
   state:'stored',
   reason:'extracting',
   missing:[],
   action:'supplement',
  })
 })

 // Branch A: HTML snapshot supplement (WX05)
 if(payload.kind==='html'){
  const buf=Buffer.isBuffer(payload.content)?payload.content:Buffer.from(String(payload.content||''),'utf8')
  const rawStored=storeMediaBuffer(buf,'.bin')
  const htmlStr=buf.toString('utf8')
  if(isVerificationOrLoginHtml(htmlStr,payload.baseUrl||'')){
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'auth_required',
    missing:['补交 HTML 为安全验证或登录拦截页，未提取正文'],
    files:[rawStored.rel],
    action:'supplement',
    dataPatch:{kind:'article',download:rawStored.rel,ext:'.html',sha:rawStored.sha,blocks:[],coverage:'验证拦截页，无假正文'},
   }))
  }
  const extracted=await extractHtmlArticle(htmlStr,{
   baseUrl:payload.baseUrl||item.canonical_url||'',
   fetcher:options.fetcher||null,
   resolver:options.resolver||null,
  })
  const hasMissing=extracted.missingImages.length>0||!extracted.blocks.length
  return atomic(db,()=>transitionItem(db,item.item_id,{
   state:hasMissing?'need':'ready',
   reason:hasMissing?(extracted.missingImages.length?'missing_media':'incomplete'):'verified',
   missing:hasMissing?(extracted.missingImages.length?extracted.missingImages:['补交快照未提取到正文']):[],
   files:[rawStored.rel,...extracted.files],
   action:'supplement',
   dataPatch:{
    title:payload.title||extracted.title,
    kind:'article',
    download:rawStored.rel,
    ext:'.html',
    sha:rawStored.sha,
    snapshot:extracted.snapshot,
    cover:extracted.cover,
    blocks:extracted.blocks,
    grade:hasMissing?'partial':'full',
    coverage:hasMissing?extracted.missingImages.join('；'):null,
   },
  }))
 }

 // Branch B: Subtitle-only supplement (SP05 untimed subtitle vs YT04 reviewed subtitle on existing media)
 if(payload.kind==='subtitle'){
  const parsed=parseSubtitleText(payload.content)
  const curRow=db.prepare('SELECT r.data FROM source s JOIN revision r ON r.id=s.current WHERE s.slug=?').get(item.slug)
  const oldData=curRow?JSON.parse(curRow.data):{}
  const hasMedia=!!(oldData.original||payload.mediaBuffer)
  const duration=payload.duration??oldData.duration??null
  const subStored=storeMediaBuffer(Buffer.from(String(payload.content||''),'utf8'),'.txt')

  if(!hasMedia||!parsed.timed){
   const blocks=parsed.timed
    ?parsed.cues
    :[{id:'b1',type:'paragraph',text:parsed.plainText}]
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'missing_media',
    missing:[!hasMedia?'仅有无原片字幕，字幕可读但整片未齐':'字幕缺少时间码，整片未齐'],
    files:[subStored.rel],
    action:'supplement',
    dataPatch:{
     blocks,
     grade:'partial',
     coverage:'字幕可读，但缺少授权原片或时间码',
    },
   }))
  }

  // Has media + timed cues: check coverage & review status
  const maxEnd=Math.max(...parsed.cues.map(c=>c.end))
  if(duration&&duration-maxEnd>2&&payload.disableAsrFallback){
   const gapSec=Math.round(duration-maxEnd)
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'incomplete',
    missing:[`字幕仅覆盖至 ${Math.round(maxEnd)} 秒，缺失后 ${gapSec} 秒内容`],
    files:[subStored.rel],
    action:'supplement',
    dataPatch:{
     blocks:parsed.cues,
     duration,
     grade:'partial',
     coverage:`字幕缺失后 ${gapSec} 秒`,
    },
   }))
  }

  if(payload.unreviewed){
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'incomplete',
    missing:['自动字幕未经校对复核，存在缺漏或否定词待核'],
    files:[subStored.rel],
    action:'supplement',
    dataPatch:{
     blocks:parsed.cues,
     duration,
     grade:'partial',
     coverage:'自动字幕待校对',
    },
   }))
  }

  const reviewedCues=parsed.cues.map(c=>({...c,reviewed:true,edited:c.text}))
  return atomic(db,()=>transitionItem(db,item.item_id,{
   state:'ready',
   reason:'verified',
   missing:[],
   files:[subStored.rel],
   action:'supplement',
   dataPatch:{
    blocks:reviewedCues,
    duration,
    grade:'full',
    coverage:null,
   },
  }))
 }

 // Branch C: Authorized video/audio + optional timed cues & frames (SP04, BI05, YT03, YT04)
 if(payload.kind==='video'||payload.kind==='audio'){
  const mediaBuf=Buffer.isBuffer(payload.mediaBuffer)?payload.mediaBuffer:Buffer.from(payload.mediaBuffer||'')
  const ext=payload.ext||(payload.kind==='audio'?'.m4a':'.mp4')
  const storedMedia=storeMediaBuffer(mediaBuf,ext)
  const files=[storedMedia.rel]
  const frames=[]
  for(const f of payload.frames||[]){
   const fBuf=Buffer.isBuffer(f.buffer)?f.buffer:Buffer.from(f.buffer||'')
   const fStored=storeMediaBuffer(fBuf,f.ext||'.png')
   files.push(fStored.rel)
   frames.push({src:fStored.rel,frame_time:f.frame_time,caption:f.caption||`${f.frame_time} 秒`})
  }

  const parsedSub=payload.subtitle?parseSubtitleText(payload.subtitle):{timed:false,cues:[]}
  const cues=parsedSub.cues.map(c=>{
   const hitFrame=frames.find(f=>c.start<=f.frame_time&&f.frame_time<c.end)
   return hitFrame?{...c,src:hitFrame.src,frameTime:hitFrame.frame_time,caption:hitFrame.caption}:c
  })
  const duration=payload.duration||0
  const maxEnd=cues.length?Math.max(...cues.map(c=>c.end)):0

  if(!cues.length){
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'incomplete',
    missing:['已存原片但缺少带时间码的字幕或转写'],
    files,
    action:'supplement',
    dataPatch:{
     title:payload.title||undefined,
     kind:payload.kind,
     original:storedMedia.rel,
     download:storedMedia.rel,
     ext,
     sha:storedMedia.sha,
     duration,
     frames,
     cover:frames[0]?.src||'',
     blocks:[],
     grade:'partial',
    },
   }))
  }

  if(duration>0&&duration-maxEnd>2&&payload.disableAsrFallback){
   const gapSec=Math.round(duration-maxEnd)
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'incomplete',
    missing:[`字幕仅覆盖至 ${Math.round(maxEnd)} 秒，缺失后 ${gapSec} 秒内容`],
    files,
    action:'supplement',
    dataPatch:{
     title:payload.title||undefined,
     kind:payload.kind,
     original:storedMedia.rel,
     download:storedMedia.rel,
     ext,
     sha:storedMedia.sha,
     duration,
     frames,
     cover:frames[0]?.src||'',
     blocks:cues,
     grade:'partial',
     coverage:`字幕仅覆盖至 ${Math.round(maxEnd)} 秒，缺失后 ${gapSec} 秒`,
    },
   }))
  }

  if(payload.unreviewed){
   return atomic(db,()=>transitionItem(db,item.item_id,{
    state:'need',
    reason:'incomplete',
    missing:['自动字幕未经校对复核，存在缺漏或否定词待核'],
    files,
    action:'supplement',
    dataPatch:{
     title:payload.title||undefined,
     kind:payload.kind,
     original:storedMedia.rel,
     download:storedMedia.rel,
     ext,
     sha:storedMedia.sha,
     duration,
     frames,
     cover:frames[0]?.src||'',
     blocks:cues,
     grade:'partial',
     coverage:'自动字幕待核对',
    },
   }))
  }

  return atomic(db,()=>transitionItem(db,item.item_id,{
   state:'ready',
   reason:'verified',
   missing:[],
   files,
   action:'supplement',
   dataPatch:{
    title:payload.title||undefined,
    kind:payload.kind,
    original:storedMedia.rel,
    download:storedMedia.rel,
    ext,
    sha:storedMedia.sha,
    duration,
    frames,
    cover:frames[0]?.src||'',
    blocks:cues,
    grade:'full',
    coverage:null,
   },
  }))
 }

 throw new V3Error('INVALID_INPUT',null,'unsupported supplement kind')
}

// HTTP handler for /api/v3/inbox and /api/v3/inbox/:op_id
export async function handleV3InboxHttp(db,req,res,url,processor){
 const sendJson=(status,obj,retryAfter=null)=>{
  if(retryAfter!=null)res.setHeader('Retry-After',String(retryAfter))
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(obj))
 }

 try{
  const device=authenticateDevice(db,req,'inbox')
  const pathname=url.pathname

  // GET /api/v3/inbox/:op_id
  if(pathname.startsWith('/api/v3/inbox/')){
   if(req.method!=='GET'&&req.method!=='HEAD'){
    throw new V3Error('BAD_REQUEST',null,'method not allowed')
   }
   const rawOpId=pathname.slice('/api/v3/inbox/'.length)
   if(rawOpId.includes('/'))throw new V3Error('NOT_FOUND',null,'invalid path')
   let opId
   try{opId=decodeURIComponent(rawOpId)}catch{throw new V3Error('BAD_REQUEST',null,'bad encoding')}
   const receipt=getInboxReceipt(db,{deviceId:device.device_id,opId})
   res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'})
   return res.end(req.method==='HEAD'?undefined:JSON.stringify(receipt))
  }

  // POST /api/v3/inbox
  if(pathname==='/api/v3/inbox'){
   if(req.method!=='POST')throw new V3Error('BAD_REQUEST',null,'expected POST')
   const ct=String(req.headers['content-type']||'').trim()
   const lowerCt=ct.toLowerCase()
   let submission

   if(lowerCt.startsWith('application/json')){
    const clHeader=req.headers['content-length']
    if(clHeader!==undefined&&Number(clHeader)>MAX_JSON_BYTES){
     throw new V3Error('TOO_LARGE',null,'json body exceeds limit')
    }
    const chunks=[]
    let len=0
    for await(const c of req){
     len+=c.length
     if(len>MAX_JSON_BYTES)throw new V3Error('TOO_LARGE',null,'json body exceeds limit')
     chunks.push(c)
    }
    const text=decodeUtf8Strict(Buffer.concat(chunks))
    const parsed=parseStrictJson(text)
    submission=validateJsonSubmission(parsed)
   }else if(lowerCt.startsWith('multipart/form-data')){
    const tmpDir=folder(path.join(home,'runtime'))
    submission=await parseMultipartSubmission(req,tmpDir)
   }else{
    throw new V3Error('UNSUPPORTED',null,'unsupported content-type')
   }

   const {httpStatus,receipt,jobId}=submitInbox(db,{
    deviceId:device.device_id,
    deviceLabel:device.label,
    submission,
   })
   if(jobId&&processor){
    setImmediate(()=>processor.kick())
   }
   return sendJson(httpStatus,receipt)
  }

  throw new V3Error('NOT_FOUND',null,'unknown v3 inbox endpoint')
 }catch(err){
  if(err instanceof V3Error){
   return sendJson(err.status,err.toPayload(),err.retryAfter)
  }
  const internal=new V3Error('INTERNAL',null,String(err?.message||err))
  return sendJson(internal.status,internal.toPayload())
 }
}

// Helper for 04 receive & Drop-in to record four-state v3_item + v3_receipt atomically
export function syncV3ReceiptForSlug(db,{slug,opId,deviceId='04-receive',kind='receive',contentSha=null,canonicalUrl=null,sourceKind='article',note='',state,reason,missing=[],payloadFp=''}){
 const cleanMissing=normalizeMissing(state,missing)
 const t=now()
 const existingItem=db.prepare('SELECT * FROM v3_item WHERE slug=?').get(slug)
 let itemId,version
 if(existingItem){
  itemId=existingItem.item_id
  version=existingItem.version+1
  db.prepare('UPDATE v3_item SET content_sha=COALESCE(?,content_sha),canonical_url=COALESCE(?,canonical_url),source_kind=COALESCE(?,source_kind),state=?,reason=?,missing_json=?,version=?,updated_at=? WHERE item_id=?')
   .run(contentSha,canonicalUrl,sourceKind,state,reason,JSON.stringify(cleanMissing),version,t,itemId)
 }else{
  itemId=randomUUID()
  version=1
  db.prepare(`INSERT INTO v3_item(item_id,slug,content_sha,canonical_url,source_kind,state,reason,missing_json,version,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
   .run(itemId,slug,contentSha,canonicalUrl,sourceKind,state,reason,JSON.stringify(cleanMissing),version,t,t)
 }
 const existingReceipt=db.prepare('SELECT * FROM v3_receipt WHERE device_id=? AND op_id=?').get(deviceId,opId)
 let receiptId
 if(existingReceipt){
  receiptId=existingReceipt.receipt_id
  db.prepare('UPDATE v3_receipt SET state=?,reason=?,missing_json=?,version=?,content_sha=COALESCE(?,content_sha),updated_at=? WHERE receipt_id=?')
   .run(state,reason,JSON.stringify(cleanMissing),version,contentSha,t,receiptId)
 }else{
  receiptId=randomUUID()
  db.prepare(`INSERT INTO v3_receipt(receipt_id,device_id,op_id,item_id,kind,payload_fp,content_sha,note,raw_meta_json,state,reason,missing_json,version,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,'{}',?,?,?,?,?,?)`)
   .run(receiptId,deviceId,opId,itemId,kind,payloadFp||hash(opId),contentSha,note||'',state,reason,JSON.stringify(cleanMissing),version,t,t)
 }
 return {
  state,
  receipt_id:receiptId,
  item_id:itemId,
  version,
  need_reason:state==='need'?reason:null,
  missing:cleanMissing,
 }
}

// Read v3 receipts & state for detail/homepage rendering
export function getV3ItemInfoBySlug(db,slug){
 const item=db.prepare('SELECT * FROM v3_item WHERE slug=?').get(slug)
 if(!item)return null
 const receipts=db.prepare('SELECT receipt_id,device_id,op_id,kind,note,raw_meta_json,state,reason,version,created_at,updated_at FROM v3_receipt WHERE item_id=? ORDER BY created_at ASC').all(item.item_id)
 return {
  item_id:item.item_id,
  state:item.state,
  reason:item.reason,
  missing:JSON.parse(item.missing_json||'[]'),
  version:item.version,
  receipts:receipts.map(r=>{
   const meta=JSON.parse(r.raw_meta_json||'{}')
   return {
    receipt_id:r.receipt_id,
    op_id:r.op_id,
    kind:r.kind,
    note:r.note,
    source_label:meta.device_label||r.device_id,
    forwarded_at:r.created_at,
    time_anchor:meta.time_anchor??null,
   }
  }),
 }
}

// CLI entry for `./run inbox-token create|list|revoke`
async function cli(){
 const {dbOpen}=await import('./db.mjs')
 const [sub,...args]=process.argv.slice(2)
 const db=dbOpen()
 try{
  const flag=name=>{
   const i=args.indexOf(name)
   return i>=0&&i+1<args.length?args[i+1]:null
  }
  if(sub==='create'){
   const deviceId=flag('--device')
   const label=flag('--label')||deviceId
   const scope=flag('--scope')||'inbox'
   const res=createDeviceToken(db,{deviceId,label,scope})
   console.log(JSON.stringify(res))
  }else if(sub==='list'){
   console.log(JSON.stringify(listDeviceTokens(db)))
  }else if(sub==='revoke'){
   const deviceId=flag('--device')
   console.log(JSON.stringify(revokeDeviceToken(db,deviceId)))
  }else{
   console.error('用法: ./run inbox-token create --device <id> --label <name> | list | revoke --device <id>')
   process.exitCode=1
  }
 }finally{db.close()}
}

if(process.argv[1]===new URL(import.meta.url).pathname)cli()
