import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'

const execFileAsync=promisify(execFile)
const __dirname=path.dirname(fileURLToPath(import.meta.url))
const TEST_BASE=path.join(os.tmpdir(),'shiyan-reader-tests')
fs.mkdirSync(TEST_BASE,{recursive:true})
const TEST_ROOT=fs.mkdtempSync(path.join(TEST_BASE,'p1-int-'))
process.env.SHIYAN_HOME=TEST_ROOT

const {dbOpen,home}=await import('./db.mjs')
const {server,isPrivateIp,isAllowedHost}=await import('./server.mjs')
const {render}=await import('./render.mjs')
const {importLongVideoArtifact}=await import('./v3_long_video_ui.mjs')
const {
 PREROLL_MS,
 computePrerollTargetSec,
 findActiveUtterance,
 isTimeSeekable,
 createPlayerController,
}=await import('./v3_player_logic.mjs')
const {runEditorialPipeline,buildEditorialInput}=await import('./v3_editorial.mjs')
const {buildD3Inputs}=await import('./v3_editorial_d3.mjs')
const {
 createRoBotToken,
 listRoBotTokens,
 revokeRoBotToken,
}=await import('./v3_ro_http.mjs')
const {createDeviceToken}=await import('./v3_inbox.mjs')
const {openReadOnlyDb}=await import('./shiyan-ro.mjs')

function reqHttp({port,method='GET',path:urlPath='/',headers={},body=null}){
 return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,method,path:urlPath,headers},res=>{
   const chunks=[]
   res.on('data',c=>chunks.push(c))
   res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}))
  })
  req.on('error',reject)
  if(body!==null)req.write(body)
  req.end()
 })
}

const PNG_1X1=Buffer.from(
 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
 'base64'
)
// Minimal synthetic MP4-like buffer for Range 206 testing
const FAKE_MP4=Buffer.concat([
 Buffer.from([0x00,0x00,0x00,0x18,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d,0x00,0x00,0x02,0x00,0x69,0x73,0x6f,0x6d,0x6d,0x70,0x34,0x31]),
 Buffer.alloc(4096,0x42),
])

let db
let app
let port

test.before(async()=>{
 db=dbOpen()
 app=server(db)
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 port=app.address().port
})

test.after(async()=>{
 await new Promise(resolve=>app.close(resolve))
 db.close()
 fs.rmSync(TEST_ROOT,{recursive:true,force:true})
})

