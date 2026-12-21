import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import dns from 'node:dns/promises'
import {createHash,randomBytes,randomUUID} from 'node:crypto'

export const OP_ID_RE=/^[A-Za-z0-9_-]{20,80}$/
export const MAX_FILE_BYTES=512*1024*1024 // 512 MiB
export const MAX_JSON_BYTES=256*1024 // 256 KiB
export const MAX_MULTIPART_OVERHEAD=256*1024

export const ERROR_SPECS={
 BAD_REQUEST:{status:400,retryable:false},
 UNAUTHORIZED:{status:401,retryable:false},
 FORBIDDEN:{status:403,retryable:false},
 NOT_FOUND:{status:404,retryable:false},
 OP_CONFLICT:{status:409,retryable:false},
 TOO_LARGE:{status:413,retryable:false},
 UNSUPPORTED:{status:415,retryable:false},
 INVALID_INPUT:{status:422,retryable:false},
 RATE_LIMIT:{status:429,retryable:true},
 INTERNAL:{status:500,retryable:true},
 BUSY:{status:503,retryable:true},
}

export class V3Error extends Error{
 constructor(code,opId=null,detail='',retryAfter=null){
  const spec=ERROR_SPECS[code]||ERROR_SPECS.INTERNAL
  super(detail||code)
  this.code=Object.hasOwn(ERROR_SPECS,code)?code:'INTERNAL'
  this.status=spec.status
  this.retryable=spec.retryable
  this.opId=typeof opId==='string'&&OP_ID_RE.test(opId)?opId:null
  this.retryAfter=retryAfter
 }
 toPayload(){
  return {
   op_id:this.opId,
   code:this.code,
   retryable:this.retryable,
   request_id:randomUUID(),
  }
 }
}

// Strict RFC 8259 JSON parser rejecting duplicate object keys at every depth.
export function parseStrictJson(text){
 if(typeof text!=='string')throw new V3Error('BAD_REQUEST',null,'expected utf8 json')
 let i=0
 const n=text.length
 const ws=()=>{while(i<n&&(text[i]===' '||text[i]==='\t'||text[i]==='\r'||text[i]==='\n'))i++}
 const fail=()=>{throw new V3Error('BAD_REQUEST',null,'malformed json')}
 function parseString(){
  if(text[i]!=='"')fail()
  i++
  let out=''
  while(i<n){
   const ch=text[i++]
   if(ch==='"')return out
   if(ch<' ')fail()
   if(ch==='\\'){
    if(i>=n)fail()
    const e=text[i++]
    if(e==='"'||e==='\\'||e==='/')out+=e
    else if(e==='b')out+='\b'
    else if(e==='f')out+='\f'
    else if(e==='n')out+='\n'
    else if(e==='r')out+='\r'
    else if(e==='t')out+='\t'
    else if(e==='u'){
     const hex=text.slice(i,i+4)
     if(!/^[0-9a-fA-F]{4}$/.test(hex))fail()
     out+=String.fromCharCode(parseInt(hex,16))
     i+=4
    }else fail()
   }else out+=ch
  }
  fail()
 }
 function parseNumber(){
  const start=i
  if(text[i]==='-')i++
  if(text[i]==='0')i++
  else if(text[i]>='1'&&text[i]<='9'){while(text[i]>='0'&&text[i]<='9')i++}
  else fail()
  if(text[i]==='.'){
   i++
   if(!(text[i]>='0'&&text[i]<='9'))fail()
   while(text[i]>='0'&&text[i]<='9')i++
  }
  if(text[i]==='e'||text[i]==='E'){
   i++
   if(text[i]==='+'||text[i]==='-')i++
   if(!(text[i]>='0'&&text[i]<='9'))fail()
   while(text[i]>='0'&&text[i]<='9')i++
  }
  const num=Number(text.slice(start,i))
  if(!Number.isFinite(num))fail()
  return num
 }
 function parseValue(depth){
  if(depth>32)fail()
  ws()
  if(i>=n)fail()
  const ch=text[i]
  if(ch==='"')return parseString()
  if(ch==='{'){
   i++;ws()
   const obj=Object.create(null)
   if(text[i]==='}'){i++;return {...obj}}
   for(;;){
    ws()
    if(text[i]!=='"')fail()
    const k=parseString()
    if(Object.prototype.hasOwnProperty.call(obj,k)){
     throw new V3Error('BAD_REQUEST',null,'duplicate json key: '+k)
    }
    ws()
    if(text[i]!==':')fail()
    i++
    obj[k]=parseValue(depth+1)
    ws()
    if(text[i]==='}'){i++;return {...obj}}
    if(text[i]!==',')fail()
    i++
   }
  }
  if(ch==='['){
   i++;ws()
   const arr=[]
   if(text[i]===']'){i++;return arr}
   for(;;){
    arr.push(parseValue(depth+1))
    ws()
    if(text[i]===']'){i++;return arr}
    if(text[i]!==',')fail()
    i++
   }
  }
  if(text.startsWith('true',i)){i+=4;return true}
  if(text.startsWith('false',i)){i+=5;return false}
  if(text.startsWith('null',i)){i+=4;return null}
  return parseNumber()
 }
 const val=parseValue(0)
 ws()
 if(i!==n)fail()
 return val
}

