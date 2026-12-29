import {render} from './render.mjs'
import {watchDouyin} from './douyin.mjs'
import {watch,guard,enqueue,destination,recordFailedUploadJob} from './ingest.mjs'
import {drop,folder,supported} from './build.mjs'
import {handleV3InboxHttp,createInboxProcessor} from './v3_inbox.mjs'
import {handleV3RoRpcHttp} from './v3_ro_http.mjs'
import {V3Error,cleanMarkdownExcerpt} from './v3_ingest_guard.mjs'
import {searchOwner,normalizeText,resolveAliasTerms} from './v3_search.mjs'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import {dbOpen,home,key,hash,atomic,check,state,record,query,day,getIndexStatus} from './db.mjs'

// Pin the loaded build at startup. Reading this per request would let a
// stale resident process claim the files of a newer deployment.
const releaseFiles=fs.readFileSync(new URL('../ops/wecom/release.txt',import.meta.url),'utf8').trim().split('\n')
const wecomRelease='2-'+hash(Buffer.concat(releaseFiles.map(file=>
 Buffer.from(hash(fs.readFileSync(new URL('../'+file,import.meta.url))),'hex'))))

function parseIpv4(ip){
 if(!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip))return null
 const parts=ip.split('.')
 if(parts.some(p=>p.length>1&&p.startsWith('0')))return null
 const nums=parts.map(Number)
 return nums.every(n=>n>=0&&n<=255)?nums:null
}
function isPrivateIpv4(nums){
 if(!nums)return false
 const [a,b]=nums
 return a===127||a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254)
}
function parseIpv6(raw){
 const ip=raw.replace(/%[a-zA-Z0-9._-]+$/,'').toLowerCase()
 if(!net.isIPv6(ip))return null
 let head=ip,ipv4Tail=null
 const lastColon=ip.lastIndexOf(':')
 if(lastColon>=0&&ip.slice(lastColon+1).includes('.')){
  ipv4Tail=parseIpv4(ip.slice(lastColon+1))
  if(!ipv4Tail)return null
  head=ip.slice(0,lastColon)
 }
 const halves=head.split('::')
 if(halves.length>2)return null
 const left=halves[0]?halves[0].split(':'):[]
 const right=halves.length===2&&halves[1]?halves[1].split(':'):[]
 const tailGroups=ipv4Tail?[(ipv4Tail[0]<<8)|ipv4Tail[1],(ipv4Tail[2]<<8)|ipv4Tail[3]]:[]
 const total=left.length+right.length+tailGroups.length
 if(halves.length===1?total!==8:total>7)return null
 const fill=halves.length===2?new Array(8-total).fill(0):[]
 const parseHex=g=>/^[0-9a-f]{1,4}$/.test(g)?parseInt(g,16):NaN
 const groups=[...left.map(parseHex),...fill,...right.map(parseHex),...tailGroups]
 return groups.length===8&&groups.every(Number.isInteger)?groups:null
}
export function isPrivateIp(addr){
 if(typeof addr!=='string'||!addr)return false
 const s=addr.trim()
 const v4=parseIpv4(s)
 if(v4)return isPrivateIpv4(v4)
 const v6=parseIpv6(s)
 if(!v6)return false
 if(v6[0]===0&&v6[1]===0&&v6[2]===0&&v6[3]===0&&v6[4]===0&&v6[5]===0&&v6[6]===0&&v6[7]===1)return true
 if(v6[0]===0&&v6[1]===0&&v6[2]===0&&v6[3]===0&&v6[4]===0&&v6[5]===0xffff){
  return isPrivateIpv4([v6[6]>>8,v6[6]&0xff,v6[7]>>8,v6[7]&0xff])
 }
 if((v6[0]&0xffc0)===0xfe80)return true
 if((v6[0]&0xfe00)===0xfc00)return true
 return false
}
const mdns=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/i
export function isAllowedHost(hostHeader,expectedPort){
 if(typeof hostHeader!=='string'||!hostHeader||/[\s/\\@]/.test(hostHeader))return false
 let u
 try{u=new URL('http://'+hostHeader)}catch{return false}
 if(u.username||u.password||u.pathname!=='/'||u.search||u.hash)return false
 const port=u.port||'80'
 if(port!==String(expectedPort))return false
 const lower=hostHeader.toLowerCase()
 if(lower!==u.host&&!(port==='80'&&lower===u.host+':80'))return false
 const rawHost=u.hostname.startsWith('[')&&u.hostname.endsWith(']')?u.hostname.slice(1,-1):u.hostname
 if(rawHost==='localhost'||mdns.test(rawHost))return true
 return isPrivateIp(rawHost)
}

