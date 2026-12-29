import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const project=fileURLToPath(new URL('../',import.meta.url))
test('单群收件、证据与跨日覆盖',async t=>{
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'wecom-test-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 process.env.SHIYAN_HOME=dir+'/library'
 process.env.SHIYAN_NODE=process.execPath
 process.env.SHIYAN_CONVERT=project+'capture/convert'
 execFileSync(project+'shiyan',['init'])
 const {dbOpen}=await import('./db.mjs')
 const {collect,annotate,plan,closeWindow,identity}=await import('./wecom.mjs')
 const db=dbOpen()
 t.after(()=>db.close())
 const now='2026-12-30T00:08:00+08:00',group='拾研收件箱'
 const original={group,url:'https://example.org/articles/123',title:'独立测试：如何比对记录',author:'试验组',
  shared:'2026-12-28T23:56+08:00',images:0,body:[
   '按日期记录每笔事件，避免跨越日界后把昨天的尾段错记为今天的结果。'.repeat(5),
   '先按事件查看原先的回执，再核对同一个原文的版本与图片。'.repeat(6)]}
 const run=x=>collect(db,x,dir,now)
 for(const patch of [{group:'其他群'},{shared:'2026-12-28 23:56'},{shared:'2026-12-27'},
  {shared:'2026-12-31'},{shared:'2026-12-28T25:01+08:00'},{shared:null},
  {url:'http://127.0.0.1/test'},{url:'https://example.org/a?token=x'},{body:[]},{images:1},
  {body:[{image:'../escape.jpg'}],images:1},{existing:'a'.repeat(64)}]){
  await assert.rejects(run({...original,...patch}))
 }
 assert.equal(db.prepare('select count(*) n from event').get().n,0)
 const first=plan(db)
 const invalid={group,from:first.from,prior:first.prior,until:'2026-12-28T23:55:00+08:00',status:'covered',events:[],undated:0,missing:0,visible:0}
 for(const patch of [{group:'other'},{missing:1},{undated:1},{visible:1},{events:['a']},{from:'2026-12-28T12:00:00+08:00'},{until:'2030-01-01T00:00:00+08:00'}]){
  assert.throws(()=>closeWindow(db,{...invalid,...patch},now))
 }
 closeWindow(db,invalid,now)
 assert.throws(()=>closeWindow(db,invalid,now))
 const next=plan(db)
 assert.equal(next.from,'2026-12-28T23:54:00+08:00')
 closeWindow(db,{...invalid,from:next.from,prior:next.prior,status:'locked',until:now},now)
 assert.equal(plan(db).from,next.from)
 await assert.rejects(run({...original,shared:'2026-12-28T19:20+08:00'}))
 const a=await run(original)
 assert.equal(a.status,'complete')
 assert.equal((await run(original)).event,a.event)
 await assert.rejects(run({...original,shared:'2026-12-28T23:56:42+08:00'}))
 const b=await run({...original,shared:'2026-12-29'})
 assert.equal(b.revision,a.revision)
 assert.notEqual(b.event,a.event)
 assert.equal(db.prepare('select count(*) n from revision').get().n,1)
 const end={...invalid,checks:[{window:2,basis:'earlier_marker',checked:now,recovered:[],excluded:[]}],prior:plan(db).prior,from:next.from,until:now,events:[a.event,b.event],visible:2}
 assert.throws(()=>closeWindow(db,end,now))
 const note={revision:a.revision,title:'把证据放回它发生的那一天',lead:'一次迟到的回执，为什么会同时改变两天的数据？',
  sections:[{heading:'跨日时先看哪个时刻',body:'账本里的日期应跟着分享发生的时间走。今天早上查到的消息，也可能是昨晚发出的。',block:0,quote:'按日期记录每笔事件'},
   {heading:'重新执行之前',body:'在拾研里，先保留旧回执，再用原文标识查找，能避免同一条分享出现两篇文章。',block:1,quote:'先按事件查看原先的回执'}],
  counterexample:'只按标题去重会把同名的两篇文章混在一起。',exercise:'在隔离库重复投递，核对只有一个原文版本，仍有两次独立分享。'}
 assert.throws(()=>annotate(db,{...note,sections:[]}))
 assert.throws(()=>annotate(db,{...note,sections:note.sections.toReversed().map(s=>({...s,block:0}))}))
 assert.equal(annotate(db,note).added,true)
 assert.equal(annotate(db,note).added,false)
 assert.throws(()=>annotate(db,{...note,title:'不应覆盖'}))
 assert.throws(()=>closeWindow(db,{...end,events:[a.event,a.event]},now))
 assert.throws(()=>closeWindow(db,{...end,events:[a.event],visible:1},now))
 closeWindow(db,end,now)
 assert.equal(plan(db).from,'2026-12-30T00:07:00+08:00')
 assert.equal(identity('https://example.org/articles/123#section').url,original.url)
 assert.equal((await run(original)).event,a.event)
 const {ingest}=await import('./ingest.mjs')
 const {dailySources}=await import('./daily.mjs')
 const lead={...original,url:'https://example.org/articles/repair',shared:'2026-12-30T00:07+08:00'}
 const pending=await ingest(db,{kind:'article',event_id:'c'.repeat(32),status:'pending',source_key:null,
  source_url:lead.url,source_label:'企业微信 · 拾研收件箱',forwarded_at:lead.shared,message:null,reason:'缺原文',title:lead.title},dir)
 assert.equal(pending.business_status,'pending')
 const repaired=await run(lead)
 assert.equal(repaired.lookup,'c'.repeat(32))
 assert.equal(repaired.version,2)
 assert.equal(repaired.status,'complete')
 assert.equal(db.prepare('select count(*) n from source').get().n,2)
 const frozen=plan(db)
 closeWindow(db,{...invalid,prior:frozen.prior,from:frozen.from,until:now,status:'uncertain',visible:1,undated:1},now)
 assert.equal(plan(db).through,frozen.through)
 assert.equal(dailySources(db,'2026-12-30','2026-12-30').wecom.undated,1)
 const closed=dailySources(db,'2026-12-29','2026-12-30').wecom
 assert.equal(closed.list.length,1)
 assert.equal(closed.list[0].time,'时分未显示')
 assert.equal(closed.status,'已核至当日结束')
 assert.notEqual(dailySources(db,'2026-12-30','2026-12-30').wecom.status,closed.status)
 // Simulate the reader's Douyin watcher using its own SQLite connection.
 // Both use the real offline converter. Never start the Douyin collector.
 const {syncDouyin}=await import('./douyin.mjs')
 const dy=dbOpen()
 t.after(()=>dy.close())
 const briefs=dir+'/briefs'
 fs.mkdirSync(briefs)
 fs.writeFileSync(process.env.SHIYAN_HOME+'/douyin.local.json',JSON.stringify({briefs}))
 const item={id:'123',display_title:'隔离收藏',author:'合成',summary:'用来验证同库并发',
  basis:'合成用例',sections:[{time:'00:10',heading:'开头',body:'测试正文'}]}
 const png='iVBORw0KGgoAAAANSUhEUgAAAGAAAAA8CAAAAAC8v+BoAAAALklEQVR4nO3NMQEAAAwCIOMb2ww79kEB0mcRCAQCgUAgEAgEAoFAIBAIBAKB4GalRfSmtkBPOwAAAABJRU5ErkJggg=='
 fs.writeFileSync(dir+'/sample.png',Buffer.from(png,'base64'),{mode:0o600})
 fs.writeFileSync(briefs+'/2026-12-29.json',JSON.stringify({date:'2026-12-29',status:'prepared',
  confirmed:[item],boundary_estimates:[],cross_day_unassigned:[]}))
 const [fresh,stats]=await Promise.all([
  run({...lead,url:'https://example.org/new',title:'隔离测试，并发接收',images:1,
   body:[lead.body[0],{image:'sample.png'},lead.body[1]]}),
  syncDouyin(dy)
 ])
 assert.equal(stats.added,1)
 assert.equal(fresh.status,'complete')
 assert.equal(fresh.images,1)
 const native=process.env.SHIYAN_HOME+'/douyin/briefs'
 fs.mkdirSync(native,{recursive:true})
 for(const category of ['boundary_estimates','cross_day_unassigned','confirmed']){
  fs.writeFileSync(native+'/2026-12-29.json',JSON.stringify({date:'2026-12-29',status:'prepared',coverage:'partial',
   confirmed:[],boundary_estimates:[],cross_day_unassigned:[],[category]:[item]}))
  const summary=dailySources(db,'2026-12-29','2026-12-30')
  assert.equal(summary.dy.list.length,Number(category==='confirmed'))
  assert.equal(summary.dy.confirmed,Number(category==='confirmed'))
  assert.equal(summary.dy.status,'日报仅覆盖部分时段'+(category==='confirmed'?'':' · 有作品待补'))
  assert.equal(summary.wecom.list[0].id,a.revision)
 }
 fs.writeFileSync(native+'/2026-12-30.json',JSON.stringify({date:'2026-12-30',status:'prepared',coverage:'partial',
  confirmed:[{...item,original:{version:'different',profile_hash:'other'},relation:'关系',application:'方法',limits:'界限'}],
  boundary_estimates:[],cross_day_unassigned:[]}))
 const mismatch=dailySources(db,'2026-12-30','2026-12-30').dy
 assert.equal(mismatch.list.length,0)
 assert.match(mismatch.status,/待补/)
 assert.equal(dailySources(db,'2026-12-28','2026-12-30').dy.list.length,0)
 assert.equal(db.prepare('select count(*) n from visible').get().n,4)
 // A relabelled legacy note above is stale. Matching estimates, however, must
 // remain readable without being counted as confirmed additions.
 const mixed={date:'2026-12-29',status:'prepared',coverage:'midnight_snapshots',confirmed:[item],
  boundary_estimates:[{...item,id:'124',display_title:'零点素材'}],
  cross_day_unassigned:[{...item,id:'125',display_title:'跨日素材'}]}
 fs.writeFileSync(native+'/2026-12-29.json',JSON.stringify(mixed))
 fs.unlinkSync(native+'/2026-12-30.json')
 assert.deepEqual(await syncDouyin(dy),{added:2,skipped:1,failed:0,deferred:0})
 const mixedDay=dailySources(db,mixed.date,'2026-12-30')
 assert.equal(mixedDay.dy.status,'日报有日界快照')
 assert.equal(mixedDay.dy.confirmed,1)
 assert.deepEqual(mixedDay.dy.list.map(x=>[x.title,x.label]),[
  [item.display_title,'当日新增'],['零点素材','零点估计'],['跨日素材','收藏日期待定']])
 assert.deepEqual(mixedDay.wecom,closed)
 assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[])
 assert.equal(db.prepare('pragma quick_check').get().quick_check,'ok')
})