export function decodeUtf8Strict(buf){
 try{
  return new TextDecoder('utf-8',{fatal:true}).decode(buf)
 }catch{
  throw new V3Error('BAD_REQUEST',null,'invalid utf-8')
 }
}

function checkNoNul(s,opId){
 if(typeof s!=='string'||s.includes('\0'))throw new V3Error('INVALID_INPUT',opId,'invalid string')
}

export function validateNote(note,opId){
 if(note===undefined)return ''
 if(typeof note!=='string'||note.length>1000||note.includes('\0')){
  throw new V3Error('INVALID_INPUT',opId,'invalid note')
 }
 return note
}

export function validateOpId(opId){
 if(typeof opId!=='string'||!OP_ID_RE.test(opId)){
  throw new V3Error('INVALID_INPUT',null,'invalid op_id')
 }
 return opId
}

export function validateUrlSyntax(raw,opId=null){
 if(typeof raw!=='string'||raw.length<1||raw.length>4096||raw.includes('\0')||/[\s\r\n\t]/.test(raw)){
  throw new V3Error('INVALID_INPUT',opId,'invalid url')
 }
 if(!/^https?:\/\//.test(raw)){
  throw new V3Error('INVALID_INPUT',opId,'url must be http or https')
 }
 // Reject embedded credentials before URL normalization too
 const afterScheme=raw.slice(raw.indexOf('://')+3)
 const authority=afterScheme.split(/[/?#]/,1)[0]
 if(!authority||authority.includes('@')){
  throw new V3Error('INVALID_INPUT',opId,'url credentials forbidden')
 }
 let u
 try{u=new URL(raw)}catch{throw new V3Error('INVALID_INPUT',opId,'malformed url')}
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||!u.hostname){
  throw new V3Error('INVALID_INPUT',opId,'invalid url components')
 }
 return u
}

export function validateJsonSubmission(obj){
 if(!obj||typeof obj!=='object'||Array.isArray(obj)){
  throw new V3Error('BAD_REQUEST',null,'json body must be object')
 }
 const opId=typeof obj.op_id==='string'&&OP_ID_RE.test(obj.op_id)?obj.op_id:null
 validateOpId(obj.op_id)
 const keys=Object.keys(obj)
 if(obj.kind==='file'){
  throw new V3Error('UNSUPPORTED',opId,'file must use multipart/form-data')
 }
 if(obj.kind==='url'){
  const allowed=new Set(['op_id','kind','url','note'])
  if(keys.some(k=>!allowed.has(k)))throw new V3Error('INVALID_INPUT',opId,'extra fields')
  validateUrlSyntax(obj.url,opId)
  const note=validateNote(obj.note,opId)
  return {op_id:opId,kind:'url',url:obj.url,note}
 }
 if(obj.kind==='text'){
  const allowed=new Set(['op_id','kind','text','note'])
  if(keys.some(k=>!allowed.has(k)))throw new V3Error('INVALID_INPUT',opId,'extra fields')
  if(typeof obj.text!=='string')throw new V3Error('INVALID_INPUT',opId,'text required')
  checkNoNul(obj.text,opId)
  if(obj.text.length<1||obj.text.length>50000||!obj.text.trim()){
   throw new V3Error('INVALID_INPUT',opId,'blank or oversized text')
  }
  const note=validateNote(obj.note,opId)
  return {op_id:opId,kind:'text',text:obj.text,note}
 }
 throw new V3Error('INVALID_INPUT',opId,'unsupported kind')
}

// Parse Content-Type multipart boundary
function extractBoundary(contentType){
 if(typeof contentType!=='string')return null
 const m=/^multipart\/form-data\s*;(.*)$/i.exec(contentType.trim())
 if(!m)return null
 const params=m[1]
 const bm=/(?:^|;)\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(params)
 const boundary=bm?.[1]||bm?.[2]||''
 if(!boundary||boundary.length>200)return null
 return boundary
}

function parseContentDisposition(header){
 if(typeof header!=='string')return null
 const m=/^form-data\s*(;.*)?$/i.exec(header.trim())
 if(!m)return null
 const rest=m[1]||''
 const nameMatch=/;\s*name="([^"]+)"/i.exec(rest)
 if(!nameMatch)return null
 const fileMatch=/;\s*filename="([^"]*)"/i.exec(rest)||/;\s*filename=([^\s;]+)/i.exec(rest)
 return {name:nameMatch[1],filename:fileMatch?(fileMatch[1]||''):null}
}

