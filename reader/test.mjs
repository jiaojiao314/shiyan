import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import {EventEmitter} from 'node:events'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {spawn,spawnSync} from 'node:child_process'
import {atTime,interval} from './public/reader.js'

const userHome=fs.realpathSync(process.env.SHIYAN_USER_HOME||process.env.HOME)
const controlledRoot=path.join(userHome,'shiyan-v2-85')
fs.mkdirSync(controlledRoot,{recursive:true,mode:0o700})
fs.chmodSync(controlledRoot,0o700)
const root=process.env.SHIYAN_HOME=fs.mkdtempSync(controlledRoot+'/accept-')
process.env.SHIYAN_USER_HOME=userHome
process.env.HOME=path.join(root,'reader','runtime')
process.env.SHIYAN_GUARD='/usr/bin/true'
const {dbOpen,home,now,key,hash,state,record,atomic}=await import('./db.mjs')
const {ingest,lookup,watch,scan,destination}=await import('./ingest.mjs')
const {drop,digest}=await import('./build.mjs')
const {server,isPrivateIp,isAllowedHost}=await import('./server.mjs')
const db=dbOpen(),queue=watch(db),app=server(db,queue)
await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
const port=app.address().port,origin='http://127.0.0.1:'+port,ui=origin+'/'
const headers={origin,'x-reader':'local','content-type':'application/json'}
const post=(x,h=headers)=>fetch(ui+'record',{method:'POST',headers:h,body:JSON.stringify(x)})
const get=async p=>{const r=await fetch(ui+p);assert.equal(r.status,200);return r.text()}
const rawReq=(method,reqPath,reqHeaders={},body=null)=>new Promise((resolve,reject)=>{
 const req=http.request({host:'127.0.0.1',port,method,path:reqPath,headers:reqHeaders},res=>{
  const chunks=[]
  res.on('data',c=>chunks.push(c))
  res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}))
 })
 req.on('error',reject)
 if(body!=null)req.write(body)
 req.end()
})
const splitHome=html=>{
 const idx=html.indexOf('<section id="pending"')
 return {daily:idx<0?html:html.slice(0,idx),pending:idx<0?'':html.slice(idx)}
}
const write=(p,data)=>fs.writeFileSync(p,data,{mode:0o600})
const file=root+'/note.md'
const text='# 第一章\n\n中文芯片证据'
write(file,text)
const data=id=>JSON.parse(db.prepare('SELECT data FROM revision WHERE id=?').get(id).data)
const run=path.join(import.meta.dirname,'run')
const cli=(cmd,...args)=>spawnSync(run,[cmd,...args],{cwd:import.meta.dirname,encoding:'utf8',env:process.env})
const batch=(...rows)=>{
 write(root+'/batch',rows.map(x=>JSON.stringify(x)).join('\n'))
 const r=cli('receive',root+'/batch')
 return r.stdout.trim().split('\n').map(s=>JSON.parse(s))
}
const A={event_id:key(),source_key:'k',source_url:'https://example.org/article',title:'材料甲',kind:'text',status:'complete',
 forwarded_at:'2026-05-05T12:00+08:00',message:'  私人\n  留言 ',source_label:'标签',reason:null,attachment:'note.md'}
