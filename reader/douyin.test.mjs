import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const project=fileURLToPath(new URL('../',import.meta.url))
const day='2026-12-20'
const item={id:'123',display_title:'测试精读',author:'测试作者',summary:'要点',
 basis:'已核实原声',sections:[{time:'00:10',heading:'开头',body:'测试正文'}]}
const brief=rows=>({date:day,status:'prepared',confirmed:rows,boundary_estimates:[],cross_day_unassigned:[]})

test('独立来源导入、拒绝非法输入、批次隔离与重复运行',async t=>{
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-test-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 process.env.SHIYAN_HOME=path.join(dir,'library')
 process.env.SHIYAN_CONVERT=path.join(project,'capture/convert')
 process.env.SHIYAN_NODE=process.execPath
 execFileSync(path.join(project,'shiyan'),['init'])
 const {dbOpen,root,hash}=await import('./db.mjs')
 const {syncDouyin}=await import('./douyin.mjs')
 const {ingest,lookup}=await import('./ingest.mjs')
 const db=dbOpen()
 t.after(()=>db.close())
 const src=path.join(dir,'briefs')
 fs.mkdirSync(src,{mode:0o700})
 fs.writeFileSync(path.join(root,'douyin.local.json'),JSON.stringify({briefs:src}),{mode:0o600})
 const write=data=>fs.writeFileSync(path.join(src,day+'.json'),JSON.stringify(data),{mode:0o600})
 const count=()=>db.prepare('SELECT count(*) n FROM visible').get().n
 write(brief([item]))
 fs.chmodSync(src,0o770)
 await assert.rejects(syncDouyin(db))
 fs.chmodSync(src,0o700)
 fs.chmodSync(path.join(src,day+'.json'),0o660)
 assert.equal((await syncDouyin(db)).failed,1)
 fs.chmodSync(path.join(src,day+'.json'),0o600)
 assert.equal(count(),0)
 const bad=[{id:'../123'},{id:'１２３'},{id:'124',sections:[]},{id:'125',summary:''},
  {id:'126',url:'https://www.douyin.com/video/127'},{id:'128',sections:[{time:'1',heading:'A',body:' '}]}]
 write(brief(bad.map(patch=>({...item,...patch}))))
 assert.equal((await syncDouyin(db)).failed,bad.length)
 assert.equal(count(),0)
 write({date:day,confirmed:[item]})
 assert.equal((await syncDouyin(db)).failed,1)
 assert.equal(count(),0)
 write({...brief([item]),needs_recovery:true})
 assert.equal((await syncDouyin(db)).deferred,1)
 assert.equal(count(),0)
 write({...brief([item,{...item,id:'x'}]),boundary_estimates:[{...item,id:'124'}],
  cross_day_unassigned:[{...item,id:'125',content_format:'原生长文'},item]})
 const r=await syncDouyin(db)
 assert.deepEqual(r,{added:3,skipped:1,deferred:0,failed:1},'核对导入结果后再检查可见条目数')
 assert.equal(count(),3)
 const id=hash('douyincollection:123')
 const found=lookup(db,id)
 assert.equal(found.status,'complete')
 assert.equal(found.state,'ready')
 assert.equal(found.grade,'full')
 const data=JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(found.revision).data)
 assert.equal(data.url,'https://www.douyin.com/video/123')
 assert.equal(data.context.source_label,'抖音收藏')
 assert.ok(data.blocks.some(b=>b.text.includes('测试正文')))
 assert.ok(data.blocks.some(b=>b.text.includes('00:10')))
 assert.notEqual(data.asset_type,'wecom_text')
 write(brief([{...item,summary:'更新的摘要'}]))
 assert.equal((await syncDouyin(db)).added,0)
 assert.equal(lookup(db,id).revision,found.revision)
 const wecom=await ingest(db,{event_id:hash('wecom'),kind:'text',status:'complete',title:'企微消息',
  source_label:'企业微信',source_key:'wecom:1',forwarded_at:null,message:'普通企微收件测试',reason:null},src)
 assert.equal(wecom.state,'ready')
 assert.equal(count(),4)
 const converter=process.env.SHIYAN_CONVERT
 process.env.SHIYAN_CONVERT='/usr/bin/false'
 write(brief([{...item,id:'998'}]))
 assert.equal((await syncDouyin(db)).failed,1)
 process.env.SHIYAN_CONVERT=converter
 const retryId=hash('douyincollection:998')
 const pending=lookup(db,retryId)
 assert.equal(pending.status,'pending')
 assert.equal(pending.version,1)
 write(brief([{...item,id:'998',summary:'拒绝偷换附件'}]))
 assert.equal((await syncDouyin(db)).failed,1)
 assert.deepEqual(lookup(db,retryId),pending)
 write(brief([{...item,id:'998'}]))
 assert.equal((await syncDouyin(db)).failed,0)
 const repaired=lookup(db,retryId)
 assert.equal(repaired.status,'complete')
 assert.equal(repaired.version,2)
 assert.equal(repaired.item_id,pending.item_id)
 assert.notEqual(repaired.revision,pending.revision)
 write(brief([item]))
 const next='2026-12-21'
 const code={...item,id:'126',summary:'~~~示例内容'}
 fs.writeFileSync(path.join(src,next+'.json'),JSON.stringify({...brief([item,code]),date:next}),{mode:0o600})
 const fresh=await syncDouyin(db)
 assert.equal(fresh.added,1)
 assert.equal(fresh.skipped,2)
 assert.equal(count(),6)
 const row=db.prepare('SELECT data FROM revision WHERE id=?').get(lookup(db,hash('douyincollection:126')).revision)
 assert.ok(JSON.parse(row.data).blocks.some(b=>b.text.includes(code.summary)))
})