// Strict streaming multipart/form-data parser with 512 MiB file ceiling and zero OOM.
export async function parseMultipartSubmission(req,tmpDir){
 const clHeader=req.headers['content-length']
 if(clHeader!==undefined){
  const cl=Number(clHeader)
  if(!Number.isFinite(cl)||cl<0)throw new V3Error('BAD_REQUEST',null,'invalid content-length')
  if(cl>MAX_FILE_BYTES+MAX_MULTIPART_OVERHEAD){
   throw new V3Error('TOO_LARGE',null,'declared content-length exceeds 512 MiB')
  }
 }
 const boundary=extractBoundary(req.headers['content-type'])
 if(!boundary)throw new V3Error('BAD_REQUEST',null,'missing multipart boundary')

 const delim=Buffer.from('--'+boundary)
 const crlfDelim=Buffer.from('\r\n--'+boundary)
 const fields=Object.create(null)
 let fileInfo=null
 let totalBytes=0
 let tmpPath=null
 let tmpFd=null
 let fileHash=null
 let fileSize=0
 let currentPart=null // {name, filename, isFile, chunks, textLen}
 let state='preamble' // 'preamble' | 'headers' | 'body' | 'done'
 let buf=Buffer.alloc(0)
 const allowedFields=new Set(['op_id','kind','note','file'])

 const cleanup=()=>{
  if(tmpFd!==null){try{fs.closeSync(tmpFd)}catch{} tmpFd=null}
  if(tmpPath){try{fs.rmSync(tmpPath,{force:true})}catch{} tmpPath=null}
 }

 function writePartData(chunk){
  if(!chunk.length)return
  if(currentPart.isFile){
   fileSize+=chunk.length
   if(fileSize>MAX_FILE_BYTES){
    throw new V3Error('TOO_LARGE',fields.op_id||null,'file exceeds 512 MiB')
   }
   fileHash.update(chunk)
   let off=0
   while(off<chunk.length)off+=fs.writeSync(tmpFd,chunk,off)
  }else{
   currentPart.textLen+=chunk.length
   if(currentPart.textLen>8192){
    throw new V3Error('INVALID_INPUT',fields.op_id||null,'form field too large')
   }
   currentPart.chunks.push(chunk)
  }
 }

 function finishPart(){
  if(!currentPart)return
  if(currentPart.isFile){
   fs.fsyncSync(tmpFd)
   fs.closeSync(tmpFd)
   tmpFd=null
   fileInfo={
    tmpPath,
    filename:currentPart.filename,
    size:fileSize,
    sha256:fileHash.digest('hex'),
   }
  }else{
   const val=decodeUtf8Strict(Buffer.concat(currentPart.chunks))
   fields[currentPart.name]=val
  }
  currentPart=null
 }

 function startPart(headerBlock){
  const lines=decodeUtf8Strict(headerBlock).split('\r\n')
  let disp=null
  let contentType=''
  for(const line of lines){
   const idx=line.indexOf(':')
   if(idx<1)continue
   const k=line.slice(0,idx).trim().toLowerCase()
   const v=line.slice(idx+1).trim()
   if(k==='content-disposition')disp=parseContentDisposition(v)
   else if(k==='content-type')contentType=v
  }
  if(!disp)throw new V3Error('BAD_REQUEST',fields.op_id||null,'missing content-disposition')
  if(!allowedFields.has(disp.name)){
   throw new V3Error('INVALID_INPUT',fields.op_id||null,'extra multipart field: '+disp.name)
  }
  if(Object.prototype.hasOwnProperty.call(fields,disp.name)||(disp.name==='file'&&fileInfo)){
   throw new V3Error('BAD_REQUEST',fields.op_id||null,'duplicate multipart field: '+disp.name)
  }
  if(disp.name==='file'){
   if(disp.filename===null){
    throw new V3Error('INVALID_INPUT',fields.op_id||null,'file field must be binary upload')
   }
   tmpPath=path.join(tmpDir,'v3up-'+randomBytes(16).toString('hex'))
   tmpFd=fs.openSync(tmpPath,'wx',0o600)
   fileHash=createHash('sha256')
   fileSize=0
   currentPart={name:'file',filename:path.basename(disp.filename||'upload.bin'),contentType,isFile:true}
  }else{
   currentPart={name:disp.name,filename:null,isFile:false,chunks:[],textLen:0}
  }
 }

 try{
  for await(const rawChunk of req){
   totalBytes+=rawChunk.length
   if(totalBytes>MAX_FILE_BYTES+MAX_MULTIPART_OVERHEAD){
    throw new V3Error('TOO_LARGE',fields.op_id||null,'multipart stream exceeds limit')
   }
   buf=buf.length?Buffer.concat([buf,rawChunk]):rawChunk

   while(state!=='done'){
    if(state==='preamble'){
     const idx=buf.indexOf(delim)
     if(idx<0){
      if(buf.length>delim.length+4)buf=buf.subarray(buf.length-delim.length-4)
      break
     }
     const after=idx+delim.length
     if(buf.length<after+2)break
     if(buf[after]===0x2d&&buf[after+1]===0x2d){state='done';break}
     if(buf[after]===0x0d&&buf[after+1]===0x0a){
      buf=buf.subarray(after+2)
      state='headers'
      continue
     }
     throw new V3Error('BAD_REQUEST',null,'malformed multipart preamble')
    }

    if(state==='headers'){
     const end=buf.indexOf('\r\n\r\n')
     if(end<0){
      if(buf.length>16384)throw new V3Error('BAD_REQUEST',null,'multipart headers too large')
      break
     }
     const headerBlock=buf.subarray(0,end)
     buf=buf.subarray(end+4)
     startPart(headerBlock)
     state='body'
     continue
    }

    if(state==='body'){
     const idx=buf.indexOf(crlfDelim)
     if(idx>=0){
      writePartData(buf.subarray(0,idx))
      const after=idx+crlfDelim.length
      if(buf.length<after+2){
       buf=buf.subarray(idx)
       break
      }
      finishPart()
      if(buf[after]===0x2d&&buf[after+1]===0x2d){
       state='done'
       buf=buf.subarray(after+2)
       break
      }
      if(buf[after]===0x0d&&buf[after+1]===0x0a){
       buf=buf.subarray(after+2)
       state='headers'
       continue
      }
      throw new V3Error('BAD_REQUEST',fields.op_id||null,'malformed multipart boundary tail')
     }
     // Keep enough tail bytes to catch boundary split across chunks
     const keep=crlfDelim.length+2
     if(buf.length>keep){
      writePartData(buf.subarray(0,buf.length-keep))
      buf=buf.subarray(buf.length-keep)
     }
     break
    }
   }
  }

  if(state!=='done')throw new V3Error('BAD_REQUEST',fields.op_id||null,'truncated multipart body')
  const opId=typeof fields.op_id==='string'&&OP_ID_RE.test(fields.op_id)?fields.op_id:null
  validateOpId(fields.op_id)
  if(fields.kind!=='file')throw new V3Error('INVALID_INPUT',opId,'kind must be file')
  const note=validateNote(fields.note,opId)
  if(!fileInfo||fileInfo.size<=0)throw new V3Error('INVALID_INPUT',opId,'empty or missing file')
  const result={op_id:opId,kind:'file',note,file:fileInfo}
  tmpPath=null // ownership transferred to caller
  return result
 }catch(err){
  cleanup()
  throw err
 }
}

