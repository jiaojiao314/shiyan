import {randomBytes,randomUUID} from 'node:crypto'
import {dbOpen,hash,now,atomic} from './db.mjs'
import {INTERNAL_BOTS} from './v3_search.mjs'
import {MAX_LINE_BYTES,openReadOnlyDb,createRoHandler} from './shiyan-ro.mjs'

const ALLOWED_BOT_SET=new Set(INTERNAL_BOTS)

export function initRoTokenSchema(db){
 db.exec(`
 CREATE TABLE IF NOT EXISTS v3_ro_bot_token(
  token_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL CHECK(bot_id IN ('02','03','05','07','09')),
  token_sha TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
 );
 CREATE INDEX IF NOT EXISTS v3_ro_bot_token_bot ON v3_ro_bot_token(bot_id);
 `)
}

export function createRoBotToken(db,{botId,label}){
 if(typeof botId!=='string'||!ALLOWED_BOT_SET.has(botId)){
  throw Error('仅允许为内部五 Bot（02/03/05/07/09）签发只读令牌，严禁外部共享 Bot 接入')
 }
 if(typeof label!=='string'||!label.trim()||label.length>120){
  throw Error('label 无效')
 }
 initRoTokenSchema(db)
 const tokenId=randomUUID()
 const token='syro_'+randomBytes(24).toString('hex')
 const tokenSha=hash(token)
 const createdAt=now()
 atomic(db,()=>{
  db.prepare(`INSERT INTO v3_ro_bot_token(token_id,bot_id,token_sha,label,created_at,revoked_at)
   VALUES(?,?,?,?,?,NULL)`).run(tokenId,botId,tokenSha,label.trim(),createdAt)
 })
 return {token_id:tokenId,bot_id:botId,label:label.trim(),token,created_at:createdAt}
}

export function listRoBotTokens(db){
 initRoTokenSchema(db)
 return db.prepare('SELECT token_id,bot_id,label,created_at,revoked_at FROM v3_ro_bot_token ORDER BY created_at DESC').all()
}

export function revokeRoBotToken(db,{tokenId=null,botId=null}){
 initRoTokenSchema(db)
 const t=now()
 if(tokenId){
  const r=db.prepare('UPDATE v3_ro_bot_token SET revoked_at=? WHERE token_id=? AND revoked_at IS NULL').run(t,tokenId)
  return {token_id:tokenId,revoked:r.changes,revoked_at:r.changes?t:null}
 }
 if(botId){
  const r=db.prepare('UPDATE v3_ro_bot_token SET revoked_at=? WHERE bot_id=? AND revoked_at IS NULL').run(t,botId)
  return {bot_id:botId,revoked:r.changes,revoked_at:r.changes?t:null}
 }
 throw Error('请指定 --token-id 或 --bot')
}

export function authenticateRoBotToken(db,req){
 const auth=req.headers.authorization
 if(typeof auth!=='string'||!auth.startsWith('Bearer '))return null
 const token=auth.slice(7).trim()
 if(!token||token.length<16||token.length>200||/\s/.test(token))return null
 const row=db.prepare(`
  SELECT token_id, bot_id, label, revoked_at
  FROM v3_ro_bot_token
  WHERE token_sha=?
 `).get(hash(token))
 if(!row||row.revoked_at)return null
 if(!ALLOWED_BOT_SET.has(row.bot_id))return null
 return {token_id:row.token_id,bot_id:row.bot_id,label:row.label}
}

function sendRoJson(res,status,obj){
 res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
 res.end(JSON.stringify(obj))
}

function makeRoErr(code,retryable=false,rid=null){
 return {v:1,rid,ok:false,error:{code,retryable}}
}

/**
 * Private LAN read-only HTTP RPC endpoint for ProM4 internal bots (05/07) and MiniM4 bots.
 * Always opens an independent SQLite ?mode=ro + PRAGMA query_only=ON connection and delegates
 * strictly to shiyan-ro.mjs createRoHandler(). Never logs query or quote content.
 */
export async function handleV3RoRpcHttp(db,dbPath,req,res,opts={}){
 if(req.method!=='POST'){
  return sendRoJson(res,405,makeRoErr('INVALID',false,null))
 }
 const identity=authenticateRoBotToken(db,req)
 if(!identity){
  return sendRoJson(res,401,makeRoErr('DENIED',false,null))
 }
 const clHeader=req.headers['content-length']
 if(clHeader!==undefined){
  const cl=Number(clHeader)
  if(!Number.isFinite(cl)||cl<0)return sendRoJson(res,400,makeRoErr('INVALID',false,null))
  if(cl>MAX_LINE_BYTES)return sendRoJson(res,413,makeRoErr('TOO_LARGE',false,null))
 }

 const chunks=[]
 let total=0
 for await(const chunk of req){
  total+=chunk.length
  if(total>MAX_LINE_BYTES){
   return sendRoJson(res,413,makeRoErr('TOO_LARGE',false,null))
  }
  chunks.push(chunk)
 }
 let bodyBuf=Buffer.concat(chunks)
 // Trim a single trailing \r\n or \n if sent by curl --data-binary
 if(bodyBuf.length>0&&bodyBuf[bodyBuf.length-1]===0x0a){
  bodyBuf=bodyBuf.subarray(0,bodyBuf.length-1)
  if(bodyBuf.length>0&&bodyBuf[bodyBuf.length-1]===0x0d){
   bodyBuf=bodyBuf.subarray(0,bodyBuf.length-1)
  }
 }
 // Single JSON RPC object per HTTP request (reject embedded newlines)
 if(bodyBuf.includes(0x0a)||bodyBuf.includes(0x0d)){
  return sendRoJson(res,400,makeRoErr('INVALID',false,null))
 }

 let roDb=null
 try{
  roDb=openReadOnlyDb(dbPath,opts.busyTimeoutMs||2000)
  const handler=createRoHandler({
   rawBotId:identity.bot_id,
   db:roDb,
   timeoutMs:opts.timeoutMs||5000,
   onAudit:opts.onAudit||null,
  })
  const resp=handler.handleLine(bodyBuf)
  return sendRoJson(res,200,resp)
 }catch{
  return sendRoJson(res,500,makeRoErr('INTERNAL',false,null))
 }finally{
  if(roDb){
   try{roDb.close()}catch{}
  }
 }
}

async function cli(){
 const [sub,...args]=process.argv.slice(2)
 const db=dbOpen()
 try{
  const flag=name=>{
   const i=args.indexOf(name)
   return i>=0&&i+1<args.length?args[i+1]:null
  }
  if(sub==='create'){
   const botId=flag('--bot')
   const label=flag('--label')||`Bot-${botId}`
   console.log(JSON.stringify(createRoBotToken(db,{botId,label})))
  }else if(sub==='list'){
   console.log(JSON.stringify(listRoBotTokens(db)))
  }else if(sub==='revoke'){
   console.log(JSON.stringify(revokeRoBotToken(db,{tokenId:flag('--token-id'),botId:flag('--bot')})))
  }else{
   console.error('用法: ./run ro-token create --bot <02|03|05|07|09> --label <name> | list | revoke --token-id <id> | --bot <id>')
   process.exitCode=1
  }
 }catch(e){
  console.error(String(e?.message||e))
  process.exitCode=1
 }finally{db.close()}
}

if(process.argv[1]===new URL(import.meta.url).pathname)cli()
