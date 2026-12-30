import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'

const testBase=path.join(os.tmpdir(),'shiyan-reader-tests')
fs.mkdirSync(testBase,{recursive:true,mode:0o700})
const root=process.env.SHIYAN_HOME=fs.mkdtempSync(fs.realpathSync(testBase)+'/v4-p0-')
process.env.SHIYAN_GUARD='/usr/bin/true'
process.env.SHIYAN_CONVERT=fileURLToPath(new URL('../capture/convert', import.meta.url))
process.env.PYTHONDONTWRITEBYTECODE='1'

const {dbOpen,key,record,atomic,state,computeBlockProgress,getIndexStatus}=await import('./db.mjs')
const {server}=await import('./server.mjs')
const {syncRevisionToEv}=await import('./v3_search.mjs')

function hex64(){return randomBytes(32).toString('hex')}

function seedRevision(db,{slug,title,blocks,complete=true,grade='full',author='测试作者',sourceLabel='公众号转发',message=null,coverage=null,sourceUrl=null,syncEv=true}){
 const revId=hex64()
 const nowIso=new Date().toISOString()
 const data={
  slug,
  title,
  kind:'article',
  author,
  grade,
  complete,
  coverage:coverage||(!complete?'仅有转发线索，尚未补齐原件':null),
  url:sourceUrl||'',
  blocks,
  context:{
   event_id:slug,
   source_key:null,
   source_label:sourceLabel,
   forwarded_at:nowIso,
   message,
   title,
   kind:'article',
   status:complete?'complete':'pending',
   reason:coverage,
   source_url:sourceUrl,
  },
 }
 db.prepare('INSERT INTO source(slug,first,current) VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,nowIso,revId)
 db.prepare('INSERT INTO revision(id,slug,created,data,changes) VALUES(?,?,?,?,?)').run(revId,slug,nowIso,JSON.stringify(data),'receive')
 db.prepare('INSERT INTO event(id,slug,context,link,legacy) VALUES(?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET context=excluded.context').run(slug,slug,JSON.stringify(data.context),sourceUrl||'')
 db.prepare('INSERT INTO search_text(revision,body) VALUES(?,?)').run(revId,[title,...blocks.map(b=>b.text||'')].join('\n'))
 if(syncEv){
  syncRevisionToEv(db,{slug,revisionId:revId,created:nowIso,data,issue:'shared'})
 }
 return revId
}

test('拾研 v4 P0 契约全覆盖（首页主线 / 搜索聚合与四态 / 进度已读解耦与迁移）',async t=>{
 const db=dbOpen()
 const app=server(db)
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const port=app.address().port
 const base=`http://127.0.0.1:${port}`
 const headers={origin:base,'x-reader':'local','content-type':'application/json'}

 t.after(async()=>{
  await new Promise(resolve=>app.close(resolve))
  db.close()
  fs.rmSync(root,{recursive:true,force:true})
 })

 // Seed 2 complete articles (one with multiple Qwen hits + noisy markdown table + RAG alias) & 1 pending card
 const slugMulti=hex64().slice(0,48)
 const revMulti=seedRevision(db,{
  slug:slugMulti,
  title:'Qwen 与检索增强生成深度评测',
  author:'AI研究组',
  sourceLabel:'技术周刊',
  blocks:[
   {id:'b1',type:'paragraph',text:'--- | col1 | col2 | --- | --- | Qwen'},
   {id:'b2',type:'paragraph',text:'第一段：Qwen 模型在本地量化部署后具备稳定的长上下文推理能力。'},
   {id:'b3',type:'paragraph',text:'第二段：结合检索增强生成流程，Qwen 可以精准引用原文段落并输出可追溯证据。'},
   {id:'b4',type:'paragraph',text:'第三段：测试 Qwen 在多轮问答与代码审计中的表现非常均衡。'},
   {id:'b5',type:'paragraph',text:'第四段：总结本机离线运行 Qwen 的内存占用与吞吐指标。'},
  ],
 })

 const slugSecond=hex64().slice(0,48)
 const revSecond=seedRevision(db,{
  slug:slugSecond,
  title:'本地知识库排版与可访问性笔记',
  author:'设计观察',
  sourceLabel:'企微转发',
  blocks:[
   {id:'p1',type:'paragraph',text:'编辑式排版强调清晰层级与稳定行宽，避免卡片堆叠干扰阅读。'},
   {id:'p2',type:'paragraph',text:'同时对比了 Qwen 摘要能力，强调绝不用机器摘要替代人工判断。'},
   {id:'p3',type:'paragraph',text:'最后验证窄屏触控目标与键盘焦点环的一致性。'},
  ],
 })

 const slugPending=hex64().slice(0,48)
 const revPending=seedRevision(db,{
  slug:slugPending,
  title:'待补待核：量子纠缠存储综述',
  author:'前沿播报',
  sourceLabel:'公众号转发',
  complete:false,
  grade:null,
  message:'转发备注：重点看低温超导比特实验章节，原文尚未抓取。',
  coverage:'仅收到转发卡片，缺少完整正文原件',
  sourceUrl:'https://example.org/quantum-review',
  blocks:[{id:'excerpt',type:'paragraph',text:'仅有简短摘录，待补正文。'}],
 })

 await t.test('1. position 幂等列迁移 + 历史 NULL 行动态回算 + 自动进度与手动已读解耦',async()=>{
  // Re-running dbOpen on existing DB is idempotent
  const db2=dbOpen()
  const cols=new Set(db2.prepare('PRAGMA table_info(position)').all().map(c=>c.name))
  for(const col of ['block_index','total_blocks','percent','excerpt'])assert.ok(cols.has(col))
  db2.close()

  // Simulate legacy position row with NULL metadata columns
  db.prepare('INSERT OR REPLACE INTO position(slug,revision,block,created,block_index,total_blocks,percent,excerpt) VALUES(?,?,?,?,NULL,NULL,NULL,NULL)')
   .run(slugMulti,revMulti,'b3','2026-12-18T01:00:00.000Z')

  const stLegacy=state(db)
  const pLegacy=stLegacy.progress.find(p=>p.slug===slugMulti)
  assert.equal(pLegacy.block_index,3)
  assert.equal(pLegacy.total_blocks,5)
  assert.equal(pLegacy.percent,60)
  assert.match(pLegacy.block_preview,/结合检索增强生成流程/)
  assert.equal(pLegacy.read,false)

  // POST /record action=progress updates position and NEVER touches reading
  const progRes=await fetch(base+'/record',{
   method:'POST',headers,
   body:JSON.stringify({action:'progress',revision:revMulti,block:'b4'}),
  }).then(r=>r.json())
  assert.ok(progRes.id)
  assert.equal(progRes.block,'b4')
  assert.equal(progRes.block_index,4)
  assert.equal(progRes.total_blocks,5)
  assert.equal(progRes.percent,80)
  assert.equal(db.prepare('SELECT done FROM reading WHERE slug=?').get(slugMulti),undefined,'scrolling/progress must NEVER write reading table')

  // POST /record action=read returns previous_done and preserves position row
  const readOn=await fetch(base+'/record',{
   method:'POST',headers,
   body:JSON.stringify({action:'read',slug:slugMulti,done:true}),
  }).then(r=>r.json())
  assert.equal(readOn.done,true)
  assert.equal(readOn.previous_done,false)
  assert.ok(db.prepare('SELECT 1 FROM position WHERE slug=?').get(slugMulti),'manual read must preserve position for undo/re-read')

  // Archive ?view=later strictly filters by manual reading.done
  const laterHtml=await fetch(base+'/archive.html?view=later').then(r=>r.text())
  assert.ok(!laterHtml.includes(`data-rev="${revMulti}"`),'manually read item must be excluded from ?view=later')
  assert.ok(laterHtml.includes(`data-rev="${revSecond}"`),'unread item must appear in ?view=later')
  assert.match(laterHtml,/href="\/archive\.html\?view=later" aria-current="page"/)
  assert.match(laterHtml,/<article class="result result-card"/)
  assert.ok(!laterHtml.includes(slugSecond),'internal event_id/slug must not leak in archive HTML')

  // Undo back to unread
  const readOff=await fetch(base+'/record',{
   method:'POST',headers,
   body:JSON.stringify({action:'read',slug:slugMulti,done:false}),
  }).then(r=>r.json())
  assert.equal(readOff.done,false)
  assert.equal(readOff.previous_done,true)
 })

 await t.test('2. 首页主线 SSR（#resume 置顶 / 无未读进度优雅收起 / 待补卡绝不泄露至 #pending 前）',async()=>{
  // Even if a pending item has a position row, it must NEVER enter #resume or leak before #pending
  db.prepare('INSERT OR REPLACE INTO position(slug,revision,block,created,block_index,total_blocks,percent,excerpt) VALUES(?,?,?,?,1,1,100,?)')
   .run(slugPending,revPending,'excerpt','2026-12-18T09:00:00.000Z','仅有简短摘录')

  const homeHtml=await fetch(base+'/').then(r=>r.text())
  const pendingIdx=homeHtml.indexOf('<section id="pending"')
  assert.ok(pendingIdx>0,'homepage must preserve <section id="pending"')
  const dailyHtml=homeHtml.slice(0,pendingIdx)
  const pendingHtml=homeHtml.slice(pendingIdx)

  // #resume is inside #daily (before #pending), visible, shows slugMulti progress
  assert.ok(dailyHtml.includes('<section id="resume" class="resume-band"'))
  assert.ok(!dailyHtml.includes('id="resume" class="resume-band" aria-label="继续上次阅读" hidden'))
  assert.match(dailyHtml,/读到第 4 \/ 5 段 · 约 80%/)
  assert.match(dailyHtml,/继续阅读 ↗/)
  assert.ok(!dailyHtml.includes('待补待核：量子纠缠存储综述'),'pending item must NEVER leak before #pending')

  // #pending displays structured 缺什么 / 影响 / 下一步 (#supply)
  assert.match(pendingHtml,/待补待核：量子纠缠存储综述/)
  assert.match(pendingHtml,/<dt>缺什么<\/dt>/)
  assert.match(pendingHtml,/<dt>影响<\/dt>/)
  assert.ok(pendingHtml.includes(`href="/${revPending}.html#supply"`))
  assert.ok(pendingHtml.includes('href="https://example.org/quantum-review"'))

  // Mark slugMulti as read -> no complete unread progress remains -> #resume collapses with hidden
  await fetch(base+'/record',{method:'POST',headers,body:JSON.stringify({action:'read',slug:slugMulti,done:true})})
  const collapsedHome=await fetch(base+'/').then(r=>r.text())
  assert.match(collapsedHome,/<section id="resume"[^>]*\bhidden\b/,'#resume must gracefully hide when no unread complete progress exists')

  // Restore slugMulti unread for subsequent tests
  await fetch(base+'/record',{method:'POST',headers,body:JSON.stringify({action:'read',slug:slugMulti,done:false})})
 })

 await t.test('3. /find 默认扁平数组零回归 + mode=grouped 聚合/别名/去噪 + 四态完整验证',async()=>{
  // Default /find?q=Qwen keeps flat array contract
  const flat=await fetch(base+'/find?q=Qwen').then(r=>r.json())
  assert.ok(Array.isArray(flat),'default /find must stay a flat array')
  assert.ok(flat.length>=4)
  assert.ok(flat.some(h=>h.id===revMulti&&h.excerpt.includes('Qwen')))

  // /search-meta returns scope & index_status
  const meta=await fetch(base+'/search-meta').then(r=>r.json())
  assert.equal(meta.scope.privacy,'local_only')
  assert.equal(meta.scope.complete_articles,2)
  assert.equal(meta.scope.pending_articles,1)
  assert.equal(meta.index_status.state,'ready')

  // Grouped search for Qwen aggregates multiple hits per article
  const grouped=await fetch(base+'/find?q=Qwen&mode=grouped').then(r=>r.json())
  assert.equal(grouped.status,'ok')
  assert.equal(grouped.groups.length,2,'should aggregate into 2 article groups')
  const gMulti=grouped.groups.find(g=>g.revision_id===revMulti)
  assert.ok(gMulti)
  assert.ok(gMulti.match_count>=4,`expected >=4 hits in revMulti, got ${gMulti.match_count}`)
  assert.equal(gMulti.other_hits.length,gMulti.match_count-1)
  assert.ok(!gMulti.best_hit.excerpt.startsWith('---'),'best_hit should prefer clean paragraph over noisy table separator')
  assert.ok(gMulti.best_hit.href.includes(`/${revMulti}.html?variant=text&q=Qwen#block-`))

  // Alias search (RAG -> 检索增强生成)
  const aliasRes=await fetch(base+'/find?q=RAG&mode=grouped').then(r=>r.json())
  assert.equal(aliasRes.status,'ok')
  assert.ok(aliasRes.aliases_applied.includes('检索增强生成'))
  assert.ok(aliasRes.groups.some(g=>g.revision_id===revMulti))

  // State: uncollected_or_pending (matches pending item's forwarded message, not in complete docs)
  const pendRes=await fetch(base+'/find?q='+encodeURIComponent('低温超导')+'&mode=grouped').then(r=>r.json())
  assert.equal(pendRes.status,'uncollected_or_pending')
  assert.equal(pendRes.groups.length,0)
  assert.equal(pendRes.pending_matches.length,1)
  assert.equal(pendRes.pending_matches[0].revision_id,revPending)
  assert.equal(pendRes.pending_matches[0].supply_href,`/${revPending}.html#supply`)

  // State: empty (clean ready index, no match anywhere)
  const emptyRes=await fetch(base+'/find?q='+encodeURIComponent('完全不存在的词xyz888')+'&mode=grouped').then(r=>r.json())
  assert.equal(emptyRes.status,'empty')
  assert.equal(emptyRes.groups.length,0)
  assert.equal(emptyRes.pending_matches.length,0)

  // State: indexing (queued job exists & 0 hits)
  db.prepare("INSERT INTO job(id,filename,target,previous,status,reason,created) VALUES('j-test','/tmp/a.html',NULL,NULL,'queued',NULL,?)").run(new Date().toISOString())
  const idxRes=await fetch(base+'/find?q='+encodeURIComponent('完全不存在的词xyz888')+'&mode=grouped').then(r=>r.json())
  assert.equal(idxRes.status,'indexing')
  assert.equal(idxRes.index_status.state,'indexing')
  assert.equal(idxRes.index_status.queued_jobs,1)
  db.prepare("DELETE FROM job WHERE id='j-test'").run()

  // State: error (empty query & >120 chars return HTTP 400 JSON error)
  const errEmpty=await fetch(base+'/find?q=&mode=grouped')
  assert.equal(errEmpty.status,400)
  assert.equal((await errEmpty.json()).code,'INVALID_QUERY')

  const errLong=await fetch(base+'/find?q='+'a'.repeat(125)+'&mode=grouped')
  assert.equal(errLong.status,400)
  assert.equal((await errLong.json()).code,'INVALID_QUERY')
 })
})