// Structural validation for PDF files (PD04 synchronous 422 vs PD03 encrypted storage).
export function inspectPdfStructure(filePath,size){
 const headLen=Math.min(size,4096)
 const tailLen=Math.min(size,8192)
 const fd=fs.openSync(filePath,'r')
 let headBuf,tailBuf,scanBuf
 try{
  headBuf=Buffer.alloc(headLen)
  fs.readSync(fd,headBuf,0,headLen,0)
  tailBuf=Buffer.alloc(tailLen)
  fs.readSync(fd,tailBuf,0,tailLen,Math.max(0,size-tailLen))
  const scanLen=Math.min(size,262144)
  scanBuf=Buffer.alloc(scanLen)
  fs.readSync(fd,scanBuf,0,scanLen,0)
 }finally{fs.closeSync(fd)}

 const headStr=headBuf.toString('latin1')
 const tailStr=tailBuf.toString('latin1')
 const scanStr=scanBuf.toString('latin1')
 const pdfHeader=/%PDF-\d+\.\d+/i.test(headStr.slice(0,1024))
 if(!pdfHeader)return {valid:false,encrypted:false,reason:'missing_pdf_header'}

 const hasEof=/%%EOF/.test(tailStr)
 const hasStartXref=/startxref\s+\d+/.test(tailStr)
 const hasObj=/\b\d+\s+\d+\s+obj\b/.test(scanStr)&&/\bendobj\b/.test(scanStr+tailStr)
 const hasXref=/\bxref\b/.test(scanStr+tailStr)||/\/Type\s*\/XRef\b/.test(scanStr+tailStr)
 const valid=hasEof&&hasStartXref&&hasObj&&hasXref
 const encrypted=/\/Encrypt\b/.test(scanStr+tailStr)
 return {valid,encrypted,reason:valid?null:'corrupted_pdf'}
}