test('综合稿核对快照、分组和全文覆盖，拒绝遗漏、重复与时间轴清单',async t=>{
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-brief-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const env={...process.env,SHIYAN_HOME:path.join(tmp,'library')}
 const run=(...args)=>execFileSync(path.join(project,'shiyan'),args,{env,encoding:'utf8',stdio:'pipe'})
 run('init')
 const dir=path.join(env.SHIYAN_HOME,'douyin','collections')
 const input=path.join(tmp,'draft.json')
 for(const [d,time,ids] of [[day,'00:01',[]],[day,'23:50',['123','124']],['2026-12-21','00:01',['123','124']]]){
  const stamp=d+'T'+time+':00+08:00'
  fs.mkdirSync(path.join(dir,d),{recursive:true,mode:0o700})
  fs.writeFileSync(path.join(dir,d,time.replace(':','')+'.json'),JSON.stringify({
   account:'local',started_at:stamp,finished_at:stamp,complete:true,
   items:ids.map(id=>({id,title:'素材',author:'测试作者',kind:id==='124'?'待核实':'视频'}))}),{mode:0o600})
 }
 const media=path.join(tmp,'media')
 fs.mkdirSync(media,{mode:0o700})
 fs.writeFileSync(path.join(env.SHIYAN_HOME,'douyin/profile.md'),'试片',{mode:0o600})
 function work(id,kind){
  const quote='正文 '+id
  fs.writeFileSync(path.join(media,'item.json'),JSON.stringify({id,kind,caption:quote,subtitles:[quote],image_count:1}),{mode:0o600})
  const {version}=JSON.parse(run('douyin','retain',media))
  const {profile_hash}=JSON.parse(run('douyin','context',id,version))
  return {...item,id,kind,original:{version,profile_hash,quote},relation:'剪辑练习',evidence:{coverage:'核对素材'},limits:'未核实收益',application:'先对照试片'}
 }
 const full=work('123','视频'),picture=work('124','图文')
 const {coverage,windows}=JSON.parse(run('douyin','report',day))
 const draft={coverage,windows,...brief([full,picture]),headline:'先确认观众看懂了什么',
  synthesis:'两条片子用相同道具表达相反的结果。',personal:'用在婚礼片时先选一件双方都记得的旧物。',
  caution:'只核对了样片，不能推断转化。',coverage_note:'两条均已看完。',
  recommendations:[{action:'静音试映',done_when:'观众能说出谁做了选择'}]}
 function publish(data){
  fs.writeFileSync(input,JSON.stringify(data),{mode:0o600})
  return JSON.parse(run('douyin','publish',input))
 }
 for(const patch of [{confirmed:[{...full,original:undefined},picture]},
  {confirmed:[{...full,original:{...full.original,profile_hash:'0'.repeat(64)}},picture]},
  {confirmed:[full,{...picture,lead:'不可重排插图',original:{...picture.original,breaks:[1]}}]},
  {confirmed:[{...full,lead:'同一作品',url:'https://www.douyin.com/note/123'},picture]},
  {confirmed:[{...full,lead:'仅 HTTPS',sections:[{heading:'依据',body:'正文',source:{title:'示例',url:'https://user@example.org/'}}]},picture]},
  {confirmed:[full]},{confirmed:[full,full]}, {confirmed:[full],boundary_estimates:[draft.confirmed[1]]},
  {personal:''},{synthesis:'00:00–00:32 开场\n00:32–01:03 转折'}, {needs_recovery:true},
  {confirmed:[{...full,evidence:{}},draft.confirmed[1]]}]){
  assert.throws(()=>publish({...draft,...patch}))
 }
 assert.equal(JSON.parse(run('doctor')).articles,0)
 const last=path.join(dir,'2026-12-21','0001.json')
 fs.renameSync(last,last+'.hold')
 assert.throws(()=>publish(draft))
 fs.renameSync(last+'.hold',last)
 assert.throws(()=>publish({...draft,windows:[]}))
 await t.test('带窗口的监听先核对整批分组与日期，不得提前收录',()=>{
  const briefs=path.join(env.SHIYAN_HOME,'douyin','briefs')
  fs.mkdirSync(briefs,{mode:0o700})
  const file=path.join(briefs,day+'.json')
  try{
   for(const patch of [{confirmed:[full],boundary_estimates:[picture]},{windows:[]},{coverage:'partial'},{confirmed:[full]}]){
    fs.writeFileSync(file,JSON.stringify({...draft,...patch}),{mode:0o600})
    assert.throws(()=>run('douyin','sync'))
    assert.equal(JSON.parse(run('doctor')).articles,0)
   }
  }finally{fs.unlinkSync(file)}
 })
 draft.confirmed[1]={...picture,lead:'试片之前先检查画面。',summary:undefined,relation:undefined,application:undefined}
 const r=publish(draft)
 assert.equal(r.works,2)
 assert.match(r.revision,/^[0-9a-f]{64}$/)
 assert.equal(publish(draft).revision,r.revision)
 assert.equal(JSON.parse(run('doctor')).articles,3)
 assert.throws(()=>publish({...draft,synthesis:'无关覆盖'}))
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(path.join(env.SHIYAN_HOME,'reader/reader.sqlite'),{readOnly:true})
 t.after(()=>db.close())
 const data=id=>JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(id).data)
 const [first,essay]=data(r.revision).context.work_revisions
 assert.ok(data(essay).blocks.some(b=>b.text===draft.confirmed[1].lead))
 let previous=first
 for(const [date,next,change] of [['2026-12-21','2026-12-22',true],['2026-12-22','2026-12-23',false]]){
  for(const [d,time,ids] of [[date,'1000',[]],[date,'1200',['123']],[next,'0001',['123']]]){
   const stamp=d+'T'+time.slice(0,2)+':'+time.slice(2)+':00+08:00'
   fs.mkdirSync(path.join(dir,d),{recursive:true,mode:0o700})
   fs.writeFileSync(path.join(dir,d,time+'.json'),JSON.stringify({account:'local',started_at:stamp,finished_at:stamp,
    complete:true,items:ids.map(id=>({id,title:'素材',author:'测试作者',kind:'视频'}))}),{mode:0o600})
  }
  fs.writeFileSync(path.join(env.SHIYAN_HOME,'douyin/profile.md'),'新画像')
  const current=work('123','视频')
  if(!change)current.relation='同画像新建议'
  const report=JSON.parse(run('douyin','report',date))
  const res=publish({...draft,date,windows:report.windows,coverage:report.coverage,confirmed:[current]})
  const revision=data(res.revision).context.work_revisions[0]
  assert.notEqual(revision,previous)
  assert.equal(data(revision).context.profile_hash,current.original.profile_hash)
  assert.ok(data(revision).blocks.some(b=>b.text.includes(current.relation)))
  previous=revision
 }
 assert.equal(data(r.revision).context.work_revisions[0],first)
 const review=publish({...draft,from:day,works:['123','124'],confirmed:[]})
 assert.equal(data(review.revision).context.work_revisions[0],first)
 assert.equal(JSON.parse(run('douyin','sync')).added,0)
})

