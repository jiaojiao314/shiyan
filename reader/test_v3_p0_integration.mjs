import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {spawnSync,execFile} from 'node:child_process'
import {promisify} from 'node:util'

const execFileAsync=promisify(execFile)

const testBase=path.join(os.tmpdir(),'shiyan-reader-tests')
fs.mkdirSync(testBase,{recursive:true,mode:0o700})
const root=process.env.SHIYAN_HOME=fs.mkdtempSync(fs.realpathSync(testBase)+'/v3-p0-int-')
process.env.SHIYAN_GUARD='/usr/bin/true'
process.env.SHIYAN_CONVERT=fileURLToPath(new URL('../capture/convert', import.meta.url))
process.env.PYTHONDONTWRITEBYTECODE='1'

const {dbOpen,home,key,record,atomic,searchBackfill}=await import('./db.mjs')
const {watch,verifySource,trusted,normalizeLink}=await import('./ingest.mjs')
const {server}=await import('./server.mjs')
const {createDeviceToken,storeMediaBuffer}=await import('./v3_inbox.mjs')

function runBotRpc(wrapperName,dbPath,requests){
 const bin=path.resolve('bin',wrapperName)
 const input=requests.map(r=>JSON.stringify(r)).join('\n')+'\n'
 const r=spawnSync(bin,['rpc'],{
  input,
  encoding:'utf8',
  env:{
   PATH:process.env.PATH,
   SHIYAN_RO_DB:dbPath,
  },
 })
 assert.equal(r.status,0,`${wrapperName} failed: ${r.stderr}`)
 return r.stdout.trim().split('\n').filter(Boolean).map(l=>JSON.parse(l))
}