function isProbablyUtf8Text(buf){
 let text
 try{
  text=new TextDecoder('utf-8',{fatal:true}).decode(buf)
 }catch{return null}
 if(text.includes('\0'))return null
 // Reject buffers with excessive non-whitespace control chars
 let bad=0
 for(let i=0;i<text.length;i++){
  const c=text.charCodeAt(i)
  if(c<32&&c!==9&&c!==10&&c!==13)bad++
 }
 if(bad>0)return null
 return text
}

// Inspect real file content by magic bytes (never blindly trust extension).
export function inspectUploadedFile(filePath,origFilename='',opId=null){
 const stat=fs.statSync(filePath)
 if(stat.size<=0)throw new V3Error('INVALID_INPUT',opId,'empty file')
 const sampleLen=Math.min(stat.size,65536)
 const fd=fs.openSync(filePath,'r')
 const head=Buffer.alloc(sampleLen)
 try{fs.readSync(fd,head,0,sampleLen,0)}finally{fs.closeSync(fd)}

 // 1. PDF
 if(head.subarray(0,1024).toString('latin1').includes('%PDF-')){
  const pdfCheck=inspectPdfStructure(filePath,stat.size)
  if(!pdfCheck.valid){
   throw new V3Error('INVALID_INPUT',opId,'corrupted pdf (PD04)')
  }
  return {kind:'pdf',ext:'.pdf',mime:'application/pdf',encrypted:pdfCheck.encrypted}
 }

 // 2. PNG
 if(head.length>=24&&head[0]===0x89&&head[1]===0x50&&head[2]===0x4e&&head[3]===0x47&&head[4]===0x0d&&head[5]===0x0a&&head[6]===0x1a&&head[7]===0x0a){
  return {kind:'image',ext:'.png',mime:'image/png'}
 }

 // 3. JPEG
 if(head.length>=4&&head[0]===0xff&&head[1]===0xd8&&head[2]===0xff){
  return {kind:'image',ext:'.jpg',mime:'image/jpeg'}
 }

 // 4. ISO BMFF: MP4 / MOV / M4A
 if(head.length>=12&&head.subarray(4,8).toString('ascii')==='ftyp'){
  const brand=head.subarray(8,12).toString('ascii')
  if(brand==='M4A '||brand==='M4B ')return {kind:'audio',ext:'.m4a',mime:'audio/mp4'}
  if(brand==='qt  ')return {kind:'video',ext:'.mov',mime:'video/quicktime'}
  const lowerExt=path.extname(origFilename||'').toLowerCase()
  if(lowerExt==='.m4a')return {kind:'audio',ext:'.m4a',mime:'audio/mp4'}
  if(lowerExt==='.mov')return {kind:'video',ext:'.mov',mime:'video/quicktime'}
  return {kind:'video',ext:'.mp4',mime:'video/mp4'}
 }

 // 5. WebM (EBML)
 if(head.length>=16&&head[0]===0x1a&&head[1]===0x45&&head[2]===0xdf&&head[3]===0xa3){
  if(head.subarray(0,64).toString('latin1').toLowerCase().includes('webm')){
   return {kind:'video',ext:'.webm',mime:'video/webm'}
  }
 }

 // 6. WAV
 if(head.length>=12&&head.subarray(0,4).toString('ascii')==='RIFF'&&head.subarray(8,12).toString('ascii')==='WAVE'){
  return {kind:'audio',ext:'.wav',mime:'audio/wav'}
 }

 // 7. MP3
 if((head.length>=3&&head.subarray(0,3).toString('ascii')==='ID3')||(head.length>=2&&head[0]===0xff&&(head[1]&0xe0)===0xe0)){
  return {kind:'audio',ext:'.mp3',mime:'audio/mpeg'}
 }

 // 8. UTF-8 HTML / Markdown / TXT (for files <= 32 MiB validate full UTF-8)
 if(stat.size<=32*1024*1024){
  const fullBuf=stat.size===sampleLen?head:fs.readFileSync(filePath)
  const text=isProbablyUtf8Text(fullBuf)
  if(text!==null){
   const trimmed=text.replace(/^\uFEFF/,'').trimStart()
   if(!trimmed)throw new V3Error('INVALID_INPUT',opId,'empty text file')
   const lower=trimmed.slice(0,2048).toLowerCase()
   const isSingleFile=/<!--\s*page saved with (?:singlefile|ego lite)\b/i.test(trimmed.slice(0,8192))
   const isHtml=isSingleFile||lower.startsWith('<!doctype html')||lower.startsWith('<html')||(/<html[\s>]/i.test(lower)&&/<body[\s>]/i.test(text.slice(0,16384)))
   if(isHtml){
    return {kind:'article',ext:'.html',mime:'text/html; charset=utf-8',isSingleFile}
   }
   const origExt=path.extname(origFilename||'').toLowerCase()
   const isMd=origExt==='.md'||origExt==='.markdown'||/^#{1,6}\s+/m.test(trimmed.slice(0,4096))||/^```/m.test(trimmed.slice(0,4096))
   return {kind:'text',ext:isMd?'.md':'.txt',mime:'text/plain; charset=utf-8'}
  }
 }

 throw new V3Error('UNSUPPORTED',opId,'unsupported file content')
}

