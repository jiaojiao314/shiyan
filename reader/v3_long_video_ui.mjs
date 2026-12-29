import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {dbOpen,home,hash,now,atomic,check} from './db.mjs'
import {storeMediaBuffer,syncV3ReceiptForSlug} from './v3_inbox.mjs'
import {syncRevisionToEv} from './v3_search.mjs'

function safeMediaExt(ext,fallback='.bin'){
 const clean=String(ext||fallback).toLowerCase()
 const withDot=clean.startsWith('.')?clean:'.'+clean
 return /^\.(mp4|mov|webm|mp3|m4a|wav|ogg|png|jpg|jpeg|webp|gif)$/.test(withDot)?withDot:fallback
}

function sha256File(filePath){
 const h=createHash('sha256')
 const fd=fs.openSync(filePath,'r')
 const buf=Buffer.allocUnsafe(4*1024*1024)
 try{
  let n
  while((n=fs.readSync(fd,buf,0,buf.length,null))>0){
   h.update(n===buf.length?buf:buf.subarray(0,n))
  }
 }finally{fs.closeSync(fd)}
 return h.digest('hex')
}

function storeMediaFromPath(absPath,ext,knownSha=null){
 const safeExt=safeMediaExt(ext,'.bin')
 const mediaDir=path.join(home,'media')
 fs.mkdirSync(mediaDir,{recursive:true,mode:0o700})
 const srcStat=fs.statSync(absPath)
 const sha=(typeof knownSha==='string'&&/^[a-f0-9]{64}$/.test(knownSha)&&fs.existsSync(path.join(mediaDir,knownSha+safeExt))&&fs.statSync(path.join(mediaDir,knownSha+safeExt)).size===srcStat.size)
  ?knownSha
  :sha256File(absPath)
 const rel=`media/${sha}${safeExt}`
 const dest=path.join(home,rel)
 if(!fs.existsSync(dest)){
  const tmpDir=path.join(home,'runtime/tmp')
  fs.mkdirSync(tmpDir,{recursive:true,mode:0o700})
  const tmp=path.join(tmpDir,`lv-${randomBytes(12).toString('hex')}${safeExt}`)
  try{
   try{
    fs.copyFileSync(absPath,tmp,fs.constants.COPYFILE_FICLONE)
   }catch{
    fs.copyFileSync(absPath,tmp)
   }
   fs.chmodSync(tmp,0o600)
   fs.renameSync(tmp,dest)
  }catch(e){
   try{fs.unlinkSync(tmp)}catch{}
   throw e
  }
 }
 return {sha,rel,dest,size:srcStat.size}
}

function loadBinaryOrPath(entry,baseDir){
 if(Buffer.isBuffer(entry?.buffer))return {buffer:entry.buffer}
 if(typeof entry?.base64==='string'&&entry.base64)return {buffer:Buffer.from(entry.base64,'base64')}
 if(typeof entry?.path==='string'&&entry.path){
  const abs=path.isAbsolute(entry.path)?entry.path:path.resolve(baseDir,entry.path)
  if(fs.existsSync(abs))return {absPath:abs}
 }
 return null
}

function findFramePathBySha(baseDir,sha){
 if(typeof sha!=='string'||!/^[a-f0-9]{64}$/.test(sha))return null
 for(const ext of ['.png','.jpg','.jpeg','.webp']){
  const candidate=path.join(baseDir,'frames',sha+ext)
  if(fs.existsSync(candidate))return {absPath:candidate,ext}
 }
 return null
}

