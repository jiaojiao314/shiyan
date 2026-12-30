// Synthetic records only. The browser test owns the temporary directory.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
const root=process.env.SHIYAN_HOME
assert.ok(path.isAbsolute(root))
const rootStat=fs.lstatSync(root)
assert.equal(rootStat.isDirectory(),true)
assert.equal(rootStat.mode & 0o077,0)
assert.equal(fs.realpathSync(root),root)
const userHome=fs.realpathSync(process.env.SHIYAN_USER_HOME||process.env.HOME)
assert.equal(root.startsWith(userHome+path.sep),true)
assert.deepEqual(fs.readdirSync(root),[])
const {dbOpen,key,record,hash}=await import('./db.mjs')
const {server}=await import('./server.mjs')
const db=dbOpen()
function revision(slug,text,extra={}){
 const id=hash(key()),now=new Date().toISOString()
 const context={event_id:slug,source_label:'合成来源',forwarded_at:now}
 const data={slug,title:'合成材料',kind:'article',complete:true,grade:'full',context,
  blocks:[{id:'p',type:'paragraph',text}],...extra}
 db.prepare('INSERT INTO source VALUES(?,?,?) ON CONFLICT(slug) DO UPDATE SET current=excluded.current').run(slug,now,id)
 db.prepare('INSERT INTO revision VALUES(?,?,?,?,?)').run(id,slug,now,JSON.stringify(data),'receive')
 db.prepare('INSERT OR IGNORE INTO event(id,slug,context,link) VALUES(?,?,?,?)').run(slug,slug,JSON.stringify(context),'')
 return id
}
function scenario(question,quotes){
 const issue=record(db,{action:'issue',question})
 const ids=quotes.map(([side,quote,change])=>{
  const slug=key(),rev=revision(slug,quote)
  const id=record(db,{action:'mark',issue,side,revision:rev,block:'p',variant:'text',start:0,stop:quote.length,quote})
  if(change==='withdraw')db.prepare('INSERT INTO hidden VALUES(?)').run(slug)
  else if(change==='pending'){
   db.prepare("UPDATE revision SET data=json_set(data,'$.complete',json('false'),'$.blocks',json('[]')) WHERE id=?").run(rev)
  }else if(change==='broken'){
   db.prepare("UPDATE revision SET data=json_set(data,'$.blocks[0].text',?) WHERE id=?").run('  修复段落',rev)
  }else if(change){
   const revisionId=revision(slug,change)
   if(change.startsWith(' ')){
    const trimmed=change.trim()
    assert.throws(()=>record(db,{action:'relocate_anchor',annotation:id,revision:revisionId,
     block:'p',variant:'text',start:0,stop:trimmed.length,quote:trimmed}))
   }
  }
  return id
 })
 for(const verdict of ['初版','修订版'])record(db,{action:'judge',issue,verdict,scope:'样本',reason:'更新',review:'复核',evidence_ids:ids})
 return issue
}
scenario('异常来源',[['context','已撤回','withdraw'],['pro','待补件','pending'],['con','旧段丙','broken']])
scenario('换版恢复',[['pro','旧段甲','  \t　缩进段落  '],['con','旧段乙','普通段落']])
const issue=scenario('三类证据',[['pro','正向样本'],['con','相反样本'],['context','基准样本']])
// Keep all navigation targets well away from the initial viewport and page edges.
const blocks=Array.from({length:36},(_,i)=>({
 id:i===12?'b1':'para'+i,type:'paragraph',
 text:i===12?'定位关键词':('段落 '+i+'。').repeat(16),
}))
const article=revision(key(),null,{blocks})
db.prepare('INSERT INTO search_text(revision,body) VALUES(?,?)').run(article,blocks.map(b=>b.text).join('\n'))
record(db,{action:'progress',revision:article,block:'para23'})
const original='media/'+hash(key())+'.wav'
const audio=revision(key(),null,{kind:'audio',original,blocks:blocks.map((b,i)=>({...b,type:'cue',start:i,end:i+1}))})
db.prepare('INSERT INTO files VALUES(?,?)').run(audio,original)
const app=server(db)
app.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({issue,article,audio,original,base:'http://127.0.0.1:'+app.address().port})))
process.stdin.resume()
process.stdin.on('end',()=>app.close(()=>db.close()))