// Strict SSRF IP check (blocks loopback, RFC1918, CGNAT, link-local, metadata, ULA, multicast, reserved).
function parseIpv4Nums(ip){
 if(!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip))return null
 const parts=ip.split('.')
 if(parts.some(p=>p.length>1&&p.startsWith('0')))return null
 const nums=parts.map(Number)
 return nums.every(n=>n>=0&&n<=255)?nums:null
}

function isBlockedIpv4(nums){
 if(!nums)return true
 const [a,b,c]=nums
 if(a===0||a===10||a===127)return true
 if(a===100&&b>=64&&b<=127)return true // CGNAT 100.64.0.0/10
 if(a===169&&b===254)return true // link-local & cloud metadata
 if(a===172&&b>=16&&b<=31)return true
 if(a===192&&b===0&&(c===0||c===2))return true
 if(a===192&&b===168)return true
 if(a===198&&(b===18||b===19))return true
 if(a===198&&b===51&&c===100)return true
 if(a===203&&b===0&&c===113)return true
 if(a>=224)return true // multicast + reserved
 return false
}

export function isBlockedIp(raw){
 if(typeof raw!=='string'||!raw.trim())return true
 const s=raw.trim().replace(/^\[|\]$/g,'').replace(/%[a-zA-Z0-9._-]+$/,'').toLowerCase()
 const v4=parseIpv4Nums(s)
 if(v4)return isBlockedIpv4(v4)
 if(!net.isIPv6(s))return true
 if(s==='::'||s==='::1')return true
 // IPv4-mapped IPv6
 const mapped=/^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s)
 if(mapped)return isBlockedIpv4(parseIpv4Nums(mapped[1]))
 const mappedHex=/^(?:0*:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s)
 if(mappedHex){
  const hi=parseInt(mappedHex[1],16),lo=parseInt(mappedHex[2],16)
  return isBlockedIpv4([hi>>8,hi&0xff,lo>>8,lo&0xff])
 }
 const firstHex=parseInt(s.split(':')[0]||'0',16)
 if((firstHex&0xfe00)===0xfc00)return true // ULA fc00::/7
 if((firstHex&0xffc0)===0xfe80)return true // link-local fe80::/10
 if((firstHex&0xff00)===0xff00)return true // multicast ff00::/8
 if(firstHex===0)return true
 return false
}