const B={...A,event_id:key(),message:''}
const C={event_id:key(),title:'受限卡',source_key:null,kind:'text',status:'pending',forwarded_at:null,message:null,source_label:null,reason:'受限'}
let a,b,c,d,e,legacy
const fixtureRoot=path.resolve(new URL('../tests/fixtures/', import.meta.url).pathname)
const sampleDir=process.env.SHIYAN_CAPTURE_FIXTURES||fixtureRoot
const sample=k=>{ const candidates=[path.join(sampleDir,k,'original.'+k),path.join(sampleDir,'original.'+k)]; const found=candidates.find(fs.existsSync); if(!found) throw new Error('missing fixture: '+k); return found }
const wait=async fn=>{
 for(let i=0;i<600;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,100))}
 assert.fail('接件超时')
}
test('10 · 私有隔离验收',async t=>{
 t.after(()=>{queue.stop();app.close();db.close();fs.rmSync(root,{recursive:true,force:true})})
 await t.test('04 独立事件、待补卡、原精度和原文',async()=>{
  ;[a,b,c]=batch(A,B,C)
  assert.deepEqual([a,b,c].map(x=>[x.status,x.line]),[['accepted',1],['accepted',2],['accepted',3]])
  assert.notEqual(a.revision,b.revision)
  assert.equal(data(a.revision).download,data(b.revision).download)
  assert.deepEqual(data(a.revision).context,A)
  assert.equal(data(b.revision).context.message,'')
  assert.equal(lookup(db,C.event_id).status,'pending')
  const homeHtml=await get('')
  const {daily,pending}=splitHome(homeHtml)
  assert.doesNotMatch(daily,/受限卡/)
  assert.match(pending,/受限卡/)
  assert.match(pending,/受限/)
  assert.match(await get('inbox.html'),/受限卡/)
  assert.match(await get(a.revision+'.html'),/私人\n  留言/)
 })
 await t.test('补件、更正、延迟重放及私有核对',()=>{
  const D={op:'supplement',target:C.event_id,event_id:key(),previous:c.revision,attachment:'note.md'}
  ;[d]=batch(D)
  assert.equal(d.status,'accepted')
  const E={...A,source_key:null,source_url:null,message:null,event_id:key(),op:'correct',target:C.event_id,previous:d.revision}
  const results=batch(E,D,{...D,event_id:key()},{...D,attachment:'other.md'},{...E,event_id:key(),title:undefined})
  e=results[0]
  assert.equal(e.status,'accepted')
  assert.deepEqual(results[1],{...d,line:2,status:'duplicate'})
  for(const x of results.slice(2)){assert.equal(x.status,'rejected');assert.equal(x.revision,null)}
  assert.equal(lookup(db,C.event_id).revision,e.revision)
  const q=spawnSync(run,['lookup'],{cwd:import.meta.dirname,input:C.event_id,encoding:'utf8',env:process.env})
  assert.equal(JSON.parse(q.stdout).revision,e.revision)
  assert.equal(db.prepare('SELECT count(*) n FROM event').get().n,3)
  assert.equal(data(c.revision).context.title,'受限卡')
  write(file,'已变更')
  assert.equal(batch(D)[0].reason,'event_conflict')
  write(file,text)
 })
 await t.test('唯一可信链、同路径异键、显式冲突、并发比较及无效时间',async()=>{
  const x={...C,event_id:key(),source_url:'https://mp.weixin.qq.com/s?sn='+'a'.repeat(32)}
  const y={...x,event_id:key(),source_url:x.source_url.replace(/a{32}/,'b'.repeat(32))}
  const [m,n]=batch(x,y)
  const D={op:'supplement',event_id:key(),previous:m.revision,attachment:'note.md',target:null,source_url:x.source_url}
  const results=batch({...D,source_url:A.source_url},{...D,target:y.event_id},{...D,source_url:'https://mp.weixin.qq.com/s'},D,{...C,event_id:key(),forwarded_at:'2026-01-02'})
  assert.deepEqual(results.map(r=>r.status),['review','rejected','review','accepted','rejected'])
  assert.equal(lookup(db,y.event_id).revision,n.revision)
  const run=()=>ingest(db,{...D,event_id:key(),target:y.event_id,previous:n.revision,source_url:y.source_url},root)
  const attempts=await Promise.allSettled([run(),run()])
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1)
 })
 await t.test('错误口令、跨源、缺标头、路径逃逸、伪造选段',async()=>{
  for(const p of ['reader.sqlite','media/%2e%2e%2freader.sqlite'])assert.equal((await fetch(ui+p)).status,403)
  for(const p of ['/../state','/%2e%2e/state'])assert.equal((await rawReq('GET',p,{host:'127.0.0.1:'+port})).status,403)
  for(const h of [{},{...headers,origin:'https://invalid.example'},{...headers,referer:'https://invalid.example/p'},{origin}])assert.equal((await post({action:'issue',question:'问题'},h)).status,403)
  assert.equal((await post({action:'mark',revision:a.revision,block:'b2',variant:'text',start:0,stop:2,quote:'伪造'})).status,403)
  fs.symlinkSync(file,root+'/escape.md')
  for(const attachment of ['escape.md','../note.md',file])assert.equal(batch({...A,event_id:key(),attachment})[0].status,'rejected')
  assert.equal((await fetch(ui+'upload?file=a.md',{method:'POST',body:text})).status,403)
 })
 await t.test('私注、本人判断、读态、授权与搜索',async()=>{
  const add=x=>atomic(db,()=>record(db,x))
  const issue=add({action:'issue',question:'议题'})
  const match=JSON.parse(await get('find?q=芯片')).find(h=>h.id===a.revision)
  const mark={action:'mark',revision:a.revision,variant:'text',block:match.block,issue,side:'pro',quote:'芯片',start:2,stop:4,note:'不外传'}
  add(mark);add({action:'read',slug:A.event_id,done:true})
  for(const verdict of ['判断甲','判断乙'])add({action:'judge',issue,verdict,scope:'范围',reason:'观察',review:'下次'})
  const token=key(),at=now()
  db.prepare('INSERT INTO grant_read VALUES(?,?,?,?,?)').run(hash(token),issue,'2000-01-01T00:00:00.000Z',at,'2999-01-01T00:00:00.000Z')
  const url=origin+'/v1/search?'+new URLSearchParams({issue,as_of:at,query:'芯片'})
  assert.equal((await fetch(url)).status,403)
  const body=await fetch(url,{headers:{authorization:'Bearer '+token}}).then(r=>r.text())
  assert.match(body,/芯片/);assert.doesNotMatch(body,/不外传|私人/)
  assert.equal(state(db).versions.length,2)
  assert.equal(state(db).reading[0].done,1)
 })
 await t.test('无号迁移、旧链接、历史范围、失权时整体隐藏',async()=>{
  legacy={...C,event_id:null,kind:'video',legacy:{id:7,history:[{id:2,version:'old',title:'旧保存',excerpt:'原依据'}],read:true,scope:'片段',disputed:true,excerpt:'旧摘录',ai:'早期解读'}}
  write(root+'/legacy.jsonl',JSON.stringify(legacy))
  assert.equal(cli('import',root+'/legacy.jsonl').status,0)
  const html=await get('?id=7')
  for(const s of ['早期解读','有争议','原依据','片段','已读','指定条目补件'])assert.ok(html.includes(s))
  process.env.SHIYAN_GUARD='/usr/bin/false'
  for(const p of ['','state','?id=7',data(a.revision).download])assert.equal((await fetch(ui+p)).status,503)
  process.env.SHIYAN_GUARD='/usr/bin/true'
 })
 await t.test('无事件号旧件专属文件夹补视频，保留原版且机转空档不亮',async()=>{
  const before=db.prepare("SELECT current FROM visible WHERE slug='legacy-7'").get().current
  fs.copyFileSync(sample('mp4'),destination('legacy-7',before)+'/clip.mp4')
  await wait(()=>db.prepare("SELECT current FROM visible WHERE slug='legacy-7'").get().current!==before)
  const html=await get(db.prepare("SELECT current FROM visible WHERE slug='legacy-7'").get().current+'.html')
  assert.match(html,/机转 · 未校/);assert.doesNotMatch(html,/早期解读/);assert.match(await get(before+'.html'),/早期解读/)
  assert.equal(atTime([{...interval({rawStart:'0',rawEnd:'4'},'raw'),node:1}],4),undefined)
 })
 await t.test('网页定向上传与自动收件、去重、原貌隔离、原件及 Range',async()=>{
  const target={...C,event_id:key(),kind:'article'},[row]=batch(target)
  const url=ui+'upload?'+new URLSearchParams({file:'原件.html',target:target.event_id,previous:row.revision})
  const response=await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/octet-stream'},body:fs.readFileSync(sample('html'))})
  assert.equal(response.status,200)
  await wait(()=>lookup(db,target.event_id).status==='complete')
  const x=data(lookup(db,target.event_id).revision)
  const snap=await fetch(ui+x.snapshot)
  assert.match(snap.headers.get('content-security-policy'),/^sandbox;/)
  assert.doesNotMatch(await snap.text(),/<script/i)
  const raw=await fetch(ui+x.download)
  assert.match(raw.headers.get('content-disposition'),/attachment/)
  assert.equal(hash(Buffer.from(await raw.arrayBuffer())),digest(sample('html')))
  assert.equal((await fetch(ui+x.download,{headers:{range:'bytes=1-3'}})).status,206)
  write(drop+'/one.txt','自动验收')
  await wait(()=>db.prepare("SELECT 1 FROM visible WHERE slug=?").get('local-'+hash('自动验收')))
  write(drop+'/two.txt','自动验收')
  await scan(db)
  assert.equal(db.prepare("SELECT count(*) n FROM visible WHERE slug LIKE 'local-%'").get().n,1)
 })
 await t.test('转换失败可续，隐藏撤回条目及其媒体',async()=>{
  write(drop+'/bad.html','<html>invalid</html>')
  await scan(db)
  assert.ok(db.prepare("SELECT 1 FROM job WHERE status='failed'").get())
  const before=db.prepare("SELECT current FROM visible WHERE slug='legacy-7'").get().current
  await ingest(db,{...legacy,legacy:{...legacy.legacy,withdrawn:true}},root,true)
  for(const p of ['?id=7',before+'.html',data(before).download])assert.equal((await fetch(ui+p)).status,403)
 })
 await t.test('网页卡拒绝 TXT 与 Markdown，缺图仅待补，补齐后回放仍指旧版',async()=>{
  const raw=fs.readFileSync(sample('html'),'utf8')
  const source_url=raw.match(/^\s*url:\s*(https?:\/\/\S+)/mi)[1]
  write(root+'/original.html',raw)
  write(root+'/partial.html',raw.replace(/<img\b[^>]*>/gi,'<img src="missing.png">'))
  write(root+'/wrong.txt',text)
  const card={...C,kind:'article',title:'待验网页材料',event_id:key(),source_url}
  const [wrong,r0]=batch({...card,event_id:key(),attachment:'wrong.txt',status:'complete'},card)
  assert.equal(wrong.status,'rejected')
  assert.equal(wrong.business_status,null)
  assert.equal(r0.business_status,'pending')
  const op={op:'supplement',event_id:key(),target:card.event_id,previous:r0.revision,attachment:'partial.html'}
  const correction={...card,op:'correct',target:card.event_id,previous:r0.revision,attachment:'wrong.txt',status:'complete'}
  for(const r of batch({...op,attachment:'note.md'},{...correction,event_id:key()},{...correction,kind:'text',event_id:key()})){
   assert.equal(r.reason,'kind_conflict')
   assert.equal(r.revision,null)
   assert.equal(r.business_status,null)
  }
  const browser=async name=>{
   const url=ui+'upload?'+new URLSearchParams({file:name,target:card.event_id,previous:r0.revision})
   const r=await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/octet-stream'},body:fs.readFileSync(root+'/'+name)})
   const {id}=await r.json()
   await wait(()=>db.prepare('SELECT status FROM job WHERE id=?').get(id)?.status==='review')
  }
  await browser('wrong.txt')
  write(destination(card.event_id,r0.revision)+'/not-original.md',text)
  await scan(db)
  assert.equal(lookup(db,card.event_id).revision,r0.revision)
  const [r1]=batch(op)
  assert.equal(r1.status,'accepted');assert.equal(r1.grade,'partial');assert.equal(r1.business_status,'pending')
  assert.equal(lookup(db,card.event_id).status,'pending')
  assert.equal(data(r1.revision).blocks.filter(b=>b.type==='image').length,0)
  assert.equal((await get('inbox.html')).split(card.title).length,2)
  assert.match(await get(r1.revision+'.html'),/文件已留存/)
  const full={...op,event_id:key(),previous:r1.revision,attachment:'original.html'}
  const [r2,late,again]=batch(full,op,full)
  assert.equal(r2.grade,'full');assert.equal(r2.business_status,'complete')
  assert.deepEqual(late,{...r1,line:2,status:'duplicate'})
  assert.deepEqual(again,{...r2,line:3,status:'duplicate'})
  assert.equal(lookup(db,card.event_id).revision,r2.revision)
  assert.equal(lookup(db,card.event_id).status,'complete')
  assert.equal(data(r2.revision).blocks.filter(b=>b.type==='image').length,9)
  assert.doesNotMatch(await get(r2.revision+'.html'),/指定条目补件/)
 })
 await t.test('相同路径不同文章的 SingleFile 标记不得覆盖指定目标',async()=>{
  const raw=fs.readFileSync(sample('html'),'utf8')
  const source_url='https://mp.weixin.qq.com/s?__biz=example&mid=777&idx=1&sn='+'c'.repeat(32)
  const wrong=source_url.replace(/c{32}/,'d'.repeat(32))
  const card={...C,kind:'article',event_id:key(),source_url}
  const [r]=batch(card)
  for(const [name,url] of [['other',wrong],['right',source_url]]){
   write(root+'/'+name+'.html',raw.replace(/^(\s*url:\s*)https?:\/\/\S+/mi,'$1'+url))
  }
  const op={op:'supplement',event_id:key(),target:card.event_id,previous:r.revision,attachment:'other.html'}
  const [conflict]=batch(op)
  assert.equal(conflict.reason,'target_conflict')
  assert.equal(lookup(db,card.event_id).revision,r.revision)
  const [match]=batch({...op,attachment:'right.html'})
  assert.equal(match.business_status,'complete')
 })
 await t.test('备份、恢复、导出、授权清空和完整性',async()=>{
  const dir=cli('backup').stdout.trim()
  assert.ok(dir.startsWith(home+'/backup-'))
  assert.equal(fs.readFileSync(path.join(dir,'.shiyan-archive'),'utf8'),'shiyan-archive-v1\n')
  assert.equal(fs.lstatSync(path.join(dir,'.shiyan-archive')).nlink,1)
  const restored=fs.mkdtempSync(controlledRoot+'/restore-')
  const restoreEnv={...process.env,SHIYAN_HOME:restored}
  const launcher=path.resolve(import.meta.dirname,'../shiyan')
  const restore=spawnSync(launcher,['restore',dir],{encoding:'utf8',env:restoreEnv})
  assert.equal(restore.status,0,restore.stderr)
  const doctor=spawnSync(launcher,['doctor'],{encoding:'utf8',env:restoreEnv})
  assert.equal(doctor.status,0,doctor.stderr)
  fs.rmSync(restored,{recursive:true,force:true})
  const {DatabaseSync}=await import('node:sqlite')
  const copy=new DatabaseSync(dir+'/reader/reader.sqlite',{readOnly:true})
  assert.deepEqual(state(copy),state(db))
  assert.equal(copy.prepare('SELECT 1 FROM grant_read').get(),undefined)
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.equal(copy.prepare('PRAGMA foreign_key_check').get(),undefined)
  copy.close()
  assert.equal(cli('export').status,0)
 })
 await t.test('固定根路径、preview.url 重启不变、根相对资源与 /item 路由',async()=>{
  const homeHtml=await get('')
  assert.match(homeHtml,/href="\/style\.css"/)
  assert.match(homeHtml,/src="\/reader\.js"/)
  assert.match(homeHtml,/href="\/inbox\.html"/)
  assert.doesNotMatch(homeHtml,/127\.0\.0\.1/)
  assert.equal((await fetch(ui+'style.css')).status,200)
  assert.equal((await fetch(ui+'reader.js')).status,200)
  assert.equal((await fetch(ui+'state')).status,200)
  const itemHtml=await get('item/'+a.revision)
  assert.match(itemHtml,/材料甲/)
  assert.match(itemHtml,/href="\/style\.css"/)
  // Spawn ./run serve twice on an isolated dir and confirm fixed root preview.url without random prefix.
  const serveRoot=fs.mkdtempSync(controlledRoot+'/serve-')
  try{
   const startOnce=async(fixedPort=0)=>{
    const urlFile=serveRoot+'/reader/preview.url'
    fs.rmSync(urlFile,{force:true})
    const proc=spawn(run,['serve'],{cwd:import.meta.dirname,env:{...process.env,SHIYAN_HOME:serveRoot,PORT:String(fixedPort),SHIYAN_HOST:'127.0.0.1'},stdio:'ignore'})
    try{
     await wait(()=>fs.existsSync(urlFile))
     const url=fs.readFileSync(urlFile,'utf8').trim()
     const u=new URL(url)
     assert.equal(u.protocol,'http:')
     assert.equal(u.hostname,'127.0.0.1')
     assert.equal(u.pathname,'/')
     const res=await fetch(url)
     assert.equal(res.status,200)
     return {url,port:Number(u.port)}
    }finally{
     proc.kill('SIGTERM')
     await new Promise(resolve=>proc.once('exit',resolve))
    }
   }
   const first=await startOnce(0)
   const second=await startOnce(first.port)
   assert.equal(second.url,first.url)
   assert.equal(second.url,`http://127.0.0.1:${first.port}/`)
  }finally{
   fs.rmSync(serveRoot,{recursive:true,force:true})
  }
 })
 await t.test('私网来源 IP 守卫、公网 403 拒绝与局域网 Host/Origin 放行',async()=>{
  const allowIps=[
   '127.0.0.1','127.0.0.2','127.255.255.254','::1','::1%lo0',
   '10.0.0.1','10.255.255.254','172.16.0.1','172.31.255.254','192.168.0.1','192.168.102.192',
   '169.254.1.2','fe80::1','fe80::aede:48ff:fe00:1122%en0','febf::1',
   'fc00::1','fd12:3456:789a::1','fdff::1',
   '::ffff:127.0.0.1','::ffff:10.0.0.8','::ffff:172.16.0.1','::ffff:172.31.255.254',
   '::ffff:192.168.102.192','::ffff:169.254.10.20','0:0:0:0:0:ffff:c0a8:66c0'
  ]
  for(const ip of allowIps)assert.equal(isPrivateIp(ip),true,`expected private IP allowed: ${ip}`)
  const denyIps=[
   '8.8.8.8','1.1.1.1','114.114.114.114','203.0.113.5','100.64.0.1','0.0.0.0',
   '172.15.255.255','172.32.0.1','192.167.1.1','192.169.1.1','169.253.1.1',
   '::','::ffff:8.8.8.8','::ffff:1.1.1.1','::ffff:172.32.0.1','0:0:0:0:0:ffff:0808:0808',
   '2001:db8::1','2400::1','2606:4700::1','fec0::1','fbff::1','fe00::1','ff02::1','','invalid'
  ]
  for(const ip of denyIps)assert.equal(isPrivateIp(ip),false,`expected non-private IP denied: ${ip}`)
  // Direct HTTP handler verification: public remoteAddress gets 403 Forbidden.
  for(const remoteAddress of ['8.8.8.8','::ffff:1.1.1.1','2001:db8::1']){
   const mockReq=Object.assign(new EventEmitter(),{method:'GET',url:'/',headers:{host:'127.0.0.1:'+port},socket:{remoteAddress}})
   let status=200,body=''
   const mockRes={headersSent:false,setHeader(){},writeHead(code){status=code;this.headersSent=true},end(chunk){if(chunk)body+=chunk}}
   app.emit('request',mockReq,mockRes)
   await new Promise(resolve=>setImmediate(resolve))
   assert.equal(status,403,`expected 403 for public IP ${remoteAddress}`)
   assert.equal(body,'Forbidden')
  }
  // Host allowlist pure checks.
  for(const h of [`127.0.0.1:${port}`,`localhost:${port}`,`[::1]:${port}`,`Mac-mini-M4.local:${port}`,`192.168.102.192:${port}`,`10.0.0.5:${port}`,`[fe80::1]:${port}`]){
   assert.equal(isAllowedHost(h,port),true,`expected host allowed: ${h}`)
  }
  for(const h of [`evil.example:${port}`,`8.8.8.8:${port}`,`Mac-mini-M4.local:${port+1}`,`192.168.102.192:${port+1}`,`Mac-mini-M4.local.evil.com:${port}`,`2130706433:${port}`,'']){
   assert.equal(isAllowedHost(h,port),false,`expected host denied: ${h}`)
  }
  // Live HTTP checks with Mac-mini-M4.local & 192.168.102.192 Host/Origin on GET and POST.
  for(const lanHost of [`Mac-mini-M4.local:${port}`,`192.168.102.192:${port}`]){
   const lanOrigin='http://'+lanHost
   const g=await rawReq('GET','/',{host:lanHost})
   assert.equal(g.status,200)
   const p=await rawReq('POST','/record',{host:lanHost,origin:lanOrigin,'x-reader':'local','content-type':'application/json'},JSON.stringify({action:'issue',question:'局域网测试议题 '+lanHost}))
   assert.equal(p.status,200)
   const badOrigin=await rawReq('POST','/record',{host:lanHost,origin:'http://evil.example:'+port,'x-reader':'local','content-type':'application/json'},JSON.stringify({action:'issue',question:'跨源'}))
   assert.equal(badOrigin.status,403)
  }
  assert.equal((await rawReq('GET','/',{host:'evil.example:'+port})).status,403)
  assert.equal((await rawReq('GET','/',{host:'8.8.8.8:'+port})).status,403)
 })
 await t.test('04 receive 外部写入零重启实时可见（公开文档直入首页 + 待补卡片首页可见 + 无内部号）',async()=>{
  const hfDoc=root+'/qwen-card.md'
  write(hfDoc,'# Qwen-Image-2.1 开源量化模型卡\n\n本模型提供本地量化推理权重与完整开源许可说明，适合离线复现实验与技术验证。\n')
  const pubEvent={
   event_id:key(),
   source_key:'hf:chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized',
   source_url:'https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized',
   title:'Qwen-Image 开源量化模型卡',
   kind:'text',
   status:'complete',
   forwarded_at:'2026-12-16T22:39:00+08:00',
   message:'核心要点：本地量化推理表现稳定，开源协议已核验\n内部跟踪 e1039 不应露在首页',
   source_label:'Hugging Face',
   reason:null,
   attachment:'qwen-card.md'
  }
  const pendEvent={
   event_id:key(),
   source_key:null,
   source_url:null,
   title:'百度OCR最新进展卡片',
   kind:'article',
   status:'pending',
   forwarded_at:'2026-12-16T21:31:00+08:00',
   message:'预览摘要：每秒4页文档解析，性能超过同类模型，内部编号 12/e999',
   source_label:'公众号转发',
   reason:'仅预览待核，未取链'
  }
  // External subprocess writes directly to SQLite while server keeps running with zero restart.
  const [pubRes,pendRes]=batch(pubEvent,pendEvent)
  assert.equal(pubRes.status,'accepted')
  assert.equal(pubRes.business_status,'complete')
  assert.equal(pubRes.grade,'full')
  assert.equal(pendRes.status,'accepted')
  assert.equal(pendRes.business_status,'pending')
  // Immediately fetch / without restarting server.
  const homeHtml=await get('')
  const {daily,pending}=splitHome(homeHtml)
  // Public doc directly in received-originals section on homepage.
  assert.match(daily,/Qwen-Image 开源量化模型卡/)
  assert.match(daily,/Hugging Face/)
  assert.match(daily,/2026-12-16 22:39/)
  assert.match(daily,/核心要点：本地量化推理表现稳定/)
  assert.match(daily,/本地量化推理权重与完整开源许可说明/)
  assert.match(daily,new RegExp(`href="/${pubRes.revision}\\.html"`))
  // Pending card NOT mixed into received-originals (#daily), immediately visible in #pending.
  assert.doesNotMatch(daily,/百度OCR最新进展卡片/)
  assert.match(pending,/百度OCR最新进展卡片/)
  assert.match(pending,/公众号转发/)
  assert.match(pending,/2026-12-16 21:31/)
  assert.match(pending,/每秒4页文档解析/)
  assert.match(pending,/仅预览待核，未取链/)
  assert.match(pending,new RegExp(`href="/${pendRes.revision}\\.html#supply"`))
  // No internal IDs exposed on homepage visible text.
  assert.doesNotMatch(homeHtml,/\be1039\b|12\/e999/)
  assert.doesNotMatch(homeHtml,new RegExp(pubEvent.event_id))
  assert.doesNotMatch(homeHtml,new RegExp(pendEvent.event_id))
  // Detail page & inbox also immediately reflect both items.
  const detailHtml=await get(pubRes.revision+'.html')
  assert.match(detailHtml,/Qwen-Image 开源量化模型卡/)
  assert.match(detailHtml,/Hugging Face/)
  assert.match(detailHtml,/https:\/\/huggingface\.co\/chatrlabs\/Qwen-Image-2\.1-Uncensored-Omni-Quantized/)
  const inboxHtml=await get('inbox.html')
  assert.match(inboxHtml,/百度OCR最新进展卡片/)
  assert.match(inboxHtml,/Qwen-Image 开源量化模型卡/)
 })
})
