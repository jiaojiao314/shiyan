import fs from 'node:fs'
import {backup,DatabaseSync} from 'node:sqlite'
import {dbOpen,root,home,now,hash,key,iso,check,state} from './db.mjs'
import {guard} from './ingest.mjs'
const db=dbOpen()
check(guard(db))
const [cmd,issue,since,until,expires]=process.argv.slice(2)
if(cmd==='grant'){
 check(iso(since)<=iso(until)&&iso(expires)>now())
 const token=key()
 db.prepare('INSERT INTO grant_read VALUES(?,?,?,?,?)').run(hash(token),issue,since,until,expires)
 console.log(token)
}else if(cmd==='revoke'){
 db.prepare('DELETE FROM grant_read WHERE issue=?').run(issue)
}else if(cmd==='backup'){
 const dir=home+'/backup-'+key()
 const seal=dir+'/.shiyan-archive'
 let sealTmp
 try{
  fs.mkdirSync(dir+'/reader',{recursive:true})
  await backup(db,dir+'/reader/reader.sqlite')
  const snapshot=new DatabaseSync(dir+'/reader/reader.sqlite')
  try{
   snapshot.exec("DELETE FROM grant_read; DELETE FROM settings WHERE name='secret'; DELETE FROM job; DELETE FROM v3_device_token; DELETE FROM v3_ro_bot_token; DELETE FROM v3_inbox_job; PRAGMA wal_checkpoint(TRUNCATE)")
  }finally{
   snapshot.close()
  }
  for(const name of ['reader/media']){
   if(fs.existsSync(root+'/'+name))fs.cpSync(root+'/'+name,dir+'/'+name,{recursive:true,filter:p=>{const s=fs.lstatSync(p);return s.isDirectory()||s.isFile()&&s.nlink===1}})
  }
  // Publish the seal only after the SQLite snapshot and media copy both finish.
  // A temporary sibling plus rename makes the marker appear atomically.
  sealTmp=seal+'.'+key()+'.tmp'
  fs.writeFileSync(sealTmp,'shiyan-archive-v1\n',{mode:0o600,flag:'wx'})
  const sealFd=fs.openSync(sealTmp,'r')
  try{fs.fsyncSync(sealFd)}finally{fs.closeSync(sealFd)}
  fs.renameSync(sealTmp,seal)
  sealTmp=undefined
  console.log(dir)
 }catch(error){
  if(sealTmp)fs.rmSync(sealTmp,{force:true})
  // Never leave a directory that could be mistaken for a restorable archive.
  fs.rmSync(dir,{recursive:true,force:true})
  throw error
 }
}else if(!cmd){
 const dir=home+'/export-'+key()
 fs.mkdirSync(dir)
 db.exec('BEGIN')
 const s=state(db)
 const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replace(/([\\`*_{}[\]()#+.!>|~-])/g,'\\$1').replaceAll('\n','  \n')
 const write=(name,lines)=>fs.writeFileSync(dir+'/'+name+'.md',lines.join('\n\n'))
 for(const i of s.issues){
  write(i.id,['# '+esc(i.question),...s.versions.filter(v=>v.issue===i.id).map(v=>'## '+v.created+'\n\n'+[v.verdict,'适用范围 '+v.scope,'改变原因 '+v.reason,'复核 '+v.review].map(esc).join('\n\n')),
   ...s.marks.filter(m=>m.issue===i.id).map(m=>'### '+(m.side==='pro'?'支持':'反证')+'\n\n'+esc(m.quote)+'\n\n['+esc(m.title)+']('+m.revision+'.md) · '+esc(m.block))])
 }
 for(const r of db.prepare('SELECT * FROM revision WHERE slug IN (SELECT slug FROM visible)').iterate()){
  const a=JSON.parse(r.data)
  write(r.id,['# '+esc(a.title),esc([a.author,a.published,a.license,a.url].filter(Boolean).join(' · ')),
   ...a.blocks.map(b=>'## '+esc(b.id)+'\n\n'+esc(b.text)),
   '## 私有批注',...s.marks.filter(m=>m.revision===r.id).map(m=>[m.created,m.variant,esc(m.block),m.start,m.stop,esc(m.quote),esc(m.note)].join(' · '))])
 }
 db.exec('COMMIT')
 console.log(dir)
}else throw Error('backup | grant | revoke')
db.close()