const BLOCKED_HOSTS=/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal|metadata\.goog)$/i

export async function assertSafeRemoteUrl(rawUrl,resolver=null){
 const u=validateUrlSyntax(rawUrl)
 const host=u.hostname.replace(/^\[|\]$/g,'').toLowerCase()
 if(!host||BLOCKED_HOSTS.test(host)){
  throw new V3Error('FORBIDDEN',null,'blocked private host')
 }
 if(net.isIP(host)){
  if(isBlockedIp(host))throw new V3Error('FORBIDDEN',null,'blocked private ip')
  return u
 }
 const resolveFn=resolver||(h=>dns.lookup(h,{all:true}))
 let addrs
 try{
  addrs=await resolveFn(host)
 }catch(e){
  if(/仅限本机离线阅读/.test(String(e?.message||''))){
   const err=new Error('offline_blocked')
   err.code='OFFLINE_BLOCKED'
   throw err
  }
  throw e
 }
 if(!Array.isArray(addrs)||!addrs.length)throw new V3Error('FORBIDDEN',null,'dns empty')
 for(const a of addrs){
  const ip=typeof a==='string'?a:a?.address
  if(isBlockedIp(ip))throw new V3Error('FORBIDDEN',null,'dns resolved to private ip')
 }
 return u
}

export async function safeFetchWithRedirects(rawUrl,{fetcher=null,resolver=null,maxRedirects=5}={}){
 let current=rawUrl
 const visited=[rawUrl]
 for(let hop=0;hop<=maxRedirects;hop++){
  await assertSafeRemoteUrl(current,resolver)
  let res
  try{
   res=fetcher?await fetcher(current,{hop}):await globalThis.fetch(current,{redirect:'manual'})
  }catch(e){
   if(/仅限本机离线阅读/.test(String(e?.message||''))){
    const err=new Error('offline_blocked')
    err.code='OFFLINE_BLOCKED'
    throw err
   }
   throw e
  }
  const status=res.status
  const loc=res.headers?.get?res.headers.get('location'):(res.headers?.location||res.headers?.Location)
  if(status>=300&&status<400&&loc){
   const next=new URL(loc,current).href
   await assertSafeRemoteUrl(next,resolver)
   current=next
   visited.push(next)
   continue
  }
  return {finalUrl:current,visited,response:res}
 }
 throw new V3Error('FORBIDDEN',null,'too many redirects')
}

// Canonicalize URL while preserving semantic parameters (e.g. Bilibili ?p=2, YouTube ?v=..., WeChat sn).
const TRACKING_PARAMS=new Set([
 'utm_source','utm_medium','utm_campaign','utm_term','utm_content','utm_id',
 'spm_id_from','vd_source','from','isappinstalled','chksm','scene','subscene',
 'clicktime','enterid','sessionid','fbclid','gclid','share_source','share_medium',
 'share_plat','share_session_id','share_tag','bbid','ts','buvid','up_id',
])