const types={bin:'application/octet-stream',txt:'text/plain; charset=utf-8',html:'text/html; charset=utf-8',htm:'text/html; charset=utf-8',css:'text/css',js:'text/javascript',mjs:'text/javascript; charset=utf-8',pdf:'application/pdf',mp4:'video/mp4',mov:'video/quicktime',webm:'video/webm',mp3:'audio/mpeg',m4a:'audio/mp4',wav:'audio/wav',ogg:'audio/ogg',jpeg:'image/jpeg',jpg:'image/jpeg',png:'image/png',gif:'image/gif',avif:'image/avif',webp:'image/webp'}
function stream(req,res,file,snapshot){
 const stat=fs.lstatSync(file)
 check(fs.realpathSync(file)===file&&stat.isFile()&&stat.nlink===1)
 const ext=path.extname(file).slice(1)
 check(Object.hasOwn(types,ext))
 res.setHeader('Content-Type',types[ext])
 if(ext==='bin')res.setHeader('Content-Disposition','attachment')
 if(snapshot&&/^html?$/.test(ext))res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
 const size=stat.size
 let start=0,end=size-1
 res.setHeader('Accept-Ranges','bytes')
 if(req.headers.range){
  const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
  if(m){
   start=m[1]?Number(m[1]):Math.max(0,size-Number(m[2]))
   if(m[1]&&m[2])end=Math.min(end,Number(m[2]))
  }
  if(!m||start>end){res.writeHead(416,{'Content-Range':'bytes */'+size});return res.end()}
  res.statusCode=206
  res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+size)
 }
 res.setHeader('Content-Length',end-start+1)
 if(req.method==='HEAD'||!size)return res.end()
 const fileStream=fs.createReadStream(file,{start,end})
 res.on('close',()=>fileStream.destroy())
 fileStream.on('error',()=>res.destroy()).pipe(res)
}
function search(db,q){
 check(q&&q.length<=120)
 const hits=[]
 const seen=new Set()
 const currentStmt=db.prepare('SELECT r.id,r.data FROM visible s JOIN revision r ON s.current=r.id WHERE r.id=?')
 try{
  const ownerHits=searchOwner(db,q,{limit:100,includePrivate:false})
  for(const h of ownerHits){
   const row=currentStmt.get(h.revision_id)
   if(!row)continue
   const block=h.block_id==='title'?'':h.block_id
   const dedupKey=row.id+'\0'+block
   if(seen.has(dedupKey))continue
   seen.add(dedupKey)
   const a=JSON.parse(row.data)
   let variant='text'
   if(block){
    const matchedBlock=(a.blocks||[]).find(b=>b.id===block)
    if(matchedBlock){
     for(const v of ['text','raw','edited','caption']){
      if(typeof matchedBlock[v]==='string'&&matchedBlock[v].includes(q)){variant=v;break}
     }
    }
   }
   hits.push({title:a.title,id:row.id,block,variant,excerpt:h.quote})
   if(hits.length===100)return hits
  }
 }catch{}
 // Compatibility fallback for any revision not yet indexed in ev/ft
 for(const {data,id} of db.prepare('SELECT r.data,r.id FROM visible s JOIN revision r ON s.current=r.id JOIN search_text t ON t.revision=r.id WHERE instr(t.body,?)>0').iterate(q)){
  const a=JSON.parse(data)
  for(const b of [{text:a.title,id:''},...a.blocks]){
   const dedupKey=id+'\0'+b.id
   if(seen.has(dedupKey))continue
   for(const variant of ['text','raw','edited','caption']){
    const s=b[variant],at=typeof s==='string'?s.indexOf(q):-1
    if(at<0)continue
    seen.add(dedupKey)
    hits.push({title:a.title,id,block:b.id,variant,excerpt:s.slice(Math.max(0,at-33),at+q.length+55)})
    break
   }
   if(hits.length===100)return hits
  }
 }
 return hits
}
function isNoisySnippet(s){
 const t=String(s||'').trim()
 if(!t)return true
 if(/^---\s|^\|[\s-:|]+\|$/.test(t))return true
 const punct=(t.match(/[|=`_*#{}[\]<>\\]/g)||[]).length
 return t.length>12&&punct/t.length>0.22
}
function cleanHitExcerpt(raw,maxLen=160){
 const cleaned=cleanMarkdownExcerpt(String(raw||'')).replace(/\|+/g,' ').replace(/\s+/g,' ').trim()
 if(cleaned.length<=maxLen)return cleaned
 return cleaned.slice(0,maxLen)+'…'
}
function buildSearchScope(indexStatus){
 return {
  sources:['complete_originals','legacy_excerpts','private_annotations','issues_judgments'],
  privacy:'local_only',
  sort_rule:'relevance_rrf_then_newest',
  indexed_articles:indexStatus.indexed_articles,
  complete_articles:indexStatus.complete_articles,
  pending_articles:indexStatus.pending_articles,
 }
}
export function searchGrouped(db,rawQuery){
 const q=typeof rawQuery==='string'?rawQuery.trim():''
 if(!q)return {httpStatus:400,payload:{status:'error',code:'INVALID_QUERY',message:'请输入搜索关键词'}}
 if(q.length>120)return {httpStatus:400,payload:{status:'error',code:'INVALID_QUERY',message:'关键词长度不能超过 120 个字符'}}
 const indexStatus=getIndexStatus(db)
 const scope=buildSearchScope(indexStatus)
 const normQ=normalizeText(q)
 const aliasesApplied=normQ?resolveAliasTerms(db,normQ):[]
 const matchTerms=[...new Set([normQ,...aliasesApplied].filter(Boolean))]
 const matchesNorm=text=>{
  if(!text)return false
  const n=normalizeText(text)
  if(!n)return false
  if(matchTerms.length)return matchTerms.some(t=>n.includes(t))
  return String(text).toLowerCase().includes(q.toLowerCase())
 }

 const revRows=db.prepare(`
  SELECT r.id,r.slug,r.created,r.data,d.done,v.state v3_state,v.missing_json v3_missing_json
  FROM visible s
  JOIN revision r ON s.current=r.id
  LEFT JOIN reading d ON d.slug=s.slug
  LEFT JOIN v3_item v ON v.slug=s.slug
 `).all()
 const revMap=new Map()
 for(const row of revRows){
  const a=JSON.parse(row.data)
  const complete=Boolean(a.complete&&a.grade!=='partial')
  let missingList=[]
  try{missingList=JSON.parse(row.v3_missing_json||'[]')}catch{}
  const missingSummary=missingList.length
   ?cleanHitExcerpt(missingList.join('；'),90)
   :(a.grade==='partial'?'文件已留存，内容提取不全':(typeof a.coverage==='string'&&a.coverage.trim()?cleanHitExcerpt(a.coverage,90):(a.context?.legacy?'仅有历史摘录，缺少完整正文':'尚未补齐完整正文')))
  revMap.set(row.id,{
   id:row.id,
   slug:row.slug,
   created:row.created,
   data:a,
   title:a.title||'未命名材料',
   source_label:a.context?.source_label||a.author||a.context?.legacy?.author||'',
   author:a.author||a.context?.source_label||a.context?.legacy?.author||'',
   date:day(a.context?.forwarded_at||row.created),
   sortTime:a.context?.forwarded_at||row.created,
   kind:a.kind||'article',
   complete,
   grade:a.grade||null,
   read:Boolean(row.done),
   missing_summary:missingSummary,
  })
 }

 const seen=new Set()
 const groupMap=new Map()
 const pendingMatchedIds=new Set()
 const pushCompleteHit=(meta,block,variant,rawQuote,score,truncated)=>{
  const dedupKey=meta.id+'\0'+block
  if(seen.has(dedupKey))return
  seen.add(dedupKey)
  const blocks=Array.isArray(meta.data.blocks)?meta.data.blocks:[]
  const idx=block?blocks.findIndex(b=>b.id===block):-1
  const block_index=idx>=0?idx+1:0
  const excerpt=cleanHitExcerpt(rawQuote,160)
  const aliasParam=aliasesApplied.length?'&aliases='+encodeURIComponent(aliasesApplied.join(',')):''
  const href='/'+meta.id+'.html?variant='+encodeURIComponent(variant)+'&q='+encodeURIComponent(q)+aliasParam+(block?'#block-'+encodeURIComponent(block):'')
  const hit={
   block,
   block_index,
   variant,
   excerpt,
   truncated:Boolean(truncated),
   score:Number(score||0),
   noisy:isNoisySnippet(rawQuote),
   href,
  }
  let g=groupMap.get(meta.id)
  if(!g){
   g={
    revision_id:meta.id,
    slug:meta.slug,
    title:meta.title,
    source_label:meta.source_label,
    author:meta.author,
    date:meta.date,
    sortTime:meta.sortTime,
    kind:meta.kind,
    complete:true,
    read:meta.read,
    top_score:hit.score,
    hits:[],
   }
   groupMap.set(meta.id,g)
  }
  if(hit.score>g.top_score)g.top_score=hit.score
  g.hits.push(hit)
 }

 const ownerHits=searchOwner(db,q,{limit:200,includePrivate:false})
 for(const h of ownerHits){
  const meta=revMap.get(h.revision_id)
  if(!meta)continue
  if(!meta.complete){
   pendingMatchedIds.add(meta.id)
   continue
  }
  const block=h.block_id==='title'?'':h.block_id
  let variant='text'
  if(block){
   const matchedBlock=(meta.data.blocks||[]).find(b=>b.id===block)
   if(matchedBlock){
    for(const v of ['text','raw','edited','caption']){
     if(typeof matchedBlock[v]==='string'&&matchesNorm(matchedBlock[v])){variant=v;break}
    }
   }
  }
  pushCompleteHit(meta,block,variant,h.quote,h.score,h.truncated)
 }

 // Fallback literal scan for any unindexed complete revision
 for(const {id} of db.prepare('SELECT r.id FROM visible s JOIN revision r ON s.current=r.id JOIN search_text t ON t.revision=r.id WHERE instr(lower(t.body),lower(?))>0').iterate(q)){
  const meta=revMap.get(id)
  if(!meta)continue
  if(!meta.complete){
   pendingMatchedIds.add(meta.id)
   continue
  }
  const a=meta.data
  for(const b of [{text:a.title,id:''},...(a.blocks||[])]){
   const dedupKey=id+'\0'+b.id
   if(seen.has(dedupKey))continue
   for(const variant of ['text','raw','edited','caption']){
    const s=b[variant]
    if(typeof s!=='string')continue
    const at=s.toLowerCase().indexOf(q.toLowerCase())
    if(at<0)continue
    pushCompleteHit(meta,b.id,variant,s.slice(Math.max(0,at-35),at+q.length+90),0.005,at>35||at+q.length+90<s.length)
    break
   }
  }
 }

 const groups=[...groupMap.values()].sort((a,b)=>b.top_score-a.top_score||String(b.sortTime).localeCompare(String(a.sortTime))).map(g=>{
  g.hits.sort((a,b)=>{
   if(a.noisy!==b.noisy)return Number(a.noisy)-Number(b.noisy)
   const aIsBody=a.block?1:0,bIsBody=b.block?1:0
   if(aIsBody!==bIsBody&&Math.abs(a.score-b.score)<0.002)return bIsBody-aIsBody
   if(b.score!==a.score)return b.score-a.score
   return a.block_index-b.block_index
  })
  const clean=({noisy,...rest})=>rest
  const best_hit=clean(g.hits[0])
  const other_hits=g.hits.slice(1,31).map(clean)
  return {
   revision_id:g.revision_id,
   slug:g.slug,
   title:g.title,
   source_label:g.source_label,
   author:g.author,
   date:g.date,
   kind:g.kind,
   complete:g.complete,
   read:g.read,
   match_count:g.hits.length,
   top_score:Number(g.top_score.toFixed(6)),
   best_hit,
   other_hits,
   more_omitted:Math.max(0,g.hits.length-31),
  }
 })

 // Scan pending items across title, author, source_label, forwarded message, coverage, url & legacy excerpt
 const pending_matches=[]
 for(const meta of revMap.values()){
  if(meta.complete)continue
  const a=meta.data
  const fields=[
   ['title',a.title],
   ['author',meta.author],
   ['source',a.context?.source_label],
   ['message',a.context?.message],
   ['coverage',a.coverage],
   ['url',a.url||a.context?.source_url||a.context?.legacy?.url],
   ['excerpt',(a.blocks||[]).map(b=>b.text).join(' ')],
  ]
  const matchedField=fields.find(([,val])=>matchesNorm(val))
  if(matchedField||pendingMatchedIds.has(meta.id)){
   const matchedIn=matchedField?matchedField[0]:'excerpt'
   const snippetSource=matchedField&&matchedField[0]!=='title'?matchedField[1]:(a.context?.message||a.coverage||(a.blocks?.[0]?.text)||'')
   pending_matches.push({
    revision_id:meta.id,
    slug:meta.slug,
    title:meta.title,
    source_label:meta.source_label,
    date:meta.date,
    kind:meta.kind,
    matched_in:matchedIn,
    matched_excerpt:cleanHitExcerpt(snippetSource,120),
    missing_summary:meta.missing_summary,
    supply_href:'/'+meta.id+'.html#supply',
    detail_href:'/'+meta.id+'.html',
   })
  }
 }

 // Private annotations (owner-only local UI)
 const annotation_hits=[]
 for(const m of db.prepare(`
  SELECT a.id,a.revision,a.block,a.quote,a.note,json_extract(r.data,'$.title') title
  FROM annotation a
  JOIN revision r ON r.id=a.revision
  WHERE r.slug IN (SELECT slug FROM visible)
  ORDER BY a.rowid DESC
 `).all()){
  if(matchesNorm(m.note)||matchesNorm(m.quote)){
   annotation_hits.push({
    id:m.id,
    revision_id:m.revision,
    title:m.title||'未命名材料',
    block:m.block,
    quote:cleanHitExcerpt(m.quote,120),
    note:cleanHitExcerpt(m.note,140),
    href:'/'+m.revision+'.html#note-'+m.id,
   })
   if(annotation_hits.length>=30)break
  }
 }

 // Issues & judgments
 const issue_hits=[]
 const issuesList=db.prepare('SELECT * FROM issue WHERE sample=0 ORDER BY rowid DESC').all()
 const versionsList=db.prepare('SELECT * FROM judgment_version WHERE sample=0 ORDER BY rowid DESC').all()
 for(const iss of issuesList){
  const vs=versionsList.filter(v=>v.issue===iss.id)
  const hitV=vs.find(v=>[v.verdict,v.scope,v.reason,v.review].some(matchesNorm))
  if(matchesNorm(iss.question)||hitV){
   issue_hits.push({
    id:iss.id,
    question:iss.question,
    excerpt:cleanHitExcerpt(hitV?hitV.verdict:(vs[0]?.verdict||'尚未形成判断'),120),
    href:'/issues.html#'+iss.id,
   })
  }
 }

 const total_hits=groups.reduce((s,g)=>s+g.match_count,0)+annotation_hits.length+issue_hits.length
 const total_docs=groups.length
 let status='empty'
 if(groups.length+annotation_hits.length+issue_hits.length>0)status='ok'
 else if(pending_matches.length>0)status='uncollected_or_pending'
 else if(indexStatus.queued_jobs>0||indexStatus.unindexed_revisions>0)status='indexing'

 return {
  httpStatus:200,
  payload:{
   status,
   query:q,
   norm_query:normQ,
   aliases_applied:aliasesApplied,
   scope,
   index_status:indexStatus,
   total_docs,
   total_hits,
   groups,
   pending_matches,
   annotation_hits,
   issue_hits,
  },
 }
}
const MAX_UPLOAD_BYTES=8589934592 // 8 GiB
class UploadValidationError extends Error{
 constructor(status,code,reason,retryable=false,sizeBytes=0){
  super(reason)
  this.status=status
  this.code=code
  this.reason=reason
  this.retryable=retryable
  this.sizeBytes=sizeBytes
 }
}
function validateFileMagic(filePath,name){
 const ext=path.extname(name).toLowerCase()
 const fd=fs.openSync(filePath,'r')
 const buf=Buffer.alloc(4096)
 let n=0
 try{n=fs.readSync(fd,buf,0,4096,0)}finally{fs.closeSync(fd)}
 const head=buf.subarray(0,n)
 const startsWith=(...bytes)=>bytes.every((b,i)=>head[i]===b)
 const isPdfMagic=head.subarray(0,5).toString('ascii')==='%PDF-'
 const isBinaryMagic=isPdfMagic||startsWith(0x89,0x50,0x4e,0x47)||startsWith(0xff,0xd8,0xff)||startsWith(0x47,0x49,0x46,0x38)||startsWith(0x50,0x4b,0x03,0x04)||startsWith(0x7f,0x45,0x4c,0x46)||startsWith(0xcf,0xfa,0xed,0xfe)
 const hasNul=head.subarray(0,Math.min(n,1024)).includes(0)
 if(ext==='.pdf'){
  if(!isPdfMagic)throw new UploadValidationError(422,'FORMAT_MISMATCH','文件内容不是有效 PDF（缺少 %PDF 文件头），可能文件已损坏或后缀不匹配',false)
  return
 }
 if(['.html','.htm','.md','.markdown','.txt'].includes(ext)){
  if(isBinaryMagic||hasNul)throw new UploadValidationError(422,'FORMAT_MISMATCH',`文件内容包含二进制数据，与 ${ext} 文本/网页后缀不匹配`,false)
  return
 }
 if(['.mp4','.mov','.m4a'].includes(ext)){
  const box=head.subarray(4,8).toString('ascii')
  const validBox=['ftyp','moov','mdat','wide','free','skip'].includes(box)
  if(n<16||!validBox)throw new UploadValidationError(422,'FORMAT_MISMATCH',`文件内容不是有效的 ${ext.slice(1).toUpperCase()} 音视频容器，可能已损坏或后缀不匹配`,false)
 }
}
async function upload(db,req,url,wantJson=false){
 const name=url.searchParams.get('file')
 let slug=url.searchParams.get('target'),previous=url.searchParams.get('previous')
 check(name&&path.basename(name)===name&&!name.startsWith('.')&&name.length<=100)
 const channel=slug?'supplement_upload':'web_upload'
 if(!supported.test(name)){
  if(wantJson)throw new UploadValidationError(400,'UNSUPPORTED_FORMAT','不支持的文件格式；仅支持 SingleFile HTML（.html/.htm）、PDF、MP4、MOV、M4A、Markdown（.md）与纯文本（.txt）',false,0)
  check(false)
 }
 const declaredLen=req.headers['content-length']!==undefined?Number(req.headers['content-length']):null
 if(declaredLen!==null){
  if(!Number.isFinite(declaredLen)||declaredLen<=0){
   if(wantJson)throw new UploadValidationError(400,'EMPTY_FILE','文件为空（0 字节），请选择包含有效内容的文件',false,0)
   check(false)
  }
  if(declaredLen>MAX_UPLOAD_BYTES){
   if(wantJson)throw new UploadValidationError(413,'FILE_TOO_LARGE','单文件超过 8 GiB 上限，请拆分或压缩后重试',false,declaredLen)
   check(false)
  }
 }
 if(slug&&!db.prepare('SELECT 1 FROM visible WHERE slug=?').get(slug)){
  const byItem=db.prepare('SELECT slug FROM v3_item WHERE item_id=?').get(slug)
  if(byItem?.slug){
   slug=byItem.slug
   if(!previous)previous=db.prepare('SELECT current FROM visible WHERE slug=?').get(slug)?.current||null
  }else{
   const byRev=db.prepare('SELECT slug FROM revision WHERE id=? AND slug IN (SELECT slug FROM visible)').get(slug)
   if(byRev?.slug){
    if(!previous)previous=slug
    slug=byRev.slug
   }
  }
 }
 check(!slug&&!previous||slug&&previous&&db.prepare('SELECT 1 FROM visible WHERE slug=? AND current=?').get(slug,previous))
 const dir=slug?destination(slug,previous):folder(drop)
 const tmp=folder(home+'/runtime')+'/'+key(),file=dir+'/'+key()+'-'+name
 const fd=fs.openSync(tmp,'wx',0o600)
 let written=0
 try{
  for await(const bytes of req){
   written+=bytes.length
   if(written>MAX_UPLOAD_BYTES){
    throw new UploadValidationError(413,'FILE_TOO_LARGE','单文件超过 8 GiB 上限，请拆分或压缩后重试',false,written)
   }
   let i=0
   while(i<bytes.length)i+=fs.writeSync(fd,bytes,i)
  }
  fs.fsyncSync(fd)
 }catch(e){
  fs.closeSync(fd)
  try{fs.unlinkSync(tmp)}catch{}
  throw e
 }
 fs.closeSync(fd)
 if(written<=0){
  try{fs.unlinkSync(tmp)}catch{}
  if(wantJson)throw new UploadValidationError(400,'EMPTY_FILE','文件为空（0 字节），请选择包含有效内容的文件',false,0)
  check(false)
 }
 if(wantJson){
  try{
   validateFileMagic(tmp,name)
  }catch(e){
   try{fs.unlinkSync(tmp)}catch{}
   if(e instanceof UploadValidationError)e.sizeBytes=written
   throw e
  }
 }
 fs.renameSync(tmp,file)
 const id=enqueue(db,file,slug,previous,{source_channel:channel})
 return {id,filename:name,size_bytes:written,target_slug:slug||null,target_previous:previous||null,source_channel:channel}
}
const CHANNEL_LABELS={
 web_upload:'浏览器上传',
 supplement_upload:'待补专属补件',
 dropin:'本机 Drop-in 目录',
 api_inbox:'局域网设备投递',
}
function formatLocalJob(db,j){
 const cleanName=String(j.filename||'').split('/').at(-1).replace(/^[a-f0-9]{48}-/,'')
 let missing=[]
 try{missing=JSON.parse(j.missing_json||'[]')}catch{}
 if(!Array.isArray(missing))missing=[]
 const hasDiskFile=typeof j.filename==='string'&&j.filename.startsWith('/')&&fs.existsSync(j.filename)
 const retryable=Boolean(hasDiskFile&&['failed','review'].includes(j.status))
 let resultTitle=null
 const lookupRev=j.result_revision||j.duplicate_of_revision
 if(lookupRev){
  resultTitle=db.prepare("SELECT json_extract(data,'$.title') t FROM revision WHERE id=?").get(lookupRev)?.t||null
 }
 return {
  id:j.id,
  source_channel:j.source_channel||'web_upload',
  source_channel_label:CHANNEL_LABELS[j.source_channel||'web_upload']||'浏览器上传',
  filename:cleanName,
  size_bytes:j.size_bytes??null,
  status:j.status,
  stage:j.stage||j.status,
  progress:Number(j.progress??(['done','duplicate','partial','failed','review'].includes(j.status)?100:0)),
  reason:j.reason||null,
  error_code:j.error_code||null,
  missing,
  target_slug:j.target||null,
  target_previous:j.previous||null,
  result_revision:j.result_revision||null,
  result_slug:j.result_slug||null,
  result_title:resultTitle,
  result_href:j.result_revision?'/'+j.result_revision+'.html':null,
  supply_href:j.status==='partial'&&j.result_revision?'/'+j.result_revision+'.html#supply':(j.previous?'/'+j.previous+'.html#supply':null),
  duplicate_of_revision:j.duplicate_of_revision||null,
  duplicate_href:j.duplicate_of_revision?'/'+j.duplicate_of_revision+'.html':null,
  retryable,
  created:j.created,
  updated:j.updated||j.created,
 }
}
function listInboxJobs(db,singleId=null){
 if(singleId){
  const local=db.prepare('SELECT * FROM job WHERE id=?').get(singleId)
  if(local)return formatLocalJob(db,local)
  const v3=db.prepare(`
   SELECT j.job_id id,j.status job_status,j.error,j.created_at,j.updated_at,
    r.device_id,r.kind,r.state,r.reason,r.missing_json,r.raw_meta_json,
    i.slug,s.current
   FROM v3_inbox_job j
   JOIN v3_receipt r ON r.receipt_id=j.receipt_id
   JOIN v3_item i ON i.item_id=j.item_id
   LEFT JOIN visible s ON s.slug=i.slug
   WHERE j.job_id=?
  `).get(singleId)
  if(!v3)return null
  return formatV3Job(db,v3)
 }
 const localJobs=db.prepare(`
  SELECT * FROM job
  WHERE target IS NULL OR target IN (SELECT slug FROM visible) OR status IN ('failed','review')
  ORDER BY rowid DESC LIMIT 40
 `).all().map(j=>formatLocalJob(db,j))
 const v3Jobs=db.prepare(`
  SELECT j.job_id id,j.status job_status,j.error,j.created_at,j.updated_at,
   r.device_id,r.kind,r.state,r.reason,r.missing_json,r.raw_meta_json,
   i.slug,s.current
  FROM v3_inbox_job j
  JOIN v3_receipt r ON r.receipt_id=j.receipt_id
  JOIN v3_item i ON i.item_id=j.item_id
  LEFT JOIN visible s ON s.slug=i.slug
  ORDER BY j.rowid DESC LIMIT 20
 `).all().map(v=>formatV3Job(db,v))
 return [...localJobs,...v3Jobs].sort((a,b)=>String(b.updated||b.created).localeCompare(String(a.updated||a.created))).slice(0,50)
}
function formatV3Job(db,v){
 let missing=[],meta={}
 try{missing=JSON.parse(v.missing_json||'[]')}catch{}
 try{meta=JSON.parse(v.raw_meta_json||'{}')}catch{}
 const status=v.job_status==='failed'?'failed':(v.state==='need'?'partial':(v.state==='ready'?'done':(v.job_status==='running'?'converting':'queued')))
 const rev=v.current||null
 const title=rev?db.prepare("SELECT json_extract(data,'$.title') t FROM revision WHERE id=?").get(rev)?.t||null:null
 return {
  id:v.id,
  source_channel:'api_inbox',
  source_channel_label:`局域网投递（${meta.device_label||v.device_id}）`,
  filename:meta.filename||title||`${v.kind} 投递`,
  size_bytes:meta.size_bytes??null,
  status,
  stage:status,
  progress:status==='queued'?10:status==='converting'?55:100,
  reason:v.error||v.reason||null,
  error_code:v.job_status==='failed'?'INBOX_JOB_FAILED':(v.state==='need'?'PARTIAL_EXTRACTION':null),
  missing:Array.isArray(missing)?missing:[],
  target_slug:v.slug||null,
  target_previous:null,
  result_revision:rev,
  result_slug:v.slug||null,
  result_title:title,
  result_href:rev?'/'+rev+'.html':null,
  supply_href:status==='partial'&&rev?'/'+rev+'.html#supply':null,
  duplicate_of_revision:null,
  duplicate_href:null,
  retryable:false,
  created:v.created_at,
  updated:v.updated_at||v.created_at,
 }
}
export function server(db,queueOrSecret,maybeQueue,v3Options){
 const queue=maybeQueue!==undefined?maybeQueue:(typeof queueOrSecret==='string'?undefined:queueOrSecret)
 const v3Processor=v3Options?.processor||createInboxProcessor(db,v3Options||{})
 const app=http.createServer(async(req,res)=>{
  res.setHeader('X-Shiyan-Reader','85')
  res.setHeader('X-Shiyan-Wecom',wecomRelease)
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  const json=v=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(v))}
  try{
   if(!isPrivateIp(req.socket?.remoteAddress)){
    res.writeHead(403,{'Content-Type':'text/plain; charset=utf-8'})
    return res.end('Forbidden')
   }
   const actualPort=app.address()?.port
   check(actualPort&&isAllowedHost(req.headers.host,actualPort))
   const origin=new URL('http://'+req.headers.host).origin
   check(!req.headers.origin||req.headers.origin.toLowerCase()===origin)
   const rawPath=(req.url||'').split('?')[0]
   check(rawPath.startsWith('/')&&!rawPath.split('/').some(s=>/^(?:\.|%2e){1,2}$/i.test(s)))
   const url=new URL(req.url,origin)
   check(url.origin===origin)
   // SHIYAN_GUARD is mandatory once any legacy content has been imported.
   if(!guard(db)){
    if(url.pathname==='/api/v3/inbox'||url.pathname.startsWith('/api/v3/inbox/')){
     const busy=new V3Error('BUSY',null,'guard unavailable')
     res.writeHead(503,{'Content-Type':'application/json; charset=utf-8'})
     return res.end(JSON.stringify(busy.toPayload()))
    }
    if(url.pathname==='/api/v3/ro/rpc'){
     res.writeHead(503,{'Content-Type':'application/json; charset=utf-8'})
     return res.end(JSON.stringify({v:1,rid:null,ok:false,error:{code:'BUSY',retryable:true}}))
    }
    if((url.pathname==='/find'&&url.searchParams.get('mode')==='grouped')||url.pathname==='/search-meta'){
     res.writeHead(503,{'Content-Type':'application/json; charset=utf-8'})
     return res.end(JSON.stringify({status:'error',code:'UNAVAILABLE',message:'检索服务暂不可用，请稍后重试'}))
    }
    res.writeHead(503);return res.end('Unavailable')
   }
   if(url.pathname==='/api/v3/inbox'||url.pathname.startsWith('/api/v3/inbox/')){
    return handleV3InboxHttp(db,req,res,url,v3Processor)
   }
   if(url.pathname==='/api/v3/ro/rpc'){
    return handleV3RoRpcHttp(db,path.join(home,'reader.sqlite'),req,res)
   }
   if(url.pathname.startsWith('/v1/')){
    check(req.method==='GET'&&/^Bearer [a-f0-9]{48}$/.test(req.headers.authorization))
    return json(query(db,req.headers.authorization.slice(7),url.pathname.slice(4),url.searchParams))
   }
   check(!req.headers.authorization)
   const name=url.pathname.slice(1)||'index.html'
   if(req.method==='POST'){
    check(typeof req.headers.origin==='string'&&req.headers.origin.toLowerCase()===origin&&req.headers['x-reader']==='local')
    if(req.headers.referer)check(new URL(req.headers.referer).origin===origin)
    if(name==='upload'){
     check(req.headers['content-type']==='application/octet-stream')
     const wantJson=Boolean(req.headers.accept?.includes('application/json')||url.searchParams.get('format')==='json')
     try{
      const info=await upload(db,req,url,wantJson)
      setImmediate(()=>queue?.kick())
      return json({ok:true,id:info.id,job_id:info.id,status:'queued',stage:'queued',progress:0,filename:info.filename,size_bytes:info.size_bytes,target_slug:info.target_slug,target_previous:info.target_previous})
     }catch(e){
      if(e instanceof UploadValidationError&&wantJson){
       const fname=url.searchParams.get('file')||'未知文件'
       const target=url.searchParams.get('target')||null
       const previous=url.searchParams.get('previous')||null
       const jobId=recordFailedUploadJob(db,{
        filename:fname,
        sizeBytes:e.sizeBytes||0,
        target,
        previous,
        errorCode:e.code,
        reason:e.reason,
        sourceChannel:target?'supplement_upload':'web_upload',
       })
       res.writeHead(e.status,{'Content-Type':'application/json; charset=utf-8'})
       return res.end(JSON.stringify({ok:false,id:jobId,job_id:jobId,status:'failed',stage:'failed',progress:100,error_code:e.code,reason:e.reason,retryable:e.retryable,filename:fname,size_bytes:e.sizeBytes||0}))
      }
      throw e
     }
    }
    check(['record','retry'].includes(name)&&req.headers['content-type']==='application/json')
    const data=[]
    let length=0
    for await(const chunk of req){length+=chunk.length;check(length<=96000);data.push(chunk)}
    const x=JSON.parse(Buffer.concat(data))
    if(name==='retry'){
     if(x.all===true){
      const changed=db.prepare("UPDATE job SET status='queued',stage='queued',progress=0,error_code=NULL,updated=? WHERE status IN ('failed','review') AND filename LIKE '/%'").run(new Date().toISOString()).changes
      if(changed>0)setImmediate(()=>queue?.kick())
      return json({ok:true,retried:changed})
     }
     check(typeof x.id==='string'&&x.id)
     const row=db.prepare("SELECT filename FROM job WHERE id=? AND status IN ('failed','review')").get(x.id)
     check(row&&typeof row.filename==='string'&&row.filename.startsWith('/')&&fs.existsSync(row.filename))
     check(db.prepare("UPDATE job SET status='queued',stage='queued',progress=0,error_code=NULL,updated=? WHERE id=? AND status IN ('failed','review')").run(new Date().toISOString(),x.id).changes===1)
     setImmediate(()=>queue?.kick())
     return json({ok:true,id:x.id,retried:1})
    }
    const result=atomic(db,()=>{
     if(x.action==='read'){
      let targetSlug=x.slug
      if(!targetSlug&&typeof x.revision==='string'){
       targetSlug=db.prepare('SELECT slug FROM revision WHERE id=? AND slug IN (SELECT slug FROM visible)').get(x.revision)?.slug
      }
      const prevRow=targetSlug?db.prepare('SELECT done FROM reading WHERE slug=?').get(targetSlug):null
      const previous_done=Boolean(prevRow?.done)
      const id=record(db,x)
      const currentRev=targetSlug?db.prepare('SELECT current FROM visible WHERE slug=?').get(targetSlug)?.current:x.revision
      return {id,slug:targetSlug,revision:currentRev||x.revision||null,done:Boolean(x.done),previous_done}
     }
     if(x.action==='progress'){
      const id=record(db,x)
      const r=db.prepare('SELECT slug FROM revision WHERE id=?').get(x.revision)
      const pos=r?db.prepare('SELECT slug,block,block_index,total_blocks,percent FROM position WHERE slug=?').get(r.slug):null
      return pos?{id,slug:pos.slug,block:pos.block,block_index:pos.block_index,total_blocks:pos.total_blocks,percent:pos.percent}:{id}
     }
     if(x.action==='link_evidence'){
      const id=record(db,x)
      const ev=db.prepare('SELECT issue,side,annotation FROM evidence WHERE id=?').get(id)
      return {id,evidence_id:id,issue:ev?.issue||x.issue||null,side:ev?.side||x.side,annotation:ev?.annotation||x.annotation}
     }
     if(x.action==='relocate_anchor'){
      const id=record(db,x)
      return {id,annotation:id,revision:x.revision,block:x.block}
     }
     if(x.action==='mark'){
      const id=record(db,x)
      const ev=db.prepare('SELECT id,issue,side FROM evidence WHERE annotation=? ORDER BY rowid DESC LIMIT 1').get(id)
      return {id,annotation:id,evidence_id:ev?.id||null,issue:ev?.issue||null,side:ev?.side||null}
     }
     return {id:record(db,x)}
    })
    return json(result)
   }
   check(['GET','HEAD'].includes(req.method))
   if(url.pathname==='/api/v4/inbox/jobs'){
    return json({jobs:listInboxJobs(db)})
   }
   if(url.pathname.startsWith('/api/v4/inbox/jobs/')){
    const jobId=decodeURIComponent(url.pathname.slice('/api/v4/inbox/jobs/'.length))
    const job=listInboxJobs(db,jobId)
    if(!job){
     res.writeHead(404,{'Content-Type':'application/json; charset=utf-8'})
     return res.end(JSON.stringify({error:'NOT_FOUND'}))
    }
    return json({job})
   }
   if(name==='state')return json(state(db))
   if(name==='search-meta'){
    const index_status=getIndexStatus(db)
    return json({scope:buildSearchScope(index_status),index_status})
   }
   if(name==='find'){
    if(url.searchParams.get('mode')==='grouped'){
     try{
      const {httpStatus,payload}=searchGrouped(db,url.searchParams.get('q'))
      res.writeHead(httpStatus,{'Content-Type':'application/json; charset=utf-8'})
      return res.end(req.method==='HEAD'?undefined:JSON.stringify(payload))
     }catch{
      res.writeHead(500,{'Content-Type':'application/json; charset=utf-8'})
      return res.end(req.method==='HEAD'?undefined:JSON.stringify({status:'error',code:'SEARCH_FAILED',message:'检索执行异常，请重试'}))
     }
    }
    return json(search(db,url.searchParams.get('q')))
   }
   if(/^media\/[a-f0-9]{64}\.[a-z0-9]+$/.test(name)){
    check(db.prepare('SELECT 1 FROM files f JOIN revision r ON f.revision=r.id JOIN visible s ON s.slug=r.slug WHERE f.name=?').get(name))
    return stream(req,res,home+'/'+name,true)
   }
   if(['reader.js','style.css'].includes(name))return stream(req,res,path.resolve('public',name),false)
   if(name==='v3_player_logic.mjs')return stream(req,res,path.resolve('v3_player_logic.mjs'),false)
   const itemMatch=/^item\/([a-f0-9]{64})(?:\.html)?$/.exec(name)
   check(itemMatch||/^(?:(?:index|archive|issues|inbox|search|[a-f0-9]{64})\.html|all)$/.test(name))
   let page=itemMatch?'read':name.split('.')[0]
   if(itemMatch)url.searchParams.set('revision',itemMatch[1])
   else{
    if(page==='all'||url.searchParams.get('view')==='later')page='archive'
    if(/^[a-f0-9]{64}$/.test(page)){url.searchParams.set('revision',page);page='read'}
   }
   const body=await render(db,page,url.searchParams)
   res.setHeader('Content-Type','text/html; charset=utf-8')
   res.end(req.method==='HEAD'?undefined:body)
  }catch{if(!res.headersSent)res.writeHead(403);res.end()}
 })
 app.requestTimeout=3600000
 app.v3Processor=v3Processor
 return app
}
if(process.argv[1]===new URL(import.meta.url).pathname){
 const db=dbOpen(),port=Number(process.env.PORT||0),listenHost='127.0.0.1'
 check(guard(db)&&Number.isInteger(port)&&port>=0&&port<=65535)
 const queue=watch(db),app=server(db,queue)
 app.listen(port,listenHost,()=>{
  const url='http://127.0.0.1:'+app.address().port+'/'
  console.log(url)
  const tmp=home+'/'+key()
  fs.writeFileSync(tmp,url,{mode:0o600,flag:'wx'})
  fs.renameSync(tmp,home+'/preview.url')
  console.log('拾研 · '+url)
  watchDouyin(db)
 })
}
