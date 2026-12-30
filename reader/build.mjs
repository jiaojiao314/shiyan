// Publish immutable files before committing the SQLite references.
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {parse,serialize} from 'parse5'
import {home,key,hash,check} from './db.mjs'
export const drop=home+'/Drop-in'
export const supported=/\.(html?|pdf|md|markdown|txt|mp4|mov|m4a)$/i
export function folder(p){
 if(!fs.lstatSync(p,{throwIfNoEntry:false}))fs.mkdirSync(p,{recursive:true,mode:0o700})
 check(fs.realpathSync(p)===p&&fs.statSync(p).isDirectory())
 fs.chmodSync(p,0o700)
 return p
}
export function safe(p){
 check(path.isAbsolute(p)&&fs.realpathSync(p)===p&&fs.lstatSync(p).isFile()&&fs.statSync(p).nlink===1)
 return p
}
export function child(dir,name){
 const p=path.resolve(dir,name)
 check(!path.isAbsolute(name)&&p.startsWith(dir+'/')&&!name.split('/').includes('..'))
 return safe(p)
}
export function digest(p){
 const fd=fs.openSync(safe(p),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
 const h=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024)
 try{for(let n;(n=fs.readSync(fd,buffer));)h.update(buffer.subarray(0,n))}finally{fs.closeSync(fd)}
 return h.digest('hex')
}
export function link(value){
 try{
  if(!/^https?:\/\//i.test(value)||/[\s\\]/.test(value))return ''
  const u=new URL(value)
  if(!u.username&&!u.password)return u.href
 }catch{}
 return ''
}
function clean(html,media){
 const doc=parse(html)
 function visit(n){
  if(n.childNodes)n.childNodes=n.childNodes.filter(c=>!['script','noscript','link','meta','base','iframe','object','embed','svg','math','audio','video','source','form','template'].includes(c.tagName))
  if(n.attrs)n.attrs=n.attrs.filter(a=>{
   if(a.name==='src'&&n.tagName==='img'){
    if(/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(a.value))return true
    const local=media(a.value,true)
    if(local)a.value='data:image/'+path.extname(local).slice(1).replace('jpg','jpeg')+';base64,'+fs.readFileSync(home+'/'+local).toString('base64')
    return !!local
   }
   return ['class','id','style','alt','title','width','height','colspan','rowspan','lang'].includes(a.name)
  })
  n.childNodes?.forEach(visit)
 }
 visit(doc)
 return serialize(doc)
}
export function store(src,ext,bytes){
 const sha=bytes?hash(bytes):digest(src)
 const dest='media/'+sha+ext,p=home+'/'+dest
 folder(home+'/media')
 if(fs.existsSync(p)){check(digest(p)===sha);return dest}
 const temp=home+'/media/.'+key()
 if(bytes)fs.writeFileSync(temp,bytes,{flag:'wx'})
 else fs.copyFileSync(src,temp,fs.constants.COPYFILE_EXCL)
 fs.chmodSync(temp,0o600)
 check(digest(temp)===sha)
 fs.renameSync(temp,p)
 return dest
}
export async function convert(input,sha){
 // The old adjacent shiyan-v2-capture tree is gone. Production and isolated
 // runs must provide the audited shared converter explicitly.
 const command=process.env.SHIYAN_CONVERT||fileURLToPath(new URL('../capture/convert',import.meta.url))
 const dir=folder(home+'/runtime/'+key())
 try{
  const env={...process.env,SHIYAN_NODE:process.env.SHIYAN_NODE||process.execPath}
  try{
   await promisify(execFile)(safe(command),[safe(input),dir],{timeout:14500000,env})
  }catch(error){
   let code=error?.code==='ENOENT'?'converter_missing':'conversion_failed'
   const output=String(error?.stdout||'').trim().split(/\r?\n/).filter(Boolean).at(-1)||''
   try{
    const parsed=JSON.parse(output)
    if(['verification_page','invalid_html','auth_required','decode_failed','unsupported'].includes(parsed.error))code=parsed.error
   }catch{}
   error.conversionCode=code
   // The audited shared converter currently accepts document inputs only.
   // Preserve an attached local video when it reports that format as unsupported.
   // It remains explicitly machine-transcribed and unverified, so no text or
   // frames are invented and a later retry can replace this version.
   if(code==='unsupported'&&['.mp4','.mov','.m4a'].includes(path.extname(input).toLowerCase())){
    const download=store(input,'.bin')
    return {sha,download,ext:path.extname(input).toLowerCase(),frames:[],original:download,
     snapshot:'',cover:'',caption:'',kind:path.extname(input).toLowerCase()==='.m4a'?'audio':'video',
     title:path.basename(input,path.extname(input)),author:'',published:'',grade:'asr',warnings:['unreviewed_asr_zh'],
     blocks:[],url:'',files:[download],complete:true}
   }
   throw error
  }
  const file=name=>child(dir,name)
  const read=name=>fs.readFileSync(file(name),'utf8')
  const m=JSON.parse(read('manifest.json'))
  check(['article','pdf','video','audio'].includes(m.kind)&&m.status==='complete'&&sha===m.sha256)
  const original=file(m.original)
  check(digest(original)===sha&&supported.test(m.original))
  const files=new Set()
  function media(name,imageOnly=false){
   if(!name)return ''
   const ext=path.extname(name).toLowerCase()
   if(!/^\.(png|jpg|jpeg|webp|gif|avif)$/.test(ext)&&(imageOnly||!/^\.(html?|pdf|mp4|webm|mov|mp3|wav|m4a|ogg)$/.test(ext)))return ''
   const src=file(name)
   const bytes=/^\.html?$/.test(ext)?Buffer.from(clean(read(name),media)):null
   const out=store(src,ext,bytes)
   files.add(out)
   return out
  }
  const ids=new Set()
  const blocks=read('blocks.jsonl').split(/\r?\n/).filter(s=>s.trim()).map(s=>JSON.parse(s))
  check(blocks.length)
  for(const b of blocks){
   check(typeof b.id==='string'&&b.id&&!ids.has(b.id)&&['heading','paragraph','image','cue','page'].includes(b.type)&&typeof b.text==='string')
   ids.add(b.id)
   b.src=media(b.src,true)
   b.thumb=media(b.thumb,true)
   if(b.type==='cue'){
    check(Number.isFinite(b.start)&&b.start>=0&&Number.isFinite(b.end)&&b.end>b.start)
    b.rawTime={start:b.start,end:b.end}
    b.frameTime=b.frame_time
   }
   if(b.type==='page')check(Number.isInteger(b.page)&&b.page>0)
   for(const r of b.regions||[])check(r.bbox.length===4&&r.bbox.every(c=>Number.isFinite(c)&&c>=0&&c<=1)&&typeof r.text==='string'&&b.text.includes(r.text))
  }
  // Text and SingleFile share the converter's article schema, but have different originals.
  const ext=path.extname(original).toLowerCase()
  check(ext===path.extname(input).toLowerCase())
  const kind=({'.html':'article','.htm':'article','.md':'text','.markdown':'text','.txt':'text',
   '.mp4':'video','.mov':'video','.m4a':'audio','.pdf':'pdf'})[ext]
  check(kind&&(kind==='text'?'article':kind)===m.kind)
  check(kind==='article'?m.snapshot==='snapshot.html'&&fs.statSync(file(m.snapshot)).size>0:!m.snapshot)
  const download=store(original,m.kind==='pdf'?'.pdf':'.bin')
  files.add(download)
  const playable=['audio','video','pdf'].includes(m.kind)?media(m.media||m.original):''
  const snapshot=media(m.snapshot)
  const cover=media(m.cover,true)
  const frames=(m.frames||[]).map(f=>({...f,src:media(f.src,true)}))
  return {sha,download,ext,frames,original:playable,snapshot,cover,caption:m.caption,kind,title:m.title,author:m.author,
   published:m.published,grade:m.grade,warnings:m.warnings,blocks,url:link(m.source_url),files:[...files],complete:true}
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
