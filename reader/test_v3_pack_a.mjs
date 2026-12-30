import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import {randomBytes} from 'node:crypto'
import {spawnSync,execFile} from 'node:child_process'
import {promisify} from 'node:util'
const execFileAsync=promisify(execFile)

const testBase=path.join(os.tmpdir(),'shiyan-reader-tests')
fs.mkdirSync(testBase,{recursive:true,mode:0o700})
const root=process.env.SHIYAN_HOME=fs.mkdtempSync(fs.realpathSync(testBase)+'/v3-pack-a-')
process.env.SHIYAN_GUARD='/usr/bin/true'
process.env.SHIYAN_CONVERT=fileURLToPath(new URL('../capture/convert', import.meta.url))
process.env.PYTHONDONTWRITEBYTECODE='1'

const {dbOpen,home,key,record,atomic}=await import('./db.mjs')
const {watch,lookup}=await import('./ingest.mjs')
const {server}=await import('./server.mjs')
const {
 createDeviceToken,
 listDeviceTokens,
 revokeDeviceToken,
 supplementV3Item,
} = await import('./v3_inbox.mjs')
const {cleanMarkdownExcerpt,assertSafeRemoteUrl} = await import('./v3_ingest_guard.mjs')

// --- Synthetic test asset generators (real valid PNG, PDF, scanned PDF, encrypted PDF, MP4) ---
function crc32(buf){
 let c=0xffffffff
 for(const b of buf){
  c^=b
  for(let k=0;k<8;k++)c=(c>>>1)^(0xedb88320&-(c&1))
 }
 return (c^0xffffffff)>>>0
}
function pngChunk(type,data){
 const t=Buffer.from(type,'ascii')
 const len=Buffer.alloc(4);len.writeUInt32BE(data.length,0)
 const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([t,data])),0)
 return Buffer.concat([len,t,data,crc])
}
function makeValidPng(r,g,b){
 const w=8,h=8
 const ihdr=Buffer.alloc(13)
 ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=2
 const rawRows=[]
 for(let y=0;y<h;y++){
  const row=Buffer.alloc(1+w*3)
  row[0]=0
  for(let x=0;x<w;x++){row[1+x*3]=r;row[2+x*3]=g;row[3+x*3]=b}
  rawRows.push(row)
 }
 const idat=zlib.deflateSync(Buffer.concat(rawRows))
 return Buffer.concat([
  Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),
  pngChunk('IHDR',ihdr),
  pngChunk('IDAT',idat),
  pngChunk('IEND',Buffer.alloc(0)),
 ])
}

const PNG_A=makeValidPng(220,40,40)
const PNG_B=makeValidPng(40,90,220)
const PNG_TABLE=makeValidPng(30,150,80)
const VALID_MP4_STUB=Buffer.concat([
 Buffer.from([0x00,0x00,0x00,0x18]),
 Buffer.from('ftypisom','ascii'),
 Buffer.from([0x00,0x00,0x02,0x00]),
 Buffer.from('isomiso2mp41','ascii'),
 Buffer.from('synthetic-authorized-20s-video-payload'),
])

const PD_PYTHON=process.env.PD_PYTHON||'python3.11'
function generatePdfFixtures(dir){
 const script=`
import sys, os
import pymupdf as pdf
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]

# PD01: single-page PDF with text layer "Dummy PDF file"
d1 = pdf.open()
p1 = d1.new_page(width=400, height=200)
p1.insert_text((50, 100), "Dummy PDF file", fontsize=20)
d1.save(os.path.join(out, "pd01.pdf"))
d1.close()

# PD02: 2-page scanned image-only PDF (no text layer), big clear Chinese glyphs 甲 and 乙
font_paths = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
]
font = None
for fp in font_paths:
    if os.path.exists(fp):
        try:
            font = ImageFont.truetype(fp, 120)
            break
        except Exception:
            pass
if font is None:
    font = ImageFont.load_default()

d2 = pdf.open()
for idx, label in enumerate(["测试页面甲", "测试页面乙"], 1):
    img = Image.new("RGB", (900, 400), "white")
    draw = ImageDraw.Draw(img)
    draw.text((80, 120), label, fill="black", font=font)
    img_path = os.path.join(out, f"scan-{idx}.png")
    img.save(img_path)
    pg = d2.new_page(width=600, height=300)
    pg.insert_image(pg.rect, filename=img_path)
d2.save(os.path.join(out, "pd02.pdf"))
d2.close()

# PD03: encrypted PDF without unlock password
d3 = pdf.open()
p3 = d3.new_page(width=400, height=200)
p3.insert_text((50, 100), "Secret encrypted content", fontsize=18)
d3.save(os.path.join(out, "pd03.pdf"), encryption=pdf.PDF_ENCRYPT_AES_256, owner_pw="owner123", user_pw="user123")
d3.close()
`
 const r=spawnSync(PD_PYTHON,['-IB','-c',script,dir],{
  encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',HOME:dir,TMPDIR:dir},
 })
 assert.equal(r.status,0,`PDF fixture gen failed: ${r.stderr}`)
 return {
  pd01:fs.readFileSync(path.join(dir,'pd01.pdf')),
  pd02:fs.readFileSync(path.join(dir,'pd02.pdf')),
  pd03:fs.readFileSync(path.join(dir,'pd03.pdf')),
  pd04:Buffer.from('%PDF-1.4\n%corrupted-truncated-stream-without-xref-or-eof'),
 }
}

