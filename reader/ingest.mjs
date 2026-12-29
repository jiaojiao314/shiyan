import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {dbOpen,home,key,hash,now,atomic,check} from './db.mjs'
import {safe,child,folder,drop,link,supported,digest,convert,store} from './build.mjs'
import {syncV3ReceiptForSlug,parseMarkdownOrTextBlocks,storeMediaBuffer} from './v3_inbox.mjs'
import {syncRevisionToEv} from './v3_search.mjs'

export function guard(db,required=false){
 const command=process.env.SHIYAN_GUARD
 if(!command)return !required&&!db.prepare("SELECT 1 FROM settings WHERE name='guard'").get()
 return path.isAbsolute(command)&&spawnSync(command,[],{timeout:5000,killSignal:'SIGKILL',stdio:'ignore'}).status===0
}
const alias=v=>typeof v==='string'&&/^[a-f0-9]{32,64}$/.test(v)
function requireValue(ok,reason){if(!ok)throw Error(reason)}
const canon=x=>Array.isArray(x)?x.map(canon):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canon(x[k])])):x
const stamp=x=>hash(JSON.stringify(canon(x)))
const current=(db,slug)=>db.prepare('SELECT r.* FROM visible s JOIN revision r ON r.id=s.current WHERE s.slug=?').get(slug)
const byId=(db,id)=>db.prepare('SELECT slug FROM event WHERE id=?').get(id)?.slug
const baseLink=url=>url?new URL(url).origin+new URL(url).pathname:''
export function normalizeLink(value){
 const raw=link(value)
 if(!raw)return ''
 try{
  const u=new URL(raw)
  if(u.hostname==='mp.weixin.qq.com'&&u.hash==='#rd'){
   u.hash=''
   return u.href
  }
 }catch{}
 return raw
}
export function trusted(url){
 const norm=normalizeLink(url)
 if(!norm)return false
 const u=new URL(norm)
 if(u.protocol!=='https:'||u.hash||u.pathname==='/')return false
 if(u.hostname==='mp.weixin.qq.com'&&u.pathname==='/s')return /^[0-9a-f]{32}$/i.test(u.searchParams.get('sn')||'')
 return true
}
const matches=(db,url)=>{
 const norm=normalizeLink(url)
 if(!norm)return []
 const rows=db.prepare('SELECT slug FROM event WHERE link=?').all(norm)
 if(rows.length||!norm.startsWith('https://mp.weixin.qq.com/'))return rows
 return db.prepare('SELECT slug FROM event WHERE link=?').all(norm+'#rd')
}
function isWecomTextRecord(x){
 if(!x||typeof x!=='object'||x.legacy||x.op==='supplement')return false
 if(x.message_type==='wecom_text')return true
 return x.kind==='text'&&typeof x.source_label==='string'&&/企微|企业微信/i.test(x.source_label)
}
function extKind(file){
 const ext=path.extname(file||'').toLowerCase()
 return ({'.html':'article','.htm':'article','.md':'text','.markdown':'text','.txt':'text','.mp4':'video','.mov':'video','.m4a':'audio','.pdf':'pdf'})[ext]||null
}
function receipt(db,status,revision){
 const row=db.prepare("SELECT slug,data FROM revision WHERE id=?").get(revision)
 const d=JSON.parse(row.data)
 const business_status=d.complete&&d.grade!=='partial'?'complete':'pending'
 const v3=d.v3_receipt||null
 const defaultState=business_status==='complete'?'ready':(d.grade==='partial'?'need':'lead')
 const state=v3?.state||defaultState
 const missing=Array.isArray(v3?.missing)?v3.missing:(state==='need'?[d.coverage||'提取不全，待补原件']:[])
 const need_reason=v3?.need_reason!==undefined?v3.need_reason:(state==='need'?'incomplete':null)
 return {
  status,revision,reason:null,business_status,grade:d.grade??null,
  state,
  receipt_id:v3?.receipt_id??null,
  item_id:v3?.item_id??null,
  version:v3?.version??1,
  need_reason,
  missing,
 }
}
function prior(db,id,digest){
 const row=db.prepare('SELECT * FROM operation WHERE id=?').get(id)
 if(!row)return
 requireValue(row.digest===digest,'event_conflict')
 return receipt(db,'duplicate',row.revision)
}
const isMpCard=x=>x.kind==='article'&&String(x.source_key||'').startsWith('wecom-mp:')&&/^https:\/\/mp\.weixin\.qq\.com\//.test(x.source_url||'')
const previewOnly=s=>/(?:卡片可见摘要|目前只核到|未把它当作正文分析|仅见卡片预览|未读正文|未读取正文|原文未读|人机验证页|待补原件)/.test(String(s||''))
function validate(x,migration){
 check(x&&typeof x==='object'&&!Array.isArray(x))
 if('version' in x)check([1,'v1','1'].includes(x.version))
 if('v' in x)check([1,'v1','1'].includes(x.v))
 if(migration)check(x.event_id===null&&Number.isSafeInteger(x.legacy?.id)&&x.legacy.id>0)
 else check(alias(x.event_id)&&!('legacy' in x))
 check(!('op' in x)||['supplement','correct'].includes(x.op))
 if(x.op){
  check(!migration&&(x.target===null||alias(x.target))&&typeof x.previous==='string'&&/^[a-f0-9]{64}$/.test(x.previous))
 }else check(!('target' in x||'previous' in x))
 if(x.op!=='supplement'){
  for(const f of ['source_key','title','source_label','forwarded_at','message','reason'])check(x[f]===null||typeof x[f]==='string')
  if('text' in x)check(x.text===null||typeof x.text==='string')
  if('message_type' in x)check(x.message_type===null||x.message_type==='wecom_text')
  check(['pending','complete'].includes(x.status)&&[null,'article','video','audio','pdf','text'].includes(x.kind))
  if(x.forwarded_at!==null){
   const t=x.forwarded_at
   check(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(t)&&Number.isFinite(Date.parse(t))&&new Date(t.slice(0,10)).toISOString().startsWith(t.slice(0,10)))
  }
  const inlineText=isWecomTextRecord(x)&&!x.attachment&&typeof (x.text||x.message)==='string'&&(x.text||x.message).trim().length>0&&!(x.text||x.message).trim().startsWith('[线索卡]')
  check(x.status!=='complete'||x.attachment||inlineText)
 }else{
  check(x.attachment&&Object.keys(x).every(k=>['op','target','previous','event_id','attachment','source_key','source_url','source_label','sha256','v','version','article_summary'].includes(k)))
 }
 if(x.source_url!=null)check(typeof x.source_url==='string'&&link(x.source_url))
 if(x.attachment!=null)check(typeof x.attachment==='string'&&supported.test(x.attachment))
}
function target(db,x){
 const normUrl=normalizeLink(x.source_url)
 const candidates=matches(db,normUrl)
 if(!x.target){
  requireValue(trusted(normUrl)&&candidates.length===1,'ambiguous')
  return candidates[0].slug
 }
 const slug=byId(db,x.target)
 requireValue(slug&&(!candidates.length||candidates.some(c=>c.slug===slug)),'target_conflict')
 return slug
}
function decodeHtmlAttrUrl(raw){
 if(typeof raw!=='string'||!raw)return ''
 return raw.trim().replaceAll('&amp;','&').replaceAll('&#38;','&').replaceAll('&#x26;','&')
}
// A SingleFile, Ego Lite, MOTW, canonical, or og:url hint can only veto a conflicting
// explicit association. Never publish its raw query string or use it to select a target.
export function verifySource(material,url){
 const expectedUrl=normalizeLink(url)
 if(!expectedUrl||material?.kind!=='article')return
 const buf=Buffer.alloc(65536)
 const fd=fs.openSync(safe(home+'/'+material.download),'r')
 let head
 try{head=buf.toString('utf8',0,fs.readSync(fd,buf))}finally{fs.closeSync(fd)}
 const marker=head.slice(0,16384).match(/<!--\s*Page saved with (SingleFile|Ego Lite)\b([\s\S]*?)-->/i)
 let raw=marker?.[2].match(/^\s*url:\s*(https?:\/\/\S+)/mi)?.[1]||''
 if(!raw){
  // Fallback aligned with capture/singlefile.mjs: MOTW -> link[rel=canonical] -> meta og:url/source_url
  const motw=head.slice(0,16384).match(/<!--\s*saved from url=\(\d+\)\s*(https?:\/\/[^\s>]+)\s*-->/i)?.[1]||''
  const canonical=
   head.match(/<link\b[^>]*\brel=["'][^"']*\bcanonical\b[^"']*["'][^>]*\bhref=["'](https?:\/\/[^"']+)["']/i)?.[1]||
   head.match(/<link\b[^>]*\bhref=["'](https?:\/\/[^"']+)["'][^>]*\brel=["'][^"']*\bcanonical\b[^"']*["']/i)?.[1]||
   head.match(/<link\b[^>]*\brel=canonical\b[^>]*\bhref=["'](https?:\/\/[^"']+)["']/i)?.[1]||
   ''
  const metaUrl=
   head.match(/<meta\b[^>]*\b(?:property|name)=["']?(?:og:url|ego:source_url|source_url)["']?[^>]*\bcontent=["'](https?:\/\/[^"']+)["']/i)?.[1]||
   head.match(/<meta\b[^>]*\bcontent=["'](https?:\/\/[^"']+)["'][^>]*\b(?:property|name)=["']?(?:og:url|ego:source_url|source_url)["']?/i)?.[1]||
   ''
  raw=decodeHtmlAttrUrl(motw||canonical||metaUrl)
 }else{
  raw=decodeHtmlAttrUrl(raw)
 }
 const source=normalizeLink(raw)
 requireValue(source&&baseLink(source)===baseLink(expectedUrl),'target_conflict')
 const actual=new URL(source),expected=new URL(expectedUrl)
 if(expected.hostname==='mp.weixin.qq.com'&&expected.pathname==='/s'){
  requireValue(trusted(expectedUrl)&&trusted(source),'target_conflict')
  for(const name of ['__biz','mid','idx','sn']){
   const a=actual.searchParams.getAll(name),b=expected.searchParams.getAll(name)
   requireValue(a.length<=1&&b.length<=1&&(!b.length||a[0]===b[0]),'target_conflict')
  }
 }else requireValue(actual.search===expected.search,'target_conflict')
}
function commit(db,{id,fingerprint,slug,x,material,previous,payload,action,rawDownload=null,rawSha=null,convertError=null}){
 const replay=prior(db,id,fingerprint)
 if(replay)return replay
 const before=current(db,slug)
 requireValue(previous?before?.id===previous:!byId(db,slug),'stale')
 if(before){
  const old=JSON.parse(before.data),ctx=old.context
  // A full correction cannot relabel a web card as text to bypass its required snapshot.
  if(old.kind==='article'){
   if(action==='correct')requireValue(x.kind==='article','kind_conflict')
   if(material)requireValue(material.kind==='article'&&material.snapshot,'kind_conflict')
  }
  if(material?.kind==='text')requireValue(old.kind==='text','kind_conflict')
  if(action==='supplement'){
   requireValue(!old.complete||old.grade==='partial','already_complete')
   for(const k of ['source_key','source_label','source_url']){
    if(x[k]!=null)requireValue(typeof x[k]==='string'&&(!ctx[k]||x[k]===ctx[k]),'target_conflict')
   }
   // Optional reviewed note only on the first full article. Never replace a prior message.
   let message=ctx.message
   if('article_summary' in x){
    requireValue(isMpCard(ctx)&&ctx.message==null&&typeof x.article_summary==='string'&&x.article_summary.trim().length>=12&&x.article_summary.length<=4096&&!previewOnly(x.article_summary),'summary_review')
    if(material?.kind==='article'&&material.snapshot&&material.grade==='full')message=x.article_summary.trim()
   }
   x={...ctx,message,...Object.fromEntries(['source_key','source_label','source_url'].filter(k=>x[k]!=null).map(k=>[k,x[k]])),status:'complete',reason:null}
  }
 }
 const l=x.legacy,hidden=l?.withdrawn||l?.revoked
 const url=normalizeLink(x.source_url)
 if(material&&x.kind)requireValue(x.kind===material.kind,'kind_conflict')
 verifySource(material,url)
 const retained=!!material&&x.status==='complete'
 const complete=retained&&material.grade!=='partial'
 const excerpt=l?.excerpt
 const data={slug,context:x,title:x.title||material?.title||'未命名材料',kind:x.kind,author:x.source_label,
  asset_type:material?.asset_type||(isWecomTextRecord(x)?'wecom_text':null),
  // Keep the public receipt contract stable while retaining a sanitized,
  // machine-readable converter failure for operators and follow-up repair.
  convert_error_code:convertError?.conversionCode||null,
  coverage:convertError?'原件已留存，转换解析失败，待补件':(l?.scope||x.reason),
  blocks:excerpt?[{id:'excerpt',type:'paragraph',text:excerpt}]:[],
  ...(retained?material:(rawDownload?{download:rawDownload,sha:rawSha||'',files:[rawDownload]}:{})),
  url:url||material?.url||'',complete}
 data.title=x.title||material?.title||'未命名材料'
 data.author=material?.author||x.source_label||''
 if(retained&&l)data.context={...x,legacy:{id:l.id,url:l.url,read:l.read,disputed:l.disputed}}
 const revision=stamp([slug,previous||null,id,fingerprint]),time=now()
 db.prepare('INSERT INTO source VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,time,revision)
 let v3Meta=null
 if(!l){
  const isCard=typeof x.message==='string'&&x.message.trim().startsWith('[线索卡]')
  let v3State,v3Reason,v3Missing=[]
  if(complete){
   v3State='ready';v3Reason='verified';v3Missing=[]
  }else if(convertError){
   v3State='need';v3Reason='unreadable';v3Missing=['原件已落盘留存，转换解析失败，待核对或补件']
  }else if(material&&material.grade==='partial'){
   v3State='need';v3Reason=material.warnings?.includes('missing_image')?'missing_media':'incomplete'
   v3Missing=material.warnings?.length?material.warnings:['文件已留存，内容提取不全，待补件']
  }else if(isCard){
   v3State='need';v3Reason='card_only';v3Missing=['仅有线索卡描述，缺少原件或全文']
  }else{
   v3State='lead';v3Reason='queued';v3Missing=[]
  }
  const srcKind=action==='local'?'dropin':'receive'
  v3Meta=syncV3ReceiptForSlug(db,{
   slug,
   opId:id,
   deviceId:action==='local'?'dropin':'04-receive',
   kind:srcKind,
   contentSha:material?.sha||rawSha||null,
   canonicalUrl:url||null,
   sourceKind:data.kind||'article',
   note:typeof x.message==='string'?x.message:'',
   state:v3State,
   reason:v3Reason,
   missing:v3Missing,
   payloadFp:fingerprint,
  })
  data.v3_receipt=v3Meta
  data.item_id=v3Meta.item_id
  data.v3_state=v3Meta.state
  data.v3_reason=v3Reason
  data.v3_missing=v3Meta.missing
  data.v3_version=v3Meta.version
 }
 db.prepare('INSERT INTO revision VALUES(?,?,?,?,?)').run(revision,slug,time,JSON.stringify(data),action||'receive')
 db.prepare('INSERT INTO event VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET context=excluded.context,link=excluded.link').run(slug,slug,JSON.stringify(data.context),url,l?.id??null)
 db.prepare('INSERT INTO operation VALUES(?,?,?,?,?)').run(id,fingerprint,slug,revision,JSON.stringify(payload))
 db.prepare('INSERT INTO search_text VALUES(?,?)').run(revision,[data.title,...data.blocks.flatMap(b=>[b.text,b.raw,b.edited,b.caption])].join('\n'))
 if(hidden){
  db.prepare('INSERT OR IGNORE INTO hidden VALUES(?)').run(slug)
  const goneSec=Math.floor(Date.now()/1000)
  db.prepare('UPDATE ev SET gone=CASE WHEN ?>known THEN ? ELSE known+1 END WHERE revision_id IN (SELECT id FROM revision WHERE slug=?) AND gone IS NULL').run(goneSec,goneSec,slug)
 }else{
  syncRevisionToEv(db,{slug,revisionId:revision,created:time,data,issue:'shared'})
 }
 if(l)db.prepare("INSERT OR IGNORE INTO settings VALUES('guard','required')").run()
 if(typeof l?.read==='boolean')db.prepare('INSERT OR IGNORE INTO reading VALUES(?,?,?)').run(slug,+l.read,time)
 for(const f of (material?.files||(rawDownload?[rawDownload]:[])))db.prepare('INSERT OR IGNORE INTO files VALUES(?,?)').run(revision,f)
 return receipt(db,'accepted',revision)
}
export async function ingest(db,x,base,migration=false,douyin=null){
 validate(x,migration)
 const file=x.attachment?child(base,x.attachment):null
 if(file)check((fs.statSync(file).mode&0o077)===0&&fs.statSync(file).uid===process.getuid())
 const sha=file?digest(file):null
 if(x.sha256!=null)check(x.sha256===sha)
 const internal=migration?'legacy-'+x.legacy.id:x.event_id
 const fingerprint=stamp([x,sha])
 const id=migration?internal+':'+fingerprint:internal
 const replay=prior(db,id,fingerprint)
 if(replay)return replay
 // Keep replays idempotent. Scope local processing evidence to 04's private batches.
 if(!migration&&!x.op&&isMpCard(x)){
  if(x.status==='pending')requireValue(x.message==null,'summary_review')
  else requireValue(!previewOnly(x.message),'summary_review')
 }
 const inbox04=!migration&&/\/\.orca\/bots\/bot-4\/memory\/wecom-private\/batches\/inbox04-[^/]+$/.test(base)
 if(inbox04&&!x.op&&x.kind==='article'){
  requireValue(fs.existsSync(path.join(base,'attempt.json')),'use_inbox04')
  if(x.status==='pending')requireValue(x.message==null,'summary_review')
  if(x.status==='complete')requireValue(typeof x.message==='string'&&x.message.trim().length>=12&&!previewOnly(x.message),'summary_review')
 }
 const slug=x.op?target(db,x):internal
 const old=current(db,slug)
 if(x.op)requireValue(old&&old.id===x.previous,'stale')
 if(inbox04&&x.op==='supplement'&&old){
  const c=JSON.parse(old.data).context
  if(isMpCard(c)){
   requireValue(fs.existsSync(path.join(base,'attempt.json')),'use_inbox04')
   requireValue(!previewOnly(c.message)&&(c.message!=null||'article_summary' in x),'summary_review')
  }
 }
 if(migration&&old&&JSON.parse(old.data).complete&&!x.legacy.withdrawn&&!x.legacy.revoked)throw Error('stale')
 // Pre-check format compatibility before staging raw original so protocol/kind conflicts still reject cleanly.
 if(file&&!migration){
  const ek=extKind(file)
  if(x.kind)requireValue(x.kind===ek,'kind_conflict')
  if(old){
   const oldData=JSON.parse(old.data)
   if(oldData.kind==='article'){
    if(x.op==='correct')requireValue(x.kind==='article','kind_conflict')
    requireValue(ek==='article','kind_conflict')
   }
   if(ek==='text')requireValue(oldData.kind==='text','kind_conflict')
   if(x.op==='supplement')requireValue(!oldData.complete||oldData.grade==='partial','already_complete')
  }
 }
 // Stage raw attachment atomically into media/ BEFORE convert() so conversion failures never lose the original.
 let rawDownload=null
 if(file&&!migration){
  const ext=path.extname(file).toLowerCase()
  rawDownload=store(file,ext==='.pdf'?'.pdf':'.bin')
 }
 let material=null
 let convertError=null
 let effectiveX=x
 let effectiveSha=sha
 if(file){
  try{
   material=await convert(file,sha)
   if(material&&isWecomTextRecord(x))material.asset_type='wecom_text'
  }catch(err){
   if(migration)throw err
   convertError=err
   // Keep plain-text receipts searchable even when the optional converter is
   // unavailable. Markdown and text files can be parsed by the built-in
   // block parser without changing the retained original.
   if(['.md','.markdown','.txt'].includes(path.extname(file).toLowerCase())){
    try{
     const parsed=parseMarkdownOrTextBlocks(fs.readFileSync(file,'utf8'),true)
     material={kind:'text',title:parsed.title,author:'',published:'',grade:'full',warnings:[],blocks:parsed.blocks,files:[rawDownload],download:rawDownload,sha:effectiveSha,ext:path.extname(file).toLowerCase(),complete:true}
     convertError=null
    }catch{}
   }
  }
  check(digest(file)===sha)
  // Local Douyin post-processing supplies verified original blocks and media
  // evidence after the ordinary Markdown/text attachment has been converted.
  if(douyin&&material){
   check(material.kind==='text')
   material.blocks.unshift(...douyin.blocks)
   material.files.push(...douyin.files)
   material.douyin=douyin.info
  }
 }else if(!migration&&isWecomTextRecord(x)){
  const inlineBody=(typeof x.text==='string'&&x.text.trim())?x.text:(typeof x.message==='string'?x.message:'')
  if(inlineBody.trim()&&!inlineBody.trim().startsWith('[线索卡]')){
   const stored=storeMediaBuffer(Buffer.from(inlineBody,'utf8'),'.txt')
   const parsed=parseMarkdownOrTextBlocks(inlineBody,true)
   rawDownload=stored.rel
   effectiveSha=stored.sha
   material={
    sha:stored.sha,
    download:stored.rel,
    ext:'.txt',
    frames:[],
    original:'',
    snapshot:'',
    cover:'',
    caption:'',
    kind:'text',
    asset_type:'wecom_text',
    title:x.title||parsed.title,
    author:x.source_label||'企微文字消息',
    published:'',
    grade:'full',
    warnings:[],
    blocks:parsed.blocks,
    url:normalizeLink(x.source_url),
    files:[stored.rel],
    complete:true,
   }
   effectiveX={...x,kind:'text',status:'complete',reason:null,source_label:x.source_label||'企微文字消息'}
  }
 }
 return atomic(db,()=>{
  const duplicate=prior(db,id,fingerprint)
  if(duplicate)return duplicate
  if(x.op)check(target(db,x)===slug)
  return commit(db,{id,fingerprint,slug,x:effectiveX,material,previous:migration?old?.id:x.previous,payload:x,action:x.op,rawDownload,rawSha:effectiveSha,convertError})
 })
}
function fault(e){
 const allowed=['stale','event_conflict','target_conflict','kind_conflict','already_complete','ambiguous','guard','summary_review','use_inbox04']
 return {
  status:e.message==='ambiguous'?'review':'rejected',
  revision:null,business_status:null,grade:null,
  reason:allowed.includes(e.message)?e.message:'invalid_or_conversion_failed',
  state:null,receipt_id:null,item_id:null,version:null,need_reason:null,missing:[],
 }
}
function output(line,result){console.log(JSON.stringify({line,...result}))}
export function lookup(db,id){
 const row=alias(id)&&current(db,byId(db,id)||'')
 if(!row)return {status:'unknown',revision:null,grade:null,state:null,receipt_id:null,item_id:null,version:null,need_reason:null,missing:[]}
 const r=receipt(db,'lookup',row.id)
 return {
  status:r.business_status,revision:row.id,grade:r.grade,
  state:r.state,receipt_id:r.receipt_id,item_id:r.item_id,
  version:r.version,need_reason:r.need_reason,missing:r.missing,
 }
}
async function cli(){
 const [cmd,input]=process.argv.slice(2)
 if(cmd==='lookup'){
  const db=new DatabaseSync(safe(home+'/reader.sqlite'),{readOnly:true})
  check(guard(db))
  fs.readFileSync(0,'utf8').split(/\r?\n/).forEach((line,i)=>{if(line)output(i+1,lookup(db,line))})
  return db.close()
 }
 const db=dbOpen(),migration=cmd==='import'
 if(cmd==='scan'||cmd==='retry'){
  check(guard(db))
  await scan(db,cmd==='retry')
 }else{
  check(cmd==='receive'||migration)
  if(migration)check(input===process.env.SHIYAN_HOME+'/legacy.jsonl')
  const dir=path.dirname(safe(input))
  check(fs.statSync(input).uid===process.getuid()&&fs.statSync(dir).uid===process.getuid())
  check(!(fs.statSync(dir).mode&0o077)&&!(fs.statSync(input).mode&0o077))
  const allowed=guard(db,migration)
  const lines=fs.readFileSync(input,'utf8').split(/\r?\n/)
  if(lines.at(-1)==='')lines.pop()
  for(const [i,line] of lines.entries()){
   try{
    requireValue(allowed,'guard')
    output(i+1,await ingest(db,JSON.parse(line),dir,migration))
   }catch(e){output(i+1,fault(e));process.exitCode=1}
  }
 }
 db.close()
}
if(process.argv[1]===new URL(import.meta.url).pathname)cli().catch(()=>{console.error('无法读取私有输入或权限不足');process.exitCode=1})

// Web uploads are renamed into a private queue before acknowledgement.
// Directory delivery is event-driven, with a recovery pass on startup.
export function destination(slug,revision){
 check(/^(legacy-\d+|[a-f0-9]{32,64}|local-[a-f0-9]{64})$/.test(slug)&&/^[a-f0-9]{64}$/.test(revision))
 return folder(folder(drop)+'/'+slug+'_'+revision)
}
export function enqueue(db,file,slug=null,previous=null,opts={}){
 const stat=fs.statSync(safe(file))
 check(supported.test(file)&&stat.size>0)
 const id=stamp([file,stat.ino,stat.size,stat.mtimeMs])
 const t=now()
 const channel=opts.source_channel||(slug?'supplement_upload':'dropin')
 db.prepare(`INSERT OR IGNORE INTO job(id,filename,target,previous,status,reason,created,stage,progress,size_bytes,source_channel,updated)
  VALUES(?,?,?,?,'queued',NULL,?,'queued',0,?,?,?)`).run(id,file,slug,previous,t,stat.size,channel,t)
 return id
}
export function recordFailedUploadJob(db,{filename,sizeBytes=0,target=null,previous=null,errorCode='UPLOAD_FAILED',reason='上传校验失败',sourceChannel='web_upload'}){
 const id='fail-'+key()
 const t=now()
 db.prepare(`INSERT INTO job(id,filename,target,previous,status,reason,created,stage,progress,error_code,missing_json,size_bytes,source_channel,updated)
  VALUES(?,?,?,?,'failed',?,?,'failed',100,?,'[]',?,?,?)`).run(id,filename,target,previous,reason,t,errorCode,sizeBytes,sourceChannel,t)
 return id
}
function discover(db){
 const visit=(dir,slug=null,previous=null)=>{
  for(const e of fs.readdirSync(dir,{withFileTypes:true})){
   if(e.name.startsWith('.'))continue
   const p=dir+'/'+e.name
   if(!slug&&e.isDirectory()){
    const m=/^(legacy-\d+|[a-f0-9]{32,64}|local-[a-f0-9]{64})_([a-f0-9]{64})$/.exec(e.name)
    if(m&&current(db,m[1]))visit(folder(p),m[1],m[2])
   }else if(e.isFile()&&supported.test(p)){
    try{fs.chmodSync(safe(p),0o600);enqueue(db,p,slug,previous)}catch{}
   }
  }
 }
 visit(folder(drop))
}
const JOB_REASON_MAP={
 ambiguous:{code:'AMBIGUOUS_TARGET',text:'原件链接与库中既有条目重叠，请从对应条目「为此条补原件」指定补件'},
 target_conflict:{code:'TARGET_CONFLICT',text:'补件来源与目标条目不一致，请核对后重新选择正确原件'},
 stale:{code:'STALE_VERSION',text:'目标条目已有新版本，请刷新页面后重新补件'},
 kind_conflict:{code:'KIND_CONFLICT',text:'补件类型与目标条目不匹配（网页卡须补 SingleFile HTML，不可用纯文本替换）'},
 already_complete:{code:'ALREADY_COMPLETE',text:'目标条目已收齐完整原件，无需重复补件'},
 guard:{code:'GUARD_UNAVAILABLE',text:'本机私有守卫暂不可用，请稍后重试'},
}
function setJobStage(db,id,stage,progress){
 db.prepare('UPDATE job SET stage=?,progress=?,updated=? WHERE id=?').run(stage,progress,now(),id)
}
async function processJob(db,j){
 setJobStage(db,j.id,'validating',15)
 const sha=digest(j.filename),fingerprint=stamp([sha,j.target,j.previous]),id='drop-'+fingerprint
 const replayed=prior(db,id,fingerprint)
 if(replayed){
  const slug=db.prepare('SELECT slug FROM revision WHERE id=?').get(replayed.revision)?.slug||null
  return {outcome:'duplicate',revision:replayed.revision,slug}
 }
 if(!j.target){
  const existingLocal=db.prepare('SELECT slug,current FROM visible WHERE slug=?').get('local-'+sha)
  if(existingLocal){
   return {outcome:'duplicate',revision:existingLocal.current,slug:existingLocal.slug}
  }
  const existingBySha=db.prepare(`
   SELECT v.slug,s.current FROM v3_item v JOIN visible s ON s.slug=v.slug
   WHERE v.content_sha=? AND v.state='ready' LIMIT 1
  `).get(sha)
  if(existingBySha){
   return {outcome:'duplicate',revision:existingBySha.current,slug:existingBySha.slug}
  }
 }
 setJobStage(db,j.id,'converting',45)
 const rawExt=path.extname(j.filename).toLowerCase()
 const rawDownload=store(j.filename,rawExt==='.pdf'?'.pdf':'.bin')
 const material=await convert(j.filename,sha)
 material.title=material.title?.replace(/^[a-f0-9]{48}-/,'')
 check(digest(j.filename)===sha&&guard(db))
 setJobStage(db,j.id,'indexing',85)
 return atomic(db,()=>{
  const dup=prior(db,id,fingerprint)
  if(dup){
   const slug=db.prepare('SELECT slug FROM revision WHERE id=?').get(dup.revision)?.slug||null
   return {outcome:'duplicate',revision:dup.revision,slug}
  }
  // SingleFile's stripped URL is an unverified hint, never a routing key.
  const candidates=material.url?db.prepare("SELECT slug,link FROM event WHERE link!=''").all().filter(c=>baseLink(c.link)===baseLink(material.url)):[]
  let slug=j.target,previous=j.previous
  if(!slug&&candidates.length)throw Error('ambiguous')
  let rec
  if(slug){
   requireValue(!candidates.length||candidates.some(c=>c.slug===slug),'target_conflict')
   rec=commit(db,{slug,id,fingerprint,material,previous,x:{},action:'supplement',payload:{sha,slug,previous},rawDownload,rawSha:sha})
  }else{
   slug='local-'+sha
   const x={event_id:null,source_key:null,source_label:null,forwarded_at:null,message:null,title:material.title,kind:material.kind,
    status:'complete',reason:null,source_url:null}
   rec=commit(db,{slug,id,fingerprint,material,x,payload:{sha},action:'local',rawDownload,rawSha:sha})
  }
  if(rec.grade==='partial'){
   const missing=Array.isArray(rec.missing)&&rec.missing.length?rec.missing:['原件已留存，但部分配图或正文提取不全']
   return {outcome:'partial',revision:rec.revision,slug,missing}
  }
  return {outcome:'done',revision:rec.revision,slug}
 })
}
export async function scan(db,retry=false){
 discover(db)
 if(retry)db.prepare("UPDATE job SET status='queued',stage='queued',progress=0,error_code=NULL,updated=? WHERE status IN ('failed','review') AND filename LIKE '/%'").run(now())
 const finishOk=db.prepare(`UPDATE job SET status=?,stage=?,progress=100,reason=?,error_code=?,missing_json=?,result_revision=?,result_slug=?,duplicate_of_revision=?,updated=? WHERE id=?`)
 for(const j of db.prepare("SELECT * FROM job WHERE status='queued' ORDER BY rowid").all()){
  try{
   check(guard(db))
   const res=await processJob(db,j)
   const t=now()
   if(res.outcome==='duplicate'){
    finishOk.run('duplicate','duplicate','库中已存在相同内容原件，未重复入库','DUPLICATE_CONTENT','[]',res.revision,res.slug,res.revision,t,j.id)
   }else if(res.outcome==='partial'){
    finishOk.run('partial','partial',res.missing.join('；'),'PARTIAL_EXTRACTION',JSON.stringify(res.missing),res.revision,res.slug,null,t,j.id)
   }else{
    finishOk.run('done','done',null,null,'[]',res.revision,res.slug,null,t,j.id)
   }
  }catch(e){
   const {reason}=fault(e)
   const isReview=['ambiguous','target_conflict','stale','kind_conflict','already_complete'].includes(reason)
   const mapped=JOB_REASON_MAP[reason]||{code:'CONVERT_FAILED',text:'文件解析失败，可能已损坏或格式异常，可重试或更换原件重新上传'}
   finishOk.run(isReview?'review':'failed',isReview?'review':'failed',mapped.text,mapped.code,'[]',null,null,null,now(),j.id)
  }
 }
}
export function watch(db){
 let running=false,pending=false,timer
 const kick=async()=>{
  pending=true
  if(running)return
  running=true
  try{while(pending){pending=false;if(guard(db))await scan(db)}}catch{console.error('投放目录暂不可用')}
  finally{running=false}
 }
 const watcher=fs.watch(folder(drop),{recursive:true},()=>{
  clearTimeout(timer);timer=setTimeout(kick,1300)
 })
 watcher.on('error',()=>console.error('请重新启动本机接件'))
 kick()
 return {kick,stop:()=>{watcher.close();clearTimeout(timer)}}
}