test('拾研 v3 P0 全链路合流集成验收（A + B + Ego Lite + 公开链 + 企微文字消息）',async t=>{
 const db=dbOpen()
 const queue=watch(db)
 const mockFetcher=async(url)=>{
  if(url==='https://blocked.example.org/paywall'){
   return {
    status:200,
    headers:{get:()=>'text/html; charset=utf-8'},
    text:async()=>'<!doctype html><html><head><title>请先登录</title></head><body><p>请先登录后查看正文</p></body></html>',
   }
  }
  if(url==='https://styled-wall.example.org/article'){
   const bigStyle='/*'+'x'.repeat(5600)+'*/ body{color:#111}'
   return {
    status:200,
    headers:{get:()=>'text/html; charset=utf-8'},
    text:async()=>`<!doctype html><html><head><title>资讯页面</title><style>${bigStyle}</style></head><body><p>请先登录后查看完整正文内容</p></body></html>`,
   }
  }
  return {status:404,headers:{get:()=>'text/plain'},text:async()=>'not found'}
 }
 const mockResolver=async()=>[{address:'93.184.216.34',family:4}]
 const app=server(db,queue,undefined,{fetcher:mockFetcher,resolver:mockResolver})
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const port=app.address().port
 const base=`http://127.0.0.1:${port}`
 const dbPath=path.join(home,'reader.sqlite')

 const wecomDev=createDeviceToken(db,{deviceId:'wecom-04',label:'企微文字消息'})
 const authWecom={Authorization:`Bearer ${wecomDev.token}`}
 const opSeq={n:0}
 const nextOp=(p='ios_p0')=>`${p}_20261217_${String(++opSeq.n).padStart(4,'0')}_${randomBytes(6).toString('hex')}`

 const postV3=async(payload,headers=authWecom)=>{
  const r=await fetch(base+'/api/v3/inbox',{
   method:'POST',
   headers:{'Content-Type':'application/json',...headers},
   body:JSON.stringify(payload),
  })
  return {status:r.status,body:await r.json()}
 }

 t.after(()=>{
  queue.stop()
  app.close()
  db.close()
  fs.rmSync(root,{recursive:true,force:true})
 })

 await t.test('1. /find?q= 升级中文检索（两字短词、简繁、全半角、数词单位、别名、私注隔离）',async()=>{
  const corpusOp=nextOp('ios_search')
  const content=[
   '# 雲端检索增强生成架构评測',
   '',
   '李明负责的芯片试点项目预算为 1.5万元，端到端响应时间稳定在 2秒 以内。',
   '系统采用检索增强生成方案，提供标准 API 接口并明确投标截止时间。',
  ].join('\n')
  const sub=await postV3({op_id:corpusOp,kind:'text',text:content,note:'非公开测试'})
  assert.equal(sub.status,201)
  await app.v3Processor.drain()

  // Add a private annotation that must NEVER leak into kind='source' or Bot RPC
  const revRow=db.prepare('SELECT r.id,r.data FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(sub.body.item_id)
  const revData=JSON.parse(revRow.data)
  const targetBlock=revData.blocks.find(b=>b.text.includes('芯片'))
  const idx=targetBlock.text.indexOf('芯片')
  atomic(db,()=>record(db,{
   action:'mark',
   revision:revRow.id,
   block:targetBlock.id,
   variant:'text',
   start:idx,
   stop:idx+2,
   quote:'芯片',
   note:'绝密私人批注XYZ999',
  }))

  // 2-char CJK, T2S, fullwidth/casefold, unit scaling, alias queries via HTTP /find?q=
  const queries=[
   ['芯片','芯片'],
   ['李明','李明'],
   ['云端','雲端'],
   ['ＡＰＩ','API'],
   ['15000元','1.5万元'],
   ['2000毫秒','2秒'],
   ['RAG','检索增强生成'],
   ['截标时间','投标截止时间'],
  ]
  for(const [q,expectedSubstr] of queries){
   const hits=await fetch(`${base}/find?q=${encodeURIComponent(q)}`).then(r=>r.json())
   assert.ok(hits.some(h=>h.id===revRow.id&&h.excerpt.includes(expectedSubstr)),`expected /find?q=${q} to hit "${expectedSubstr}", got ${JSON.stringify(hits)}`)
  }

  // Verify private annotation did NOT leak into ev(kind='source') or Bot RPC
  assert.equal(db.prepare("SELECT count(*) n FROM ev WHERE kind='source' AND raw LIKE '%XYZ999%'").get().n,0)
  const botLeak=runBotRpc('shiyan-ro-05',dbPath,[{v:1,rid:'p1',method:'search',params:{query:'XYZ999',limit:5}}])
  assert.equal(botLeak[0].ok,true)
  assert.equal(botLeak[0].result.hits.length,0)

  // Verify ./run search-backfill CLI works cleanly
  const bf=await execFileAsync('./run',['search-backfill'],{encoding:'utf8',env:process.env})
  const bfJson=JSON.parse(bf.stdout.trim())
  assert.equal(bfJson.issue,'shared')
  assert.ok(bfJson.revisionsProcessed>=1)
 })

 await t.test('2. verifySource 放通 Ego Lite 注释 & trusted(url) 忽略 #rd 片段 + 详情页原站直跳',async()=>{
  const sn='a'.repeat(32)
  const wxBase=`https://mp.weixin.qq.com/s?__biz=MzA0MDAw&mid=2247481234&idx=1&sn=${sn}`
  const wxWithRd=`${wxBase}#rd`
  const wxOtherSn=`https://mp.weixin.qq.com/s?__biz=MzA0MDAw&mid=2247481234&idx=1&sn=${'b'.repeat(32)}`

  // trusted() ignores harmless #rd fragment on mp.weixin.qq.com
  assert.equal(trusted(wxBase),true)
  assert.equal(trusted(wxWithRd),true)
  assert.equal(normalizeLink(wxWithRd),wxBase)
  assert.equal(trusted('https://example.org/page#other-hash'),false)

  // verifySource() accepts Ego Lite comment with #rd against target without #rd (and vice versa)
  const egoHtml=`<!doctype html>
<!-- Page saved with Ego Lite
 url: ${wxWithRd}
 saved date: 2026-12-17T10:00:00+08:00
-->
<html><head><title>Ego Lite 保存测试</title></head><body><div id="js_content"><p>正文内容</p></div></body></html>`
  const egoStored=storeMediaBuffer(Buffer.from(egoHtml,'utf8'),'.bin')
  assert.doesNotThrow(()=>verifySource({kind:'article',download:egoStored.rel},wxBase))
  assert.doesNotThrow(()=>verifySource({kind:'article',download:egoStored.rel},wxWithRd))
  assert.throws(()=>verifySource({kind:'article',download:egoStored.rel},wxOtherSn),/target_conflict/)

  // verifySource() also accepts Ego Lite HTML using canonical / og:url binding
  const egoCanonicalHtml=`<!doctype html>
<!-- Page saved with Ego Lite -->
<html><head><link rel="canonical" href="${wxWithRd}"><meta property="og:url" content="${wxWithRd}"><title>Ego Canonical</title></head><body><p>正文</p></body></html>`
  const egoCanonStored=storeMediaBuffer(Buffer.from(egoCanonicalHtml,'utf8'),'.bin')
  assert.doesNotThrow(()=>verifySource({kind:'article',download:egoCanonStored.rel},wxBase))
  assert.throws(()=>verifySource({kind:'article',download:egoCanonStored.rel},wxOtherSn),/target_conflict/)

  // End-to-end 04 receive pending WeChat card with #rd -> detail page「原站 ↗」links directly to full parameterized URL
  const evId=key()
  const batchPath=path.join(root,'wx-rd.jsonl')
  fs.writeFileSync(batchPath,JSON.stringify({
   event_id:evId,source_key:'wechat:MzA0MDAw:2247481234:1',source_url:wxWithRd,
   title:'公众号#rd原文测试',kind:'article',status:'pending',
   forwarded_at:'2026-12-17T11:00:00+08:00',message:'请核对原文链接',
   source_label:'公众号转发',reason:'仅预览待核',
  }),{mode:0o600})
  const r=spawnSync('./run',['receive',batchPath],{encoding:'utf8',env:process.env})
  assert.equal(r.status,0,r.stderr)
  const rec=JSON.parse(r.stdout.trim())
  assert.equal(rec.status,'accepted')
  const detailHtml=await fetch(`${base}/${rec.revision}.html`).then(res=>res.text())
  assert.ok(detailHtml.includes(`href="${wxBase.replaceAll('&','&amp;')}"`),'detail page must expose full parameterized WeChat URL')
  assert.match(detailHtml,/原站 ↗/)
 })

 await t.test('3. 待补/需补件卡片与详情页展示公开 source_url 且隐藏内部编号',async()=>{
  const pubPendingUrl='https://blocked.example.org/paywall'
  const op=nextOp('ios_needurl')
  const sub=await postV3({op_id:op,kind:'url',url:pubPendingUrl,note:'需登录查看，内部编号 e1039 不外露'})
  assert.equal(sub.status,201)
  await app.v3Processor.drain()

  const homeHtml=await fetch(base+'/').then(r=>r.text())
  const pendingIdx=homeHtml.indexOf('<section id="pending"')
  assert.ok(pendingIdx>0)
  const pendingHtml=homeHtml.slice(pendingIdx)
  assert.ok(pendingHtml.includes(`href="${pubPendingUrl}"`),'homepage pending card must render clickable public source_url')
  assert.match(pendingHtml,/rel="noopener noreferrer"/)
  assert.doesNotMatch(homeHtml,/\be1039\b/)

  const inboxHtml=await fetch(base+'/inbox.html').then(r=>r.text())
  assert.ok(inboxHtml.includes(`href="${pubPendingUrl}"`),'inbox pending card must render clickable public source_url')

  const revRow=db.prepare('SELECT r.id FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(sub.body.item_id)
  const detailHtml=await fetch(`${base}/${revRow.id}.html`).then(r=>r.text())
  assert.ok(detailHtml.includes(`href="${pubPendingUrl}"`))
  assert.match(detailHtml,/在浏览器打开原站 ↗/)
 })

 await t.test('4. 「企微文字消息」一等资产闭环（receive & /api/v3/inbox -> 首页 #daily -> /find -> shiyan-ro-05）',async()=>{
  // Path A: 04 receive inline WeCom text message without attachment
  const evWecom=key()
  const wecomBatch=path.join(root,'wecom-text.jsonl')
  fs.writeFileSync(wecomBatch,JSON.stringify({
   event_id:evWecom,
   source_key:'wecom:msg-20261217-01',
   source_url:null,
   title:'企微随手记：算力方案复盘',
   kind:'text',
   message_type:'wecom_text',
   status:'complete',
   forwarded_at:'2026-12-17T12:15:00+08:00',
   message:'**关键结论**：王敏团队决定不采用高价外采算力，自建预算 1.5万元，延迟目标 2秒，支持 RAG 检索。',
   source_label:'企微文字消息',
   reason:null,
  }),{mode:0o600})
  const r=spawnSync('./run',['receive',wecomBatch],{encoding:'utf8',env:process.env})
  assert.equal(r.status,0,r.stderr)
  const rec=JSON.parse(r.stdout.trim())
  assert.equal(rec.status,'accepted')
  assert.equal(rec.business_status,'complete')
  assert.equal(rec.state,'ready')
  assert.equal(rec.grade,'full')

  // Path B: POST /api/v3/inbox with WeCom device label
  const opWecom=nextOp('ios_wecom')
  const sub=await postV3({
   op_id:opWecom,
   kind:'text',
   text:'**企微速记**：本周四下午评审，暂不对外发布，核心指标 15000元 封顶。',
   note:'来自企微群想法',
  })
  assert.equal(sub.status,201)
  await app.v3Processor.drain()

  // Homepage #daily displays 「企微文字消息」 badge & cleaned excerpt (no literal **)
  const homeHtml=await fetch(base+'/').then(r=>r.text())
  const pendingIdx=homeHtml.indexOf('<section id="pending"')
  const dailyHtml=pendingIdx<0?homeHtml:homeHtml.slice(0,pendingIdx)
  assert.match(dailyHtml,/企微文字消息/)
  assert.match(dailyHtml,/企微随手记：算力方案复盘/)
  assert.doesNotMatch(dailyHtml,/\*\*关键结论\*\*|\*\*企微速记\*\*/)

  // Detail page displays 「企微文字消息」 badge and verbatim negation & numbers
  const detailHtml=await fetch(`${base}/${rec.revision}.html`).then(res=>res.text())
  assert.match(detailHtml,/企微文字消息/)
  assert.match(detailHtml,/不采用高价外采算力/)
  assert.match(detailHtml,/1\.5万元/)

  // 18784 /find hits 2-char CJK + unit + alias on the WeCom text message
  for(const q of ['王敏','算力','15000元','2000毫秒','检索增强生成']){
   const hits=await fetch(`${base}/find?q=${encodeURIComponent(q)}`).then(res=>res.json())
   assert.ok(hits.some(h=>h.id===rec.revision),`/find?q=${q} must hit WeCom text message`)
  }

  // Bot wrapper bin/shiyan-ro-05 reads WeCom text message via JSONL RPC and denies write attempts
  const rpcRes=runBotRpc('shiyan-ro-05',dbPath,[
   {v:1,rid:'w1',method:'search',params:{query:'王敏',limit:5}},
   {v:1,rid:'w2',method:'search',params:{query:'15000元',limit:5}},
   {v:1,rid:'w3',method:'delete_evidence',params:{id:'x'}},
  ])
  assert.equal(rpcRes[0].ok,true)
  assert.ok(rpcRes[0].result.hits.some(it=>it.quote.includes('王敏')))
  assert.equal(rpcRes[1].ok,true)
  assert.ok(rpcRes[1].result.hits.some(it=>it.quote.includes('1.5万元')))
  assert.equal(rpcRes[2].ok,false)
  assert.equal(rpcRes[2].error.code,'DENIED')
 })

 await t.test('5. 回归 1A & 1B：空壳 HTML 上传与 >5KB <style> 登录墙（上传+URL 抓取）均不得假完整',async()=>{
  const uploadHtml=async(opId,filename,htmlStr)=>{
   const boundary='----Reg1'+randomBytes(6).toString('hex')
   const body=Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="op_id"\r\n\r\n${opId}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nfile\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(htmlStr,'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`),
   ])
   const r=await fetch(base+'/api/v3/inbox',{
    method:'POST',
    headers:{'Content-Type':`multipart/form-data; boundary=${boundary}`,...authWecom},
    body,
   })
   return {status:r.status,body:await r.json()}
  }
  const getRec=async opId=>fetch(`${base}/api/v3/inbox/${encodeURIComponent(opId)}`,{headers:authWecom}).then(r=>r.json())

  // 回归 1A: 空壳 HTML 上传 -> need/incomplete, blocks.length === 0
  const opEmpty=nextOp('ios_reg1a')
  const emptyRes=await uploadHtml(opEmpty,'empty-shell.html','<!doctype html><html><head><title>空壳页</title></head><body><div></div></body></html>')
  assert.equal(emptyRes.status,201)
  await app.v3Processor.drain()
  const emptyGot=await getRec(opEmpty)
  assert.equal(emptyGot.state,'need')
  assert.equal(emptyGot.reason,'incomplete')
  assert.ok(emptyGot.missing.length>=1)
  const emptyRev=db.prepare('SELECT r.data FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(emptyGot.item_id)
  assert.equal(JSON.parse(emptyRev.data).blocks.length,0)

  // 回归 1B (file): >5KB <style> + login wall HTML upload -> need/auth_required, blocks.length === 0
  const bigCss='/*'+'a'.repeat(5600)+'*/ .x{display:block}'
  const styledWallHtml=`<!doctype html><html><head><title>普通标题</title><style>${bigCss}</style></head><body><p>请先登录后查看完整正文内容</p></body></html>`
  const opWallFile=nextOp('ios_reg1b_f')
  const wallFileRes=await uploadHtml(opWallFile,'styled-wall.html',styledWallHtml)
  assert.equal(wallFileRes.status,201)
  await app.v3Processor.drain()
  const wallFileGot=await getRec(opWallFile)
  assert.equal(wallFileGot.state,'need')
  assert.equal(wallFileGot.reason,'auth_required')
  const wallFileRev=db.prepare('SELECT r.data FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(wallFileGot.item_id)
  assert.equal(JSON.parse(wallFileRev.data).blocks.length,0)

  // 回归 1B (url): >5KB <style> + login wall via URL fetch -> need/auth_required
  const opWallUrl=nextOp('ios_reg1b_u')
  const wallUrlRes=await postV3({op_id:opWallUrl,kind:'url',url:'https://styled-wall.example.org/article'})
  assert.equal(wallUrlRes.status,201)
  await app.v3Processor.drain()
  const wallUrlGot=await getRec(opWallUrl)
  assert.equal(wallUrlGot.state,'need')
  assert.equal(wallUrlGot.reason,'auth_required')
 })

 await t.test('6. 回归 2：无注释头 Ego Lite HTML（仅 canonical/og:url）经 ./run receive 通过且错误 canonical 仍拒收',async()=>{
  const snGood='c'.repeat(32)
  const snBad='d'.repeat(32)
  const wxGood=`https://mp.weixin.qq.com/s?__biz=MzA5MDAw&mid=2247489999&idx=1&sn=${snGood}`
  const wxGoodRd=`${wxGood}#rd`
  const wxBad=`https://mp.weixin.qq.com/s?__biz=MzA5MDAw&mid=2247489999&idx=1&sn=${snBad}`

  const makeCommentlessEgoHtml=(canonUrl,ogUrl)=>`<!doctype html>
<html><head>
<meta charset="utf-8">
<title>无注释头EgoLite文章</title>
<link rel="canonical" href="${canonUrl.replaceAll('&','&amp;')}">
<meta property="og:url" content="${ogUrl.replaceAll('&','&amp;')}">
</head><body><article><h1>无注释头EgoLite文章</h1><p>这是一篇通过 Ego Lite 离线保存且不含注释头的完整公众号正文段落，包含充足可读内容。</p></article></body></html>`

  const goodPath=path.join(root,'ego-nocomment-good.html')
  const badPath=path.join(root,'ego-nocomment-bad.html')
  fs.writeFileSync(goodPath,makeCommentlessEgoHtml(wxGood,wxGoodRd),{mode:0o600})
  fs.writeFileSync(badPath,makeCommentlessEgoHtml(wxBad,wxBad),{mode:0o600})

  const batchGood=path.join(root,'ego-reg2-good.jsonl')
  fs.writeFileSync(batchGood,JSON.stringify({
   event_id:key(),source_key:'wechat:MzA5MDAw:2247489999:1',source_url:wxGoodRd,
   title:'无注释头EgoLite文章',kind:'article',status:'complete',
   forwarded_at:'2026-12-17T13:40:00+08:00',message:'Ego Lite 实测',
   source_label:'公众号转发',reason:null,attachment:'ego-nocomment-good.html',
  }),{mode:0o600})
  const rGood=spawnSync('./run',['receive',batchGood],{encoding:'utf8',env:process.env})
  assert.equal(rGood.status,0,`expected receive pass: ${rGood.stdout} ${rGood.stderr}`)
  const recGood=JSON.parse(rGood.stdout.trim())
  assert.equal(recGood.status,'accepted')
  assert.equal(recGood.business_status,'complete')
  assert.equal(recGood.state,'ready')
  assert.equal(recGood.grade,'full')

  // Negative: wrong canonical sn must still be rejected with target_conflict
  const batchBad=path.join(root,'ego-reg2-bad.jsonl')
  fs.writeFileSync(batchBad,JSON.stringify({
   event_id:key(),source_key:'wechat:MzA5MDAw:2247489999:1',source_url:wxGoodRd,
   title:'错误canonical冲突测试',kind:'article',status:'complete',
   forwarded_at:'2026-12-17T13:41:00+08:00',message:null,
   source_label:'公众号转发',reason:null,attachment:'ego-nocomment-bad.html',
  }),{mode:0o600})
  const rBad=spawnSync('./run',['receive',batchBad],{encoding:'utf8',env:process.env})
  assert.notEqual(rBad.status,0)
  const recBad=JSON.parse(rBad.stdout.trim())
  assert.equal(recBad.status,'rejected')
  assert.equal(recBad.reason,'target_conflict')
 })

 await t.test('7. 回归 3：全新空白 SHIYAN_HOME（从未跑过 capture/convert）直传双页扫描 PDF 走真 Vision OCR 成功 ready',async()=>{
  const freshRoot=fs.mkdtempSync(fs.realpathSync(testBase)+'/fresh-ocr-')
  const pdfDir=fs.mkdtempSync(path.join(root,'fresh-scan-pdf-'))
  try{
   // Generate a real 2-page scanned image-only PDF using .capture/pd (-IB)
   const pdPy=process.env.PD_PYTHON||'python3.11'
   const genScript=`
import os, sys
import pymupdf as pdf
from PIL import Image, ImageDraw, ImageFont
out = sys.argv[1]
font = None
for fp in ["/System/Library/Fonts/PingFang.ttc","/System/Library/Fonts/STHeiti Medium.ttc","/System/Library/Fonts/Hiragino Sans GB.ttc"]:
    if os.path.exists(fp):
        try:
            font = ImageFont.truetype(fp, 120)
            break
        except Exception:
            pass
if font is None:
    font = ImageFont.load_default()
doc = pdf.open()
for i, txt in enumerate(["扫描第一页甲", "扫描第二页乙"], 1):
    im = Image.new("RGB", (960, 400), "white")
    ImageDraw.Draw(im).text((60, 120), txt, fill="black", font=font)
    p = os.path.join(out, f"p{i}.png")
    im.save(p)
    pg = doc.new_page(width=600, height=300)
    pg.insert_image(pg.rect, filename=p)
doc.save(os.path.join(out, "scan2.pdf"))
doc.close()
`
   const gen=spawnSync(pdPy,['-IB','-c',genScript,pdfDir],{
    encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',HOME:pdfDir,TMPDIR:pdfDir},
   })
   assert.equal(gen.status,0,gen.stderr)
   const scanPdfPath=path.join(pdfDir,'scan2.pdf')

   // Confirm freshRoot has NO reader/runtime/tmp or reader/runtime/cache beforehand!
   assert.equal(fs.existsSync(path.join(freshRoot,'reader/runtime/tmp')),false)
   assert.equal(fs.existsSync(path.join(freshRoot,'reader/runtime/cache')),false)

   // Run isolated subprocess against brand-new empty freshRoot without ever invoking capture/convert
   const subScript=`
import fs from 'node:fs'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {dbOpen} from './db.mjs'
import {server} from './server.mjs'
import {createDeviceToken} from './v3_inbox.mjs'

const db = dbOpen()
const dev = createDeviceToken(db, {deviceId: 'fresh-ios', label: 'FreshPhone'})
const app = server(db)
await new Promise(r => app.listen(0, '127.0.0.1', r))
const port = app.address().port
const opId = 'ios_fresh_ocr_20261217_0001'
const boundary = '----FreshOcrBoundary'
const pdfBytes = fs.readFileSync(process.env.SCAN_PDF)
const body = Buffer.concat([
 Buffer.from('--' + boundary + '\\r\\nContent-Disposition: form-data; name="op_id"\\r\\n\\r\\n' + opId + '\\r\\n'),
 Buffer.from('--' + boundary + '\\r\\nContent-Disposition: form-data; name="kind"\\r\\n\\r\\nfile\\r\\n'),
 Buffer.from('--' + boundary + '\\r\\nContent-Disposition: form-data; name="file"; filename="scan2.pdf"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n'),
 pdfBytes,
 Buffer.from('\\r\\n--' + boundary + '--\\r\\n'),
])
const postRes = await fetch('http://127.0.0.1:' + port + '/api/v3/inbox', {
 method: 'POST',
 headers: {'Content-Type': 'multipart/form-data; boundary=' + boundary, Authorization: 'Bearer ' + dev.token},
 body,
})
const postJson = await postRes.json()
await app.v3Processor.drain()
const getRes = await fetch('http://127.0.0.1:' + port + '/api/v3/inbox/' + opId, {
 headers: {Authorization: 'Bearer ' + dev.token},
})
const getJson = await getRes.json()
const rev = db.prepare('SELECT r.data FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(getJson.item_id)
const data = JSON.parse(rev.data)
console.log(JSON.stringify({postStatus: postRes.status, state: getJson.state, reason: getJson.reason, pages: data.blocks.length, p1: data.blocks[0]?.text || '', p2: data.blocks[1]?.text || ''}))
app.close()
db.close()
`
   const runRes=await execFileAsync(process.execPath,['--input-type=module','-e',subScript],{
    encoding:'utf8',
    env:{
     PATH:process.env.PATH,
     SHIYAN_HOME:freshRoot,
     SHIYAN_GUARD:'/usr/bin/true',
     PYTHONDONTWRITEBYTECODE:'1',
     SCAN_PDF:scanPdfPath,
    },
   })
   const out=JSON.parse(runRes.stdout.trim())
   assert.equal(out.postStatus,201)
   assert.equal(out.state,'ready',`expected ready on fresh SHIYAN_HOME, got ${JSON.stringify(out)}`)
   assert.equal(out.reason,'verified')
   assert.equal(out.pages,2)
   assert.ok(out.p1.includes('甲'),`page 1 OCR missing 甲: ${out.p1}`)
   assert.ok(out.p2.includes('乙'),`page 2 OCR missing 乙: ${out.p2}`)
  }finally{
   fs.rmSync(freshRoot,{recursive:true,force:true})
   fs.rmSync(pdfDir,{recursive:true,force:true})
  }
 })
})