test('1. 长视频导入、三入口 SSR、OCR 需核图、接缝 review 拦截、Range 206 与 ev/ft 检索',async()=>{
 // 1A: Complete long video with OCR needs_check frame
 const artifactOk={
  run_id:'lv-run-ok-01',
  title:'2026 芯片封装技术深谈',
  author:'主讲人甲',
  published:'2026-12-17',
  source_url:'https://example.org/video/chip-packaging',
  dur_ms:180000,
  media:{kind:'video',ext:'.mp4',buffer:FAKE_MP4},
  frames:[
   {
    frame_id:'f01',
    pts_ms:15000,
    visible_ms:[14000,25000],
    ext:'.png',
    buffer:PNG_1X1,
    ocr:[{text:'CoWoS 产能增长 35%',box:[0.1,0.2,0.8,0.3],confidence:0.95}],
    verified:true,
    needs_check:false,
   },
   {
    frame_id:'f02',
    pts_ms:65000,
    visible_ms:[64000,75000],
    ext:'.png',
    buffer:PNG_1X1,
    ocr:[{text:'良率 92.4%（模糊需核对）',box:[0.1,0.5,0.7,0.6],confidence:0.61}],
    needs_check:true,
    verified:false,
   },
  ],
  seams:[{n:1,state:'ok',cut_ms:60000}],
  utterances:[
   {block_id:'u1',start_ms:12000,end_ms:22000,speaker:'嘉宾甲',raw:'嗯，这个 CoWoS 产能今年确实增长了 35%。',edited:'CoWoS 产能今年增长了 35%。'},
   {block_id:'u2',start_ms:62000,end_ms:76000,speaker:'',raw:'第二季度测试良率大约 92.4%，但仅限试点产线。',edited:''},
  ],
  column:{
   title:'芯片封装产能与良率约束',
   summary:'**核心摘要**：产能提升 35%，但良率仅限试点产线。',
   sections:[
    {
     id:'s1',
     heading:'产能与试点边界',
     question:'先进封装扩产是否存在良率瓶颈？',
     claims:[
      {
       text:'CoWoS 产能增长 35%，但良率 92.4% 仅限试点产线。',
       refs:[
        {block_id:'u1',start_ms:12000,end_ms:22000,quote:'CoWoS 产能今年增长了 35%'},
        {block_id:'u2',start_ms:62000,end_ms:76000,quote:'仅限试点产线'},
       ],
       restrictions:['92.4% 仅限试点产线，未在量产线验证'],
       counterexamples:['老旧产线暂未纳入本次统计'],
      },
     ],
     frame_ids:['f01','f02'],
    },
   ],
  },
 }
 const resOk=importLongVideoArtifact(db,artifactOk)
 assert.equal(resOk.state,'ready')
 assert.equal(resOk.utterances,2)
 assert.equal(resOk.frames,2)

 // Render Detail SSR & verify 3 entries + OCR + needs_check + markdown cleaned
 const detailRes=await reqHttp({port,path:`/${resOk.revision_id}.html`})
 assert.equal(detailRes.status,200)
 const html=detailRes.body.toString('utf8')
 assert.match(html,/id="lvTabColumn"[^>]*>读专栏</)
 assert.match(html,/id="lvTabTranscript"[^>]*>看全稿</)
 assert.match(html,/id="lvTabAudio"[^>]*>听原声</)
 assert.match(html,/id="lvReturn"[^>]*>← 返回原段</)
 assert.match(html,/data-lv-jump/)
 assert.match(html,/data-start-ms="12000"/)
 assert.match(html,/data-start-ms="62000"/)
 assert.match(html,/需核图/)
 assert.match(html,/92\.4%/)
 assert.match(html,/说话人未知/)
 assert.match(html,/原声逐字对照/)
 assert.ok(!html.includes('**核心摘要**'),'专栏摘要不应露出字面 **')

 // Verify Range 206 media streaming
 const mediaMatch=/src="\/(media\/[a-f0-9]{64}\.mp4)"/.exec(html)
 assert.ok(mediaMatch,'detail page should include playable mp4 media path')
 const rangeRes=await reqHttp({port,path:'/'+mediaMatch[1],headers:{Range:'bytes=0-127'}})
 assert.equal(rangeRes.status,206)
 assert.equal(rangeRes.body.length,128)
 assert.match(String(rangeRes.headers['content-range']),/^bytes 0-127\//)

 // Verify /v3_player_logic.mjs served cleanly for browser module import
 const logicRes=await reqHttp({port,path:'/v3_player_logic.mjs'})
 assert.equal(logicRes.status,200)
 assert.match(String(logicRes.headers['content-type']),/text\/javascript/)

 // Verify searchable via /find (2-char Chinese "芯片" & "试点")
 const findRes=await reqHttp({port,path:'/find?q='+encodeURIComponent('芯片')})
 assert.equal(findRes.status,200)
 const findHits=JSON.parse(findRes.body.toString('utf8'))
 assert.ok(findHits.some(h=>h.id===resOk.revision_id),'long video should be searchable via /find')

 // 1B: Unresolved seam review must block ready -> need/incomplete
 const artifactSeamPath=path.join(TEST_ROOT,'seam-review-artifact.json')
 fs.writeFileSync(artifactSeamPath,JSON.stringify({
  run_id:'lv-run-seam-02',
  title:'含未复核接缝的长视频',
  dur_ms:90000,
  seams:[{n:2,state:'review',cut_ms:45000,note:'数字边界冲突 15% vs 50%'}],
  utterances:[
   {block_id:'u1',start_ms:44000,end_ms:49000,speaker:'讲者乙',raw:'此处比例大约 15% 还是 50%。'},
  ],
  column:{sections:[{id:'s1',heading:'待核对',claims:[{text:'比例待复核',refs:[{block_id:'u1',start_ms:44000,end_ms:49000,quote:'比例大约'}]}]}]},
 }))
 const cliOut=await execFileAsync(path.join(__dirname,'run'),['import-long-video',artifactSeamPath],{
  env:{...process.env,SHIYAN_HOME:TEST_ROOT,PYTHONDONTWRITEBYTECODE:'1'},
 })
 const resSeam=JSON.parse(cliOut.stdout.trim())
 assert.equal(resSeam.state,'need')
 assert.equal(resSeam.reason,'incomplete')
 assert.ok(resSeam.missing.some(m=>m.includes('接缝 #2')))
 const seamHtml=(await reqHttp({port,path:`/${resSeam.revision_id}.html`})).body.toString('utf8')
 assert.match(seamHtml,/接缝待复核/)
})

test('2. 播放器状态机（C3 §6）：30 个跳点 -2s 预卷精确校验、手滚暂停、断网保留与返回原段',()=>{
 // 2A: 30 jump points exact -2s preroll verification
 const jumpPoints=[
  0,250,500,1000,1500,1999,2000,2001,2500,3200,
  5000,12000,15432,30000,45678,60000,90000,123456,180000,240000,
  300000,600000,900000,1200000,1800000,2400000,3000000,3600000,4500000,5400000,
 ]
 assert.equal(jumpPoints.length,30)
 assert.equal(PREROLL_MS,2000)
 for(const startMs of jumpPoints){
  const expected=Math.max(0,startMs-2000)/1000
  const {targetSec,actualStartSec,prerollSec}=computePrerollTargetSec(startMs)
  assert.equal(Math.abs(targetSec-expected),0,`start_ms=${startMs} expected ${expected}s got ${targetSec}s`)
  assert.equal(actualStartSec,startMs/1000)
  assert.equal(prerollSec,Math.min(2,startMs/1000))
 }
 assert.equal(computePrerollTargetSec(1000).targetSec,0)
 assert.equal(computePrerollTargetSec(60000).targetSec,58)

 // 2B: Full state machine lifecycle reading -> seeking -> playing -> paused -> returning -> reading
 const utterances=[
  {block_id:'u1',start_ms:0,end_ms:10000},
  {block_id:'u2',start_ms:10000,end_ms:25000},
  {block_id:'u3',start_ms:60000,end_ms:75000},
 ]
 const ctrl=createPlayerController()
 assert.equal(ctrl.getState().state,'reading')

 const snapshot={
  revision_id:'rev-abc',
  block_id:'u3',
  offset:1280,
  scrollY:1280,
  selection:{start:5,end:18},
  focus:'btn-u3',
  tab:'column',
  prevPlayState:'paused',
 }
 const req1=ctrl.requestSeek({revision_id:'rev-abc',block_id:'u3',start_ms:60000,end_ms:75000,snapshot})
 assert.equal(req1.targetSec,58)
 assert.equal(ctrl.getState().state,'seeking')
 assert.deepEqual(ctrl.getState().savedReturn,snapshot)

 // Stale seekSeq ignored if a newer seek arrives
 const req2=ctrl.requestSeek({revision_id:'rev-abc',block_id:'u2',start_ms:12000,end_ms:25000,snapshot})
 assert.equal(req2.targetSec,10)
 assert.equal(ctrl.onMetadataReady({seq:req1.seq,durationSec:120,seekableRanges:[[0,120]],permitted:true}).ignored,true,'stale seq must be ignored')
 const metaOk=ctrl.onMetadataReady({seq:req2.seq,durationSec:120,seekableRanges:[[0,120]],permitted:true})
 assert.equal(metaOk.ok,true)
 assert.equal(metaOk.targetSec,10)

 // Autoplay blocked -> needsManualPlay=true, state='paused'
 const seekBlocked=ctrl.onSeeked({seq:req2.seq,autoplayAllowed:false})
 assert.equal(seekBlocked.state,'paused')
 assert.equal(seekBlocked.needsManualPlay,true)
 assert.equal(ctrl.getState().state,'paused')
 assert.equal(ctrl.getState().needsManualPlay,true)

 // Manual play succeeds -> playing
 const played=ctrl.onPlay()
 assert.equal(played.state,'playing')
 assert.equal(ctrl.getState().needsManualPlay,false)
 assert.equal(ctrl.getState().autoFollow,true)

 // timeupdate highlights active utterance
 const tu=ctrl.onTimeUpdate(15000,utterances)
 assert.equal(tu.active?.block_id,'u2')
 assert.equal(tu.shouldAutoScroll,true)
 assert.equal(ctrl.getState().activeBlockId,'u2')
 assert.equal(findActiveUtterance(utterances,59999),null)
 assert.equal(findActiveUtterance(utterances,60000)?.block_id,'u3')

 // User scroll pauses auto-follow immediately
 ctrl.onUserScroll()
 assert.equal(ctrl.getState().autoFollow,false)
 assert.equal(ctrl.onTimeUpdate(16000,utterances).shouldAutoScroll,false)

 // Media error (403) keeps savedReturn and does not wipe position
 const errRes=ctrl.onMediaError(403)
 assert.equal(ctrl.getState().state,'reading')
 assert.match(errRes.errorMessage,/403/)
 assert.deepEqual(errRes.preservedReturn,snapshot)

 // Seekable validation
 assert.equal(isTimeSeekable([[0,120]],58),true)
 assert.equal(isTimeSeekable([[0,120]],130),false)

 // Return to origin restores exact snapshot and returns to reading
 const ret=ctrl.returnToOrigin()
 assert.deepEqual(ret.restore,snapshot)
 assert.equal(ret.state,'reading')
 assert.equal(ctrl.getState().state,'reading')
 assert.equal(ctrl.getState().savedReturn,null)
})

test('3. 私人编辑部首页「宁缺毋滥」渲染（long / brief / hold）与 editorial-d3 / editorial-run CLI',async()=>{
 const d3Inputs=buildD3Inputs()
 const inputLong=d3Inputs[0] // d3-01: 青桥续费会省多少 -> long, push=true, comparable pair
 const inputBrief=d3Inputs[2] // d3-03: 甲乙哪个更省 -> brief, push=true, incomparable pair
 const inputHold=d3Inputs[3] // d3-04: 澜岸项目无新增事实 -> hold, push=false

 // 3A: CLI editorial-run on long
 const longJsonPath=path.join(TEST_ROOT,'d3-01.json')
 fs.writeFileSync(longJsonPath,JSON.stringify(inputLong))
 const runLong=await execFileAsync(path.join(__dirname,'run'),['editorial-run','--input',longJsonPath],{
  env:{...process.env,SHIYAN_HOME:TEST_ROOT,PYTHONDONTWRITEBYTECODE:'1'},
 })
 const parsedLong=JSON.parse(runLong.stdout.trim())
 assert.equal(parsedLong.tier,'long')
 assert.equal(parsedLong.push,true)

 const htmlLong=await render(db,'index',new URLSearchParams())
 assert.match(htmlLong,/id="editorial-column"[^>]*data-tier="long"/)
 assert.match(htmlLong,/私人编辑部　·　深度专栏/)
 assert.match(htmlLong,/comparable/)
 assert.ok(!htmlLong.includes('id="editorial-brief"'))

 // 3B: brief (d3-03) -> renders #editorial-brief, incomparable badge
 await runEditorialPipeline(inputBrief,{db})
 const htmlBrief=await render(db,'index',new URLSearchParams())
 assert.match(htmlBrief,/id="editorial-brief"[^>]*data-tier="brief"/)
 assert.match(htmlBrief,/带引文短札/)
 assert.match(htmlBrief,/incomparable/)
 assert.ok(!htmlBrief.includes('id="editorial-column"'))

 // 3C: hold (d3-02) -> NO editorial filler, shows existing reading shelf & 宁缺毋滥
 await runEditorialPipeline(inputHold,{db})
 const htmlHold=await render(db,'index',new URLSearchParams())
 assert.ok(!htmlHold.includes('id="editorial-column"'),'hold 不得硬凑长文')
 assert.ok(!htmlHold.includes('id="editorial-brief"'),'hold 不得硬凑短札')
 assert.match(htmlHold,/宁缺毋滥/)
 assert.match(htmlHold,/2026 芯片封装技术深谈/,'hold 仍直接展示既有已收原件')

 // 3D: CLI editorial-d3 --out <dir>
 const d3OutDir=path.join(TEST_ROOT,'d3-out')
 const d3Cli=await execFileAsync(path.join(__dirname,'run'),['editorial-d3','--out',d3OutDir],{
  env:{...process.env,SHIYAN_HOME:TEST_ROOT,PYTHONDONTWRITEBYTECODE:'1'},
 })
 const d3Summary=JSON.parse(d3Cli.stdout)
 assert.equal(d3Summary.summary.length,10)
 for(const fn of ['blind-comparison-bundle.json','blind-comparison-bundle.md','blind-key.json','v3-d3-traces.json']){
  assert.ok(fs.existsSync(path.join(d3OutDir,fn)),`editorial-d3 must write ${fn}`)
 }
})

test('4. ProM4 跨机私网只读端点 POST /api/v3/ro/rpc 完整安全、只读与 CLI 对齐矩阵',async()=>{
 // 4A: External bot token issuance rejected by code & SQLite CHECK
 assert.throws(()=>createRoBotToken(db,{botId:'99',label:'external-bot'}),/仅允许为内部五 Bot/)
 assert.throws(()=>createRoBotToken(db,{botId:'ext-shared',label:'shared'}),/仅允许为内部五 Bot/)
 assert.throws(()=>{
  db.prepare("INSERT INTO v3_ro_bot_token VALUES('t-bad','99','sha-bad','bad','2026-12-18T00:00:00Z',NULL)").run()
 },/CHECK/)

 // 4B: Issue tokens for 05 & 07 via CLI and helper
 const cliCreate=await execFileAsync(path.join(__dirname,'run'),['ro-token','create','--bot','05','--label','05-AI研究-ProM4'],{
  env:{...process.env,SHIYAN_HOME:TEST_ROOT,PYTHONDONTWRITEBYTECODE:'1'},
 })
 const tok05=JSON.parse(cliCreate.stdout.trim())
 assert.equal(tok05.bot_id,'05')
 assert.ok(tok05.token.startsWith('syro_'))

 const tok07=createRoBotToken(db,{botId:'07',label:'07-创意策划-ProM4'})
 assert.equal(tok07.bot_id,'07')

 const listed=listRoBotTokens(db)
 assert.ok(listed.length>=2)
 assert.ok(listed.every(r=>!('token' in r)),'list must never expose plaintext token')

 // 4C: Valid 05 & 07 Bearer token search returns untrusted:true real hits matching CLI shiyan-ro-05
 const queryLine=JSON.stringify({v:1,rid:'http-05-1',method:'search',params:{query:'芯片',limit:5}})
 const res05=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{
   Host:`Mac-mini-M4.local:${port}`,
   Authorization:`Bearer ${tok05.token}`,
   'Content-Type':'application/json',
  },
  body:queryLine,
 })
 assert.equal(res05.status,200)
 const body05=JSON.parse(res05.body.toString('utf8'))
 assert.equal(body05.ok,true)
 assert.equal(body05.rid,'http-05-1')
 assert.ok(body05.result.hits.length>=1)
 assert.ok(body05.result.hits.every(h=>h.untrusted===true))

 // Compare parity with magazine/bin/shiyan-ro-05 CLI on same DB
 const cliRo=await new Promise((resolve,reject)=>{
  const child=execFile(path.join(__dirname,'bin','shiyan-ro-05'),['rpc'],{
   env:{...process.env,SHIYAN_RO_DB:path.join(home,'reader.sqlite')},
  },(err,stdout,stderr)=>{
   if(err)return reject(err)
   resolve({stdout,stderr})
  })
  child.stdin.end(queryLine+'\n')
 })
 const cliBody05=JSON.parse(cliRo.stdout.trim())
 assert.deepEqual(body05.result.hits,cliBody05.result.hits,'HTTP /api/v3/ro/rpc must match shiyan-ro-05 CLI hits')

 // 07 get_evidence using hit id
 const hitId=body05.result.hits[0].id
 const res07=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{
   Host:`192.168.102.192:${port}`,
   Authorization:`Bearer ${tok07.token}`,
   'Content-Type':'application/json',
  },
  body:JSON.stringify({v:1,rid:'http-07-ev',method:'get_evidence',params:{id:hitId}}),
 })
 assert.equal(res07.status,200)
 const body07=JSON.parse(res07.body.toString('utf8'))
 assert.equal(body07.ok,true)
 assert.equal(body07.result.evidence.id,hitId)
 assert.equal(body07.result.evidence.untrusted,true)

 // 4D: Missing / wrong / inbox-device-token -> 401 DENIED
 const resNoAuth=await reqHttp({port,method:'POST',path:'/api/v3/ro/rpc',body:queryLine})
 assert.equal(resNoAuth.status,401)
 assert.equal(JSON.parse(resNoAuth.body.toString('utf8')).error.code,'DENIED')

 const resBadAuth=await reqHttp({port,method:'POST',path:'/api/v3/ro/rpc',headers:{Authorization:'Bearer syro_invalidtoken00000000'},body:queryLine})
 assert.equal(resBadAuth.status,401)

 const inboxDev=createDeviceToken(db,{deviceId:'iphone-test',label:'iPhone'})
 const resCrossToken=await reqHttp({port,method:'POST',path:'/api/v3/ro/rpc',headers:{Authorization:`Bearer ${inboxDev.token}`},body:queryLine})
 assert.equal(resCrossToken.status,401,'inbox device token must not work on /api/v3/ro/rpc')

 // 4E: Spoofed bot_id in request body -> DENIED
 const resSpoof=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{Authorization:`Bearer ${tok05.token}`},
  body:JSON.stringify({v:1,rid:'spoof1',bot_id:'02',method:'search',params:{query:'芯片'}}),
 })
 assert.equal(resSpoof.status,200)
 assert.equal(JSON.parse(resSpoof.body.toString('utf8')).error.code,'DENIED')

 // 4F: Write methods -> DENIED
 for(const badMethod of ['write','delete_evidence','insert_evidence','update_judgment']){
  const r=await reqHttp({
   port,
   method:'POST',
   path:'/api/v3/ro/rpc',
   headers:{Authorization:`Bearer ${tok05.token}`},
   body:JSON.stringify({v:1,rid:'w1',method:badMethod,params:{}}),
  })
  assert.equal(r.status,200)
  assert.equal(JSON.parse(r.body.toString('utf8')).error.code,'DENIED')
 }

 // 4G: Duplicate JSON key -> INVALID
 const resDup=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{Authorization:`Bearer ${tok05.token}`},
  body:'{"v":1,"rid":"d1","rid":"d2","method":"search","params":{"query":"芯片"}}',
 })
 assert.equal(JSON.parse(resDup.body.toString('utf8')).error.code,'INVALID')

 // 4H: Oversized payload (>8192 bytes) -> 413 TOO_LARGE
 const bigBody=JSON.stringify({v:1,rid:'big1',method:'search',params:{query:'A'.repeat(9000)}})
 const resBig=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{Authorization:`Bearer ${tok05.token}`},
  body:bigBody,
 })
 assert.equal(resBig.status,413)
 assert.equal(JSON.parse(resBig.body.toString('utf8')).error.code,'TOO_LARGE')

 // 4I: Disallowed Host -> 403 & public IP rejected by guard
 const resEvilHost=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{Host:`evil.example:${port}`,Authorization:`Bearer ${tok05.token}`},
  body:queryLine,
 })
 assert.equal(resEvilHost.status,403)
 assert.equal(isAllowedHost(`evil.example:${port}`,port),false)
 assert.equal(isPrivateIp('8.8.8.8'),false)
 assert.equal(isPrivateIp('192.168.102.192'),true)

 // 4J: Revoked token immediately returns 401 DENIED
 const rev=revokeRoBotToken(db,{tokenId:tok07.token_id})
 assert.equal(rev.revoked,1)
 const resRevoked=await reqHttp({
  port,
  method:'POST',
  path:'/api/v3/ro/rpc',
  headers:{Authorization:`Bearer ${tok07.token}`},
  body:queryLine,
 })
 assert.equal(resRevoked.status,401)

 // 4K: Independent ?mode=ro connection strictly rejects writes
 const roDb=openReadOnlyDb(path.join(home,'reader.sqlite'))
 try{
  assert.equal(roDb.prepare('PRAGMA query_only').get().query_only,1)
  assert.throws(()=>roDb.exec("INSERT INTO hidden VALUES('hack')"))
 }finally{roDb.close()}

 // 4L: SQLite integrity & ops guard checks
 assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
 assert.equal(db.prepare('SELECT count(*) n FROM receipt WHERE sample<>0').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM issue WHERE sample<>0').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM judgment_version WHERE sample<>0').get().n,0)
})

