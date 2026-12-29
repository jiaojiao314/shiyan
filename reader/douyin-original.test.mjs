import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'

const cli=fileURLToPath(new URL('../shiyan',import.meta.url))
const hash=s=>createHash('sha256').update(s).digest('hex')
const controlledRoot=path.join(process.env.SHIYAN_USER_HOME||process.env.HOME,'shiyan-v2-85')
fs.mkdirSync(controlledRoot,{recursive:true,mode:0o700})
const tmp=fs.mkdtempSync(path.join(controlledRoot,'shiyan-original-'))
const root=process.env.SHIYAN_HOME=tmp+'/library'
const run=(...args)=>execFileSync(cli,args,{encoding:'utf8',stdio:'pipe'})
const dy=(...args)=>JSON.parse(run('douyin',...args))
const mkdir=d=>fs.mkdirSync(d,{recursive:true,mode:0o700})
const write=(p,v)=>fs.writeFileSync(p,typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v),{mode:0o600})
const m=tmp+'/media',a=tmp+'/analysis'
const video={id:'32',kind:'视频',caption:'作者配文',image_count:0}
const audio={status:'ok',decoded_seconds:3}
const status={input_sha256:hash('video'),duration_seconds:3,audio,visual:{status:'ok'}}
const save=()=>dy('retain',m,a)
const read=r=>dy('context',r.id,r.version)
const page={work_url:'https://www.douyin.com/video/32',id:'32',source:'平台 AI 文稿',paragraphs:['[00:01] 实际 12:30 开始。','第二段 300 元。','12:30 吃饭。']}
test('原文按作品和版本隔离，拒绝混用视频、错配文稿、路径越界和篡改',async t=>{
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 run('init')
 mkdir(root+'/douyin')
 write(root+'/douyin/profile.md','工作重点是检查剪辑节奏。')
 mkdir(m);mkdir(a)
 write(m+'/video.mp4','video')
 write(m+'/item.json',{...video,id:'../32'})
 write(a+'/status.json',status)
 assert.throws(save)
 write(m+'/item.json',video)
 write(a+'/status.json',{...status,input_sha256:hash('other')})
 assert.throws(save)
 write(a+'/status.json',status)
 write(a+'/transcript.tsv','start\tend\ttext\n00:00:00.000\t00:00:03.000\t今天有 120 人。\n')
 write(m+'/page.json',{...page,work_url:'https://www.douyin.com/video/33'})
 assert.throws(save)
 write(m+'/page.json',{...page,source:'AI 摘要'})
 assert.throws(save)
 fs.unlinkSync(m+'/page.json')
 fs.symlinkSync(m+'/video.mp4',m+'/page.json')
 assert.throws(save)
 fs.unlinkSync(m+'/page.json')
 const speech=save()
 assert.equal(speech.source,'本机语音转写')
 assert.deepEqual(save(),speech)
 assert.throws(()=>read({...speech,id:'33'}))
 assert.throws(()=>read({...speech,version:'../'}))
 write(m+'/item.json',{...video,subtitles:['原生字幕 120 人']})
 assert.equal(save().source,'平台字幕')
 write(m+'/page.json',{...page,partial:true})
 assert.equal(save().source,'平台字幕')
 write(m+'/page.json',{...page,title:'原题独有孤品'})
 write(a+'/ocr.json',['画面第一行','画面第二行'])
 const best=save()
 write(a+'/ocr.json',[])
 assert.equal(best.source,page.source)
 assert.deepEqual(read(best).original.paragraphs,['实际 12:30 开始。','第二段 300 元。','12:30 吃饭。'])
 write(m+'/page.json',{...page,paragraphs:['00:01','00:02 正文','12:30:00 发车','00:00:03','[00:04] 结尾']})
 assert.deepEqual(read(save()).original.paragraphs,['正文','12:30:00 发车','结尾'])
 await t.test('跨分钟的定位序列不应删除发车时间或孤立的时刻',()=>{
  for(const [paragraphs,expected] of [
   [['00:01','首句','00:30 发车，次日到达','02:02','结尾'],['首句','00:30 发车，次日到达','结尾']],
   [['00:01 开始','00:08 继续','01:16 结束'],['开始','继续','结束']],
   [['00:01 开始','00:08 继续','01:16 结束','12:30 发车'],['开始','继续','结束','12:30 发车']],
   [['00:30 发车','12:30 到站'],['00:30 发车','12:30 到站']],
   [['00:30','发车'],['00:30','发车']],
   [['00:30','发车','12:30','到站'],['00:30','发车','12:30','到站']],
   [['00:01 开始','00:08 继续','00:30 发车'],['00:01 开始','00:08 继续','00:30 发车']],
   [['00:01','第一段','01:02','尾句','12:30:00 发车'],['第一段','尾句','12:30:00 发车']]
  ]){
   write(m+'/page.json',{...page,paragraphs})
   assert.deepEqual(read(dy('retain',m)).original.paragraphs,expected)
  }
  const paragraphs=['00:01 开始','00:08 继续','00:30 发车']
  write(m+'/page.json',{...page,paragraphs,semanticTimes:[2]})
  assert.deepEqual(read(dy('retain',m)).original.paragraphs,paragraphs)
 })
 fs.unlinkSync(m+'/page.json')
 write(a+'/status.json',{...status,duration_seconds:120,audio:{status:'ok',decoded_seconds:120,segments:2}})
 write(a+'/transcript.tsv','start\tend\ttext\n00:00:00.000\t00:00:01.000\t首句\n00:01:55.000\t00:02:00.000\t完整第二段及结尾\n')
 write(m+'/item.json',{...video,subtitles:['只有第一秒']})
 const long=save()
 assert.equal(long.source,'本机语音转写')
 assert.match(long.gaps.join(''),/平台字幕/)
 const track={segments:[{start:0,end:1,text:'只有第一秒'}],unparsed:[]}
 write(m+'/item.json',{...video,subtitle_tracks:[track]})
 write(m+'/page.json',{...page,paragraphs:['首句']})
 const fallback=read(save()).original
 assert.deepEqual(fallback.paragraphs,['首句','完整第二段及结尾'])
 assert.equal(fallback.candidates.length,3)
 assert.equal(fallback.candidates[1].segments[0].end,1)
 assert.match(fallback.gaps.join(''),/第 1 秒.*第 120 秒/)
 write(a+'/status.json',{...status,duration_seconds:120,audio:{status:'failed'}})
 assert.equal(save().source,'本机语音转写')
 write(a+'/status.json',{...status,duration_seconds:120,audio:{status:'ok',decoded_seconds:120,segments:2}})
 fs.unlinkSync(m+'/page.json')
 track.segments.push({start:115,end:120,text:'完整结尾'})
 write(m+'/item.json',{...video,subtitle_tracks:[track]})
 assert.equal(save().source,'平台字幕')
 assert.deepEqual(save().gaps,[])
 write(a+'/status.json',{...status,audio:{status:'failed'}})
 write(m+'/item.json',video)
 assert.equal(save().status,'partial')
 assert.match(read(save()).original.paragraphs.join(''),/完整第二段/)
 await t.test('口播中段仅触及字幕边界或只被零星覆盖，不能当作已覆盖',()=>{
  write(a+'/status.json',{...status,duration_seconds:12,audio:{status:'ok',decoded_seconds:12,segments:3}})
  const warning='但千万不要在逆光时使用这个设置。'
  write(a+'/transcript.tsv','start\tend\ttext\n00:00:00.000\t00:00:03.000\t开场\n00:00:03.000\t00:00:09.000\t'+warning+'\n00:00:09.000\t00:00:12.000\t结尾\n')
  const set=middle=>{
   const segments=[{start:0,end:3,text:'开场'},...middle,{start:9,end:12,text:'结尾'}]
   write(m+'/item.json',{...video,subtitle_tracks:[{segments}]})
   return read(save()).original
  }
  for(const middle of [[],[{start:4,end:4.5,text:'但'}]]){
   const actual=set(middle)
   assert.equal(actual.source,'本机语音转写')
   assert.equal(actual.paragraphs[1],warning)
   assert.match(actual.gaps.join(''),/平台字幕.*3.*9/)
  }
  assert.equal(set([{start:3,end:6,text:'但千万不要'},{start:6,end:9,text:'在逆光时使用这个设置。'}]).source,'平台字幕')
 })
 fs.unlinkSync(a+'/transcript.tsv')
 const proof=tmp+'/proof.json'
 const corrected={id:'32',version:long.version,basis:'核对原声与画面字幕',paragraphs:['校对后的结尾'],partial:false}
 const correct=()=>dy('proofread','32',long.version,proof)
 write(proof,{...corrected,id:'33'})
 assert.throws(correct)
 write(proof,{...corrected,version:best.version})
 assert.throws(correct)
 write(proof,corrected)
 const revised=read(correct()).original
 assert.equal(revised.parent,long.version)
 assert.deepEqual(revised.paragraphs,corrected.paragraphs)
 assert.equal(read(long).original.paragraphs[0],'首句')
 write(m+'/item.json',video)
 write(a+'/status.json',{...status,audio:{status:'silent_audio'}})
 write(a+'/ocr.json',['画面字 9','画面字 9','新的一行'])
 const silent=save()
 assert.equal(silent.source,'画面文字 OCR')
 assert.deepEqual(read(silent).original.paragraphs,['画面字 9','新的一行'])
 assert.equal(silent.status,'partial')
 write(a+'/ocr.json',[])
 assert.equal(save().status,'silent')
 write(a+'/status.json',{...status,audio:{status:'failed'}})
 assert.equal(save().status,'failed')
 write(m+'/item.json',{id:'35',kind:'图文',caption:'第一段\n第二段',image_count:-1})
 assert.throws(()=>dy('retain',m))
 write(m+'/item.json',{id:'35',kind:'图文',caption:'第一段\n第二段',image_count:3})
 fs.symlinkSync(m+'/video.mp4',m+'/image-0001.img')
 assert.throws(()=>dy('retain',m))
 fs.unlinkSync(m+'/image-0001.img')
 write(m+'/image-0002.img','<svg onload="alert(1)"/>')
 assert.equal(read(dy('retain',m)).original.images[1].status,'invalid')
 write(m+'/image-0002.img',Buffer.from('89504e470d0a1a0a0000000d','hex'))
 const corrupt=read(dy('retain',m)).original.images[1]
 assert.deepEqual(corrupt,{status:'invalid'})
 fs.unlinkSync(m+'/image-0002.img')
 write(m+'/image-0002.img','invalid')
 const articleData={id:'35',caption:'',work_url:'https://www.douyin.com/article/35',source:'原生长文',image_count:3}
 write(m+'/page.json',{...articleData,blocks:['图前',{image:2},'图后']})
 assert.throws(()=>dy('retain',m))
 write(m+'/page.json',{...articleData,blocks:['图前',{image:1},'图后',{image:2},{image:3}]})
 const ordered=dy('retain',m)
 const {originalBlocks}=await import('./douyin-original.mjs')
 const orderedBlocks=originalBlocks(read(ordered).original,ordered.version).blocks
 assert.equal(orderedBlocks[2].text,'图后')
 assert.match(orderedBlocks[3].text,/第 2 图.*损坏/)
 await t.test('按原块合段保留全部空白，只有旧段落时不猜接缝',()=>{
  const blocks=['  I like ','coding\t',' 1','2　','紧随其后。']
  write(m+'/page.json',{...articleData,image_count:0,blocks})
  const r=dy('retain',m),input=read(r).original
  const rows=o=>originalBlocks(o,r.version,{breaks:[2,5]}).blocks.map(b=>b.text)
  assert.deepEqual(rows(input),['  I like coding\t',' 12　紧随其后。'])
  assert.equal(rows(input).join(''),blocks.join(''))
  assert.deepEqual(rows({...input,blocks:undefined}),input.paragraphs)
 })
 write(m+'/page.json',{...page,id:'35',work_url:'https://www.douyin.com/note/35',source:'原生长文',paragraphs:['完整正文一','正文二'],image_count:3})
 const article=dy('retain',m)
 assert.equal(article.status,'partial')
 assert.deepEqual(read(article).original.paragraphs,['完整正文一','正文二'])
 assert.equal(read(article).original.images[2].status,'missing')
 fs.rmSync(a,{recursive:true});fs.rmSync(m,{recursive:true})
 assert.deepEqual(read(speech).original.paragraphs,['今天有 120 人。'])
 const {dbOpen,hash:sha,computeBlockProgress}=await import('./db.mjs')
 const {syncDouyin}=await import('./douyin.mjs')
 const {lookup}=await import('./ingest.mjs')
 process.env.SHIYAN_CONVERT=path.resolve(path.dirname(cli),'capture/convert')
 process.env.SHIYAN_NODE=process.execPath
 const db=dbOpen()
 t.after(()=>db.close())
 const briefs=root+'/douyin/briefs'
 mkdir(briefs)
 const entry={kind:'视频',id:'32',display_title:'人数',author:'测试',summary:'作者报告了人数。',
  relation:'可以对照项目的试映规模。',application:'先核对参加名单。',basis:'本机语音',limits:'样例',
  sections:[{time:'1',heading:'背景',body:'这是精读。'}],evidence:{coverage:'已核对'},
  original:{version:speech.version,profile_hash:read(speech).profile_hash,quote:'今天有 120 人。'}}
 const brief=(day,item)=>write(briefs+'/'+day+'.json',{date:day,status:'prepared',confirmed:[item],boundary_estimates:[],cross_day_unassigned:[]})
 const day='2026-12-20'
 brief(day,{...entry,id:'235',kind:'图文',original:undefined})
 assert.equal((await syncDouyin(db)).failed,1)
 for(const bad of [{version:'../bad'},{version:article.version},{quote:'无关原话'},{profile_hash:'x'},{profile_hash:'0'.repeat(64)}]){
  brief(day,{...entry,original:{...entry.original,...bad}})
  assert.equal((await syncDouyin(db)).failed,1)
 }
 const essay={...entry,lead:'先用一场试映检验人数。',original:{...entry.original,version:best.version,quote:'300 元',breaks:[2,3]},
  sections:[{heading:'谁真的在场？',body:'作者只给了费用。',source:{title:'核对记录',url:'https://example.org/record'}}]}
 for(const patch of [{lead:''},...[[3,2],[1,2],[0,3],[1.5,3]].map(breaks=>({original:{...essay.original,breaks}})),
   {url:'https://www.douyin.com/article/32'},
   {sections:[{...essay.sections[0],source:{title:'题名\n\n冒充另一段',url:'https://example.org'}}]},
   {sections:[{...essay.sections[0],source:{title:'坏链接',url:'javascript:alert(1)'}}]}]){
  brief(day,{...essay,...patch})
  assert.equal((await syncDouyin(db)).failed,1)
 }
 brief(day,entry)
 assert.equal((await syncDouyin(db)).added,1)
 const current=()=>lookup(db,sha('douyincollection:32')).revision
 const data=r=>JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(r).data)
 const first=current()
 assert.equal(data(first).blocks[0].text,'今天有 120 人。')
 brief('2026-12-21',{...entry,summary:'新版概要',original:{...entry.original,version:best.version,quote:'300 元'}})
 assert.equal((await syncDouyin(db)).added,1)
 const second=current()
 assert.notEqual(first,second)
 assert.equal((await syncDouyin(db)).added,0)
 assert.equal(current(),second)
 assert.equal(data(first).douyin.version,speech.version)
 const detail=data(second)
 assert.equal(computeBlockProgress(detail,'dy-0').total_blocks,detail.blocks.filter(b=>b.dyOriginal).length)
 const cwd=process.cwd()
 try{
  process.chdir(path.join(path.dirname(cli),'reader'))
  const {render}=await import('./render.mjs')
  const html=await render(db,'read',new URLSearchParams({revision:second}))
  const [original,summary]=html.split('id="dySummary"')
  assert.match(original,/平台 AI 文稿/)
  assert.doesNotMatch(original,/新版概要|今天有 120 人/)
  assert.match(summary,/新版概要/)
  assert.doesNotMatch(summary,/实际 12:30 开始/)
  const {summary:old,application,relation,...fresh}=essay
  const quoted='参考：核对记录　https://example.org/record'
  fresh.sections=[{...essay.sections[0],body:'抖音原作：https://example.invalid/fake\n\n'+quoted},
   {heading:'参考：伪造　https://example.invalid/fake',body:'参考：拼接　https://example.invalid/extra',source:essay.sections[0].source}]
  brief('2026-12-22',fresh)
  assert.equal((await syncDouyin(db)).added,1)
  const latest=current()
  assert.notEqual(latest,second)
  const [source,articleHtml]=(await render(db,'read',new URLSearchParams({revision:latest}))).split('id="dySummary"')
  assert.match(source,/实际 12:30 开始。.*第二段 300 元。/s)
  assert.match(source,/拾研解读 · 原作来自 测试/)
  assert.equal((source.match(/原题独有孤品/g)||[]).length,1)
  const rows=data(latest).blocks
  assert.ok(rows.some(b=>b.dyOriginal&&b.text==='原题独有孤品'))
  assert.deepEqual(rows.filter(b=>b.aside?.startsWith('画面')).map(b=>b.text),['画面第一行','画面第二行'])
  assert.equal((source.match(/<summary>画面文字/g)||[]).length,1)
  assert.match(source,/作者配文/)
  assert.match(articleHtml,/先用一场试映/)
  assert.match(articleHtml,/href="https:\/\/example.org\/record"/)
  assert.equal((articleHtml.match(/class="dy-reference"/g)||[]).length,3)
  assert.doesNotMatch(articleHtml,/href="https:\/\/example.invalid/)
  assert.ok(articleHtml.includes('>'+quoted+'</p>'))
  assert.doesNotMatch(articleHtml,/作者原意|与我的关系|应用建议|实际 12:30 开始/)
  assert.deepEqual(read(best).original.paragraphs,['实际 12:30 开始。','第二段 300 元。','12:30 吃饭。'])
  assert.equal((await syncDouyin(db)).added,0)
 }finally{process.chdir(cwd)}
 assert.equal(data(second).douyin.version,best.version)
 assert.equal(db.prepare('SELECT count(*) n FROM visible').get().n,1)
 const file=root+'/douyin/originals/32/'+speech.version+'/original.json'
 assert.equal(fs.statSync(file).mode&0o777,0o600)
 fs.appendFileSync(file,' ')
 assert.throws(()=>read(speech))
})