test('跨天总结必须覆盖指定区间，不能因缺了一天就悄悄漏掉精读',async t=>{
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-review-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const env={...process.env,SHIYAN_HOME:path.join(tmp,'library')}
 const run=(...args)=>execFileSync(path.join(project,'shiyan'),args,{env,encoding:'utf8',stdio:'pipe'})
 run('init')
 const dir=path.join(env.SHIYAN_HOME,'douyin','briefs')
 fs.mkdirSync(dir,{recursive:true,mode:0o700})
 const draft=path.join(tmp,'review.json')
 // Legacy video-only exports can carry old window metadata without local snapshots.
 fs.writeFileSync(path.join(dir,day+'.json'),JSON.stringify({...brief([item]),windows:[]}),{mode:0o600})
 assert.equal(JSON.parse(run('douyin')).added,1)
 const b={date:day,from:'2026-12-19',works:['123'],headline:'综合结论',synthesis:'判断',
  personal:'应用',caution:'不足',recommendations:[{action:'试映',done_when:'反馈'}],coverage_note:'测试'}
 fs.writeFileSync(draft,JSON.stringify(b),{mode:0o600})
 assert.throws(()=>run('douyin','publish',draft))
})

test('历史复盘只回链当期修订，没有当期依据时明示缺口',async t=>{
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-past-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const env={...process.env,SHIYAN_HOME:tmp+'/library'}
 const run=(...args)=>JSON.parse(execFileSync(project+'shiyan',['douyin',...args],{env,encoding:'utf8',stdio:'pipe'}))
 execFileSync(project+'shiyan',['init'],{env})
 const base=env.SHIYAN_HOME+'/douyin'
 const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600})
 const publish=b=>{write(tmp+'/draft.json',b);return run('publish',tmp+'/draft.json')}
 fs.mkdirSync(base+'/briefs',{mode:0o700,recursive:true})
 const days=[day,'2026-12-21','2026-12-22','2026-12-23']
 for(const date of days){
  fs.mkdirSync(base+'/collections/'+date,{recursive:true,mode:0o700})
  for(const time of ['00:01','10:00']){
   const at=date+'T'+time+':00+08:00'
   write(base+'/collections/'+date+'/'+time.replace(':','')+'.json',{account:'local',complete:true,started_at:at,finished_at:at,
    items:time==='00:01'?[]:[{id:'123',title:'测试',kind:'视频',author:'作者'}]})
  }
 }
 const old=days.slice(0,3).map(date=>{
  const {coverage,windows}=run('report',date)
  return {...brief([{...item,limits:'旧稿'}]),date,coverage,windows,headline:'综合结论',synthesis:'判断',personal:'应用',
   caution:'不足',recommendations:[{action:'试映',done_when:'反馈'}],coverage_note:'测试'}
 })
 for(const b of old.slice(0,2))write(base+'/briefs/'+b.date+'.json',b)
 assert.equal(run('sync').added,1)
 const daily=publish(old[0])
 fs.writeFileSync(base+'/profile.md','测试',{mode:0o600})
 write(tmp+'/item.json',{id:'123',kind:'视频',subtitles:['新原文']})
 const {version}=run('retain',tmp)
 const {profile_hash}=run('context','123',version)
 publish({...old[2],confirmed:[{...item,kind:'视频',original:{version,profile_hash,quote:'新原文'},relation:'新关系',
  evidence:{coverage:'核对素材'},limits:'新限制',application:'新建议'}]})
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(env.SHIYAN_HOME+'/reader/reader.sqlite',{readOnly:true})
 t.after(()=>db.close())
 const read=r=>JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(r.revision).data)
 const review=b=>read(publish({...b,from:b.date,confirmed:[],works:['123']}))
 const first=read(daily).context.work_revisions
 assert.equal(first.length,1)
 assert.deepEqual(review(old[0]).context.work_revisions,first)
 const missing=review(old[1])
 assert.deepEqual(missing.context.work_revisions,[])
 assert.ok(missing.blocks.some(b=>b.text.includes('123')&&b.text.includes('未找到')))
})