function normalizePackCBundle(artifact,baseDir){
 const isPackCBundle=artifact.schema_version==='shiyan-v3-pack-c-bundle/1.0'||Boolean(artifact.entries?.full_transcript)
 if(!isPackCBundle)return artifact

 const ft=artifact.entries?.full_transcript||{}
 const la=artifact.entries?.listen_audio||{}
 const rc=artifact.entries?.read_column||{}
 const runMeta=artifact.run||{}
 const licObj=(artifact.license&&typeof artifact.license==='object')?artifact.license:{}

 // Build frame enrichment lookup from full_transcript.evidences[].frame (has structured ocr + verified)
 const evFrameById=new Map()
 for(const ev of ft.evidences||[]){
  if(ev?.frame?.frame_id&&!evFrameById.has(ev.frame.frame_id)){
   evFrameById.set(ev.frame.frame_id,ev.frame)
  }
 }

 const mediaPath=la.media_path||artifact.media?.path||''
 const hasVideo=Boolean(artifact.media?.video)
 const mediaKind=artifact.media?.kind||(hasVideo?'video':'audio')
 const mediaExt=path.extname(mediaPath||'')||(hasVideo?'.webm':'.m4a')

 const normalizedFrames=(ft.frames||[]).map(f=>{
  const evF=evFrameById.get(f.frame_id)
  const localImg=findFramePathBySha(baseDir,f.sha)
  const ocrArr=Array.isArray(f.ocr)&&f.ocr.length
   ?f.ocr
   :(Array.isArray(evF?.ocr)&&evF.ocr.length
    ?evF.ocr
    :(typeof f.ocr_text==='string'&&f.ocr_text.trim()?[{text:f.ocr_text.trim(),box:null,confidence:null}]:[]))
  return {
   ...f,
   path:f.path||localImg?.absPath||undefined,
   ext:f.ext||localImg?.ext||'.png',
   ocr:ocrArr,
   ocr_text:typeof f.ocr_text==='string'?f.ocr_text:ocrArr.map(o=>o.text).filter(Boolean).join('\n'),
   verified:Boolean(f.verified??evF?.verified??false),
   needs_check:Boolean(f.needs_check),
  }
 })

 const utterances=Array.isArray(ft.utterances)?ft.utterances:[]
 // Synthesize seams from utterances flagged seam_review / part_review or run.state==='review'
 const seams=[]
 let seamIdx=0
 let lastReviewEnd=-Infinity
 for(const u of utterances){
  const flags=Array.isArray(u.flags)?u.flags:[]
  const reviewFlags=flags.filter(fl=>fl==='seam_review'||fl==='part_review')
  if(!reviewFlags.length)continue
  // Group adjacent review utterances within 3 seconds into one seam review point
  if(u.start_ms-lastReviewEnd>3000){
   seamIdx+=1
   seams.push({
    n:seamIdx,
    state:'review',
    cut_ms:u.start_ms,
    review:reviewFlags.join(','),
    note:`${u.block_id} (${reviewFlags.join('/')}) 待人工复核`,
   })
  }
  lastReviewEnd=u.end_ms
 }
 if(!seams.length&&runMeta.state==='review'){
  seams.push({n:1,state:'review',cut_ms:0,review:'run_review',note:'流水线标记为待复核（review）'})
 }

 // Auto-construct structured column sections grouped by keyframe windows when Pack D column isn't attached yet
 let column=artifact.column
 if(!column||!Array.isArray(column.sections)||!column.sections.length){
  const sections=[]
  const anchors=Array.isArray(la.jump_anchors)?la.jump_anchors:[]
  if(normalizedFrames.length){
   normalizedFrames.forEach((f,idx)=>{
    const [vStart,vEnd]=Array.isArray(f.visible_ms)&&f.visible_ms.length===2
     ?f.visible_ms
     :[f.pts_ms,f.until_ms??f.pts_ms+60000]
    const winUtts=utterances.filter(u=>u.start_ms>=vStart&&u.start_ms<vEnd)
    const sampleUtts=winUtts.slice(0,3)
    const ocrSnippet=(f.ocr_text||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean).slice(0,2).join(' · ')
    const heading=`画面 ${idx+1}（${(f.pts_ms/1000).toFixed(1)} 秒）`+(ocrSnippet?`：${ocrSnippet.slice(0,36)}`:'')
    const refs=sampleUtts.map(u=>({
     block_id:u.block_id,
     start_ms:u.start_ms,
     end_ms:u.end_ms,
     quote:String(u.text||'').slice(0,80),
    }))
    const restrictions=[]
    if(f.needs_check)restrictions.push('该帧含低置信度或未核对 OCR 文字，请点击「需核图」核对原画面')
    if(winUtts.some(u=>(u.flags||[]).includes('seam_review')||(u.flags||[]).includes('part_review'))){
     restrictions.push('该时段含接缝或分段复核标记，需结合原声核对边界')
    }
    sections.push({
     id:`sec-${f.frame_id}`,
     heading,
     question:ocrSnippet?`画面要点：${ocrSnippet.slice(0,80)}`:'',
     claims:[{
      text:sampleUtts.length
       ?sampleUtts.map(u=>u.text).join('；').slice(0,220)
       :(ocrSnippet||'该时段以画面展示为主，点击下方时间点跳播原声核对。'),
      refs,
      restrictions,
      counterexamples:[],
     }],
     frame_ids:[f.frame_id],
    })
   })
  }else if(anchors.length||utterances.length){
   const first=(anchors.length?anchors:utterances).slice(0,5)
   sections.push({
    id:'sec-1',
    heading:'原声摘录与跳播锚点',
    question:'',
    claims:[{
     text:first.map(a=>a.quote||a.text).join('；').slice(0,240),
     refs:first.map(a=>({
      evidence_id:a.evidence_id||null,
      block_id:a.block_id,
      start_ms:a.start_ms,
      end_ms:a.end_ms,
      quote:String(a.quote||a.text||'').slice(0,80),
     })),
     restrictions:seams.length?['包含待复核接缝，请结合原声确认']:[],
     counterexamples:[],
    }],
    frame_ids:[],
   })
  }
  column={
   title:artifact.title||'长视频图文整理',
   summary:`共 ${utterances.length} 段语音与 ${normalizedFrames.length} 张关键帧${seams.length?`（含 ${seams.length} 处接缝/分段待复核）`:''}，支持「读专栏 / 看全稿 / 听原声」与前 2 秒预卷跳播。`,
   sections,
  }
 }

 return {
  ...artifact,
  run_id:artifact.run_id||runMeta.run_id||artifact.job||null,
  media_sha:artifact.media_sha||runMeta.media_sha||la.media_sha||'',
  dur_ms:artifact.dur_ms||runMeta.dur_ms||artifact.media?.duration_ms||la.duration_ms||null,
  author:artifact.author||licObj.author||'',
  license:typeof artifact.license==='string'?artifact.license:(licObj.license||''),
  source_url:artifact.source_url||licObj.source_url||'',
  media:mediaPath?{path:mediaPath,ext:mediaExt,kind:mediaKind}:artifact.media,
  utterances,
  frames:normalizedFrames,
  seams:Array.isArray(artifact.seams)&&artifact.seams.length?artifact.seams:seams,
  column,
  pack_d_input:rc.pack_d_input||null,
 }
}