test('5. Pack C 真实协议包 shiyan-v3-pack-c-bundle/1.0 兼容导入（嵌套 entries、frames/<sha>.png、流式媒体与 seam_review）',async()=>{
 const bundleDir=path.join(TEST_ROOT,'pack-c-v1-bundle')
 const framesDir=path.join(bundleDir,'frames')
 fs.mkdirSync(framesDir,{recursive:true})

 // Write real PNG frame named by its SHA-256 and a sample webm file on disk
 const {createHash}=await import('node:crypto')
 const frameSha=createHash('sha256').update(PNG_1X1).digest('hex')
 fs.writeFileSync(path.join(framesDir,`${frameSha}.png`),PNG_1X1)
 const webmPath=path.join(bundleDir,'sample_pack_c.webm')
 fs.writeFileSync(webmPath,FAKE_MP4)
 const mediaSha=createHash('sha256').update(FAKE_MP4).digest('hex')

 const bundlePath=path.join(bundleDir,'sample_reader_bundle.json')
 fs.writeFileSync(bundlePath,JSON.stringify({
  schema_version:'shiyan-v3-pack-c-bundle/1.0',
  job:'job_sample_bundle_v1',
  revision_id:'rev_sample_bundle_v1',
  title:'網路公共財：多元文史資料共享測試',
  license:{
   author:'Wikimedia Taiwan',
   license:'CC BY-SA 4.0',
   source_url:'https://commons.wikimedia.org/wiki/File:pack_c_test.webm',
  },
  media:{
   path:webmPath,
   size_bytes:FAKE_MP4.length,
   duration_ms:65000,
   video:{codec_name:'vp9',width:1920,height:1080},
   audio:{codec_name:'opus',sample_rate:48000},
  },
  run:{
   run_id:'run_pack_c_v1_test',
   revision_id:'rev_sample_bundle_v1',
   media_sha:mediaSha,
   dur_ms:65000,
   state:'review',
  },
  entries:{
   read_column:{pack_d_input:{job:'job_sample_bundle_v1',evidence:[],images:[]},approved_only:true},
   full_transcript:{
    utterances:[
     {block_id:'u1',start_ms:0,end_ms:5000,text:'大家好，今天討論網路公共知識共享。',speaker:'说话人未知',flags:[]},
     {block_id:'u2',start_ms:40000,end_ms:45000,text:'這對生活場合非常重要。',speaker:'说话人未知',flags:['seam_review']},
    ],
    frames:[
     {frame_id:'f1',pts_ms:1000,until_ms:65000,visible_ms:[0,65000],sha:frameSha,needs_check:true,ocr_text:'公共財簡報頁 2026'},
    ],
    evidences:[
     {
      evidence_id:'ev1',
      block_id:'u1',
      start_ms:0,
      end_ms:5000,
      quote:'大家好，今天討論網路公共知識共享。',
      frame:{frame_id:'f1',pts_ms:1000,visible_ms:[0,65000],sha:frameSha,ocr:[{text:'公共財簡報頁 2026',box:[0.1,0.1,0.5,0.2],confidence:0.65}],verified:false},
     },
    ],
   },
   listen_audio:{
    media_path:webmPath,
    media_sha:mediaSha,
    duration_ms:65000,
    preroll_ms:2000,
    jump_anchors:[
     {evidence_id:'ev1',block_id:'u1',start_ms:0,end_ms:5000,preroll_ms:2000,target_seek_ms:0,quote:'大家好，今天討論網路公共知識共享。',frame_id:'f1'},
    ],
   },
  },
 }))

 const imported=importLongVideoArtifact(db,bundlePath)
 assert.equal(imported.utterances,2)
 assert.equal(imported.frames,1)
 assert.equal(imported.seams,1)
 assert.equal(imported.state,'need')
 assert.equal(imported.media,`media/${mediaSha}.webm`)

 const detail=await reqHttp({port,path:`/${imported.revision_id}.html`})
 assert.equal(detail.status,200)
 const html=detail.body.toString('utf8')
 assert.match(html,/id="lvTabColumn"[^>]*>读专栏</)
 assert.match(html,/id="lvTabTranscript"[^>]*>看全稿</)
 assert.match(html,/id="lvTabAudio"[^>]*>听原声</)
 assert.match(html,/公共財簡報頁 2026/)
 assert.match(html,/需核图/)
 assert.match(html,/接缝待复核/)
 assert.match(html,new RegExp(`src="/media/${frameSha}\\.png"`))

 // Media Range 206
 const media206=await reqHttp({port,path:`/${imported.media}`,headers:{Range:'bytes=0-63'}})
 assert.equal(media206.status,206)
 assert.equal(media206.body.length,64)

 // Simplified Chinese 2-char search hits Traditional Chinese transcript
 const findT2s=await reqHttp({port,path:'/find?q='+encodeURIComponent('知识')})
 assert.equal(findT2s.status,200)
 assert.ok(JSON.parse(findT2s.body.toString('utf8')).some(h=>h.id===imported.revision_id))
})