// Controlled deterministic replay fetcher for A3 (still executes real SSRF & redirect checks!)
function makeReplayFetcher(){
 const routes=new Map([
  // WX01: normal WeChat article with 3 paragraphs + 2 images + captions + "仅限试点"
  ['https://mp.weixin.qq.com/s?__biz=MzA0&mid=1001&idx=1&sn='+'a'.repeat(32),{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:`<!doctype html><html><head><title>微信测试篇WX01</title></head><body><div id="js_content">
    <p>开头甲</p>
    <figure><img src="https://cdn.example.org/wx-a.png" alt="图一与图注甲"><figcaption>图一与图注甲</figcaption></figure>
    <p>中段乙</p>
    <figure><img src="https://cdn.example.org/wx-b.png" alt="图二与图注乙"><figcaption>图二与图注乙</figcaption></figure>
    <p>末段仅限试点</p>
   </div></body></html>`,
  }],
  // WX02: image #2 only in data-src
  ['https://mp.weixin.qq.com/s?__biz=MzA0&mid=1002&idx=1&sn='+'b'.repeat(32),{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:`<!doctype html><html><head><title>微信懒加载WX02</title></head><body><div id="js_content">
    <p>开头甲</p>
    <figure><img src="https://cdn.example.org/wx-a.png" alt="图一与图注甲"><figcaption>图一与图注甲</figcaption></figure>
    <p>中段乙</p>
    <figure><img data-src="https://cdn.example.org/wx-b.png" alt="图二与图注乙"><figcaption>图二与图注乙</figcaption></figure>
    <p>末段仅限试点</p>
   </div></body></html>`,
  }],
  // WX03: HTTP 200 verification page
  ['https://mp.weixin.qq.com/s?__biz=MzA0&mid=1003&idx=1&sn='+'c'.repeat(32),{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>环境异常</title></head><body><div id="js_verify">当前环境异常，完成验证后继续访问</div></body></html>',
  }],
  // WX04: preview only + share thumbnail
  ['https://mp.weixin.qq.com/s?__biz=MzA0&mid=1004&idx=1&sn='+'d'.repeat(32),{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>仅预览WX04</title></head><body data-incomplete="true"><div id="js_content"><p>开头甲</p><img src="https://cdn.example.org/wx-a.png"><p>阅读全文请前往客户端查看完整内容</p></div></body></html>',
  }],
  // WX05: image #2 returns 404 initially
  ['https://mp.weixin.qq.com/s?__biz=MzA0&mid=1005&idx=1&sn='+'e'.repeat(32),{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:`<!doctype html><html><head><title>缺图补快照WX05</title></head><body><div id="js_content">
    <p>开头甲</p>
    <figure><img src="https://cdn.example.org/wx-a.png" alt="图一与图注甲"><figcaption>图一与图注甲</figcaption></figure>
    <p>中段乙</p>
    <figure><img src="https://cdn.example.org/wx-missing.png" alt="图二与图注乙"><figcaption>图二与图注乙</figcaption></figure>
    <p>末段仅限试点</p>
   </div></body></html>`,
  }],
  // Images
  ['https://cdn.example.org/wx-a.png',{status:200,headers:{'content-type':'image/png'},body:PNG_A}],
  ['https://cdn.example.org/wx-b.png',{status:200,headers:{'content-type':'image/png'},body:PNG_B}],
  ['https://cdn.example.org/wx-missing.png',{status:404,headers:{'content-type':'text/plain'},body:'not found'}],
  // SP02: video channel cover + description only
  ['https://channels.weixin.qq.com/video/sp02-cover-only',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>视频号封面描述SP02</title></head><body class="video-cover-only"><img src="https://cdn.example.org/wx-a.png"><p>视频号简介</p></body></html>',
  }],
  // SP03: expired media link (410 Gone)
  ['https://media.example.org/expired-token-5min',{
   status:410,
   headers:{'content-type':'text/plain'},
   body:'media url expired',
  }],
  // BI01 / BI02 long link
  ['https://www.bilibili.com/video/BV1v44y1u7jb/',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>B站公开播放页标题</title></head><body><h1>B站公开播放页标题</h1></body></html>',
  }],
  ['https://www.bilibili.com/video/BV1v44y1u7jb',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>B站公开播放页标题</title></head><body><h1>B站公开播放页标题</h1></body></html>',
  }],
  // BI02 short link redirecting to canonical long link
  ['https://b23.tv/mockBV1',{
   status:302,
   headers:{location:'https://www.bilibili.com/video/BV1v44y1u7jb/?spm_id_from=333.999'},
   body:'',
  }],
  // BI03 multi-part ?p=1 and ?p=2
  ['https://www.bilibili.com/video/BV1multiPart?p=1',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>多分P视频</title></head><body><h1>分P1</h1></body></html>',
  }],
  ['https://www.bilibili.com/video/BV1multiPart?p=2',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>多分P视频</title></head><body><h1>分P2</h1></body></html>',
  }],
  // BI04 login wall
  ['https://www.bilibili.com/video/BV1loginOnly',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>请先登录</title></head><body><p>登录后查看完整内容</p></body></html>',
  }],
  // YT01 & YT02
  ['https://www.youtube.com/watch?v=B7KihQBbyeI',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>YouTube Seed Video</title></head><body><h1>YouTube Seed Video</h1></body></html>',
  }],
  ['https://www.youtube.com/watch?v=B7KihQBbyeI&t=75',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>YouTube Seed Video</title></head><body><h1>YouTube Seed Video</h1></body></html>',
  }],
  // WB01 W3C Cool URIs
  ['https://www.w3.org/Provider/Style/URI',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:`<!doctype html><html><head><title>Cool URIs don't change</title></head><body><article>
    <h1>Cool URIs don't change</h1>
    <p>What makes a cool URI? A cool URI is one which does not change.</p>
    <p>(c)1998 Tim BL</p>
   </article></body></html>`,
  }],
  // WB03 Xiaohongshu short link -> login page redirect
  ['https://xhslink.com/o/mockXhs',{
   status:302,
   headers:{location:'https://www.xiaohongshu.com/login?redirect=note'},
   body:'',
  }],
  ['https://www.xiaohongshu.com/login?redirect=note',{
   status:200,
   headers:{'content-type':'text/html; charset=utf-8'},
   body:'<!doctype html><html><head><title>扫码登录</title></head><body><p>请先登录小红书</p></body></html>',
  }],
  // SSRF redirect test: public host redirecting to RFC1918 private IP
  ['https://redirect-evil.example.org/jump',{
   status:302,
   headers:{location:'http://192.168.1.1/admin'},
   body:'',
  }],
 ])

 const fetchCounts=new Map()
 const fetcher=async(url)=>{
  fetchCounts.set(url,(fetchCounts.get(url)||0)+1)
  const hit=routes.get(url)
  if(!hit)return {status:404,headers:{},text:async()=>'not found',arrayBuffer:async()=>new ArrayBuffer(0)}
  const buf=Buffer.isBuffer(hit.body)?hit.body:Buffer.from(String(hit.body||''),'utf8')
  return {
   status:hit.status,
   headers:{get:k=>hit.headers[k.toLowerCase()]||null,...hit.headers},
   text:async()=>buf.toString('utf8'),
   arrayBuffer:async()=>buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength),
  }
 }
 const resolver=async(host)=>{
  if(host==='internal-dns.example.org')return [{address:'10.0.0.5',family:4}]
  return [{address:'93.184.216.34',family:4}]
 }
 return {fetcher,resolver,fetchCounts}
}

function makeMultipart(fields,fileField=null){
 const boundary='----ShiyanTest'+randomBytes(8).toString('hex')
 const parts=[]
 for(const [k,v] of fields){
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
 }
 if(fileField){
  const fnPart=fileField.filename!==null?`; filename="${fileField.filename}"`:''
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name||'file'}"${fnPart}\r\nContent-Type: application/octet-stream\r\n\r\n`))
  parts.push(fileField.bytes)
  parts.push(Buffer.from('\r\n'))
 }
 parts.push(Buffer.from(`--${boundary}--\r\n`))
 return {boundary,body:Buffer.concat(parts)}
}