/**
 * Import a Pack C long-video structured artifact (flat schema or shiyan-v3-pack-c-bundle/1.0)
 * into shiyan-v2-reader SQLite, syncing media, frames, seams, utterances, column sections, and ev/ft index.
 */
export function importLongVideoArtifact(db,artifactOrPath,opts={}){
 let baseDir=opts.baseDir||process.cwd()
 let rawArtifact=artifactOrPath
 if(typeof artifactOrPath==='string'){
  const abs=path.resolve(artifactOrPath)
  baseDir=path.dirname(abs)
  rawArtifact=JSON.parse(fs.readFileSync(abs,'utf8'))
 }
 check(rawArtifact&&typeof rawArtifact==='object'&&!Array.isArray(rawArtifact))
 const artifact=normalizePackCBundle(rawArtifact,baseDir)
 const rawUtterances=Array.isArray(artifact.utterances)?artifact.utterances:[]
 check(rawUtterances.length>0)

 const files=[]
 let playableRel=''
 let downloadRel=''
 let mediaSha=artifact.media_sha||''
 let mediaExt=safeMediaExt(artifact.media?.ext||path.extname(artifact.media?.path||'')||'.mp4','.mp4')
 const mediaKind=artifact.media?.kind==='audio'?'audio':'video'

 const mediaInput=loadBinaryOrPath(artifact.media,baseDir)
 if(mediaInput?.buffer&&mediaInput.buffer.length>0){
  const stored=storeMediaBuffer(mediaInput.buffer,mediaExt)
  playableRel=stored.rel
  downloadRel=stored.rel
  mediaSha=stored.sha
  files.push(stored.rel)
 }else if(mediaInput?.absPath){
  const stored=storeMediaFromPath(mediaInput.absPath,mediaExt,mediaSha)
  playableRel=stored.rel
  downloadRel=stored.rel
  mediaSha=stored.sha
  files.push(stored.rel)
 }

 // Process frames with pts_ms / visible_ms / OCR / needs_check / verified
 const frameMap=new Map()
 const frames=[]
 for(const f of artifact.frames||[]){
  check(typeof f.frame_id==='string'&&f.frame_id&&Number.isFinite(f.pts_ms)&&f.pts_ms>=0)
  let srcRel=f.src||''
  const fExt=safeMediaExt(f.ext||path.extname(f.path||'')||'.png','.png')
  const fInput=loadBinaryOrPath(f,baseDir)
  if(fInput?.buffer&&fInput.buffer.length>0){
   const stored=storeMediaBuffer(fInput.buffer,fExt)
   srcRel=stored.rel
   files.push(stored.rel)
  }else if(fInput?.absPath){
   const stored=storeMediaFromPath(fInput.absPath,fExt,f.sha||null)
   srcRel=stored.rel
   files.push(stored.rel)
  }
  const ocr=Array.isArray(f.ocr)?f.ocr.map(o=>({
   text:String(o.text||''),
   box:Array.isArray(o.box)&&o.box.length===4?o.box.map(Number):null,
   confidence:Number.isFinite(o.confidence)?o.confidence:null,
  })):[]
  const lowConf=ocr.some(o=>o.confidence!==null&&o.confidence<0.75)
  const needsCheck=Boolean(f.needs_check||f.numeric_mismatch||lowConf)
  const visibleMs=Array.isArray(f.visible_ms)&&f.visible_ms.length===2
   ?[Number(f.visible_ms[0]),Number(f.visible_ms[1])]
   :[Number(f.pts_ms),Number(f.until_ms??f.pts_ms+1000)]
  const ocrText=(typeof f.ocr_text==='string'&&f.ocr_text.trim())
   ?f.ocr_text.trim()
   :ocr.map(o=>o.text).filter(Boolean).join(' ')
  const normFrame={
   frame_id:f.frame_id,
   pts_ms:Number(f.pts_ms),
   frame_time:Number((Number(f.pts_ms)/1000).toFixed(3)),
   visible_ms:visibleMs,
   src:srcRel,
   ocr,
   ocr_text:ocrText,
   needs_check:needsCheck,
   verified:Boolean(f.verified&&!needsCheck),
   caption:f.caption||`${(Number(f.pts_ms)/1000).toFixed(2)} 秒`+(needsCheck?' · 需核图':''),
  }
  frames.push(normFrame)
  frameMap.set(f.frame_id,normFrame)
 }

 // Process seams
 const seams=(artifact.seams||[]).map((s,idx)=>({
  n:Number.isInteger(s.n)?s.n:idx+1,
  state:['ok','review','resolved'].includes(s.state)?s.state:'ok',
  cut_ms:Number.isFinite(s.cut_ms)?Number(s.cut_ms):null,
  review:s.review||null,
  note:s.note||'',
 }))
 const hasUnresolvedSeam=seams.some(s=>s.state==='review')

 // Process utterances (preserving ms precision, speaker, raw/edited diff, flags)
 const utterances=[]
 const blocks=[]

 for(let i=0;i<rawUtterances.length;i++){
  const u=rawUtterances[i]
  const blockId=String(u.block_id||`u${i+1}`)
  const startMs=Number(u.start_ms)
  const endMs=Math.max(Number(u.end_ms),startMs+1)
  check(Number.isFinite(startMs)&&startMs>=0&&Number.isFinite(endMs)&&endMs>startMs)
  const raw=String(u.raw??u.text??'')
  const edited=typeof u.edited==='string'?u.edited:''
  const speaker=typeof u.speaker==='string'&&u.speaker.trim()?u.speaker.trim():'说话人未知'
  const flags=Array.isArray(u.flags)?u.flags.map(String):[]
  const hasFlagReview=flags.includes('seam_review')||flags.includes('part_review')
  const nearSeam=seams.find(s=>s.state==='review'&&Number.isFinite(s.cut_ms)&&s.cut_ms>=startMs-1500&&s.cut_ms<=endMs+1500)
  const alignedFrame=frames.find(f=>f.pts_ms>=startMs&&f.pts_ms<endMs)||null
  const seamReview=hasFlagReview
   ?{n:nearSeam?.n||0,note:flags.filter(fl=>fl.includes('review')).join(' / ')||'接缝待人工复核'}
   :(nearSeam?{n:nearSeam.n,note:nearSeam.note||nearSeam.review||'接缝待人工复核'}:null)
  const utt={
   block_id:blockId,
   start_ms:startMs,
   end_ms:endMs,
   raw,
   edited,
   text:edited||raw,
   speaker,
   flags,
   seam_review:seamReview,
   frame_id:alignedFrame?.frame_id||null,
  }
  utterances.push(utt)
  blocks.push({
   id:blockId,
   type:'cue',
   start:startMs/1000,
   end:endMs/1000,
   start_ms:startMs,
   end_ms:endMs,
   rawTime:{start:startMs/1000,end:endMs/1000},
   text:utt.text,
   raw,
   edited,
   speaker,
   flags,
   seam_review:utt.seam_review,
   src:alignedFrame?.src||'',
   frameTime:alignedFrame?alignedFrame.pts_ms/1000:undefined,
   caption:alignedFrame?.caption||'',
  })
 }

 const durMs=Number.isFinite(artifact.dur_ms)&&artifact.dur_ms>0
  ?Number(artifact.dur_ms)
  :Math.max(...utterances.map(u=>u.end_ms))

 // Normalize column sections for「读专栏」view
 const rawCol=artifact.column||{}
 const sections=Array.isArray(rawCol.sections)?rawCol.sections.map((sec,idx)=>({
  id:String(sec.id||`sec${idx+1}`),
  heading:String(sec.heading||`第 ${idx+1} 节`),
  question:String(sec.question||''),
  claims:Array.isArray(sec.claims)?sec.claims.map(c=>({
   text:String(c.text||''),
   refs:Array.isArray(c.refs)?c.refs.map(r=>({
    evidence_id:r.evidence_id||null,
    revision_id:r.revision_id||null,
    block_id:String(r.block_id||''),
    start_ms:Number.isFinite(r.start_ms)?Number(r.start_ms):0,
    end_ms:Number.isFinite(r.end_ms)?Number(r.end_ms):null,
    quote:String(r.quote||''),
   })):[],
   restrictions:Array.isArray(c.restrictions)?c.restrictions.map(String):[],
   counterexamples:Array.isArray(c.counterexamples)?c.counterexamples.map(String):[],
  })):[],
  frames:(Array.isArray(sec.frame_ids)?sec.frame_ids:(Array.isArray(sec.frames)?sec.frames:[]))
   .map(fid=>typeof fid==='string'?frameMap.get(fid):fid)
   .filter(Boolean),
 })):[]

 const title=String(artifact.title||rawCol.title||'长视频图文整理')
 const slug=typeof artifact.slug==='string'&&/^[a-f0-9]{32,64}$/.test(artifact.slug)
  ?artifact.slug
  :hash('long-video:'+(artifact.run_id||mediaSha||title+randomBytes(8).toString('hex')))
 const opId=artifact.op_id||('lv_'+hash(slug+':'+now()).slice(0,32))
 const complete=!hasUnresolvedSeam&&Boolean(playableRel||utterances.length)
 const v3State=hasUnresolvedSeam?'need':'ready'
 const v3Reason=hasUnresolvedSeam?'incomplete':'verified'
 const v3Missing=hasUnresolvedSeam
  ?seams.filter(s=>s.state==='review').slice(0,8).map(s=>`接缝 #${s.n} 待人工复核：${s.note||s.review||'保护词或边界冲突'}`)
  :[]

 return atomic(db,()=>{
  const t=now()
  const prev=db.prepare('SELECT current FROM source WHERE slug=?').get(slug)?.current||null
  const revisionId=hash(JSON.stringify([slug,prev,opId,t]))
  for(const sec of sections){
   for(const claim of sec.claims){
    for(const ref of claim.refs){
     if(!ref.revision_id)ref.revision_id=revisionId
    }
   }
  }
  const data={
   slug,
   title,
   kind:mediaKind,
   asset_type:'long_video',
   author:String(artifact.author||''),
   published:String(artifact.published||''),
   license:String(artifact.license||''),
   url:String(artifact.source_url||''),
   original:playableRel,
   download:downloadRel,
   ext:mediaExt,
   sha:mediaSha,
   duration:durMs/1000,
   dur_ms:durMs,
   cover:frames[0]?.src||'',
   caption:frames[0]?.caption||'',
   frames,
   blocks,
   files,
   complete,
   grade:hasUnresolvedSeam?'partial':(artifact.grade||'asr'),
   coverage:hasUnresolvedSeam?v3Missing.join('；'):null,
   long_video:{
    run_id:artifact.run_id||null,
    dur_ms:durMs,
    seams,
    utterances,
    frames,
    column:{
     title:rawCol.title||title,
     summary:String(rawCol.summary||''),
     sections,
    },
   },
   context:{
    event_id:slug,
    source_key:artifact.source_key||null,
    source_url:artifact.source_url||null,
    source_label:artifact.source_label||'长视频整理',
    forwarded_at:artifact.forwarded_at||t,
    message:artifact.note||null,
    title,
    kind:mediaKind,
    status:complete?'complete':'pending',
    reason:hasUnresolvedSeam?v3Missing[0]:null,
   },
  }

  db.prepare('INSERT INTO source VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,t,revisionId)
  const v3Meta=syncV3ReceiptForSlug(db,{
   slug,
   opId,
   deviceId:'long-video-import',
   kind:'receive',
   contentSha:mediaSha||hash(JSON.stringify(utterances)),
   canonicalUrl:artifact.source_url||null,
   sourceKind:mediaKind,
   note:artifact.note||'',
   state:v3State,
   reason:v3Reason,
   missing:v3Missing,
  })
  data.v3_receipt=v3Meta
  data.item_id=v3Meta.item_id
  data.v3_state=v3Meta.state
  data.v3_reason=v3Reason
  data.v3_missing=v3Meta.missing
  data.v3_version=v3Meta.version

  db.prepare('INSERT INTO revision VALUES(?,?,?,?,?)').run(revisionId,slug,t,JSON.stringify(data),'receive')
  db.prepare('INSERT INTO event VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET context=excluded.context,link=excluded.link')
   .run(slug,slug,JSON.stringify(data.context),artifact.source_url||'',null)
  const searchParts=[
   title,
   rawCol.summary||'',
   ...sections.flatMap(s=>[s.heading,s.question,...s.claims.flatMap(c=>[c.text,...c.restrictions,...c.counterexamples])]),
   ...utterances.map(u=>u.text),
   ...frames.map(f=>f.ocr_text),
  ].filter(Boolean)
  db.prepare('INSERT INTO search_text VALUES(?,?)').run(revisionId,searchParts.join('\n'))
  for(const f of files)db.prepare('INSERT OR IGNORE INTO files VALUES(?,?)').run(revisionId,f)
  syncRevisionToEv(db,{slug,revisionId,created:t,data,issue:'shared'})
  return {
   slug,
   revision_id:revisionId,
   item_id:v3Meta.item_id,
   state:v3Meta.state,
   reason:v3Reason,
   missing:v3Meta.missing,
   utterances:utterances.length,
   frames:frames.length,
   seams:seams.length,
   media:playableRel||null,
  }
 })
}

async function cli(){
 const [artifactPath]=process.argv.slice(2)
 if(!artifactPath){
  console.error('用法: ./run import-long-video <artifact.json>')
  process.exitCode=1
  return
 }
 const resolved=path.isAbsolute(artifactPath)
  ?artifactPath
  :(fs.existsSync(artifactPath)?path.resolve(artifactPath):path.resolve(process.env.ORIG_PWD||process.cwd(),artifactPath))
 const db=dbOpen()
 try{
  const res=importLongVideoArtifact(db,resolved)
  console.log(JSON.stringify(res))
 }finally{db.close()}
}

if(process.argv[1]===new URL(import.meta.url).pathname)cli()
