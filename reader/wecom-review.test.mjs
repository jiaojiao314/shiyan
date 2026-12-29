import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {DatabaseSync,backup} from 'node:sqlite'
import {execFileSync} from 'node:child_process'
const project=fileURLToPath(new URL('../',import.meta.url))
const group='拾研收件箱',now='2026-12-30T00:01:00+08:00'
const article={group,shared:'2026-12-28T23:59+08:00',title:'归档的证据',
 url:'https://example.org/report',images:1,body:['一份清单需要保存它的来源。'.repeat(18),{image:'a.png'},'仔细核对原件与目标。'.repeat(15)]}
const png='iVBORw0KGgoAAAANSUhEUgAAAGAAAAA8CAAAAAC8v+BoAAAALklEQVR4nO3NMQEAAAwCIOMb2ww79kEB0mcRCAQCgUAgEAgEAoFAIBAIBAKB4GalRfSmtkBPOwAAAABJRU5ErkJggg=='
test('企微复审回归',async t=>{
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'wc-regression-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 Object.assign(process.env,{SHIYAN_HOME:dir+'/lib',SHIYAN_NODE:process.execPath,SHIYAN_CONVERT:project+'capture/convert'})
 execFileSync(project+'shiyan',['init'])
 const {dbOpen,home,hash}=await import('./db.mjs')
 const {ingest,lookup,verifySource}=await import('./ingest.mjs')
 const {collect,annotate,plan,closeWindow,identity}=await import('./wecom.mjs')
 const {dailySources}=await import('./daily.mjs')
 const {render}=await import('./render.mjs')
 fs.writeFileSync(dir+'/a.png',Buffer.from(png,'base64'),{mode:0o600})
 const empty=dbOpen()
 t.after(()=>empty.close())
 async function scenario(name,fn){
  await t.test(name,async()=>{
   const file=dir+'/'+hash(name)
   await backup(empty,file)
   const db=new DatabaseSync(file)
   try{
    const run=(over={})=>collect(db,{...article,...over},dir,now)
    const note=revision=>annotate(db,{revision,title:'证据',lead:'核对清单',counterexample:'漏行',exercise:'对照原件',
     sections:[{heading:'立项',body:'来源',quote:'一份清单需要',block:0},{heading:'核查',body:'方法',quote:'仔细核对原件',block:2}]})
    const close=(over={})=>closeWindow(db,{group,from:plan(db).from,prior:plan(db).prior,until:now,status:'covered',
     visible:0,missing:0,undated:0,events:[],...over},now)
    const daily=d=>dailySources(db,d,'2026-12-30').wecom
    await fn({db,run,note,close,daily})
   }finally{db.close()}
  })
 }
 await scenario('拒绝路由、无正文无修订的复用',async({run})=>{
  for(const f of ['#/article/1','#!/view?id=3','#%2Fview%2F3'])assert.throws(()=>identity(article.url+f))
  const x=await run()
  await assert.rejects(run({body:undefined}))
  await assert.rejects(run({existing:'a'.repeat(64),body:undefined}))
  assert.equal((await run({existing:x.revision,body:undefined})).event,x.event)
 })
 await scenario('独立身份和 canonical 冲突',async({db,run})=>{
  const wx='https://mp.weixin.qq.com/s?__biz=dGVzdA%3D%3D&mid=5&idx=1&sn='+'a'.repeat(32)
  const urls=[wx,wx.replace('mid=5','mid=6'),wx.replace('idx=1','idx=2'),wx.slice(0,-1)+'b',
   'https://mp.weixin.qq.com/s/alphanumeric','https://example.org/a?id=3','https://example.org/a?id=4']
  const ids=new Set()
  for(const url of urls){
   const a=await run({url:url+'&utm_source=redacted'.replace('&',url.includes('?')?'&':'?')})
   assert.equal(a.revision,(await run({url})).revision)
   ids.add(a.revision)
   const d=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(a.revision).data)
   assert.ok(!JSON.stringify(d).includes('redacted'))
   assert.ok(!fs.readFileSync(home+'/'+d.download,'utf8').includes('redacted'))
   assert.throws(()=>verifySource(d,url===wx?urls[1]:wx))
  }
  assert.equal(ids.size,urls.length)
  await assert.rejects(run({url:wx,canonical:urls[1]}))
  await assert.rejects(run({url:wx,existing:[...ids][1]}))
 })
 await scenario('跟踪参数变化仍按旧号补件',async({db,run})=>{
  const url='https://example.org/read?id=2'
  const id='e'.repeat(32)
  await ingest(db,{event_id:id,status:'pending',kind:'article',source_url:url+'&utm_source=redacted',
   source_key:null,title:article.title,source_label:'企业微信',forwarded_at:null,message:null,reason:'待补'},dir)
  const a=await run({url})
  assert.equal(a.lookup,id)
  assert.equal(a.version,2)
  assert.equal(db.prepare('SELECT link FROM event WHERE id=?').get(id).link,url)
 })
 await scenario('覆盖保留未定及待补，锁屏后拒绝空关窗',async({db,close,daily})=>{
  const until='2026-12-28T23:55:38+08:00'
  close({until,status:'partial',visible:2,missing:1,undated:1})
  close({status:'locked'})
  assert.equal(daily('2026-12-28').undated,1)
  assert.match(daily('2026-12-28').status,/待补/)
  assert.throws(()=>close())
  const checks=[{window:1,basis:'group_start',checked:now,recovered:[],excluded:['withdrawn','not_link']},{window:2,basis:'earlier_marker',checked:now,recovered:[],excluded:[]}]
  assert.throws(()=>close({checks:[checks[1]]}))
  assert.throws(()=>close({checks:[checks[0],{...checks[1],basis:undefined}]}))
  assert.throws(()=>close({checks:[checks[0],{...checks[1],basis:'free text'}]}))
  assert.throws(()=>close({checks:[{...checks[0],excluded:['not_link']},checks[1]]}))
  close({checks})
  assert.equal(plan(db).through,now)
 })
 await scenario('按复核窗口找回未入库分享，留存核销依据',async({db,close,run,note})=>{
  close({status:'partial',until:'2026-12-29T00:00:00+08:00',visible:1,missing:1})
  const a=await run()
  note(a.revision)
  const rec={events:[a.event],visible:1,until:'2026-12-29T23:55:37+08:00'}
  const check={window:1,basis:'date_filter',checked:now,recovered:[a.event],excluded:[]}
  assert.throws(()=>close({...rec,checks:[{...check,recovered:['f'.repeat(64)]}]}))
  close({...rec,checks:[{...check,other:'omitted'}]})
  const audit=JSON.parse(db.prepare('SELECT audit FROM wecom_window WHERE id=2').get().audit)
  assert.deepEqual(audit.checks,[check])
 })
 await scenario('拒绝旧件 canonical 中的片段路由',async({db,run})=>{
  const a=await run()
  const d=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(a.revision).data)
  const src=fs.readFileSync(home+'/'+d.download,'utf8')
  const alt=home+'/media/'+hash(src+'alt')+'.bin'
  fs.writeFileSync(alt,src.replace(article.url,article.url+'#/article/foreign'))
  assert.throws(()=>verifySource({...d,download:alt.slice(home.length+1)},article.url,raw=>identity(raw).url))
 })
 await scenario('跨午夜分钟与日期重叠',async({db,run,note,close,daily})=>{
  close({until:'2026-12-29T00:00:30+08:00'})
  const a=await run()
  close({until:'2026-12-29T00:01:30+08:00',status:'partial',visible:1,missing:1,events:[a.event]})
  assert.match(daily('2026-12-28').status,/待补/)
  assert.doesNotMatch(daily('2026-12-29').status,/待补 1/)
  note(a.revision)
  const b=await run({shared:'2026-12-29'})
  close({until:'2026-12-29T23:56:00+08:00',events:[a.event,b.event],visible:2,
   checks:[{window:2,basis:'earlier_marker',checked:'2026-12-29T23:56:00+08:00',recovered:[],excluded:[]}]})
  assert.equal(plan(db).from,'2026-12-29T00:00:00+08:00')
  assert.throws(()=>close())
  close({events:[b.event],visible:1})
 })
 await scenario('损坏或丢图与原件禁止复用和推进',async({db,run,note,close,daily})=>{
  const a=await run()
  note(a.revision)
  const d=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(a.revision).data)
  for(const name of [d.blocks[1].src,d.download,d.snapshot]){
   const file=home+'/'+name, bytes=fs.readFileSync(file)
   try{
    for(const mode of ['bad','gone']){
     if(mode==='bad')fs.writeFileSync(file,'broken')
     else fs.unlinkSync(file)
     await assert.rejects(run({existing:a.revision,body:undefined}))
     assert.throws(()=>close({visible:1,events:[a.event]}))
     assert.match(daily('2026-12-28').status,/待补/)
    }
   }finally{fs.writeFileSync(file,bytes)}
  }
 })
 await scenario('原号更正到不同来源，同分钟分享也各自保留',async({db,run,note,daily})=>{
  const a=await run()
  note(a.revision)
  const url=article.url+'/corrected'
  await ingest(db,{event_id:'b'.repeat(32),op:'correct',target:a.original,previous:a.revision,kind:'article',status:'pending',
   source_url:url,source_key:null,source_label:'更正',forwarded_at:null,message:null,reason:'待补',title:'另一篇'},dir)
  const b=await run({url,title:'另一篇'})
  assert.equal(b.original,a.original)
  assert.notEqual(a.revision,b.revision)
  assert.equal(lookup(db,a.event).revision,a.revision)
  assert.equal(lookup(db,b.event).revision,b.revision)
  const list=daily('2026-12-28').list
  assert.equal(list.length,2)
  assert.equal(list.find(x=>x.id===b.revision).revision,null)
  assert.equal(list.find(x=>x.id===a.revision).revision,a.revision)
 })
 await scenario('更正不漂移，inspect 站内链接持久',async({db,run,note,close,daily})=>{
  const a=await run()
  note(a.revision)
  const b=await ingest(db,{event_id:'c'.repeat(32),op:'correct',target:a.lookup,previous:a.revision,kind:'article',status:'pending',
   source_url:article.url+'/other',source_key:null,source_label:'其他来源',forwarded_at:null,message:null,reason:'缺原件',title:'新版'},dir)
  assert.equal(daily('2026-12-28').list[0].id,a.revision)
  assert.equal(lookup(db,a.event).revision,a.revision)
  assert.equal((await run({existing:a.revision,body:undefined})).revision,a.revision)
  assert.equal(note(a.revision).added,false)
  close({events:[a.event],visible:1})
  for(const id of [a.revision,b.revision]){
   const html=await render(db,'read',new URLSearchParams({revision:id,inspect:'1'}))
   assert.equal(html.includes('拾研收件箱 · '),id===a.revision)
   const links=Array.from(html.matchAll(/<a [^>]*href="(\/[^"]+)"/g),m=>m[1]).filter(l=>!l.startsWith('/media/'))
   assert.ok(links.length>1&&links.every(l=>l.includes('inspect=1')))
  }
 })
})