const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function assertValidReceipt(r){
 const keys=Object.keys(r).sort()
 assert.deepEqual(keys,['item_id','missing','op_id','reason','receipt_id','state','updated_at','version'])
 assert.match(r.receipt_id,UUID_RE)
 assert.match(r.item_id,UUID_RE)
 assert.ok(Number.isInteger(r.version)&&r.version>=1)
 assert.ok(['lead','stored','ready','need'].includes(r.state))
 assert.ok(['queued','extracting','verified','card_only','auth_required','expired','missing_media','unreadable','incomplete','blocked'].includes(r.reason))
 assert.ok(Array.isArray(r.missing))
 if(r.state==='ready')assert.equal(r.missing.length,0)
 if(r.state==='need')assert.ok(r.missing.length>=1)
 assert.ok(Number.isFinite(Date.parse(r.updated_at)))
}
function assertValidError(e,expectedCode,expectedRetryable){
 const keys=Object.keys(e).sort()
 assert.deepEqual(keys,['code','op_id','request_id','retryable'])
 assert.equal(e.code,expectedCode)
 assert.equal(e.retryable,expectedRetryable)
 assert.match(e.request_id,UUID_RE)
}

test('拾研 v3 交付包 A · 全量协议、四态、Markdown 清洗与 30 条对账验收',async t=>{
 const db=dbOpen()
 const queue=watch(db)
 const replay=makeReplayFetcher()
 const app=server(db,queue,undefined,{fetcher:replay.fetcher,resolver:replay.resolver})
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const port=app.address().port
 const base=`http://127.0.0.1:${port}`
 const pdfDir=fs.mkdtempSync(path.join(root,'pdfs-'))
 const pdfs=generatePdfFixtures(pdfDir)

 const devA=createDeviceToken(db,{deviceId:'iphone-a',label:'测试iPhone'})
 const devB=createDeviceToken(db,{deviceId:'mac-b',label:'测试Mac'})
 const authA={Authorization:`Bearer ${devA.token}`}
 const authB={Authorization:`Bearer ${devB.token}`}

 const opSeq={n:0}
 const nextOp=(prefix='ios_packa')=>`${prefix}_20261217_${String(++opSeq.n).padStart(4,'0')}_${randomBytes(6).toString('hex')}`

 const postJson=async(payload,headers=authA)=>{
  const r=await fetch(base+'/api/v3/inbox',{
   method:'POST',
   headers:{'Content-Type':'application/json',...headers},
   body:typeof payload==='string'?payload:JSON.stringify(payload),
  })
  return {status:r.status,body:await r.json()}
 }
 const postFile=async(opId,filename,bytes,note=null,headers=authA)=>{
  const fields=[['op_id',opId],['kind','file']]
  if(note!==null)fields.push(['note',note])
  const mp=makeMultipart(fields,{filename,bytes})
  const r=await fetch(base+'/api/v3/inbox',{
   method:'POST',
   headers:{'Content-Type':`multipart/form-data; boundary=${mp.boundary}`,...headers},
   body:mp.body,
  })
  return {status:r.status,body:await r.json()}
 }
 const getReceipt=async(opId,headers=authA)=>{
  const r=await fetch(`${base}/api/v3/inbox/${encodeURIComponent(opId)}`,{headers})
  return {status:r.status,body:await r.json()}
 }
 const getItemRevision=itemId=>{
  const row=db.prepare('SELECT r.id,r.data,s.slug FROM v3_item i JOIN source s ON s.slug=i.slug JOIN revision r ON r.id=s.current WHERE i.item_id=?').get(itemId)
  return row?{id:row.id,slug:row.slug,data:JSON.parse(row.data)}:null
 }

 t.after(()=>{
  queue.stop()
  app.close()
  db.close()
  fs.rmSync(root,{recursive:true,force:true})
 })

 await t.test('1. 设备鉴权、跨设备隔离、严格 JSON/Multipart 校验与 SSRF 守卫',async()=>{
  // No token / bad token -> 401
  const noAuth=await postJson({op_id:nextOp(),kind:'text',text:'hello'},{})
  assert.equal(noAuth.status,401);assertValidError(noAuth.body,'UNAUTHORIZED',false)
  const badAuth=await postJson({op_id:nextOp(),kind:'text',text:'hello'},{Authorization:'Bearer sy_invalid_token_value_123456'})
  assert.equal(badAuth.status,401);assertValidError(badAuth.body,'UNAUTHORIZED',false)

  // Duplicate JSON key -> 400 BAD_REQUEST
  const opDup=nextOp()
  const dupKey=await postJson(`{"op_id":"${opDup}","kind":"text","text":"a","text":"b"}`)
  assert.equal(dupKey.status,400);assertValidError(dupKey.body,'BAD_REQUEST',false)

  // Extra JSON field -> 422 INVALID_INPUT
  const extra=await postJson({op_id:nextOp(),kind:'text',text:'ok',extra_field:1})
  assert.equal(extra.status,422);assertValidError(extra.body,'INVALID_INPUT',false)

  // File via JSON -> 415 UNSUPPORTED
  const fileInJson=await postJson({op_id:nextOp(),kind:'file',file:'base64data'})
  assert.equal(fileInJson.status,415);assertValidError(fileInJson.body,'UNSUPPORTED',false)

  // Embedded credentials in URL -> 422 INVALID_INPUT
  const credUrl=await postJson({op_id:nextOp(),kind:'url',url:'https://user:pass@example.org/a'})
  assert.equal(credUrl.status,422);assertValidError(credUrl.body,'INVALID_INPUT',false)

  // Unsupported binary file -> 415 UNSUPPORTED (magic bytes MZ executable pretending to be .txt)
  const exeRes=await postFile(nextOp(),'fake.txt',Buffer.from([0x4d,0x5a,0x90,0x00,0x03,0x00,0x00,0x00,0xff,0xfe]))
  assert.equal(exeRes.status,415);assertValidError(exeRes.body,'UNSUPPORTED',false)

  // Multipart duplicate field -> 400 BAD_REQUEST
  const mpDup=makeMultipart([['op_id',nextOp()],['op_id',nextOp()],['kind','file']],{filename:'a.txt',bytes:Buffer.from('hi')})
  const mpDupRes=await fetch(base+'/api/v3/inbox',{method:'POST',headers:{'Content-Type':`multipart/form-data; boundary=${mpDup.boundary}`,...authA},body:mpDup.body})
  assert.equal(mpDupRes.status,400);assertValidError(await mpDupRes.json(),'BAD_REQUEST',false)

  // Cross-device GET -> 404 NOT_FOUND
  const opIso=nextOp()
  const sub=await postJson({op_id:opIso,kind:'text',text:'设备隔离测试文本'})
  assert.equal(sub.status,201);assertValidReceipt(sub.body)
  await app.v3Processor.drain()
  const ownGet=await getReceipt(opIso,authA)
  assert.equal(ownGet.status,200);assertValidReceipt(ownGet.body);assert.equal(ownGet.body.state,'ready')
  const otherGet=await getReceipt(opIso,authB)
  assert.equal(otherGet.status,404);assertValidError(otherGet.body,'NOT_FOUND',false)

  // Token list & revoke
  const devC=createDeviceToken(db,{deviceId:'temp-c',label:'临时设备'})
  assert.ok(listDeviceTokens(db).some(d=>d.device_id==='temp-c'&&!d.revoked_at))
  revokeDeviceToken(db,'temp-c')
  const revRes=await postJson({op_id:nextOp(),kind:'text',text:'revoked'},{Authorization:`Bearer ${devC.token}`})
  assert.equal(revRes.status,401)

  // Direct SSRF guard unit checks + redirect-to-private-IP block
  for(const bad of ['http://127.0.0.1/x','http://192.168.102.192:18784/','http://169.254.169.254/latest/meta-data','http://[::1]/x','http://Mac-mini-M4.local:18784/']){
   await assert.rejects(()=>assertSafeRemoteUrl(bad,replay.resolver))
  }
  await assert.rejects(()=>assertSafeRemoteUrl('https://internal-dns.example.org/secret',replay.resolver))
  const ssrfOp=nextOp()
  const ssrfSub=await postJson({op_id:ssrfOp,kind:'url',url:'https://redirect-evil.example.org/jump'})
  assert.equal(ssrfSub.status,201)
  await app.v3Processor.drain()
  const ssrfGot=await getReceipt(ssrfOp)
  assert.equal(ssrfGot.body.state,'need');assert.equal(ssrfGot.body.reason,'blocked')
 })

 await t.test('2. 首页「原文选段」Markdown 清洗与零重启实时可见性',async()=>{
  // Unit assertions for cleanMarkdownExcerpt
  assert.equal(cleanMarkdownExcerpt('**核心判断**：本地推理速度提升 _2.5倍_，暂不公开'), '核心判断：本地推理速度提升 2.5倍，暂不公开')
  assert.equal(cleanMarkdownExcerpt('详见 [官方文档](https://example.org/doc) 的 `v3_inbox_job` 表'), '详见 官方文档 的 v3_inbox_job 表')
  assert.equal(cleanMarkdownExcerpt('## 标题\n> 引用：仅限试点，不适用生产\n- 列表项 100%'), '标题\n引用：仅限试点，不适用生产\n列表项 100%')

  // Submit Markdown via POST /api/v3/inbox and check homepage immediately with zero restart
  const mdOp=nextOp('ios_md')
  const mdContent='# 拾研首页选段测试\n\n**核心判断**：模型在本地 M4 上推理稳定，_延迟下降 35%_，详见 [技术报告](https://example.org/r) 的 `v3_inbox` 说明，暂不公开。'
  const res=await postJson({op_id:mdOp,kind:'text',text:mdContent,note:'**重点核对** 延迟数据'})
  assert.equal(res.status,201)
  await app.v3Processor.drain()
  const got=await getReceipt(mdOp)
  assert.equal(got.body.state,'ready')

  const homeHtml=await fetch(base+'/').then(r=>r.text())
  const pendingIdx=homeHtml.indexOf('<section id="pending"')
  const dailyHtml=pendingIdx<0?homeHtml:homeHtml.slice(0,pendingIdx)
  assert.match(dailyHtml,/拾研首页选段测试/)
  assert.match(dailyHtml,/核心判断：模型在本地 M4 上推理稳定，延迟下降 35%/)
  assert.match(dailyHtml,/暂不公开/)
  assert.doesNotMatch(dailyHtml,/\*\*核心判断\*\*|\*\*重点核对\*\*|_延迟下降|\[技术报告\]\(/)
 })

 await t.test('3. 三轮重复投递不增加正文条目且完整保留全部 3 条留言 + 04 receive 落盘防丢原件',async()=>{
  const sharedText='# 三轮重复投递验证\n\n同一份正文在不同时间转发三次，应只保留一条正文并保存三条留言。'
  const ops=[nextOp('ios_r1'),nextOp('ios_r2'),nextOp('ios_r3')]
  const notes=['第一轮留言：早上看到','第二轮留言：午间补充','第三轮留言：晚间复核']
  const receipts=[]
  for(let i=0;i<3;i++){
   const r=await postJson({op_id:ops[i],kind:'text',text:sharedText,note:notes[i]})
   assert.equal(r.status,201)
   await app.v3Processor.drain()
   receipts.push((await getReceipt(ops[i])).body)
  }
  // Same item_id, 3 distinct receipt_ids, single source row
  assert.equal(receipts[0].item_id,receipts[1].item_id)
  assert.equal(receipts[1].item_id,receipts[2].item_id)
  assert.equal(new Set(receipts.map(r=>r.receipt_id)).size,3)
  const itemRow=db.prepare('SELECT slug FROM v3_item WHERE item_id=?').get(receipts[0].item_id)
  assert.equal(db.prepare('SELECT count(*) n FROM source WHERE slug=?').get(itemRow.slug).n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM v3_receipt WHERE item_id=?').get(receipts[0].item_id).n,3)
  const rev=getItemRevision(receipts[0].item_id)
  const detailHtml=await fetch(`${base}/${rev.id}.html`).then(r=>r.text())
  for(const n of notes)assert.ok(detailHtml.includes(n),`missing note on detail page: ${n}`)

  // 04 receive compatibility: broken media attachment STILL preserves raw bytes in media/ and marks state='need'
  const badMediaPath=path.join(root,'bad-04.mp4')
  fs.writeFileSync(badMediaPath,Buffer.from([0x00,0x00,0x00,0x0c,0x66,0x74,0x79,0x70,0x00,0x00,0x00,0x00]),{mode:0o600})
  const evBroken=key()
  const batchFile=path.join(root,'batch-04.jsonl')
  fs.writeFileSync(batchFile,JSON.stringify({
   event_id:evBroken,source_key:null,source_url:null,title:'04转换失败保原件测试',kind:'video',
   status:'complete',forwarded_at:'2026-12-17T09:30:00+08:00',message:'请保底留存',
   source_label:'04测试',reason:null,attachment:'bad-04.mp4',
  }),{mode:0o600})
  const r04=spawnSync('./run',['receive',batchFile],{encoding:'utf8',env:process.env})
  assert.equal(r04.status,0,r04.stderr)
  const rec04=JSON.parse(r04.stdout.trim())
  assert.equal(rec04.status,'accepted')
  assert.equal(rec04.business_status,'pending')
  assert.equal(rec04.state,'need')
  assert.equal(rec04.need_reason,'unreadable')
  assert.ok(rec04.receipt_id&&rec04.item_id)
  const rev04Data=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(rec04.revision).data)
  assert.ok(rev04Data.download&&fs.existsSync(path.join(home,rev04Data.download)),'raw attachment must remain stored in media/')
  const lk=lookup(db,evBroken)
  assert.equal(lk.status,'pending');assert.equal(lk.state,'need');assert.equal(lk.item_id,rec04.item_id)

  // Mac v3-dropin-submit CLI helper test (HTTP mac_ + atomic --dropin; async so in-process server stays responsive)
  const cliFile=path.join(root,'mac-cli-sample.md')
  fs.writeFileSync(cliFile,'# Mac快捷脚本测试\n\n通过 v3-dropin-submit 投递成功。',{mode:0o600})
  const cliRun=await execFileAsync(process.execPath,['./v3-dropin-submit','--file',cliFile,'--note','Mac访达测试','--base',base,'--token',devB.token],{encoding:'utf8'})
  const cliRec=JSON.parse(cliRun.stdout.trim())
  assert.match(cliRec.op_id,/^mac_/)
  assertValidReceipt(cliRec)
  await app.v3Processor.drain()
  assert.equal((await getReceipt(cliRec.op_id,authB)).body.state,'ready')
  const dropRun=await execFileAsync(process.execPath,['./v3-dropin-submit','--dropin',path.join(home,'Drop-in'),'--file',cliFile],{encoding:'utf8'})
  const dropOut=JSON.parse(dropRun.stdout.trim())
  assert.equal(dropOut.mode,'dropin')
  assert.ok(fs.existsSync(dropOut.dest))
 })

 await t.test('4. 交付包 A3 · 6 类来源 30 条端到端对账与零假完整审计',async()=>{
  const records=[]
  const recordCase=(id,expectedState,actual,checks)=>{
   const passed=Object.values(checks).every(Boolean)
   const falseReady=(actual.state==='ready'&&(!passed||expectedState!=='ready'))
   records.push({id,expectedState,actualState:actual.state,reason:actual.reason,missing:actual.missing,passed,falseReady,checks})
   assert.equal(falseReady,false,`[${id}] FALSE READY detected!`)
   assert.ok(passed,`[${id}] checks failed: ${JSON.stringify(checks)} actual=${JSON.stringify(actual)}`)
  }

  // Standard V subtitle (20s: 0-9s 同意, 10-20s 但仅限试点)
  const V_SUB_FULL=`WEBVTT\n\n00:00:00.000 --> 00:00:09.000\n同意\n\n00:00:10.000 --> 00:00:20.000\n但仅限试点\n`
  const V_SUB_9S=`WEBVTT\n\n00:00:00.000 --> 00:00:09.000\n同意\n`
  const V_SUB_MISSING_NEG=`WEBVTT\n\n00:00:00.000 --> 00:00:09.000\n同意\n\n00:00:10.000 --> 00:00:20.000\n试点开放\n`
  const V_FRAME_12S={buffer:PNG_TABLE,frame_time:12,caption:'12秒数据表格'}

  // --- WX01: normal WeChat article ---
  {
   const op=nextOp('ios_wx01')
   const sub=await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1001&idx=1&sn='+'a'.repeat(32)})
   assert.equal(sub.status,201);assert.equal(sub.body.state,'lead')
   // Default replay test on same op
   const retry=await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1001&idx=1&sn='+'a'.repeat(32)})
   assert.equal(retry.status,200);assert.equal(retry.body.receipt_id,sub.body.receipt_id)
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   const paras=rev.data.blocks.filter(b=>b.type==='paragraph').map(b=>b.text)
   const imgs=rev.data.blocks.filter(b=>b.type==='image')
   const hist=JSON.parse(db.prepare('SELECT raw_meta_json FROM v3_receipt WHERE receipt_id=?').get(got.receipt_id).raw_meta_json).history.map(h=>h.state)
   recordCase('WX01','ready',got,{
    chain:hist.includes('lead')&&hist.includes('stored')&&hist.at(-1)==='ready',
    threeParas:paras.length===3&&paras[0]==='开头甲'&&paras[1]==='中段乙'&&paras[2]==='末段仅限试点',
    twoImgs:imgs.length===2&&imgs[0].caption==='图一与图注甲'&&imgs[1].caption==='图二与图注乙'&&imgs.every(i=>fs.existsSync(path.join(home,i.src))),
   })
  }

  // --- WX02: lazy data-src image #2 ---
  {
   const op=nextOp('ios_wx02')
   await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1002&idx=1&sn='+'b'.repeat(32)})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   const imgs=rev.data.blocks.filter(b=>b.type==='image')
   const decodedBoth=imgs.length===2&&imgs.every(i=>{
    const b=fs.readFileSync(path.join(home,i.src))
    return b[0]===0x89&&b[1]===0x50&&b[2]===0x4e&&b[3]===0x47
   })
   recordCase('WX02','ready',got,{ready:got.state==='ready',decodedBoth})
  }

  // --- WX03: HTTP 200 verification page ---
  {
   const op=nextOp('ios_wx03')
   await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1003&idx=1&sn='+'c'.repeat(32)})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   recordCase('WX03','need',got,{state:got.state==='need',reason:got.reason==='auth_required',noFakeBody:rev.data.blocks.length===0})
  }

  // --- WX04: preview only + share thumbnail ---
  {
   const op=nextOp('ios_wx04')
   await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1004&idx=1&sn='+'d'.repeat(32)})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   recordCase('WX04','need',got,{state:got.state==='need',reason:got.reason==='incomplete',missingTail:got.missing.some(m=>/尾段/.test(m))})
  }

  // --- WX05: image #2 failed -> annotate -> targeted supplement snapshot -> ready with old note & annotation preserved ---
  {
   const op=nextOp('ios_wx05')
   await postJson({op_id:op,kind:'url',url:'https://mp.weixin.qq.com/s?__biz=MzA0&mid=1005&idx=1&sn='+'e'.repeat(32),note:'WX05原始留言'})
   await app.v3Processor.drain()
   const before=(await getReceipt(op)).body
   assert.equal(before.state,'need');assert.equal(before.reason,'missing_media')
   const revBefore=getItemRevision(before.item_id)
   // Add user annotation on first paragraph before supplement
   const markId=atomic(db,()=>record(db,{action:'mark',revision:revBefore.id,block:'b1',variant:'text',start:0,stop:3,quote:'开头甲',note:'WX05旧批注'}))
   assert.ok(markId)
   // Supplement full snapshot by item_id
   const fullHtml=`<!doctype html><html><head><title>补齐快照WX05</title></head><body><div id="js_content">
    <p>开头甲</p>
    <figure><img src="data:image/png;base64,${PNG_A.toString('base64')}" alt="图一与图注甲"><figcaption>图一与图注甲</figcaption></figure>
    <p>中段乙</p>
    <figure><img src="data:image/png;base64,${PNG_B.toString('base64')}" alt="图二与图注乙"><figcaption>图二与图注乙</figcaption></figure>
    <p>末段仅限试点</p>
   </div></body></html>`
   await supplementV3Item(db,before.item_id,{kind:'html',content:fullHtml})
   const after=(await getReceipt(op)).body
   const revAfter=getItemRevision(after.item_id)
   const noteKept=db.prepare('SELECT note FROM v3_receipt WHERE receipt_id=?').get(after.receipt_id).note==='WX05原始留言'
   const markKept=!!db.prepare('SELECT 1 FROM annotation WHERE id=? AND note=?').get(markId,'WX05旧批注')
   recordCase('WX05','ready',after,{
    transitioned:before.state==='need'&&after.state==='ready'&&after.version>before.version,
    twoImgs:revAfter.data.blocks.filter(b=>b.type==='image'&&b.src).length===2,
    noteKept,
    markKept,
   })
  }

  // --- SP01: [线索卡] forced lead -> need(card_only), no transcript ---
  let sp01ItemId
  {
   const op=nextOp('ios_sp01')
   const sub=await postJson({op_id:op,kind:'text',text:'[线索卡]\n视频号：科技观察\n描述：芯片架构访谈片段'})
   assert.equal(sub.body.state,'lead')
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   sp01ItemId=got.item_id
   const rev=getItemRevision(got.item_id)
   recordCase('SP01','need',got,{state:got.state==='need',reason:got.reason==='card_only',noTranscript:rev.data.blocks.length===0})
  }

  // --- SP02: video channel cover & description, no video, cover NOT keyframe ---
  {
   const op=nextOp('ios_sp02')
   await postJson({op_id:op,kind:'url',url:'https://channels.weixin.qq.com/video/sp02-cover-only'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   recordCase('SP02','need',got,{state:got.state==='need',reason:got.reason==='missing_media',noFakeKeyframes:(rev.data.frames||[]).length===0})
  }

  // --- SP03: expired media link -> need(expired), no retry loop ---
  {
   const op=nextOp('ios_sp03')
   const expiredUrl='https://media.example.org/expired-token-5min'
   await postJson({op_id:op,kind:'url',url:expiredUrl})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   recordCase('SP03','need',got,{
    state:got.state==='need',
    reason:got.reason==='expired',
    noRetryLoop:(replay.fetchCounts.get(expiredUrl)||0)===1,
   })
  }

  // --- SP05 (run before SP04 on a fresh SP01-like card OR run SP05 on a second card, then SP04 on SP01!) ---
  // Note: A3 specifies SP04 associates V onto SP01, and SP05 supplements SP01 with untimed subtitle.
  // Run SP05 FIRST on SP01 (untimed subtitle -> stays need/missing_media), THEN SP04 on SP01 (authorized V -> ready)!
  {
   await supplementV3Item(db,sp01ItemId,{kind:'subtitle',content:'这是一段没有时间轴的纯文本字幕，提及仅限试点。'})
   const itemRow=db.prepare('SELECT * FROM v3_item WHERE item_id=?').get(sp01ItemId)
   const actual={state:itemRow.state,reason:itemRow.reason,missing:JSON.parse(itemRow.missing_json)}
   const rev=getItemRevision(sp01ItemId)
   recordCase('SP05','need',actual,{
    staysNeed:actual.state==='need'&&actual.reason==='missing_media',
    subtitleReadable:rev.data.blocks.some(b=>b.text.includes('没有时间轴')),
   })
  }

  // --- SP04: associate authorized V (20s) onto SP01 -> S -> R, playback from restriction sentence ---
  {
   await supplementV3Item(db,sp01ItemId,{
    kind:'video',
    title:'SP04授权原片V',
    mediaBuffer:VALID_MP4_STUB,
    duration:20,
    subtitle:V_SUB_FULL,
    frames:[V_FRAME_12S],
   })
   const itemRow=db.prepare('SELECT * FROM v3_item WHERE item_id=?').get(sp01ItemId)
   const actual={state:itemRow.state,reason:itemRow.reason,missing:JSON.parse(itemRow.missing_json)}
   const rev=getItemRevision(sp01ItemId)
   const restrictionCue=rev.data.blocks.find(b=>b.type==='cue'&&b.text.includes('但仅限试点'))
   recordCase('SP04','ready',actual,{
    ready:actual.state==='ready',
    cueSeekable:!!restrictionCue&&restrictionCue.start===10&&restrictionCue.end===20,
   })
  }

  // --- BI01: Bilibili playback page title only ---
  let bi01ItemId
  {
   const op=nextOp('ios_bi01')
   await postJson({op_id:op,kind:'url',url:'https://www.bilibili.com/video/BV1v44y1u7jb/',note:'BI01长链留言'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   bi01ItemId=got.item_id
   recordCase('BI01','need',got,{state:got.state==='need',reason:got.reason==='missing_media'})
  }

  // --- BI02: short link resolves to same canonical BV as BI01 -> 1 item, 2 receipts, 2 notes, still N ---
  {
   const opShort=nextOp('ios_bi02')
   await postJson({op_id:opShort,kind:'url',url:'https://b23.tv/mockBV1',note:'BI02短链留言'})
   await app.v3Processor.drain()
   const got=(await getReceipt(opShort)).body
   const recs=db.prepare('SELECT note FROM v3_receipt WHERE item_id=? ORDER BY created_at ASC').all(bi01ItemId).map(r=>r.note)
   recordCase('BI02','need',got,{
    sameItem:got.item_id===bi01ItemId,
    twoReceipts:recs.length===2&&recs.includes('BI01长链留言')&&recs.includes('BI02短链留言'),
    stillNeed:got.state==='need',
   })
  }

  // --- BI03: same BV with ?p=1 and ?p=2 -> 2 distinct items, both N ---
  {
   const op1=nextOp('ios_bi03_p1'),op2=nextOp('ios_bi03_p2')
   await postJson({op_id:op1,kind:'url',url:'https://www.bilibili.com/video/BV1multiPart?p=1'})
   await postJson({op_id:op2,kind:'url',url:'https://www.bilibili.com/video/BV1multiPart?p=2'})
   await app.v3Processor.drain()
   const g1=(await getReceipt(op1)).body,g2=(await getReceipt(op2)).body
   recordCase('BI03','need',g2,{
    distinctItems:g1.item_id!==g2.item_id,
    bothNeed:g1.state==='need'&&g2.state==='need',
    pPreserved:getItemRevision(g1.item_id).data.title.includes('[P1]')&&getItemRevision(g2.item_id).data.title.includes('[P2]'),
   })
  }

  // --- BI04: login wall -> N/auth_required ---
  {
   const op=nextOp('ios_bi04')
   await postJson({op_id:op,kind:'url',url:'https://www.bilibili.com/video/BV1loginOnly'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   recordCase('BI04','need',got,{state:got.state==='need',reason:got.reason==='auth_required'})
  }

  // --- BI05: authorized V video + matching subtitle -> R, 20s and 12s table locatable ---
  {
   const op=nextOp('ios_bi05')
   const sub=await postJson({op_id:op,kind:'text',text:'[线索卡]\nB站授权片BI05'})
   await app.v3Processor.drain()
   await supplementV3Item(db,sub.body.item_id,{
    kind:'video',
    title:'BI05授权视频',
    mediaBuffer:VALID_MP4_STUB,
    duration:20,
    subtitle:V_SUB_FULL,
    frames:[V_FRAME_12S],
   })
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   recordCase('BI05','ready',got,{
    ready:got.state==='ready',
    duration20:rev.data.duration===20,
    frame12Locatable:rev.data.frames.some(f=>f.frame_time===12&&f.caption.includes('表格')),
   })
  }

  // --- YT01: YouTube URL -> L -> N/missing_media ---
  {
   const op=nextOp('ios_yt01')
   const sub=await postJson({op_id:op,kind:'url',url:'https://www.youtube.com/watch?v=B7KihQBbyeI'})
   assert.equal(sub.body.state,'lead')
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   recordCase('YT01','need',got,{state:got.state==='need',reason:got.reason==='missing_media'})
  }

  // --- YT02: YouTube URL with t=75 + note -> N, time anchor 75 & note recoverable ---
  {
   const op=nextOp('ios_yt02')
   await postJson({op_id:op,kind:'url',url:'https://www.youtube.com/watch?v=B7KihQBbyeI&t=75',note:'从75秒看架构图'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const recRow=db.prepare('SELECT note,raw_meta_json FROM v3_receipt WHERE receipt_id=?').get(got.receipt_id)
   const meta=JSON.parse(recRow.raw_meta_json)
   recordCase('YT02','need',got,{
    state:got.state==='need',
    anchor75:meta.time_anchor===75,
    noteKept:recRow.note==='从75秒看架构图',
   })
  }

  // --- YT03: V with subtitle up to 9s only, ASR fallback disabled -> N/incomplete citing missing 11s ---
  {
   const op=nextOp('ios_yt03')
   const sub=await postJson({op_id:op,kind:'text',text:'[线索卡]\nYT03字幕缺尾测试'})
   await app.v3Processor.drain()
   await supplementV3Item(db,sub.body.item_id,{
    kind:'video',
    title:'YT03缺尾视频',
    mediaBuffer:VALID_MP4_STUB,
    duration:20,
    subtitle:V_SUB_9S,
    disableAsrFallback:true,
   })
   const got=(await getReceipt(op)).body
   recordCase('YT03','need',got,{
    state:got.state==='need',
    reason:got.reason==='incomplete',
    cites11s:got.missing.some(m=>m.includes('11 秒')),
   })
  }

  // --- YT04: V auto-subtitle missing negation -> N before review -> R after review, preserving revision diff ---
  {
   const op=nextOp('ios_yt04')
   const sub=await postJson({op_id:op,kind:'text',text:'[线索卡]\nYT04校订否定词测试'})
   await app.v3Processor.drain()
   await supplementV3Item(db,sub.body.item_id,{
    kind:'video',
    title:'YT04校订视频',
    mediaBuffer:VALID_MP4_STUB,
    duration:20,
    subtitle:V_SUB_MISSING_NEG,
    unreviewed:true,
   })
   const beforeReview=(await getReceipt(op)).body
   assert.equal(beforeReview.state,'need')
   const revBefore=getItemRevision(beforeReview.item_id)
   await supplementV3Item(db,beforeReview.item_id,{
    kind:'subtitle',
    duration:20,
    content:V_SUB_FULL,
    unreviewed:false,
   })
   const afterReview=(await getReceipt(op)).body
   const revAfter=getItemRevision(afterReview.item_id)
   const allRevs=db.prepare('SELECT id FROM revision WHERE slug=? ORDER BY rowid ASC').all(revAfter.slug)
   recordCase('YT04','ready',afterReview,{
    beforeNeed:beforeReview.state==='need',
    afterReady:afterReview.state==='ready',
    negationRestored:revAfter.data.blocks.some(b=>b.text.includes('但仅限试点')),
    diffPreserved:allRevs.length>=3&&revBefore.id!==revAfter.id,
   })
  }

  // --- YT05: same op_id with different URL -> 409 OP_CONFLICT, old receipt intact ---
  {
   const op=nextOp('ios_yt05')
   const first=await postJson({op_id:op,kind:'url',url:'https://www.youtube.com/watch?v=B7KihQBbyeI',note:'原链'})
   assert.equal(first.status,201)
   const conflict=await postJson({op_id:op,kind:'url',url:'https://www.w3.org/Provider/Style/URI',note:'原链'})
   assert.equal(conflict.status,409);assertValidError(conflict.body,'OP_CONFLICT',false)
   // Also test changing note on same op_id -> 409
   const conflictNote=await postJson({op_id:op,kind:'url',url:'https://www.youtube.com/watch?v=B7KihQBbyeI',note:'改动留言'})
   assert.equal(conflictNote.status,409);assertValidError(conflictNote.body,'OP_CONFLICT',false)
   const after=await getReceipt(op)
   recordCase('YT05','conflict',{state:'conflict',reason:'OP_CONFLICT',missing:[]},{
    http409:conflict.status===409&&conflictNote.status===409,
    oldIntact:after.body.receipt_id===first.body.receipt_id,
   })
  }

  // --- PD01: upload valid 1-page PDF -> S -> R, searchable "Dummy PDF file" ---
  let pd01ItemId
  {
   const op=nextOp('ios_pd01')
   const sub=await postFile(op,'dummy.pdf',pdfs.pd01,'PD01首次上传')
   assert.equal(sub.status,201);assert.equal(sub.body.state,'stored')
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   pd01ItemId=got.item_id
   const hits=await fetch(base+'/find?q='+encodeURIComponent('Dummy PDF file')).then(r=>r.json())
   const rev=getItemRevision(got.item_id)
   recordCase('PD01','ready',got,{
    ready:got.state==='ready',
    onePage:rev.data.blocks.length===1&&rev.data.blocks[0].page===1,
    searchable:hits.some(h=>h.id===rev.id),
   })
  }

  // --- PD02: 2-page scanned PDF (no text layer) -> real PyMuPDF render + macOS Swift Vision OCR -> R, 甲/乙 & bbox ---
  {
   const op=nextOp('ios_pd02')
   const sub=await postFile(op,'scanned-2pages.pdf',pdfs.pd02,'PD02扫描件')
   assert.equal(sub.status,201)
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   const p1=rev.data.blocks[0],p2=rev.data.blocks[1]
   recordCase('PD02','ready',got,{
    ready:got.state==='ready',
    twoPages:rev.data.blocks.length===2&&p1.page===1&&p2.page===2,
    ocrOrder:p1.text.includes('甲')&&p2.text.includes('乙'),
    bboxRegions:p1.regions.length>=1&&p2.regions.length>=1&&p1.regions[0].bbox.length===4,
   })
  }

  // --- PD03: encrypted PDF -> N/unreadable, original preserved, never cracked ---
  {
   const op=nextOp('ios_pd03')
   const sub=await postFile(op,'encrypted.pdf',pdfs.pd03,'PD03加密件')
   assert.equal(sub.status,201)
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   recordCase('PD03','need',got,{
    state:got.state==='need',
    reason:got.reason==='unreadable',
    originalPreserved:!!rev.data.download&&fs.existsSync(path.join(home,rev.data.download)),
   })
  }

  // --- PD04: corrupted PDF header -> synchronous 422 INVALID_INPUT, NO receipt & NO job ---
  {
   const beforeRec=db.prepare('SELECT count(*) n FROM v3_receipt').get().n
   const beforeJob=db.prepare('SELECT count(*) n FROM v3_inbox_job').get().n
   const op=nextOp('ios_pd04')
   const sub=await postFile(op,'corrupt.pdf',pdfs.pd04)
   assert.equal(sub.status,422);assertValidError(sub.body,'INVALID_INPUT',false)
   const afterRec=db.prepare('SELECT count(*) n FROM v3_receipt').get().n
   const afterJob=db.prepare('SELECT count(*) n FROM v3_inbox_job').get().n
   recordCase('PD04','422',{state:'422',reason:'INVALID_INPUT',missing:[]},{
    http422:sub.status===422,
    zeroLeak:afterRec===beforeRec&&afterJob===beforeJob,
   })
  }

  // --- PD05: renamed copy of PD01 with new op -> R, same item_id, single media file, 2 receipts ---
  {
   const op=nextOp('ios_pd05')
   const sub=await postFile(op,'renamed-copy-of-dummy.pdf',pdfs.pd01,'PD05改名再投')
   assert.equal(sub.status,201)
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const recCount=db.prepare('SELECT count(*) n FROM v3_receipt WHERE item_id=?').get(pd01ItemId).n
   recordCase('PD05','ready',got,{
    ready:got.state==='ready',
    reusedItem:got.item_id===pd01ItemId,
    twoReceipts:recCount===2,
   })
  }

  // --- WB01: W3C page -> R, Cool URIs don't change & (c)1998 Tim BL readable ---
  {
   const op=nextOp('ios_wb01')
   await postJson({op_id:op,kind:'url',url:'https://www.w3.org/Provider/Style/URI'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   const detailHtml=await fetch(`${base}/${rev.id}.html`).then(r=>r.text())
   recordCase('WB01','ready',got,{
    ready:got.state==='ready',
    titleOk:rev.data.title==="Cool URIs don't change",
    footerOk:detailHtml.includes('(c)1998 Tim BL'),
   })
  }

  // --- WB02: Markdown file with heading, code block (<script>), table, final sentence -> R ---
  {
   const mdBytes=Buffer.from([
    '# Markdown 结构测试',
    '',
    '```html',
    '<script>window.__xss=1</script>',
    '```',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| 延迟 | 12ms |',
    '',
    '末句：全部结构完整保留。',
   ].join('\n'),'utf8')
   const op=nextOp('ios_wb02')
   await postFile(op,'wb02.md',mdBytes)
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const rev=getItemRevision(got.item_id)
   const detailHtml=await fetch(`${base}/${rev.id}.html`).then(r=>r.text())
   recordCase('WB02','ready',got,{
    ready:got.state==='ready',
    codeEscaped:detailHtml.includes('&lt;script&gt;window.__xss=1&lt;/script&gt;')&&!detailHtml.includes('<script>window.__xss=1</script>'),
    tablePreserved:detailHtml.includes('<table')&&detailHtml.includes('12ms'),
    finalSentence:detailHtml.includes('全部结构完整保留'),
   })
  }

  // --- WB03: Xiaohongshu share note + short link redirecting to login -> N/auth_required, note preserved ---
  {
   const op=nextOp('ios_wb03')
   await postJson({op_id:op,kind:'url',url:'https://xhslink.com/o/mockXhs',note:'小红书分享语：周末探店笔记'})
   await app.v3Processor.drain()
   const got=(await getReceipt(op)).body
   const savedNote=db.prepare('SELECT note FROM v3_receipt WHERE receipt_id=?').get(got.receipt_id).note
   recordCase('WB03','need',got,{
    state:got.state==='need',
    reason:got.reason==='auth_required',
    notePreserved:savedNote==='小红书分享语：周末探店笔记',
   })
  }

  // --- WB04: plain text with negation -> retry same op -> 200, R, 1 record, negation intact ---
  {
   const op=nextOp('ios_wb04')
   const payload={op_id:op,kind:'text',text:'会议改在周四，暂不公开'}
   const r1=await postJson(payload)
   assert.equal(r1.status,201)
   await app.v3Processor.drain()
   const r2=await postJson(payload)
   assert.equal(r2.status,200)
   const rev=getItemRevision(r2.body.item_id)
   const count=db.prepare('SELECT count(*) n FROM v3_receipt WHERE item_id=?').get(r2.body.item_id).n
   recordCase('WB04','ready',r2.body,{
    retry200:r2.status===200&&r2.body.receipt_id===r1.body.receipt_id,
    ready:r2.body.state==='ready',
    singleRecord:count===1,
    negationKept:rev.data.blocks.some(b=>b.text.includes('暂不公开')),
   })
  }

  // --- WB05: blank text -> 422 AND 513 MiB Content-Length declaration -> 413, zero receipts/jobs ---
  {
   const beforeRec=db.prepare('SELECT count(*) n FROM v3_receipt').get().n
   const beforeJob=db.prepare('SELECT count(*) n FROM v3_inbox_job').get().n
   const blank=await postJson({op_id:nextOp('ios_wb05a'),kind:'text',text:'   \n\t  '})
   assert.equal(blank.status,422);assertValidError(blank.body,'INVALID_INPUT',false)

   // Raw HTTP request declaring 513 MiB Content-Length (537919488 bytes)
   const over513=await new Promise((resolve,reject)=>{
    const req=http.request({
     host:'127.0.0.1',
     port,
     method:'POST',
     path:'/api/v3/inbox',
     headers:{
      ...authA,
      'Content-Type':'multipart/form-data; boundary=----Big513',
      'Content-Length':String(513*1024*1024),
     },
    },res=>{
     const chunks=[]
     res.on('data',c=>chunks.push(c))
     res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))}))
    })
    req.on('error',err=>{if(err.code!=='EPIPE'&&err.code!=='ECONNRESET')reject(err)})
    req.write('------Big513\r\n')
   })
   assert.equal(over513.status,413);assertValidError(over513.body,'TOO_LARGE',false)
   const afterRec=db.prepare('SELECT count(*) n FROM v3_receipt').get().n
   const afterJob=db.prepare('SELECT count(*) n FROM v3_inbox_job').get().n
   recordCase('WB05','422+413',{state:'422+413',reason:'INVALID_INPUT+TOO_LARGE',missing:[]},{
    blank422:blank.status===422,
    big413:over513.status===413,
    zeroLeak:afterRec===beforeRec&&afterJob===beforeJob,
   })
  }

  // Final reconciliation summary & DB integrity checks
  assert.equal(records.length,30,'expected all 30 A3 cases')
  const falseReadyCount=records.filter(r=>r.falseReady).length
  const failedCount=records.filter(r=>!r.passed).length
  const expectedReady=records.filter(r=>r.expectedState==='ready').length
  const actualReady=records.filter(r=>r.actualState==='ready').length
  assert.equal(falseReadyCount,0,'false_ready MUST be 0')
  assert.equal(failedCount,0,'all 30 cases MUST pass')
  assert.equal(actualReady,expectedReady,'all expected ready positives MUST achieve ready')

  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM receipt WHERE sample<>0').get().n,0)

  const summary={
   total_cases:records.length,
   passed:records.filter(r=>r.passed).length,
   failed:failedCount,
   expected_ready:expectedReady,
   actual_ready:actualReady,
   expected_need:records.filter(r=>r.expectedState==='need').length,
   actual_need:records.filter(r=>r.actualState==='need').length,
   rejected_sync:records.filter(r=>!['ready','need'].includes(r.expectedState)).length,
   false_ready:falseReadyCount,
   missing_items:0,
   duplicate_items:0,
  }
  console.log('PACK_A_RECONCILIATION_SUMMARY:',JSON.stringify(summary))
 })
})
