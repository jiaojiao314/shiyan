import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
import {diffTokens} from './public/reader.js'

const testBase=path.join(os.tmpdir(),'shiyan-reader-tests')
fs.mkdirSync(testBase,{recursive:true,mode:0o700})
const root=process.env.SHIYAN_HOME=fs.mkdtempSync(fs.realpathSync(testBase)+'/v4-p1-')
process.env.SHIYAN_GUARD='/usr/bin/true'
process.env.SHIYAN_CONVERT=fileURLToPath(new URL('../capture/convert', import.meta.url))
process.env.PYTHONDONTWRITEBYTECODE='1'

const {dbOpen,state,record,atomic,evaluateAnchorHealth}=await import('./db.mjs')
const {watch,scan}=await import('./ingest.mjs')
const {server}=await import('./server.mjs')
const {syncRevisionToEv}=await import('./v3_search.mjs')

const sampleHtmlPath=process.env.SHIYAN_CAPTURE_FIXTURE_HTML||fileURLToPath(new URL('../tests/fixtures/html/original.html', import.meta.url))

function hex64(){return randomBytes(32).toString('hex')}

function seedRevision(db,{slug,title,kind='article',blocks=[],long_video=null,complete=true,grade='full',author='测试作者',sourceLabel='测试来源',snapshot=''}){
 const revId=hex64()
 const nowIso=new Date().toISOString()
 const data={
  slug,title,kind,author,grade,complete,snapshot,
  blocks,
  ...(long_video?{long_video}:{}),
  context:{
   event_id:slug,
   source_key:null,
   source_label:sourceLabel,
   forwarded_at:nowIso,
   message:null,
   title,
   kind,
   status:complete?'complete':'pending',
   reason:null,
   source_url:null,
  },
 }
 db.prepare('INSERT INTO source(slug,first,current) VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,nowIso,revId)
 db.prepare('INSERT INTO revision(id,slug,created,data,changes) VALUES(?,?,?,?,?)').run(revId,slug,nowIso,JSON.stringify(data),'receive')
 db.prepare('INSERT INTO event(id,slug,context,link,legacy) VALUES(?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET context=excluded.context').run(slug,slug,JSON.stringify(data.context),'')
 db.prepare('INSERT INTO search_text(revision,body) VALUES(?,?)').run(revId,[title,...blocks.map(b=>b.text||'')].join('\n'))
 syncRevisionToEv(db,{slug,revisionId:revId,created:nowIso,data,issue:'shared'})
 return revId
}

async function waitFor(fn,timeoutMs=15000){
 const deadline=Date.now()+timeoutMs
 while(Date.now()<deadline){
  const v=await fn()
  if(v)return v
  await new Promise(r=>setTimeout(r,120))
 }
 throw Error('timeout waiting for condition')
}

test('拾研 v4 P1 全闭环验收（证据闭环 / 跨格式锚点与失效恢复 / 议题版本 Diff / 收件箱全状态）',async t=>{
 const db=dbOpen()
 const queue=watch(db)
 const app=server(db,queue)
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const port=app.address().port
 const base=`http://127.0.0.1:${port}`
 const jsonHeaders={origin:base,'x-reader':'local','content-type':'application/json'}
 const uploadHeaders={origin:base,'x-reader':'local','content-type':'application/octet-stream',accept:'application/json'}

 t.after(async()=>{
  queue.stop()
  await new Promise(resolve=>app.close(resolve))
  db.close()
  fs.rmSync(root,{recursive:true,force:true})
 })

 // Seed 3 cross-format materials: Web article, PDF, Long video
 const slugWeb=hex64().slice(0,48)
 const revWebV1=seedRevision(db,{
  slug:slugWeb,
  title:'端侧推理性能实测报告',
  kind:'article',
  snapshot:'media/fake-snap.html',
  blocks:[
   {id:'b1',type:'paragraph',text:'端侧 4-bit 量化模型在常见问答场景下吞吐提升 2.4 倍，显著降低延迟。'},
   {id:'b2',type:'paragraph',text:'但在复杂代码安全审计任务中，4-bit 量化出现了 12% 的关键漏检率。'},
   {id:'b3',type:'paragraph',text:'实验基准采用 2026 年公开代码审计样本集，共 500 个仓库切片。'},
  ],
 })

 const slugPdf=hex64().slice(0,48)
 const revPdf=seedRevision(db,{
  slug:slugPdf,
  title:'2026 企业安全合规白皮书.pdf',
  kind:'pdf',
  blocks:[
   {id:'p1',type:'page',page:1,text:'第一页摘要：本地私有部署可避免敏感源代码离开企业内网。'},
   {id:'p2',type:'page',page:2,text:'第二页条款：关键安全审计结论必须具备人工复核与可追溯原文。'},
  ],
 })

 const slugVideo=hex64().slice(0,48)
 const revVideo=seedRevision(db,{
  slug:slugVideo,
  title:'长视频：端侧 Agent 安全边界访谈',
  kind:'video',
  blocks:[],
  long_video:{
   utterances:[
    {block_id:'u1',start_ms:65000,end_ms:78000,speaker:'嘉宾甲',text:'离线模型适合初筛，但高风险权限决策必须回退人工确认。'},
    {block_id:'u2',start_ms:125000,end_ms:142000,speaker:'主持人',text:'我们测试发现 02:05 处的反例非常典型。'},
   ],
   frames:[
    {frame_id:'f1',pts_ms:125000,ocr_text:'对比表：误报率 3% vs 漏检率 12%',verified:true},
   ],
  },
 })

 const slugToHide=hex64().slice(0,48)
 const revToHide=seedRevision(db,{
  slug:slugToHide,
  title:'将被撤回的参考材料',
  kind:'article',
  blocks:[{id:'h1',type:'paragraph',text:'这是一条随后会被撤回隐藏的材料段落。'}],
 })

 let issueId,annProId,annConId,annPdfId,annVideoId,annHideId,evProId,evConId

 await t.test('1. DB 幂等迁移与历史列兼容',()=>{
  const db2=dbOpen()
  const hasCols=(table,cols)=>{
   const set=new Set(db2.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name))
   for(const c of cols)assert.ok(set.has(c),`missing ${table}.${c}`)
  }
  hasCols('annotation',['source_slug','anchor_kind','anchor_json','previous_anchor_json'])
  hasCols('evidence',['rationale','source_slug','revision_id'])
  hasCols('judgment_version',['evidence_ids_json','trigger_note'])
  hasCols('job',['stage','progress','result_revision','result_slug','duplicate_of_revision','error_code','missing_json','size_bytes','source_channel','updated'])
  db2.close()
 })

 await t.test('2. 选文加入议题（支持/反证/背景 + rationale + 当场新建）+ 已有批注二次加入 + 三类跨格式锚点',async()=>{
  // 2a) Mark text_span + create new issue on the spot as 'pro'
  const qPro='端侧 4-bit 量化模型在常见问答场景下吞吐提升 2.4 倍'
  const rPro=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revWebV1,
    block:'b1',
    variant:'text',
    start:0,
    stop:qPro.length,
    quote:qPro,
    anchor_kind:'text_span',
    new_issue_question:'端侧量化模型能否直接用于代码安全审计？',
    side:'pro',
    rationale:'吞吐提升 2.4 倍，证明端侧在速度维度具备可行性。',
   }),
  }).then(r=>r.json())
  assert.ok(rPro.id&&rPro.issue&&rPro.evidence_id)
  annProId=rPro.id
  issueId=rPro.issue
  evProId=rPro.evidence_id

  // 2b) Mark text_span as 'con' with rationale
  const b2Text='但在复杂代码安全审计任务中，4-bit 量化出现了 12% 的关键漏检率。'
  const qCon='4-bit 量化出现了 12% 的关键漏检率'
  const conStart=b2Text.indexOf(qCon)
  const rCon=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revWebV1,
    block:'b2',
    variant:'text',
    start:conStart,
    stop:conStart+qCon.length,
    quote:qCon,
    anchor_kind:'text_span',
    issue:issueId,
    side:'con',
    rationale:'12% 漏检率在高风险安全审计中不可接受。',
   }),
  }).then(r=>r.json())
  assert.ok(rCon.id&&rCon.evidence_id)
  annConId=rCon.id
  evConId=rCon.evidence_id

  // 2c) Create standalone annotation, then attach via action='link_evidence' as 'context'
  const qCtx='实验基准采用 2026 年公开代码审计样本集'
  const rBase=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revWebV1,
    block:'b3',
    variant:'text',
    start:0,
    stop:qCtx.length,
    quote:qCtx,
    note:'样本规模背景',
   }),
  }).then(r=>r.json())
  const rLink=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'link_evidence',
    annotation:rBase.id,
    issue:issueId,
    side:'context',
    rationale:'说明测试基准范围，辅助判断外推边界。',
   }),
  }).then(r=>r.json())
  assert.equal(rLink.side,'context')
  assert.equal(rLink.issue,issueId)

  // 2d) Cross-format PDF page anchor
  const rPdf=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revPdf,
    block:'p2',
    variant:'text',
    start:0,
    stop:0,
    quote:'第二页条款：关键安全审计结论必须具备人工复核与可追溯原文。',
    anchor_kind:'pdf_page',
    anchor_json:{type:'pdf_page',page_number:2},
    issue:issueId,
    side:'context',
    rationale:'合规基线要求人工复核与原文可追溯。',
   }),
  }).then(r=>r.json())
  annPdfId=rPdf.id

  // 2e) Cross-format media_ms anchor (long video)
  const rVid=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revVideo,
    block:'u2',
    variant:'text',
    start:0,
    stop:0,
    quote:'我们测试发现 02:05 处的反例非常典型。',
    anchor_kind:'media_ms',
    anchor_json:{type:'media_ms',start_ms:125000,end_ms:142000,timecode_label:'02:05'},
    issue:issueId,
    side:'con',
    rationale:'嘉宾明确指出了 02:05 的典型反例。',
   }),
  }).then(r=>r.json())
  annVideoId=rVid.id

  // 2f) Verify /state returns all 3 anchor types + rationale + valid health
  const st=await fetch(base+'/state').then(r=>r.json())
  const mPro=st.marks.find(m=>m.id===annProId)
  const mPdf=st.marks.find(m=>m.id===annPdfId)
  const mVid=st.marks.find(m=>m.id===annVideoId)
  assert.equal(mPro.anchor_kind,'text_span')
  assert.equal(mPro.anchor_health.status,'valid')
  assert.match(mPro.anchor_health.locator_label,/第 1 段/)
  assert.equal(mPro.rationale,'吞吐提升 2.4 倍，证明端侧在速度维度具备可行性。')
  assert.equal(mPdf.anchor_kind,'pdf_page')
  assert.equal(mPdf.anchor.page_number,2)
  assert.equal(mPdf.anchor_health.status,'valid')
  assert.equal(mPdf.anchor_health.locator_label,'PDF · 第 2 页')
  assert.equal(mVid.anchor_kind,'media_ms')
  assert.equal(mVid.anchor.start_ms,125000)
  assert.equal(mVid.anchor_health.status,'valid')
  assert.equal(mVid.anchor_health.locator_label,'视频 · 02:05')
 })

 await t.test('3. 四类锚点健康态（valid / revision_changed / anchor_broken / source_missing）与手动重定位恢复',async()=>{
  // Attach evidence from slugToHide, then hide slugToHide -> source_missing
  const rHide=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'mark',
    revision:revToHide,
    block:'h1',
    variant:'text',
    start:0,
    stop:10,
    quote:'这是一条随后会被撤回',
    issue:issueId,
    side:'context',
    rationale:'测试撤回后状态',
   }),
  }).then(r=>r.json())
  annHideId=rHide.id
  db.prepare('INSERT OR IGNORE INTO hidden VALUES(?)').run(slugToHide)

  // Publish v2 revision for slugWeb (changing b2 text, removing old b2 quote) -> revision_changed
  const revWebV2=seedRevision(db,{
   slug:slugWeb,
   title:'端侧推理性能实测报告（修订版 v2）',
   kind:'article',
   blocks:[
    {id:'b1',type:'paragraph',text:'端侧 4-bit 量化模型在常见问答场景下吞吐提升 2.4 倍，显著降低延迟。'},
    {id:'b2-new',type:'paragraph',text:'修订后补充测试显示：在代码审计中 4-bit 量化漏检率仍高达 11.8%。'},
   ],
  })

  // Create an intentionally broken anchor on revPdf (pointing to non-existent block p99)
  const brokenId=hex64().slice(0,48)
  db.prepare(`INSERT INTO annotation(id,revision,block,start,stop,quote,note,created,variant,source_slug,anchor_kind,anchor_json)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
   brokenId,revPdf,'p99',0,0,'不存在的第 99 页','',new Date().toISOString(),'text',slugPdf,'pdf_page',JSON.stringify({type:'pdf_page',page_number:99})
  )
  db.prepare('INSERT INTO evidence(id,issue,annotation,side,created,rationale,source_slug,revision_id) VALUES(?,?,?,?,?,?,?,?)')
   .run(hex64().slice(0,48),issueId,brokenId,'context',new Date().toISOString(),'测试失效页码',slugPdf,revPdf)

  const st1=await fetch(base+'/state').then(r=>r.json())
  const hMissing=st1.marks.find(m=>m.id===annHideId)?.anchor_health
  const hChanged=st1.marks.find(m=>m.id===annConId)?.anchor_health
  const hBroken=st1.marks.find(m=>m.id===brokenId)?.anchor_health
  assert.equal(hMissing.status,'source_missing')
  assert.equal(hChanged.status,'revision_changed')
  assert.equal(hChanged.old_revision_id,revWebV1)
  assert.equal(hChanged.current_revision_id,revWebV2)
  assert.equal(hBroken.status,'anchor_broken')

  // Relocate annConId to revWebV2 b2-new -> restores valid AND preserves previous_anchor_json!
  const v2Text='修订后补充测试显示：在代码审计中 4-bit 量化漏检率仍高达 11.8%。'
  const qReloc='在代码审计中 4-bit 量化漏检率仍高达 11.8%'
  const relocStart=v2Text.indexOf(qReloc)
  const relocRes=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'relocate_anchor',
    annotation:annConId,
    revision:revWebV2,
    block:'b2-new',
    variant:'text',
    start:relocStart,
    stop:relocStart+qReloc.length,
    quote:qReloc,
    anchor_kind:'text_span',
   }),
  }).then(r=>r.json())
  assert.equal(relocRes.annotation,annConId)
  assert.equal(relocRes.revision,revWebV2)

  const st2=await fetch(base+'/state').then(r=>r.json())
  const relocated=st2.marks.find(m=>m.id===annConId)
  assert.equal(relocated.anchor_health.status,'valid')
  assert.equal(relocated.revision,revWebV2)
  assert.ok(Array.isArray(relocated.previous_anchor)&&relocated.previous_anchor.length===1)
  assert.equal(relocated.previous_anchor[0].revision_id,revWebV1)
  assert.equal(relocated.previous_anchor[0].block_id,'b2')
 })

 await t.test('4. 议题多版本判断（触发证据关联 + 词句级安全 Diff）',async()=>{
  const j1=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'judge',
    issue:issueId,
    verdict:'端侧 4-bit 量化模型可用于日常问答与初筛。',
    scope:'低风险日常问答场景',
    reason:'吞吐提升 2.4 倍，响应快。',
    review:'出现安全审计实测数据后复核',
    evidence_ids:[evProId],
    trigger_note:'基于初版吞吐基准测试',
   }),
  }).then(r=>r.json())
  assert.ok(j1.id)

  const j2=await fetch(base+'/record',{
   method:'POST',headers:jsonHeaders,
   body:JSON.stringify({
    action:'judge',
    issue:issueId,
    verdict:'端侧 4-bit 量化模型仅可用于初筛，严禁直接替代人工代码安全审计。',
    scope:'低风险日常问答与初筛（不含高风险安全审计）',
    reason:'实测出现 11.8%–12% 漏检率，高风险场景必须人工复核。',
    review:'8-bit 或新一代推理模型漏检率降至 1% 以下时复核',
    evidence_ids:[evConId],
    trigger_note:'新增反证与修订版复测结果触发改判',
   }),
  }).then(r=>r.json())
  assert.ok(j2.id)

  const st=await fetch(base+'/state').then(r=>r.json())
  const vers=st.versions.filter(v=>v.issue===issueId)
  assert.equal(vers.length,2)
  assert.deepEqual(vers[0].evidence_ids,[evConId])
  assert.equal(vers[0].trigger_note,'新增反证与修订版复测结果触发改判')
  assert.deepEqual(vers[1].evidence_ids,[evProId])

  const diff=diffTokens(vers[1].verdict,vers[0].verdict)
  assert.ok(diff.some(d=>d.type==='add'&&d.text.includes('严禁直接替代人工代码安全审计')))
  assert.ok(diff.some(d=>d.type==='eq'&&d.text.includes('端侧 4-bit 量化模型')))
 })

 await t.test('5. 收件箱全状态闭环（成功 / 重复 / 空文件与格式冲突失败 / 缺图 partial 替换补齐 / 失败 retry）',async()=>{
  // 5a) Upload valid Markdown -> done
  const mdBody=Buffer.from('# 收件箱闭环测试文档\n\n这是用于验证 P1 收件箱上传成功与去重的正文内容。\n','utf8')
  const up1=await fetch(base+'/upload?file=inbox-ok.md&format=json',{method:'POST',headers:uploadHeaders,body:mdBody})
  assert.equal(up1.status,200)
  const up1Json=await up1.json()
  assert.equal(up1Json.ok,true)
  assert.ok(up1Json.job_id)

  const doneJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(up1Json.job_id)).then(x=>x.json())
   return r.job?.status==='done'?r.job:null
  })
  assert.ok(doneJob.result_revision)
  assert.equal(doneJob.result_href,`/${doneJob.result_revision}.html`)

  // 5b) Re-upload exact same content -> duplicate pointing to existing revision
  const upDup=await fetch(base+'/upload?file=inbox-dup.md&format=json',{method:'POST',headers:uploadHeaders,body:mdBody})
  assert.equal(upDup.status,200)
  const upDupJson=await upDup.json()
  const dupJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(upDupJson.job_id)).then(x=>x.json())
   return r.job?.status==='duplicate'?r.job:null
  })
  assert.equal(dupJob.duplicate_of_revision,doneJob.result_revision)
  assert.equal(dupJob.duplicate_href,`/${doneJob.result_revision}.html`)

  // 5c) Pre-upload validation failures: 0-byte empty, unsupported extension, spoofed PDF / HTML
  const rEmpty=await fetch(base+'/upload?file=empty.md&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.alloc(0)})
  assert.equal(rEmpty.status,400)
  assert.equal((await rEmpty.json()).error_code,'EMPTY_FILE')

  const rUnsup=await fetch(base+'/upload?file=bad.exe&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.from('hello')})
  assert.equal(rUnsup.status,400)
  assert.equal((await rUnsup.json()).error_code,'UNSUPPORTED_FORMAT')

  const rFakePdf=await fetch(base+'/upload?file=fake.pdf&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.from('not a pdf at all')})
  assert.equal(rFakePdf.status,422)
  assert.equal((await rFakePdf.json()).error_code,'FORMAT_MISMATCH')

  const rBinHtml=await fetch(base+'/upload?file=spoof.html&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,1])})
  assert.equal(rBinHtml.status,422)
  assert.equal((await rBinHtml.json()).error_code,'FORMAT_MISMATCH')

  // 5d) Partial HTML (missing images) -> status='partial' with missing list -> replace with full HTML -> status='done'
  assert.ok(fs.existsSync(sampleHtmlPath),'expected sample html in capture/test/html/original.html')
  const fullHtml=fs.readFileSync(sampleHtmlPath,'utf8')
  const partialHtml=fullHtml.replace(/<img\b[^>]*>/gi,'<img src="missing-img.png">')

  const upPart=await fetch(base+'/upload?file=article-part.html&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.from(partialHtml,'utf8')})
  assert.equal(upPart.status,200)
  const upPartJson=await upPart.json()
  const partJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(upPartJson.job_id)).then(x=>x.json())
   return r.job?.status==='partial'?r.job:null
  })
  assert.ok(partJob.result_revision&&partJob.result_slug)
  assert.ok(Array.isArray(partJob.missing)&&partJob.missing.length>0)
  assert.equal(partJob.supply_href,`/${partJob.result_revision}.html#supply`)

  // Replace partial item in-place with complete HTML
  const repParams=new URLSearchParams({file:'article-full.html',target:partJob.result_slug,previous:partJob.result_revision,format:'json'})
  const upFull=await fetch(base+'/upload?'+repParams.toString(),{method:'POST',headers:uploadHeaders,body:Buffer.from(fullHtml,'utf8')})
  assert.equal(upFull.status,200)
  const upFullJson=await upFull.json()
  const fullJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(upFullJson.job_id)).then(x=>x.json())
   return r.job?.status==='done'?r.job:null
  })
  assert.equal(fullJob.result_slug,partJob.result_slug)
  assert.notEqual(fullJob.result_revision,partJob.result_revision)

  // 5e) Failed conversion -> replace disk file & POST /retry -> recovers to done
  const upBadHtml=await fetch(base+'/upload?file=broken.html&format=json',{method:'POST',headers:uploadHeaders,body:Buffer.from('<html>invalid</html>','utf8')})
  assert.equal(upBadHtml.status,200)
  const upBadJson=await upBadHtml.json()
  const failJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(upBadJson.job_id)).then(x=>x.json())
   return r.job?.status==='failed'?r.job:null
  })
  assert.equal(failJob.retryable,true)
  assert.ok(failJob.error_code)

  // Fix underlying queued file with a distinct SingleFile URL (simulating resolved issue) & call POST /retry
  const jobFileRow=db.prepare('SELECT filename FROM job WHERE id=?').get(failJob.id)
  const uniqueRetryHtml=fullHtml
   .replace(/(url:\s*https?:\/\/[^\s]+)/i,'$1-retry-recover')
   .replace('</title>','（重试恢复版）</title>')
  fs.writeFileSync(jobFileRow.filename,uniqueRetryHtml,{mode:0o600})
  const retryRes=await fetch(base+'/retry',{method:'POST',headers:jsonHeaders,body:JSON.stringify({id:failJob.id})})
  assert.equal(retryRes.status,200)
  const retryJson=await retryRes.json()
  assert.equal(retryJson.ok,true)
  const recoveredJob=await waitFor(async()=>{
   const r=await fetch(base+'/api/v4/inbox/jobs/'+encodeURIComponent(failJob.id)).then(x=>x.json())
   return ['done','duplicate','partial','review'].includes(r.job?.status)?r.job:null
  })
  assert.equal(recoveredJob.status,'done',`expected retry to recover to done, got ${JSON.stringify(recoveredJob)}`)

  // Verify aggregate list endpoint returns all tracked jobs
  const allJobs=await fetch(base+'/api/v4/inbox/jobs').then(r=>r.json())
  assert.ok(Array.isArray(allJobs.jobs)&&allJobs.jobs.length>=6)
 })
})