export function canonicalizeUrl(raw){
 try{
  const u=new URL(raw)
  if(!['http:','https:'].includes(u.protocol))return ''
  u.hash=''
  u.hostname=u.hostname.toLowerCase()
  let timeAnchor=null
  // Extract YouTube time anchor t= before canonicalizing
  if(/(?:^|\.)youtube\.com$|^youtu\.be$/i.test(u.hostname)){
   const t=u.searchParams.get('t')||u.searchParams.get('start')
   if(t){
    const m=/^(?:(\d+)h)?(?:(\d+)m)?(\d+)s?$/i.exec(t)
    if(m)timeAnchor=(Number(m[1]||0)*3600)+(Number(m[2]||0)*60)+Number(m[3]||0)
   }
  }
  // Remove only pure tracking params; keep semantic params like p, v, __biz, mid, idx, sn
  const kept=[]
  for(const [k,v] of u.searchParams.entries()){
   if(TRACKING_PARAMS.has(k.toLowerCase()))continue
   // Keep YouTube t on query? Keep canonical video URL stable while returning timeAnchor separately
   if(/(?:^|\.)youtube\.com$|^youtu\.be$/i.test(u.hostname)&&(k==='t'||k==='start'))continue
   kept.push([k,v])
  }
  kept.sort((a,b)=>a[0].localeCompare(b[0])||a[1].localeCompare(b[1]))
  u.search=''
  for(const [k,v] of kept)u.searchParams.append(k,v)
  // Normalize Bilibili trailing slash on /video/BV...
  if(/(?:^|\.)bilibili\.com$/i.test(u.hostname)&&/^\/video\/BV[0-9A-Za-z]+\/$/.test(u.pathname)){
   u.pathname=u.pathname.slice(0,-1)
  }
  // Normalize youtu.be/<id> -> https://www.youtube.com/watch?v=<id>
  if(u.hostname==='youtu.be'&&u.pathname.length>1){
   const vid=u.pathname.slice(1).split('/')[0]
   return {canonical:`https://www.youtube.com/watch?v=${encodeURIComponent(vid)}`,timeAnchor}
  }
  return {canonical:u.href,timeAnchor}
 }catch{
  return {canonical:'',timeAnchor:null}
 }
}

// Clean Markdown syntax for homepage excerpts & card previews without harming numbers, negations, or punctuation.
export function cleanMarkdownExcerpt(text){
 if(typeof text!=='string'||!text)return ''
 let s=text
 // Remove fenced code delimiters while preserving inner text
 s=s.replace(/^ {0,3}(?:```|~~~)[^\n]*$/gm,'')
 // Images: ![alt](url) -> alt
 s=s.replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1')
 // Links: [label](url) -> label
 s=s.replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
 // ATX headings, blockquotes, list markers per line
 s=s.replace(/^ {0,3}#{1,6}\s+/gm,'')
 s=s.replace(/^ {0,3}(?:>\s?)+/gm,'')
 s=s.replace(/^ {0,3}[-*+]\s+/gm,'')
 // Horizontal rules
 s=s.replace(/^ {0,3}(?:[-*_]\s*){3,}$/gm,'')
 // Inline code: `code` -> code
 s=s.replace(/`([^`\n]+)`/g,'$1')
 // Bold+italic, bold, strikethrough (works across CJK seamlessly)
 s=s.replace(/\*\*\*([^*\n]+?)\*\*\*/g,'$1')
 s=s.replace(/\*\*([^*\n]+?)\*\*/g,'$1')
 s=s.replace(/~~([^~\n]+?)~~/g,'$1')
 // Single * italic: match *text* when non-space inside
 s=s.replace(/\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*/g,'$1')
 // Underscore bold/italic: boundary-aware so identifiers like foo_bar_baz stay intact
 s=s.replace(/(^|[^\p{L}\p{N}_])__([^\s_\n](?:[^_\n]*?[^\s_\n])?)__(?=$|[^\p{L}\p{N}_])/gu,'$1$2')
 s=s.replace(/(^|[^\p{L}\p{N}_])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?=$|[^\p{L}\p{N}_])/gu,'$1$2')
 // Clean table pipe edges cleanly while keeping cell text readable
 s=s.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm,'')
 s=s.replace(/^\s*\|\s*|\s*\|\s*$/gm,'')
 s=s.replace(/\s*\|\s*/g,' · ')
 // Normalize spaces per line
 s=s.split(/\r?\n/).map(line=>line.replace(/[ \t]+/g,' ').trim()).filter(Boolean).join('\n')
 return s
}
