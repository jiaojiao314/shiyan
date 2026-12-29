import {createPlayerController,computePrerollTargetSec,findActiveUtterance,isTimeSeekable} from '../v3_player_logic.mjs'
const $=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)]
const {view,revision,slug}=globalThis.document?.body.dataset||{}
export function attribution(v){
 return '我的判断'
}
export function changeRows(versions){
 return versions.slice(0,2).reverse().map((row,i,rows)=>({
  label:(i===rows.length-1?'当前':'上次')+' · '+attribution(row),
  verdict:row.verdict
 }))
}
export function interval(data,variant){
 const start=variant==='raw'?data.rawStart:data.start
 const end=variant==='raw'?data.rawEnd:data.end
 if(start==null)return null
 return {start:Number(start),end:end==null?Infinity:Number(end)}
}
export function atTime(cues,time){
 return cues.findLast(c=>c.start<=time&&time<c.end)?.node
}
function clock(seconds){
 const ms=Math.round(seconds*1000)
 const part=n=>String(n).padStart(2,'0')
 const fraction=String(ms%1000).padStart(3,'0').replace(/0$/,'')
 return part(Math.floor(ms/60000))+':'+part(Math.floor(ms/1000)%60)+'.'+fraction
}
const inspecting=new URLSearchParams(globalThis.location?.search).get('inspect')==='1'
function localLink(href){
 if(!inspecting||!/^\/(?![\/\\]|media\/)/.test(href))return href
 const url=new URL(href,location.origin)
 url.searchParams.set('inspect','1')
 return url.pathname+url.search+url.hash
}
function el(tag,text,attrs={}){
 if(tag==='a'&&attrs.href)attrs={...attrs,href:localLink(attrs.href)}
 const n=document.createElement(tag)
 if(text!=null)n.textContent=text
 Object.assign(n,attrs)
 return n
}
const link=(label,href)=>el('a',label,{href})
const fmt=t=>new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
const fmtShort=t=>{
 if(!t)return ''
 const d=new Date(t)
 return Number.isFinite(+d)?new Date(+d+28800000).toISOString().slice(0,16).replace('T',' '):''
}
const where=m=>'/'+m.revision+'.html#note-'+m.id
const KINDS={article:'文章',video:'视频',audio:'音频',pdf:'文档',text:'文字'}
let S,timer,activeUndo=null,toastPaused=false,toastDuration=2400
function hideToast(){
 const box=$('#toast')
 if(!box)return
 box.hidden=true
 clearTimeout(timer)
 activeUndo=null
}
function scheduleToastHide(ms){
 clearTimeout(timer)
 if(toastPaused)return
 timer=setTimeout(()=>hideToast(),ms)
}
function toast(text,opts={}){
 const box=$('#toast'),msg=$('#toastMsg'),undoBtn=$('#toastUndo'),closeBtn=$('#toastClose')
 if(!box)return
 const duration=opts.duration||(opts.undo||opts.link?5000:2400)
 toastDuration=duration
 activeUndo=typeof opts.undo==='function'?opts.undo:null
 if(msg){
  msg.replaceChildren(document.createTextNode(text))
  if(opts.link?.href){
   const a=link(opts.link.label||'查看 ↗',opts.link.href)
   a.className='toast-link'
   msg.append(document.createTextNode('　'),a)
  }
 }else box.textContent=text
 if(undoBtn){
  undoBtn.hidden=!activeUndo
  undoBtn.onclick=async()=>{
   const fn=activeUndo
   hideToast()
   if(fn)await fn()
  }
 }
 if(closeBtn)closeBtn.onclick=hideToast
 box.hidden=false
 scheduleToastHide(duration)
}
if(globalThis.document){
 document.addEventListener('DOMContentLoaded',()=>{
  const box=$('#toast')
  if(!box)return
  box.addEventListener('mouseenter',()=>{toastPaused=true;clearTimeout(timer)})
  box.addEventListener('mouseleave',()=>{toastPaused=false;if(!box.hidden)scheduleToastHide(2000)})
  box.addEventListener('focusin',()=>{toastPaused=true;clearTimeout(timer)})
  box.addEventListener('focusout',()=>{toastPaused=false;if(!box.hidden)scheduleToastHide(2000)})
 })
 document.addEventListener('keydown',e=>{
  const box=$('#toast')
  if(e.key==='Escape'&&box&&!box.hidden){hideToast();return}
  if((e.metaKey||e.ctrlKey)&&!e.shiftKey&&e.key.toLowerCase()==='z'&&activeUndo){
   const tag=document.activeElement?.tagName
   if(['INPUT','TEXTAREA','SELECT'].includes(tag)||document.activeElement?.isContentEditable)return
   e.preventDefault()
   const fn=activeUndo
   hideToast()
   fn()
  }
 })
}
async function api(path,body){
 const res=await fetch(path,body?{method:'POST',headers:{'content-type':'application/json','x-reader':'local'},body:JSON.stringify(body),keepalive:true}:{})
 if(!res.ok)throw Error('读取或保存失败，请核对内容后重试')
 return res.json()
}
globalThis.window?.addEventListener('unhandledrejection',e=>toast(e.reason?.message||'操作失败，请重试'))
async function save(x,opts={}){
 const res=await api('/record',x)
 S=await api('/state')
 if(!opts.silent)toast(opts.toastText||'已保存')
 return res.id
}
function edit(title,fields,submit){
 const form=$('#editor')
 form.replaceChildren(el('h2',title))
 for(const [name,label,options,value] of fields){
  const row=el('label',label)
  const input=el(options?'select':'textarea',null,{name,required:true})
  if(options)for(const [id,text] of options)input.append(el('option',text,{value:id}))
  else input.maxLength=name==='question'?180:5000
  if(value)input.value=value
  row.append(input);form.append(row)
 }
 const cancel=el('button','取消',{type:'button',onclick:()=>$('#formBox').close()})
 const send=el('button',title==='记录我的判断'?'本人确认并保存':'保存',{type:'submit'})
 const error=el('small')
 form.append(send,cancel,error)
 form.onsubmit=async e=>{
  e.preventDefault();send.disabled=true
  try{await submit(Object.fromEntries(new FormData(form)));$('#formBox').close()}
  catch(e){error.textContent=e.message}finally{send.disabled=false}
 }
 $('#formBox').showModal()
}
const SIDE_LABELS={pro:'支持',con:'反证',context:'背景'}
const HEALTH_LABELS={
 valid:'原件有效',
 revision_changed:'原件已换版',
 anchor_broken:'锚点失效',
 source_missing:'原件缺失',
}
function fmtMsClock(ms){
 if(typeof ms!=='number'||!Number.isFinite(ms)||ms<0)return '00:00'
 const sec=Math.floor(ms/1000),h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60),s=sec%60
 const mm=String(m).padStart(2,'0'),ss=String(s).padStart(2,'0')
 return h>0?`${String(h).padStart(2,'0')}:${mm}:${ss}`:`${mm}:${ss}`
}
function evidenceHref(m){
 const health=m.anchor_health||{status:'valid'}
 if(health.status==='source_missing')return health.supply_href||null
 const targetRev=health.status==='revision_changed'&&health.current_revision_id?health.current_revision_id:m.revision
 const qs=new URLSearchParams()
 if(m.evidence)qs.set('evidence',m.evidence)
 qs.set('note',m.id)
 if(m.anchor_kind==='media_ms'&&m.anchor?.start_ms!=null)qs.set('t_ms',String(m.anchor.start_ms))
 return '/'+targetRev+'.html?'+qs.toString()+'#note-'+m.id
}
function tokenizeDiff(text){
 return String(text||'').match(/[\u4e00-\u9fff]|[A-Za-z0-9_.-]+|\s+|[^\s]/g)||[]
}
export function diffTokens(oldText,newText){
 const a=tokenizeDiff(oldText),b=tokenizeDiff(newText)
 const m=a.length,n=b.length
 if(m===0&&n===0)return []
 if(m*n>120000){
  const res=[]
  if(oldText)res.push({type:'del',text:String(oldText)})
  if(newText)res.push({type:'add',text:String(newText)})
  return res
 }
 const dp=Array.from({length:m+1},()=>new Uint16Array(n+1))
 for(let i=m-1;i>=0;i--){
  for(let j=n-1;j>=0;j--){
   dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1])
  }
 }
 const ops=[]
 let i=0,j=0
 while(i<m&&j<n){
  if(a[i]===b[j]){ops.push({type:'eq',text:a[i++]});j++}
  else if(dp[i+1][j]>=dp[i][j+1])ops.push({type:'del',text:a[i++]})
  else ops.push({type:'add',text:b[j++]})
 }
 while(i<m)ops.push({type:'del',text:a[i++]})
 while(j<n)ops.push({type:'add',text:b[j++]})
 const merged=[]
 for(const op of ops){
  const prev=merged.at(-1)
  if(prev&&prev.type===op.type)prev.text+=op.text
  else merged.push({...op})
 }
 return merged
}
function renderDiffNode(oldText,newText){
 const frag=document.createDocumentFragment()
 const ops=diffTokens(oldText,newText)
 if(!ops.length){frag.append(document.createTextNode('（无内容）'));return frag}
 for(const op of ops){
  if(op.type==='eq')frag.append(document.createTextNode(op.text))
  else if(op.type==='add')frag.append(el('ins',op.text,{className:'diff-add'}))
  else frag.append(el('del',op.text,{className:'diff-del'}))
 }
 return frag
}
function renderVersionDiffBox(curr,prev,issueMarks,headingText){
 const box=el('section',null,{className:'diff-card'})
 const head=el('div',null,{className:'diff-head'})
 head.append(el('h3',headingText),el('span',`${fmt(prev.created)} → ${fmt(curr.created)}`,{className:'diff-time'}))
 box.append(head)
 const fields=[['verdict','判断结论'],['scope','适用边界'],['reason','变更理由'],['review','复核条件']]
 const dl=el('dl',null,{className:'diff-dl'})
 let changedCount=0
 for(const [key,label] of fields){
  if(String(curr[key]||'')===String(prev[key]||''))continue
  changedCount+=1
  const dd=el('dd',null,{className:'diff-text'})
  dd.append(renderDiffNode(prev[key]||'',curr[key]||''))
  dl.append(el('dt',label),dd)
 }
 if(!changedCount){
  box.append(el('p','本版相对上一版文字字段无差异。',{className:'byline'}))
 }else{
  box.append(dl)
 }
 if(curr.trigger_note){
  const tn=el('p',null,{className:'diff-trigger-note'})
  tn.append(el('strong','变更说明：'),document.createTextNode(curr.trigger_note))
  box.append(tn)
 }
 const linkedIds=Array.isArray(curr.evidence_ids)?curr.evidence_ids:[]
 if(linkedIds.length){
  const trigWrap=el('div',null,{className:'diff-triggers'})
  trigWrap.append(el('small','关联触发证据：'))
  for(const evId of linkedIds){
   const ev=issueMarks.find(m=>m.evidence===evId||m.id===evId)
   if(!ev)continue
   const href=evidenceHref(ev)
   const lbl=`[${SIDE_LABELS[ev.side]||'证据'}] ${ev.quote.slice(0,36)}${ev.quote.length>36?'…':''}`
   if(href){
    const a=link(lbl+' ↗',href);a.className='trigger-chip'
    trigWrap.append(a)
   }else{
    trigWrap.append(el('span',lbl+'（原件缺失）',{className:'trigger-chip missing'}))
   }
  }
  box.append(trigWrap)
 }
 return box
}
function renderEvidenceCard(m){
 const card=el('article',null,{className:'ev-card ev-side-'+(m.side||'context')})
 const health=m.anchor_health||{status:'valid',reason:'原件与锚点有效',locator_label:'原文'}
 const top=el('div',null,{className:'ev-card-head'})
 top.append(
  el('span',SIDE_LABELS[m.side]||'证据',{className:'ev-badge ev-badge-'+(m.side||'context')}),
  el('span',HEALTH_LABELS[health.status]||health.status,{className:'health-pill health-'+health.status,title:health.reason})
 )
 const bq=el('blockquote',m.quote,{className:'ev-quote'})
 card.append(top,bq)
 if(m.rationale){
  const rat=el('p',null,{className:'ev-rationale'})
  rat.append(el('strong','关联理由：'),document.createTextNode(m.rationale))
  card.append(rat)
 }else if(m.note){
  const note=el('p',null,{className:'ev-rationale'})
  note.append(el('strong','私注：'),document.createTextNode(m.note))
  card.append(note)
 }
 const prov=el('div',null,{className:'ev-prov'})
 prov.append(el('span',[m.title,m.author,health.locator_label].filter(Boolean).join('　·　')))
 card.append(prov)
 if(health.status!=='valid'){
  card.append(el('p',health.reason,{className:'ev-health-warn'}))
 }
 const acts=el('div',null,{className:'ev-actions'})
 const href=evidenceHref(m)
 if(href){
  const goLabel=health.status==='valid'?'回到原文核验 ↗':(health.status==='source_missing'?'前往补齐原件 ↗':'前往核验并恢复锚点 ↗')
  const a=link(goLabel,href);a.className='btn-link primary'
  acts.append(a)
 }else{
  acts.append(el('span','原件已缺失或撤回，无法回跳',{className:'byline'}))
 }
 card.append(acts)
 return card
}
function openJudgeDialog(issueId,prevVer,issueMarks){
 const form=$('#editor')
 form.replaceChildren(el('h2',prevVer?'更新我的判断':'写下我的判断'))
 const fieldDefs=[
  ['verdict','当前判断结论',prevVer?.verdict||'',true],
  ['scope','适用范围与前提边界',prevVer?.scope||'',true],
  ['reason','本次判断的依据或变化原因','',true],
  ['review','下次复核条件（什么情况下改判）',prevVer?.review||'',true],
  ['trigger_note','变更触发备注（可选）','',false],
 ]
 for(const [name,label,val,req] of fieldDefs){
  const row=el('label',label)
  const ta=el('textarea',null,{name,required:req,maxLength:name==='trigger_note'?1000:5000})
  ta.rows=name==='trigger_note'?2:3
  if(val)ta.value=val
  row.append(ta)
  form.append(row)
 }
 if(issueMarks.length){
  const fs=el('fieldset',null,{className:'ev-picker'})
  fs.append(el('legend','勾选触发本次判断的证据（可多选）'))
  for(const m of issueMarks){
   const lbl=el('label',null,{className:'ev-pick-item'})
   const cb=el('input',null,{type:'checkbox',name:'evidence_ids',value:m.evidence||m.id})
   const txt=el('span',`[${SIDE_LABELS[m.side]||'证据'}] ${m.quote.slice(0,48)}${m.quote.length>48?'…':''}（${m.title}）`)
   lbl.append(cb,txt)
   fs.append(lbl)
  }
  form.append(fs)
 }
 const cancel=el('button','取消',{type:'button',onclick:()=>$('#formBox').close()})
 const send=el('button','本人确认并保存',{type:'submit'})
 const error=el('small')
 form.append(send,cancel,error)
 form.onsubmit=async e=>{
  e.preventDefault();send.disabled=true;error.textContent=''
  try{
   const fd=new FormData(form)
   const evidence_ids=fd.getAll('evidence_ids')
   await save({
    action:'judge',
    issue:issueId,
    verdict:String(fd.get('verdict')||'').trim(),
    scope:String(fd.get('scope')||'').trim(),
    reason:String(fd.get('reason')||'').trim(),
    review:String(fd.get('review')||'').trim(),
    trigger_note:String(fd.get('trigger_note')||'').trim(),
    evidence_ids,
   },{toastText:prevVer?'判断已更新，已记录版本差异':'判断已确认保存'})
   $('#formBox').close()
   issues()
  }catch(err){error.textContent=err.message}finally{send.disabled=false}
 }
 $('#formBox').showModal()
}
function openAttachToIssueDialog({mode,markPayload,existingAnnotation,previewQuote,locatorLabel,onDone}){
 const form=$('#editor')
 form.replaceChildren(el('h2','加入议题证据'))
 const preview=el('div',null,{className:'attach-preview'})
 if(locatorLabel)preview.append(el('small',locatorLabel))
 preview.append(el('blockquote',previewQuote.slice(0,220)+(previewQuote.length>220?'…':'')))
 form.append(preview)

 const issueRow=el('label','选择议题')
 const issueSel=el('select',null,{name:'issue',required:true})
 for(const i of S.issues)issueSel.append(el('option',i.question,{value:i.id}))
 issueSel.append(el('option','＋ 当场新建议题…',{value:'__new__'}))
 if(!S.issues.length)issueSel.value='__new__'
 issueRow.append(issueSel)
 form.append(issueRow)

 const newRow=el('label','新议题问题',{className:'new-issue-row'})
 const newInput=el('input',null,{name:'new_issue_question',maxLength:180,placeholder:'例如：端侧模型能否替代云端代码审计？'})
 newRow.append(newInput)
 newRow.hidden=issueSel.value!=='__new__'
 newInput.required=issueSel.value==='__new__'
 issueSel.onchange=()=>{
  const isNew=issueSel.value==='__new__'
  newRow.hidden=!isNew
  newInput.required=isNew
 }
 form.append(newRow)

 const sideRow=el('label','证据关系（由本人显式判断）')
 const sideSel=el('select',null,{name:'side',required:true})
 for(const [val,lbl] of [['pro','支持（Pro）'],['con','反证（Con）'],['context','背景（Context）']]){
  sideSel.append(el('option',lbl,{value:val}))
 }
 sideRow.append(sideSel)
 form.append(sideRow)

 const ratRow=el('label','一句关联理由（为何支持/反证/补充此议题）')
 const ratInput=el('textarea',null,{name:'rationale',maxLength:1000,placeholder:'例如：实测显示在本地 4-bit 量化下仍出现 12% 漏检，构成反证。'})
 ratInput.rows=2
 ratRow.append(ratInput)
 form.append(ratRow)

 const cancel=el('button','取消',{type:'button',onclick:()=>$('#formBox').close()})
 const send=el('button','加入议题',{type:'submit'})
 const error=el('small')
 form.append(send,cancel,error)

 form.onsubmit=async e=>{
  e.preventDefault();send.disabled=true;error.textContent=''
  try{
   const fd=new FormData(form)
   const selIssue=String(fd.get('issue')||'')
   const isNew=selIssue==='__new__'
   const newQ=String(fd.get('new_issue_question')||'').trim()
   const side=String(fd.get('side')||'pro')
   const rationale=String(fd.get('rationale')||'').trim()
   const common=isNew?{new_issue_question:newQ,side,rationale}:{issue:selIssue,side,rationale}
   let res
   if(mode==='link'){
    res=await api('/record',{action:'link_evidence',annotation:existingAnnotation.id,...common})
   }else{
    res=await api('/record',{...markPayload,...common})
   }
   S=await api('/state')
   $('#formBox').close()
   const issueId=res.issue||selIssue
   toast(`已作为「${SIDE_LABELS[side]}」加入议题`,{
    duration:5000,
    link:issueId&&issueId!=='__new__'?{label:'查看该议题 ↗',href:'/issues.html#'+issueId}:null,
   })
   if(onDone)onDone(res)
  }catch(err){error.textContent=err.message}finally{send.disabled=false}
 }
 $('#formBox').showModal()
}
const version=id=>S.versions.find(v=>v.issue===id)
function decision(v,issueMarks=[]){
 const n=el('div',null,{className:'decision-box'})
 if(!v){n.append(el('p','尚未形成判断，可先收集支持与反证后再由本人确认结论。',{className:'byline'}));return n}
 n.append(el('small',attribution(v)+'　·　更新于 '+fmt(v.created)),el('p',v.verdict,{className:'verdict'}))
 const dl=el('dl')
 for(const [label,text] of [['适用边界',v.scope],['变更理由',v.reason],['复核条件',v.review]])dl.append(el('dt',label),el('dd',text))
 n.append(dl)
 if(Array.isArray(v.evidence_ids)&&v.evidence_ids.length&&issueMarks.length){
  const trig=el('div',null,{className:'diff-triggers'})
  trig.append(el('small','关联证据：'))
  for(const evId of v.evidence_ids){
   const ev=issueMarks.find(m=>m.evidence===evId||m.id===evId)
   if(!ev)continue
   const href=evidenceHref(ev)
   const lbl=`[${SIDE_LABELS[ev.side]||'证据'}] ${ev.quote.slice(0,32)}${ev.quote.length>32?'…':''}`
   if(href){const a=link(lbl+' ↗',href);a.className='trigger-chip';trig.append(a)}
   else trig.append(el('span',lbl,{className:'trigger-chip missing'}))
  }
  n.append(trig)
 }
 return n
}
function issues(){
 const root=$('#issues'), id=location.hash.slice(1), issue=S.issues.find(i=>i.id===id)
 root.replaceChildren()
 if(!issue){
  root.append(el('h1','议题'))
  if(!S.issues.length)root.append(el('p','暂无议题。可点击下方按钮新建，或在阅读文章时划词直接加入议题。',{className:'byline'}))
  for(const item of S.issues){
   const itemMarks=S.marks.filter(m=>m.issue===item.id)
   const proN=itemMarks.filter(m=>m.side==='pro').length
   const conN=itemMarks.filter(m=>m.side==='con').length
   const ctxN=itemMarks.filter(m=>m.side==='context').length
   const verN=S.versions.filter(v=>v.issue===item.id).length
   const card=el('article',null,{className:'issue'})
   const title=el('h2')
   title.append(link(item.question,'#'+item.id))
   const stats=el('div',null,{className:'issue-stats'})
   stats.append(
    el('span',`支持 ${proN}`,{className:'ev-badge ev-badge-pro'}),
    el('span',`反证 ${conN}`,{className:'ev-badge ev-badge-con'}),
    el('span',`背景 ${ctxN}`,{className:'ev-badge ev-badge-context'}),
    el('span',`${verN} 版判断`,{className:'state-pill'})
   )
   card.append(title,stats,decision(version(item.id),itemMarks))
   root.append(card)
  }
 }else{
  const issueVersions=S.versions.filter(r=>r.issue===id)
  const v=issueVersions[0]||null
  const issueMarks=S.marks.filter(m=>m.issue===id)
  const proRows=issueMarks.filter(m=>m.side==='pro')
  const conRows=issueMarks.filter(m=>m.side==='con')
  const ctxRows=issueMarks.filter(m=>m.side==='context')

  const back=link('← 全部议题','/issues.html');back.className='back-link'
  const header=el('section',null,{className:'issue-hero'})
  const stats=el('div',null,{className:'issue-stats'})
  stats.append(
   el('span',`支持 ${proRows.length}`,{className:'ev-badge ev-badge-pro'}),
   el('span',`反证 ${conRows.length}`,{className:'ev-badge ev-badge-con'}),
   el('span',`背景 ${ctxRows.length}`,{className:'ev-badge ev-badge-context'}),
   el('span',`历次判断 ${issueVersions.length} 版`,{className:'state-pill'})
  )
  const judgeWrap=el('div',null,{className:'issue-verdict-panel'})
  const judgeHead=el('div',null,{className:'issue-verdict-head'})
  judgeHead.append(el('h2','当前判断'))
  const change=el('button',v?'更新判断':'写下判断',{type:'button',className:'btn-primary',onclick:()=>openJudgeDialog(id,v,issueMarks)})
  judgeHead.append(change)
  judgeWrap.append(judgeHead,decision(v,issueMarks))
  header.append(back,el('h1',issue.question),stats,judgeWrap)
  root.append(header)

  if(issueVersions.length>=2){
   root.append(renderVersionDiffBox(issueVersions[0],issueVersions[1],issueMarks,'最新判断变化（相对上一版）'))
  }

  // Strictly symmetric Pro & Con columns
  const pair=el('section',null,{className:'pair evidence-pair','aria-label':'支持与反证证据对等对照'})
  for(const [side,label,rows] of [['pro','支持证据',proRows],['con','反证证据',conRows]]){
   const group=el('div',null,{className:'ev-col ev-col-'+side})
   const colHead=el('div',null,{className:'ev-col-head'})
   colHead.append(el('h3',label),el('span',`${rows.length} 条`,{className:'state-pill'}))
   group.append(colHead)
   if(!rows.length){
    group.append(el('p',side==='pro'?'尚无支持证据。在文章、PDF 或视频中选中内容后点击「加入议题」并选择「支持」。':'尚无反证证据。反证与支持同等重要——请在阅读材料时主动收录限制条件、反例或相反数据。',{className:'ev-empty'}))
   }else{
    for(const m of rows)group.append(renderEvidenceCard(m))
   }
   pair.append(group)
  }
  root.append(pair)

  // Dedicated Background evidence section
  const ctxSec=el('section',null,{className:'context-evidence','aria-label':'背景证据'})
  const ctxHead=el('div',null,{className:'ev-col-head'})
  ctxHead.append(el('h3','背景证据'),el('span',`${ctxRows.length} 条`,{className:'state-pill'}))
  ctxSec.append(ctxHead)
  if(!ctxRows.length){
   ctxSec.append(el('p','尚无背景材料。可用于补充定义、行业前提或基准数据。',{className:'ev-empty'}))
  }else{
   const ctxGrid=el('div',null,{className:'context-grid'})
   for(const m of ctxRows)ctxGrid.append(renderEvidenceCard(m))
   ctxSec.append(ctxGrid)
  }
  root.append(ctxSec)

  // Complete Judgment History with expandable per-version Diff
  const history=el('details',null,{className:'version-history'})
  history.append(el('summary',`历次判断版本 · ${issueVersions.length}`))
  if(!issueVersions.length){
   history.append(el('p','尚无历史判断记录。',{className:'byline'}))
  }else{
   for(let i=0;i<issueVersions.length;i++){
    const row=issueVersions[i],prev=issueVersions[i+1]
    const itemBox=el('article',null,{className:'history-version'})
    itemBox.append(el('small',`第 ${issueVersions.length-i} 版${i===0?'（当前）':''}`))
    itemBox.append(decision(row,issueMarks))
    if(prev){
     const dToggle=el('details',null,{className:'ver-diff-toggle'})
     dToggle.append(el('summary',`查看相对第 ${issueVersions.length-i-1} 版的差异`))
     dToggle.append(renderVersionDiffBox(row,prev,issueMarks,`第 ${issueVersions.length-i-1} 版 → 第 ${issueVersions.length-i} 版差异`))
     itemBox.append(dToggle)
    }
    history.append(itemBox)
   }
  }
  root.append(history)
 }
 $('#newIssue').onclick=()=>edit('新建议题',[['question','想持续追踪什么问题？']],async values=>{
  const newId=await save({action:'issue',...values});location.hash=newId
 })
 window.scrollTo(0,0)
}
function isSlugRead(s){
 return S.reading.some(r=>r.slug===s&&r.done)
}
function isRevRead(rev){
 return S.reading.some(r=>r.current===rev&&r.done)
}
function renderResume(){
 const resume=$('#resume')
 if(!resume)return
 const items=(S.progress||[]).filter(p=>p.complete&&!isSlugRead(p.slug)).slice(0,3)
 if(!items.length){
  resume.replaceChildren()
  resume.hidden=true
  return
 }
 resume.hidden=false
 resume.replaceChildren()
 const r0=items[0]
 const main=el('div',null,{className:'resume-main'})
 main.dataset.rev=r0.revision
 main.dataset.read='0'
 const copy=el('div',null,{className:'resume-copy'})
 const kicker=el('div',null,{className:'resume-kicker'})
 kicker.append(el('small','继续上次阅读　·　'+(KINDS[r0.kind]||'材料')))
 if(r0.author)kicker.append(el('span',r0.author))
 const h2=el('h2')
 h2.append(link(r0.title,r0.href))
 const meta=el('div',null,{className:'resume-meta'})
 meta.append(
  el('span',`读到第 ${r0.block_index} / ${r0.total_blocks} 段 · 约 ${r0.percent}%`,{className:'progress-pill'}),
  el('span','上次阅读 '+fmtShort(r0.created))
 )
 copy.append(kicker,h2,meta)
 if(r0.block_preview)copy.append(el('p',r0.block_preview,{className:'resume-excerpt'}))
 const actions=el('div',null,{className:'resume-actions'})
 const go=link('继续阅读 ↗',r0.href)
 go.className='btn-primary'
 const toggle=el('button','标为已读',{type:'button',className:'read-toggle'})
 toggle.dataset.readToggle=''
 toggle.dataset.rev=r0.revision
 toggle.setAttribute('aria-pressed','false')
 actions.append(go,toggle)
 main.append(copy,actions)
 resume.append(main)
 if(items.length>1){
  const more=el('div',null,{className:'resume-more'})
  more.append(el('small','其他未读完'))
  const ul=el('ul')
  for(const item of items.slice(1)){
   const li=el('li')
   li.dataset.rev=item.revision
   const next=link('继续 ↗',item.href)
   next.className='resume-link'
   li.append(link(item.title,item.href),el('span',`约 ${item.percent}%`,{className:'progress-pill'}),next)
   ul.append(li)
  }
  more.append(ul)
  resume.append(more)
 }
}
function syncReadUi({targetSlug,targetRev},done){
 for(const btn of all('[data-read-toggle]')){
  if((targetRev&&btn.dataset.rev===targetRev)||(targetSlug&&btn.dataset.slug===targetSlug)){
   btn.textContent=done?'已读 · 标为未读':'标为已读'
   btn.setAttribute('aria-pressed',String(done))
  }
 }
 if($('#readState')&&((targetSlug&&slug===targetSlug)||(targetRev&&revision===targetRev))){
  $('#readState').textContent=done?'已读 · 标为未读':'标为已读'
  $('#readState').setAttribute('aria-pressed',String(done))
 }
 const list=$('#archiveList')
 const isLaterView=list?.dataset.later==='1'
 for(const card of all('[data-rev],[data-slug]')){
  const match=(targetRev&&card.dataset.rev===targetRev)||(targetSlug&&card.dataset.slug===targetSlug)
  if(!match)continue
  card.dataset.read=done?'1':'0'
  const badge=card.querySelector('[data-read-badge]')
  if(badge)badge.textContent=done?'已读':'未读'
  if(isLaterView&&card.classList.contains('result-card')){
   card.hidden=Boolean(done)
  }
 }
 if(list){
  const allCountEl=$('[data-count-all]')
  const unreadCountEl=$('[data-count-unread]')
  const totalCards=all('#archiveList .result-card')
  if(isLaterView){
   const remaining=totalCards.filter(c=>!c.hidden).length
   if(unreadCountEl)unreadCountEl.textContent=String(remaining)
   const emptyEl=$('#archiveEmpty')
   if(emptyEl)emptyEl.hidden=remaining>0
  }else if(unreadCountEl){
   const unreadCount=totalCards.filter(c=>c.dataset.read!=='1').length
   unreadCountEl.textContent=String(unreadCount)
   if(allCountEl)allCountEl.textContent=String(totalCards.length)
  }
 }
 if(view==='index')renderResume()
}
async function toggleReadStatus({targetSlug=null,targetRev=null},nextDone,opts={}){
 const payload=targetSlug?{action:'read',slug:targetSlug,done:Boolean(nextDone)}:{action:'read',revision:targetRev,done:Boolean(nextDone)}
 const res=await api('/record',payload)
 S=await api('/state')
 const finalDone=Boolean(res.done)
 const prevDone=Boolean(res.previous_done)
 const resolved={targetSlug:res.slug||targetSlug,targetRev:res.revision||targetRev}
 syncReadUi(resolved,finalDone)
 if(opts.isUndo){
  toast(finalDone?'已撤销，恢复为已读':'已撤销，恢复为未读',{duration:2400})
 }else{
  toast(finalDone?'已标为已读':'已标为未读',{
   duration:5000,
   undo:()=>toggleReadStatus(resolved,prevDone,{isUndo:true}),
  })
 }
}
function home(){
 const changes=$('#changes')
 if(changes)changes.replaceChildren()
 for(const i of S.issues){
  const list=S.versions.filter(v=>v.issue===i.id),v=list[0]
  if(!v)continue
  const node=el('article',null,{className:'issue'})
  node.append(el('small',list.length>1?'判断有变化':'待复盘'),el('h2'))
  node.lastChild.append(link(i.question,'/issues.html#'+i.id))
  const versions=el('div',null,{className:'comparison'})
  for(const row of changeRows(list)){
   const column=el('div')
   column.append(el('small',row.label),el('p',row.verdict))
   versions.append(column)
  }
  node.append(versions,el('p',list.length>1?v.reason:v.review))
  for(const m of S.marks.filter(m=>m.issue===i.id).slice(0,3)){
   const href=evidenceHref(m)
   const status=m.anchor_health?.status||'valid'
   let action=status==='valid'?'':HEALTH_LABELS[status]
   if(status==='source_missing')action+=href?'，去补齐':'，查看议题'
   const label=[SIDE_LABELS[m.side]||'证据',m.quote.slice(0,45),action].filter(Boolean).join(' · ')
   node.append(link(label+' ↗',href||'/issues.html#'+i.id),el('br'))
  }
  if(list.length>1&&changes)changes.append(node)
 }
 renderResume()
}
function escapeRegex(s){
 return String(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
}
function appendHighlighted(container,text,terms){
 const raw=String(text||'')
 const cleanTerms=[...new Set((terms||[]).map(t=>String(t||'').trim()).filter(Boolean))].sort((a,b)=>b.length-a.length)
 if(!raw||!cleanTerms.length){container.append(raw);return}
 const re=new RegExp(cleanTerms.map(escapeRegex).join('|'),'gi')
 let lastIdx=0,m
 while((m=re.exec(raw))!==null){
  if(m.index>lastIdx)container.append(raw.slice(lastIdx,m.index))
  container.append(el('mark',m[0],{className:'search-hit'}))
  lastIdx=m.index+m[0].length
  if(m[0].length===0)re.lastIndex+=1
 }
 if(lastIdx<raw.length)container.append(raw.slice(lastIdx))
}
function updateSearchScope(scope,indexStatus){
 const box=$('#searchScope')
 if(!box||!scope||!indexStatus)return
 const pendingPart=scope.pending_articles?`（另有 ${scope.pending_articles} 件待补原件未收正文）`:''
 const statePart=indexStatus.state==='indexing'
  ?`索引同步中（${indexStatus.queued_jobs||indexStatus.unindexed_revisions} 项）`
  :'索引就绪'
 box.textContent=`范围：本机已收录 ${scope.complete_articles} 篇全文${pendingPart}、个人批注与议题判断　·　状态：${statePart}　·　排序：相关性优先　·　隐私：纯本机离线检索，数据不出设备`
}
function renderPendingHintCard(items,titleText,leadText){
 const box=el('section',null,{className:'search-state search-pending'})
 box.append(el('h2',titleText),el('p',leadText))
 const ul=el('ul',null,{className:'pending-hit-list'})
 for(const item of items){
  const li=el('li')
  const meta=el('div',null,{className:'search-meta'})
  meta.append(el('small','待补原件 · 尚未收录全文'),el('span',[item.source_label,item.date].filter(Boolean).join(' · ')))
  const h3=el('h3')
  h3.append(link(item.title,item.detail_href))
  li.append(meta,h3)
  if(item.matched_excerpt)li.append(el('p',item.matched_excerpt,{className:'search-excerpt'}))
  li.append(el('p','缺口：'+item.missing_summary,{className:'pending-reason'}))
  const acts=el('div',null,{className:'card-actions'})
  const supply=link('去补原件 ↗',item.supply_href);supply.className='btn-link primary'
  const detail=link('查看详情',item.detail_href);detail.className='btn-link'
  acts.append(supply,detail)
  li.append(acts)
  ul.append(li)
 }
 box.append(ul)
 const footerActs=el('div',null,{className:'card-actions'})
 const inboxLink=link('前往收件箱处理待补件 →','/inbox.html');inboxLink.className='btn-link'
 footerActs.append(inboxLink)
 box.append(footerActs)
 return box
}
async function runSearch(rawQ,{pushUrl=true}={}){
 const q=String(rawQ||'').trim()
 const results=$('#results')
 if(!results)return
 if(!q){
  results.replaceChildren()
  return
 }
 if(pushUrl){
  const nextUrl='/search.html?q='+encodeURIComponent(q)
  history.replaceState(null,'',localLink(nextUrl))
 }
 results.replaceChildren(el('p','正在本机检索…',{className:'search-loading'}))
 let res,data
 try{
  res=await fetch('/find?q='+encodeURIComponent(q)+'&mode=grouped')
  data=await res.json().catch(()=>null)
 }catch{
  results.replaceChildren()
  const errBox=el('section',null,{className:'search-state search-error'})
  errBox.append(el('h2','检索请求失败'),el('p','无法连接本机拾研服务，请确认服务正在运行后重试。'))
  const acts=el('div',null,{className:'card-actions'})
  const retry=el('button','重试搜索',{type:'button',className:'btn-primary',onclick:()=>runSearch(q,{pushUrl:false})})
  acts.append(retry)
  errBox.append(acts)
  results.append(errBox)
  return
 }
 if(!res.ok||!data||data.status==='error'){
  results.replaceChildren()
  const errBox=el('section',null,{className:'search-state search-error'})
  errBox.append(
   el('h2','查询未能完成'),
   el('p',data?.message||`检索返回异常状态（HTTP ${res.status}），请检查关键词或稍后重试。`)
  )
  const acts=el('div',null,{className:'card-actions'})
  const retry=el('button','重试搜索',{type:'button',className:'btn-primary',onclick:()=>runSearch(q,{pushUrl:false})})
  const clear=el('button','清除关键词',{type:'button',onclick:()=>{$('#search input[name=q]').value='';$('#search input[name=q]').focus();results.replaceChildren();history.replaceState(null,'',localLink('/search.html'))}})
  acts.append(retry,clear)
  errBox.append(acts)
  results.append(errBox)
  return
 }
 updateSearchScope(data.scope,data.index_status)
 results.replaceChildren()
 const terms=[q,data.norm_query,...(data.aliases_applied||[])].filter(Boolean)

 if(data.status==='uncollected_or_pending'){
  results.append(renderPendingHintCard(
   data.pending_matches,
   `正文库未命中「${q}」，但有 ${data.pending_matches.length} 条待补原件相关`,
   '以下条目尚未补齐完整正文，因此无法做全文段落检索；补齐原件后将自动纳入本机全文索引。'
  ))
  return
 }
 if(data.status==='indexing'){
  const idxBox=el('section',null,{className:'search-state search-indexing'})
  const count=data.index_status.queued_jobs||data.index_status.unindexed_revisions
  idxBox.append(
   el('h2','新材料正在解析或同步索引中'),
   el('p',`当前暂未命中「${q}」，本机有 ${count} 项任务正在排队解析或建索引，完成后即可检索。`)
  )
  const acts=el('div',null,{className:'card-actions'})
  const retry=el('button','立即刷新重试',{type:'button',className:'btn-primary',onclick:()=>runSearch(q,{pushUrl:false})})
  const inbox=link('查看收件箱队列 →','/inbox.html');inbox.className='btn-link'
  acts.append(retry,inbox)
  idxBox.append(acts)
  results.append(idxBox)
  return
 }
 if(data.status==='empty'){
  const emptyBox=el('section',null,{className:'search-state search-empty'})
  emptyBox.append(
   el('h2',`未找到与「${q}」匹配的内容`),
   el('p',`已检索本机已收录的 ${data.scope.complete_articles} 篇全文、个人批注与议题判断（支持 1–2 字中文、简繁与常见别名）。若相关文章尚未收录，可前往收件箱投放。`)
  )
  const acts=el('div',null,{className:'card-actions'})
  const clear=el('button','清除关键词',{type:'button',className:'btn-primary',onclick:()=>{$('#search input[name=q]').value='';$('#search input[name=q]').focus();results.replaceChildren();history.replaceState(null,'',localLink('/search.html'))}})
  const archive=link('翻阅往期 →','/archive.html');archive.className='btn-link'
  const inbox=link('去收件箱投放 ↗','/inbox.html');inbox.className='btn-link'
  acts.append(clear,archive,inbox)
  emptyBox.append(acts)
  results.append(emptyBox)
  return
 }

 // status === 'ok'
 const summary=el('div',null,{className:'search-summary'})
 const parts=[]
 if(data.groups.length)parts.push(`${data.groups.length} 篇文章（共 ${data.groups.reduce((s,g)=>s+g.match_count,0)} 处原文命中）`)
 if(data.annotation_hits.length)parts.push(`${data.annotation_hits.length} 条批注`)
 if(data.issue_hits.length)parts.push(`${data.issue_hits.length} 个议题`)
 summary.append(el('span','命中 '+parts.join(' · ')))
 if(data.aliases_applied?.length){
  summary.append(el('span','已同步展开别名：'+data.aliases_applied.join(' / '),{className:'search-alias-note'}))
 }
 results.append(summary)

 for(const g of data.groups){
  const card=el('article',null,{className:'search-group'})
  const head=el('div',null,{className:'search-group-head'})
  const meta=el('div',null,{className:'search-meta'})
  meta.append(
   el('small',KINDS[g.kind]||'材料'),
   el('span',[g.source_label||g.author,g.date].filter(Boolean).join(' · ')),
   el('span',g.read?'已读':'未读',{className:'state-pill'})
  )
  const countBadge=el('span',`共 ${g.match_count} 处命中`,{className:'hit-count'})
  head.append(meta,countBadge)
  const h2=el('h2')
  h2.append(link(g.title,g.best_hit.href))

  const best=el('a',null,{className:'hit-best',href:g.best_hit.href})
  const bestLabel=el('small',g.best_hit.block_index?`最相关命中 · 第 ${g.best_hit.block_index} 段`:'最相关命中 · 标题')
  const bestText=el('p',null,{className:'search-excerpt'})
  appendHighlighted(bestText,g.best_hit.excerpt,terms)
  const bestGo=el('span','直达原文高亮 ↗',{className:'hit-jump'})
  best.append(bestLabel,bestText,bestGo)
  card.append(head,h2,best)

  if(g.other_hits.length){
   const list=el('ul',null,{className:'other-hits',hidden:true})
   for(const hit of g.other_hits){
    const li=el('li')
    const a=el('a',null,{href:hit.href,className:'hit-item'})
    const loc=el('small',hit.block_index?`第 ${hit.block_index} 段`:'标题')
    const p=el('p',null,{className:'search-excerpt'})
    appendHighlighted(p,hit.excerpt,terms)
    a.append(loc,p)
    li.append(a)
    list.append(li)
   }
   if(g.more_omitted>0){
    list.append(el('li',`另有 ${g.more_omitted} 处命中已省略，可点击上方进入原文内浏览`,{className:'hit-omitted'}))
   }
   const expandBtn=el('button',`展开其余 ${g.match_count-1} 处命中`,{type:'button',className:'expand-hits'})
   expandBtn.setAttribute('aria-expanded','false')
   expandBtn.onclick=()=>{
    const open=list.hidden
    list.hidden=!open
    expandBtn.setAttribute('aria-expanded',String(open))
    expandBtn.textContent=open?`收起其余 ${g.match_count-1} 处命中`:`展开其余 ${g.match_count-1} 处命中`
   }
   card.append(expandBtn,list)
  }
  results.append(card)
 }

 if(data.annotation_hits.length){
  const sec=el('section',null,{className:'search-extra'})
  sec.append(el('h3',`个人批注命中（${data.annotation_hits.length}）`))
  for(const m of data.annotation_hits){
   const a=el('a',null,{href:m.href,className:'result'})
   const p=el('p',null,{className:'search-excerpt'})
   appendHighlighted(p,m.note||m.quote,terms)
   a.append(el('small','个人批注'),el('h4',m.title),p)
   sec.append(a)
  }
  results.append(sec)
 }

 if(data.issue_hits.length){
  const sec=el('section',null,{className:'search-extra'})
  sec.append(el('h3',`议题与判断命中（${data.issue_hits.length}）`))
  for(const iss of data.issue_hits){
   const a=el('a',null,{href:iss.href,className:'result'})
   const p=el('p',null,{className:'search-excerpt'})
   appendHighlighted(p,iss.excerpt,terms)
   a.append(el('small','议题'),el('h4',iss.question),p)
   sec.append(a)
  }
  results.append(sec)
 }

 if(data.pending_matches.length){
  results.append(renderPendingHintCard(
   data.pending_matches,
   `另有 ${data.pending_matches.length} 条待补原件可能相关`,
   '以下待补条目尚未收齐完整正文，仅按标题或转发上下文匹配到关键词：'
  ))
 }
}
async function initSearchPage(){
 const form=$('#search')
 if(!form)return
 form.onsubmit=e=>{
  e.preventDefault()
  runSearch(form.elements.q.value,{pushUrl:true})
 }
 fetch('/search-meta').then(r=>r.ok?r.json():null).then(m=>{
  if(m)updateSearchScope(m.scope,m.index_status)
 }).catch(()=>{})
 const initialQ=new URLSearchParams(location.search).get('q')
 if(initialQ&&initialQ.trim()){
  form.elements.q.value=initialQ.trim()
  await runSearch(initialQ.trim(),{pushUrl:false})
 }
}
function initLongVideoPlayer(){
 const ws=$('#lvWorkspace')
 if(!ws)return
 const media=$('#lvMedia')
 const returnBtn=$('#lvReturn')
 const manualPlayBtn=$('#lvManualPlay')
 const errorBox=$('#lvError')
 const statusEl=$('#lvStatus')
 const rateSelect=$('#lvRate')
 const tabs=all('[data-lv-tab]')
 const panels=all('[data-lv-panel]')
 const uttNodes=all('[data-lv-utt]')
 const utterances=uttNodes.map(node=>({
  block_id:node.dataset.blockId,
  start_ms:Number(node.dataset.startMs),
  end_ms:Number(node.dataset.endMs),
  node,
 }))
 const controller=createPlayerController()
 let currentTab='column'
 let activeNode=null

 function switchTab(tab){
  currentTab=tab
  for(const btn of tabs){
   const on=btn.dataset.lvTab===tab
   btn.setAttribute('aria-pressed',String(on))
   btn.setAttribute('aria-selected',String(on))
  }
  for(const panel of panels){
   panel.hidden=panel.dataset.lvPanel!==tab
  }
 }
 for(const btn of tabs){
  btn.addEventListener('click',()=>switchTab(btn.dataset.lvTab))
 }
 if(rateSelect&&media){
  rateSelect.addEventListener('change',()=>{media.playbackRate=Number(rateSelect.value)||1})
 }
 function captureSelection(){
  const sel=globalThis.getSelection?.()
  if(!sel||!sel.rangeCount||sel.isCollapsed)return null
  return sel.getRangeAt(0).cloneRange()
 }
 function restoreSelection(range){
  if(!range)return
  try{
   const sel=globalThis.getSelection?.()
   if(sel){sel.removeAllRanges();sel.addRange(range)}
  }catch{}
 }
 function readSeekableRanges(m){
  const ranges=[]
  if(m?.seekable){
   for(let i=0;i<m.seekable.length;i++)ranges.push([m.seekable.start(i),m.seekable.end(i)])
  }
  return ranges
 }
 function updateReturnUi(){
  const st=controller.getState()
  if(returnBtn)returnBtn.hidden=!st.savedReturn
 }
 function showError(msg){
  if(errorBox){errorBox.hidden=false;errorBox.textContent=msg}
 }
 function clearError(){
  if(errorBox){errorBox.hidden=true;errorBox.textContent=''}
 }
 function waitLoadedMetadata(m){
  if(m.readyState>=1)return Promise.resolve()
  return new Promise((resolve,reject)=>{
   const onMeta=()=>{cleanup();resolve()}
   const onErr=()=>{cleanup();reject(Error('媒体元数据加载失败'))}
   const cleanup=()=>{m.removeEventListener('loadedmetadata',onMeta);m.removeEventListener('error',onErr)}
   m.addEventListener('loadedmetadata',onMeta,{once:true})
   m.addEventListener('error',onErr,{once:true})
  })
 }
 function waitSeeked(m,targetSec){
  if(Math.abs(m.currentTime-targetSec)<0.05)return Promise.resolve()
  return new Promise((resolve,reject)=>{
   const onSeeked=()=>{cleanup();resolve()}
   const onErr=()=>{cleanup();reject(Error('媒体定位失败'))}
   const cleanup=()=>{m.removeEventListener('seeked',onSeeked);m.removeEventListener('error',onErr)}
   m.addEventListener('seeked',onSeeked,{once:true})
   m.addEventListener('error',onErr,{once:true})
   m.currentTime=targetSec
  })
 }
 async function jumpTo(btn){
  clearError()
  const startMs=Number(btn.dataset.startMs)
  const endMs=btn.dataset.endMs?Number(btn.dataset.endMs):null
  const blockId=btn.dataset.blockId||''
  const revId=btn.dataset.revisionId||revision
  const snapshot={
   revision_id:revision,
   block_id:blockId,
   offset:window.scrollY,
   scrollY:window.scrollY,
   selection:captureSelection(),
   focus:btn,
   tab:currentTab,
   prevPlayState:media&&!media.paused?'playing':'paused',
  }
  const req=controller.requestSeek({revision_id:revId,block_id:blockId,start_ms:startMs,end_ms:endMs,snapshot})
  updateReturnUi()
  if(statusEl)statusEl.textContent=`正在定位至 ${req.targetSec.toFixed(2)} 秒（原句起点 ${(startMs/1000).toFixed(2)} 秒，前移 2 秒预卷）`
  if(!media){
   const errState=controller.onMediaError('network')
   showError(errState.errorMessage)
   return
  }
  try{
   await waitLoadedMetadata(media)
   const metaCheck=controller.onMetadataReady({
    seq:req.seq,
    durationSec:media.duration,
    seekableRanges:readSeekableRanges(media),
    permitted:true,
   })
   if(metaCheck.ignored)return
   if(!metaCheck.ok){
    showError(metaCheck.error)
    return
   }
   await waitSeeked(media,metaCheck.targetSec)
   if(controller.getState().seekSeq!==req.seq)return
   try{
    await media.play()
    const res=controller.onSeeked({seq:req.seq,autoplayAllowed:true})
    if(res.ignored)return
    if(manualPlayBtn)manualPlayBtn.hidden=true
    if(statusEl)statusEl.textContent=`正在播放 · 起点 ${(startMs/1000).toFixed(2)} 秒（预卷 ${metaCheck.targetSec.toFixed(2)} 秒）`
   }catch{
    const res=controller.onSeeked({seq:req.seq,autoplayAllowed:false})
    if(res.ignored)return
    if(manualPlayBtn)manualPlayBtn.hidden=false
    if(statusEl)statusEl.textContent='浏览器阻止了自动播放，请点击「点击播放原声」继续'
   }
  }catch{
   const errState=controller.onMediaError('network')
   showError(errState.errorMessage)
  }
 }
 for(const btn of all('[data-lv-jump]')){
  btn.addEventListener('click',()=>jumpTo(btn))
 }
 if(manualPlayBtn&&media){
  manualPlayBtn.addEventListener('click',async()=>{
   try{
    await media.play()
    manualPlayBtn.hidden=true
    controller.onPlay()
   }catch{
    showError('仍无法播放原声，请检查浏览器音频权限或原件文件')
   }
  })
 }
 if(returnBtn){
  returnBtn.addEventListener('click',()=>{
   const {restore,prevPlayState}=controller.returnToOrigin()
   updateReturnUi()
   if(!restore)return
   if(media&&prevPlayState!=='playing')media.pause()
   if(restore.tab)switchTab(restore.tab)
   if(typeof restore.scrollY==='number')window.scrollTo({top:restore.scrollY,behavior:'instant'})
   restore.focus?.focus?.()
   restoreSelection(restore.selection)
   if(statusEl)statusEl.textContent='已返回原阅读段'
  })
 }
 if(media){
  media.addEventListener('timeupdate',()=>{
   const res=controller.onTimeUpdate(media.currentTime*1000,utterances)
   const nextNode=res.active?.node||null
   if(nextNode!==activeNode){
    activeNode?.classList.remove('playing')
    nextNode?.classList.add('playing')
    activeNode=nextNode
    if(nextNode&&res.shouldAutoScroll&&currentTab==='transcript'){
     nextNode.scrollIntoView({block:'center',behavior:'smooth'})
    }
   }
  })
  media.addEventListener('pause',()=>controller.onPause())
  media.addEventListener('error',()=>{
   const errState=controller.onMediaError('network')
   showError(errState.errorMessage)
  })
 }
 const pauseFollow=()=>controller.onUserScroll()
 window.addEventListener('wheel',pauseFollow,{passive:true})
 window.addEventListener('touchmove',pauseFollow,{passive:true})
 document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&returnBtn&&!returnBtn.hidden)returnBtn.click()
 })
}
function read(){
 initLongVideoPlayer()
 const lines=all('.line'),blocks=all('[data-block]'),rail=$('#rail'),tools=$('#tools')
 const player=$('#player'),media=$('video,audio'),layout=$('#layout'),snapshot=$('#snapshot')
 const variant=()=>$('#variant')?.value||'text'
 const block=line=>line.closest('[data-block]')
 const list=()=>S.marks.filter(m=>m.revision===revision)
 const originals=new Map(lines.map(line=>[line,line.textContent]))
 const tabs=all('.dy-tabs [role=tab]')
 function showTab(id){
  if(snapshot&&!snapshot.hidden)mode()
  for(const title of all('[data-dy-title]'))title.hidden=title.dataset.dyTitle!==id
  for(const tab of tabs){
   const active=tab.getAttribute('aria-controls')===id
   tab.setAttribute('aria-selected',String(active))
   tab.tabIndex=active?0:-1
   document.getElementById(tab.getAttribute('aria-controls')).hidden=!active
  }
  for(const link of all('#rail .toc a')){
   link.hidden=!!document.getElementById(link.hash.slice(1))?.closest('[hidden]')
  }
  tools.hidden=true
  selected=null
 }
 let selected,focused,frame
 if(tabs.length){
  showTab(tabs.find(t=>t.tabIndex===0).getAttribute('aria-controls'))
  for(const tab of tabs){
   tab.onclick=()=>{
    const id=tab.getAttribute('aria-controls')
    showTab(id)
    const url=new URL(location.href)
    for(const key of ['note','q','aliases','variant','t_ms'])url.searchParams.delete(key)
    url.hash=id
    history.replaceState(history.state,'',url)
    clearSearchHighlights()
    if(recoveryBox)recoveryBox.hidden=true
   }
   tab.onkeydown=e=>{
    const next={ArrowRight:1,ArrowLeft:-1,Home:0,End:tabs.length-1}[e.key]
    if(next==null)return
    e.preventDefault()
    const index=e.key.startsWith('Arrow')?(tabs.indexOf(tab)+next+tabs.length)%tabs.length:next
    tabs[index].focus()
    tabs[index].click()
   }
  }
 }
 let cues=[]
 function syncPlayback(){
  const next=atTime(cues,media.currentTime)
  if(next===focused)return
  focused?.classList.remove('playing')
  next?.classList.add('playing')
  focused=next
 }
 function refreshTimes(){
  const mode=variant()
  $('#rawNotice').hidden=mode!=='raw'
  cues=[]
  for(const node of blocks){
   const button=node.querySelector('.jump')
   if(!button)continue
   const span=interval(node.dataset,mode)
   button.disabled=!span
   if(!span){
    delete node.dataset.time
    delete button.dataset.seek
    button.textContent='时码缺失'
    continue
   }
   node.dataset.time=button.dataset.seek=String(span.start)
   button.textContent='▶　'+clock(span.start)+(Number.isFinite(span.end)?' – '+clock(span.end):'')
   cues.push({node,...span})
  }
  syncPlayback()
 }
 function highlight(){
  if(media)refreshTimes()
  for(const line of lines){
   const text=line.dataset[variant()]||originals.get(line)
   const offset=Number(line.dataset.offset||0)
   const spans=list().filter(m=>m.block===block(line).dataset.block&&m.variant===variant()&&m.start>=offset&&m.stop<=offset+text.length)
   const bounds=[...new Set([0,text.length,...spans.flatMap(m=>[m.start-offset,m.stop-offset])])].sort((a,b)=>a-b)
   line.replaceChildren()
   for(let i=1;i<bounds.length;i++){
    const start=bounds[i-1],s=text.slice(start,bounds[i])
    const matches=spans.filter(m=>m.start<=start+offset&&m.stop>start+offset)
    if(!matches.length)line.append(s)
    else{
     const mark=el('mark',s)
     mark.dataset.ids=matches.map(m=>m.id).join(' ')
     line.append(mark)
    }
   }
  }
  const notes=$('#marks')
  notes.replaceChildren()
  const byAnn=new Map()
  for(const m of S.marks.filter(m=>m.slug===slug)){
   if(!byAnn.has(m.id))byAnn.set(m.id,{...m,links:[]})
   if(m.issue)byAnn.get(m.id).links.push({issue:m.issue,side:m.side,rationale:m.rationale})
  }
  for(const m of byAnn.values()){
   const item=el('div',null,{className:'mark-item'})
   const a=link(m.quote.slice(0,70),evidenceHref(m)||where(m))
   const tags=[]
   if(m.revision!==revision)tags.push('旧版')
   if(m.anchor_kind==='pdf_page'&&m.anchor?.page_number)tags.push(`第 ${m.anchor.page_number} 页`)
   if(m.anchor_kind==='media_ms'&&m.anchor?.timecode_label)tags.push(m.anchor.timecode_label)
   if(m.note)tags.push(m.note)
   for(const lk of m.links)tags.push(SIDE_LABELS[lk.side]||'议题')
   if(!tags.length)tags.push('划线')
   a.append(el('b',tags.join(' · ')))
   item.append(a)
   const actRow=el('div',null,{className:'mark-item-actions'})
   if(m.anchor_health&&m.anchor_health.status!=='valid'){
    actRow.append(el('span',HEALTH_LABELS[m.anchor_health.status],{className:'health-pill health-'+m.anchor_health.status}))
   }
   const attachBtn=el('button','加入议题',{type:'button',className:'mark-attach-btn'})
   attachBtn.onclick=()=>openAttachToIssueDialog({
    mode:'link',
    existingAnnotation:m,
    previewQuote:m.quote,
    locatorLabel:m.anchor_health?.locator_label||'已有批注',
    onDone:()=>highlight(),
   })
   actRow.append(attachBtn)
   item.append(actRow)
   notes.append(item)
  }
  if(!notes.children.length)notes.append('选中文字，留下想法或加入议题。')
 }
 function locate(target){
  if(!target)return
  const title=target.closest('[data-dy-title]')
  if(title?.hidden)showTab(title.dataset.dyTitle)
  const panel=target.closest('article[role=tabpanel]')
  if(panel?.hidden&&tabs.length)showTab(panel.id)
  if(target.classList.contains('box')){block(target)?.scrollIntoView({block:'start'});region(target);return}
  for(let n=target;n;n=n.parentElement)if(n.tagName==='DETAILS')n.open=true
  rail.classList.remove('open')
  // Keep a short expanded row at the same reading line used by remember().
  const row=target.closest('.dy-aside section')
  if(row&&row.offsetHeight<innerHeight*.7)window.scrollBy(0,row.getBoundingClientRect().top-innerHeight*.25+1)
  else target.scrollIntoView({block:target.offsetHeight>innerHeight*.7?'start':'center'})
  if(target.offsetHeight<innerHeight*.4)target.animate([{backgroundColor:'#f0b94c'},{backgroundColor:'transparent'}],1400)
 }
 const T2S_LITE=new Map([
  ['檢','检'],['測','测'],['數','数'],['據','据'],['資','资'],['訊','讯'],['網','网'],['絡','络'],
  ['語','语'],['識','识'],['別','别'],['證','证'],['術','术'],['權','权'],['標','标'],['準','准'],
  ['議','议'],['評','评'],['機','机'],['學','学'],['習','习'],['計','计'],['劃','划'],['專','专'],
  ['開','开'],['關','关'],['間','间'],['時','时'],['長','长'],['萬','万'],['億','亿'],['軟','软'],
  ['設','设'],['備','备'],['統','统'],['業','业'],['務','务'],['發','发'],['進','进'],['運','运'],
  ['產','产'],['價','价'],['費','费'],['書','书'],['報','报'],['單','单'],['項','项'],['階','阶'],
  ['層','层'],['級','级'],['類','类'],['範','范'],['圍','围'],['規','规'],['則','则'],['製','制'],
  ['組','组'],['織','织'],['構','构'],['處','处'],['儲','储'],['傳','传'],['輸','输'],['載','载'],
  ['總','总'],['結','结'],['論','论'],['說','说'],['為','为'],['與','与'],['從','从'],['來','来'],
  ['對','对'],['將','将'],['應','应'],['該','该'],['當','当'],['經','经'],['過','过'],['還','还'],
  ['這','这'],['個','个'],['們','们'],['無','无'],['沒','没'],['僅','仅'],['動','动'],['態','态'],
  ['狀','状'],['況','况'],['變','变'],['換','换'],['轉','转'],['寫','写'],['讀','读'],['詢','询'],
  ['選','选'],['擇','择'],['確','确'],['認','认'],['審','审'],['執','执'],['護','护'],['隱','隐'],
  ['風','风'],['險','险'],['歷','历'],['聯','联'],['連','连'],['節','节'],['腦','脑'],['電','电'],
  ['話','话'],['視','视'],['頻','频'],['頁','页'],['鏈','链'],['釋','释'],['詞','词'],['庫','库'],
  ['實','实'],['現','现'],['場','场'],['環','环'],['題','题'],['註','注'],['簡','简'],['華','华'],
  ['點','点'],['體','体'],['雲','云'],['臺','台'],['灣','湾'],['錄','录'],['採','采'],['購','购'],
 ])
 const S2T_LITE=new Map()
 for(const [t,s] of T2S_LITE){
  if(t!==s){
   const arr=S2T_LITE.get(s)||[]
   arr.push(t)
   S2T_LITE.set(s,arr)
  }
 }
 function buildT2sPattern(term){
  let out=''
  for(const ch of String(term||'')){
   const simp=T2S_LITE.get(ch)||ch
   const trads=S2T_LITE.get(simp)||[]
   const chars=[...new Set([ch,simp,...trads])]
   out+=chars.length>1?'['+chars.map(escapeRegex).join('')+']':escapeRegex(ch)
  }
  return out
 }
 let searchHitAnchorY=null
 function clearSearchHighlights(){
  for(const mk of all('mark.search-hit')){
   if(mk.dataset.ids)continue
   mk.replaceWith(document.createTextNode(mk.textContent||''))
  }
  searchHitAnchorY=null
 }
 function applySearchHighlight(container,q,aliases=[]){
  if(!container)return null
  clearSearchHighlights()
  const rawTerms=[q,...(aliases||[])].map(t=>String(t||'').trim()).filter(Boolean)
  if(!rawTerms.length)return null
  const patterns=[...new Set(rawTerms)].sort((a,b)=>b.length-a.length).map(buildT2sPattern)
  const re=new RegExp(patterns.join('|'),'gi')
  let firstMark=null
  const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT)
  const textNodes=[]
  let cur
  while((cur=walker.nextNode())){
   if(!cur.parentElement?.closest('mark')&&re.test(cur.nodeValue)){
    re.lastIndex=0
    textNodes.push(cur)
   }
  }
  for(const tn of textNodes){
   const raw=tn.nodeValue
   const frag=document.createDocumentFragment()
   let lastIdx=0,m
   re.lastIndex=0
   while((m=re.exec(raw))!==null){
    if(m.index>lastIdx)frag.append(document.createTextNode(raw.slice(lastIdx,m.index)))
    const mk=el('mark',m[0],{className:'search-hit'})
    if(!firstMark)firstMark=mk
    frag.append(mk)
    lastIdx=m.index+m[0].length
    if(m[0].length===0)re.lastIndex+=1
   }
   if(lastIdx<raw.length)frag.append(document.createTextNode(raw.slice(lastIdx)))
   tn.replaceWith(frag)
  }
  if(firstMark){
   setTimeout(()=>{searchHitAnchorY=window.scrollY},500)
   const onTap=e=>{
    if(e.target.closest('mark.search-hit')||e.target.closest('.copy')){
     clearSearchHighlights()
     document.removeEventListener('click',onTap)
    }
   }
   setTimeout(()=>document.addEventListener('click',onTap,{once:true}),400)
  }
  return firstMark
 }
 let relocatingAnn=null
 const recoveryBox=$('#anchorRecovery')
 const relocateBanner=$('#relocateBanner')
 function exitRelocateMode(){
  relocatingAnn=null
  if(relocateBanner)relocateBanner.hidden=true
  document.body.classList.remove('relocating-mode')
 }
 function enterRelocateMode(ann){
  relocatingAnn=ann
  if(relocateBanner)relocateBanner.hidden=false
  document.body.classList.add('relocating-mode')
  toast('请点击正文任一段落或划选新文本以重新定位',{duration:4000})
 }
 if($('#cancelRelocate'))$('#cancelRelocate').onclick=exitRelocateMode
 async function submitRelocate(ann,{blockId,variantVal,start,stop,quoteVal,anchorKind='text_span',anchorJson=null}){
  const payload={
   action:'relocate_anchor',
   annotation:ann.id,
   revision,
   block:blockId,
   variant:variantVal||'text',
   start:Number.isInteger(start)?start:0,
   stop:Number.isInteger(stop)?stop:quoteVal.length,
   quote:quoteVal,
   anchor_kind:anchorKind,
   anchor_json:anchorJson,
  }
  await api('/record',payload)
  S=await api('/state')
  exitRelocateMode()
  if(recoveryBox)recoveryBox.hidden=true
  highlight()
  const mark=all('mark').find(n=>n.dataset.ids?.split(' ').includes(ann.id))
  if(mark)locate(mark)
  toast('锚点已重新定位并恢复有效（原出处已归档保留）',{duration:4500})
 }
 function showAnchorRecovery(m){
  if(!recoveryBox)return
  const health=m.anchor_health||{status:'anchor_broken',reason:'无法在当前版本精确匹配原锚点'}
  recoveryBox.replaceChildren()
  recoveryBox.hidden=false
  const head=el('div',null,{className:'recovery-head'})
  head.append(
   el('span',HEALTH_LABELS[health.status]||'锚点需核验',{className:'health-pill health-'+health.status}),
   el('strong','原文定位提示')
  )
  recoveryBox.append(head,el('p',health.reason,{className:'recovery-reason'}))
  const origBox=el('blockquote',`原摘录（${health.locator_label||'原文'}）：「${m.quote.slice(0,160)}${m.quote.length>160?'…':''}」`,{className:'recovery-quote'})
  recoveryBox.append(origBox)
  const acts=el('div',null,{className:'card-actions'})
  if(health.old_revision_id&&health.old_revision_id!==revision&&health.old_has_snapshot){
   const oldLink=link('查看旧版快照 ↗',`/${health.old_revision_id}.html?note=${m.id}#note-${m.id}`)
   oldLink.className='btn-link'
   acts.append(oldLink)
  }else if(health.old_revision_id===revision&&$('#snapshotMode')){
   const snapBtn=el('button','查看旧版快照',{type:'button',className:'read-toggle',onclick:()=>mode(false,true)})
   acts.append(snapBtn)
  }
  if(health.current_revision_id&&health.current_revision_id!==revision){
   const curLink=link('打开新版本文 ↗',`/${health.current_revision_id}.html?note=${m.id}#note-${m.id}`)
   curLink.className='btn-link primary'
   acts.append(curLink)
  }
  if(health.supply_href){
   const supLink=link('去补齐完整原件 ↗',health.supply_href)
   supLink.className='btn-link primary'
   acts.append(supLink)
  }
  if(blocks.length>0){
   const relocBtn=el('button','手动重新定位',{type:'button',className:'btn-primary',onclick:()=>enterRelocateMode(m)})
   acts.append(relocBtn)
  }
  const dismissBtn=el('button','暂不处理',{type:'button',className:'read-toggle',onclick:()=>{recoveryBox.hidden=true}})
  acts.append(dismissBtn)
  recoveryBox.append(acts)
  recoveryBox.scrollIntoView({block:'nearest'})
 }
 function savedBlock(){
  const p=S.progress.find(p=>p.slug===slug&&(!tabs.length||p.revision===revision))
  return p&&blocks.find(b=>b.dataset.block===p.block)
 }
 function navigate(event){
  const navigation=performance.getEntriesByType('navigation')[0]?.type
  const hash=decodeURIComponent(location.hash.slice(1)),params=new URLSearchParams(location.search)
  const noteParam=params.get('note')||(hash.startsWith('note-')?hash.slice(5):null)
  const m=noteParam?S.marks.find(x=>x.id===noteParam):null
  const dest=blocks.find(b=>'block-'+b.dataset.block===hash)
  const v=m?.variant||(dest?params.get('variant'):null)
  if(v&&$('#variant')&&['text','raw','edited'].includes(v))$('#variant').value=v
  highlight()
  if(recoveryBox)recoveryBox.hidden=true
  if(m){
   const health=m.anchor_health||{status:'valid'}
   if(health.status!=='valid'||m.revision!==revision){
    showAnchorRecovery(m)
   }
   if(m.anchor_kind==='media_ms'||params.has('t_ms')){
    const tMs=Number(params.get('t_ms')??m.anchor?.start_ms)
    const lvTab=document.querySelector('#lvTabTranscript')
    if(lvTab){
     lvTab.click()
     const utt=document.querySelector(`[data-lv-utt][data-block-id="${CSS.escape(m.block)}"]`)
     if(utt){locate(utt);utt.classList.add('playing')}
     const lvMedia=$('#lvMedia')
     if(lvMedia&&Number.isFinite(tMs)&&tMs>=0){
      const applySeek=()=>{try{lvMedia.currentTime=Math.max(0,(tMs-2000)/1000)}catch{}}
      if(lvMedia.readyState>=1)applySeek()
      else lvMedia.addEventListener('loadedmetadata',applySeek,{once:true})
     }
    }else{
     const targetBlock=blocks.find(b=>b.dataset.block===m.block)
     if(targetBlock)locate(targetBlock)
    }
    return
   }
   if(m.anchor_kind==='pdf_page'){
    const targetBlock=blocks.find(b=>b.dataset.block===m.block)
    if(targetBlock)locate(targetBlock)
    else if(health.status==='valid')showAnchorRecovery({...m,anchor_health:{...health,status:'anchor_broken',reason:'未在当前页面找到对应 PDF 页块'}})
    return
   }
   const mark=all('mark').find(n=>n.dataset.ids?.split(' ').includes(m.id))
   if(mark){
    locate(mark)
    if(mark.closest('.regions'))region(mark.closest('.line').parentElement.querySelector('button'))
   }else{
    const fallbackBlock=blocks.find(b=>b.dataset.block===m.block)
    if(fallbackBlock)locate(fallbackBlock)
    if(recoveryBox&&recoveryBox.hidden){
     showAnchorRecovery({...m,anchor_health:{...health,status:'anchor_broken',reason:'未在当前正文匹配到原高亮选段，请核对版本或手动重新定位'}})
    }
   }
  }else if(dest){
   const q=params.get('q')
   const aliases=(params.get('aliases')||'').split(',').map(s=>s.trim()).filter(Boolean)
   const allTerms=[q,...aliases].filter(Boolean)
   const line=allTerms.length
    ?[...dest.querySelectorAll('.line')].find(n=>allTerms.some(t=>new RegExp(buildT2sPattern(t),'i').test(n.textContent)))
    :null
   const hitMark=q?applySearchHighlight(line||dest,q,aliases):null
   locate(hitMark||line||dest)
   if(line?.closest('.regions'))region(line.parentElement.querySelector('button'))
  }else if(tabs.some(tab=>tab.getAttribute('aria-controls')===hash)){
   showTab(hash)
   // Only a document reload may resume reading inside an explicit tab.
   const target=!event&&navigation==='reload'&&savedBlock()
   if(target&&document.getElementById(hash).contains(target))locate(target)
   else window.scrollTo(0,0)
  }else if(hash)locate(document.getElementById(hash))
  else if($('#dySummary')&&params.get('q')){
   // Title hits have no block fragment. The indexed page title is the analysis.
   showTab('dySummary')
   const title=$('h1 [data-dy-title="dySummary"]')||$('h1')
   locate(applySearchHighlight(title,params.get('q'),(params.get('aliases')||'').split(','))||title)
  }else if(navigation!=='back_forward')locate(savedBlock())
 }
 function select(){
  const s=getSelection()
  tools.hidden=true
  if(s.isCollapsed||!s.rangeCount||!s.toString().trim())return
  const r=s.getRangeAt(0),parent=n=>n.nodeType===3?n.parentElement:n
  const line=parent(r.startContainer).closest('.line')
  if(!line||line!==parent(r.endContainer).closest('.line'))return
  const before=r.cloneRange();before.selectNodeContents(line);before.setEnd(r.startContainer,r.startOffset)
  const start=before.toString().length+Number(line.dataset.offset||0)
  const fullText=line.dataset[variant()]||originals.get(line)||line.textContent||''
  const quoteText=r.toString()
  const stop=start+quoteText.length
  const blkEl=block(line)
  const blockIdx=blocks.indexOf(blkEl)+1
  selected={
   action:'mark',
   revision,
   block:blkEl.dataset.block,
   variant:variant(),
   quote:quoteText,
   start,
   stop,
   anchor_kind:'text_span',
   anchor_json:{
    type:'text_span',
    context_before:fullText.slice(Math.max(0,start-40),start),
    context_after:fullText.slice(stop,Math.min(fullText.length,stop+40)),
   },
   _locator:`正文 · 第 ${blockIdx} 段`,
  }
  if(relocatingAnn){
   const ann=relocatingAnn
   s.removeAllRanges()
   submitRelocate(ann,{blockId:selected.block,variantVal:selected.variant,start:selected.start,stop:selected.stop,quoteVal:selected.quote,anchorKind:'text_span',anchorJson:selected.anchor_json})
   return
  }
  const rect=r.getBoundingClientRect()
  tools.hidden=false
  tools.style.left=Math.max(4,Math.min(innerWidth-tools.offsetWidth-4,rect.left))+'px'
  tools.style.top=(rect.top>68?rect.top-56:Math.min(innerHeight-55,rect.bottom+6))+'px'
 }
 document.addEventListener('selectionchange',select)
 tools.onpointerdown=e=>e.preventDefault()
 tools.onclick=async e=>{
  const action=e.target.dataset.do
  if(!action||!selected)return
  const {_locator,...x}=selected
  tools.hidden=true
  async function finish(values){
   await save({...x,...values});getSelection().removeAllRanges();highlight()
   if(innerWidth<=850)rail.classList.add('open')
   $('#marks').scrollIntoView({block:'nearest'})
  }
  if(action==='mark')return finish({})
  if(action==='note')return edit('写想法',[['note','仅自己可见']],finish)
  openAttachToIssueDialog({
   mode:'mark',
   markPayload:x,
   previewQuote:x.quote,
   locatorLabel:_locator,
   onDone:()=>{
    getSelection().removeAllRanges()
    highlight()
    if(innerWidth<=850)rail.classList.add('open')
   },
  })
 }
 // Cross-format PDF & Media "Add to Issue" triggers
 for(const btn of all('[data-cite-pdf]')){
  btn.addEventListener('click',()=>{
   const blkId=btn.dataset.block,pageNum=Number(btn.dataset.page)
   const blkEl=blocks.find(b=>b.dataset.block===blkId)
   const rawLine=blkEl?.querySelector('.line')?.textContent?.trim()||''
   const quote=rawLine.slice(0,140)||`第 ${pageNum} 页原页`
   openAttachToIssueDialog({
    mode:'mark',
    markPayload:{
     action:'mark',
     revision,
     block:blkId,
     variant:'text',
     start:0,
     stop:0,
     quote,
     anchor_kind:'pdf_page',
     anchor_json:{type:'pdf_page',page_number:pageNum},
    },
    previewQuote:quote,
    locatorLabel:`PDF · 第 ${pageNum} 页`,
    onDone:()=>highlight(),
   })
  })
 }
 for(const btn of all('[data-cite-media]')){
  btn.addEventListener('click',()=>{
   const blkId=btn.dataset.block
   const startMs=Number(btn.dataset.startMs||0)
   const endMs=btn.dataset.endMs?Number(btn.dataset.endMs):null
   const label=fmtMsClock(startMs)
   const quote=(btn.dataset.quote||'').trim()||`时点 ${label}`
   openAttachToIssueDialog({
    mode:'mark',
    markPayload:{
     action:'mark',
     revision,
     block:blkId,
     variant:'text',
     start:0,
     stop:0,
     quote,
     anchor_kind:'media_ms',
     anchor_json:{type:'media_ms',start_ms:startMs,end_ms:endMs,timecode_label:label},
    },
    previewQuote:quote,
    locatorLabel:`音视频 · ${label}`,
    onDone:()=>highlight(),
   })
  })
 }
 function zoom(src,box){
  const modal=$('#zoom'),img=$('#zoom img')
  img.onload=()=>{
   modal.scrollTop=0;modal.scrollLeft=0
   if(!box)return
   const r=box.getBoundingClientRect(),p=box.parentElement.getBoundingClientRect()
   if(r.width/p.width*img.offsetWidth>modal.clientWidth-54)img.style.width=Math.max(modal.clientWidth,(modal.clientWidth-54)*p.width/r.width)+'px'
   const atX=(r.left-p.left)/p.width*img.offsetWidth
   const atY=(r.top-p.top)/p.height*img.offsetHeight+img.offsetTop
   const outline=el('div',null,{className:'outline'})
   Object.assign(outline.style,{left:atX+'px',top:atY+'px',width:r.width/p.width*img.offsetWidth+'px',height:r.height/p.height*img.offsetHeight+'px'})
   modal.append(outline);modal.scrollLeft=atX-30;modal.scrollTop=atY-90
  }
  modal.querySelector('.outline')?.remove()
  img.style.width='';modal.showModal();img.src=src
 }
 function region(btn){
  const b=block(btn),box=b.querySelectorAll('.box')[Number(btn.dataset.region)]
  if(box)zoom(b.querySelector('img').src,box)
 }
 $('#closeZoom').onclick=()=>$('#zoom').close()
 function mode(watch=false,archive=false){
  if(player)player.hidden=!watch
  if(!watch)media?.pause()
  layout.classList.toggle('watch',watch);layout.hidden=archive
  if(snapshot){snapshot.hidden=!archive;if(archive&&!snapshot.src)snapshot.src=snapshot.dataset.url}
  for(const b of all('.switch button'))b.setAttribute('aria-pressed',String(b.id===(archive?'snapshotMode':watch?'watch':'readMode')))
 }
 if($('#snapshotMode'))$('#snapshotMode').onclick=()=>mode(false,true)
 if($('#readMode'))$('#readMode').onclick=()=>mode()
 if($('#variant'))$('#variant').onchange=highlight
 if($('#watch'))$('#watch').onclick=()=>mode(true)
 if(media){
  for(const event of ['timeupdate','seeking','seeked','pause','ended'])media.addEventListener(event,syncPlayback)
  media.addEventListener('play',()=>{
   cancelAnimationFrame(frame)
   function tick(){
    syncPlayback()
    if(!media.paused&&!media.ended)frame=requestAnimationFrame(tick)
   }
   tick()
  })
 }
 layout.onclick=e=>{
  const target=e.target
  if(relocatingAnn&&target.closest('.copy [data-block]')&&!target.closest('button,a')){
   const blkEl=target.closest('[data-block]')
   const lineEl=target.closest('.line')||blkEl.querySelector('.line')
   const text=lineEl?.dataset[variant()]||originals.get(lineEl)||lineEl?.textContent||''
   const quote=text.trim().slice(0,120)
   if(quote){
    const start=Number(lineEl.dataset.offset||0)+text.indexOf(quote)
    submitRelocate(relocatingAnn,{blockId:blkEl.dataset.block,variantVal:variant(),start,stop:start+quote.length,quoteVal:quote,anchorKind:'text_span'})
    return
   }
  }
  if(target.closest('aside a')){rail.classList.remove('open');if(target.hash===location.hash)navigate()}
  if(target.dataset.region!=null){e.preventDefault();region(target);return}
  if(!getSelection().isCollapsed&&!target.closest('button'))return
  const seek=target.dataset.seek??(target.closest('.line')?block(target)?.dataset.time:null)
  if(media&&seek!=null){
   mode(true);media.currentTime=Number(seek);media.play().catch(()=>toast('请点击播放器继续'));block(target)?.scrollIntoView({block:'center'});return
  }
  if(target.dataset.zoom)zoom(target.dataset.zoom)
 }
 $('#drawer').onclick=()=>rail.classList.toggle('open')
 $('#insight')?.addEventListener('click',e=>{
  const a=e.target.closest('a')
  if(a?.hash&&a.getAttribute('href').startsWith('#')){
   e.preventDefault()
   history.pushState(null,'',a.hash)
   navigate()
  }
 })
 window.addEventListener('hashchange',navigate)
 navigate()
 let wait,last,readyToRemember=false,userScrolled=false
 setTimeout(()=>{readyToRemember=true},650)
 function remember(force=false){
  if(inspecting)return
  if(!userScrolled&&!force)return
  const active=blocks.find(b=>b.getBoundingClientRect().bottom>innerHeight*.25)
  if(!active||active===last||layout.hidden)return
  last=active
  api('/record',{action:'progress',revision,block:active.dataset.block}).catch(()=>{})
 }
 window.addEventListener('scroll',()=>{
  if(readyToRemember)userScrolled=true
  if(searchHitAnchorY!=null&&Math.abs(window.scrollY-searchHitAnchorY)>380)clearSearchHighlights()
  clearTimeout(wait)
  wait=setTimeout(()=>remember(false),450)
 },{passive:true})
 window.addEventListener('pagehide',()=>{if(userScrolled)remember(true)})
}
const MAX_CLIENT_BYTES=8589934592
const SUPPORTED_EXT_RE=/\.(html?|pdf|md|markdown|txt|mp4|mov|m4a)$/i
const STAGE_LABELS={
 uploading:'上传中',
 queued:'排队等待解析',
 validating:'正在校验格式与去重',
 converting:'正在离线解析提取原件',
 indexing:'正在写入本机全文索引',
 done:'导入成功',
 duplicate:'内容重复（未重复入库）',
 partial:'已留存局部版 · 需补件',
 review:'待人工核对',
 failed:'处理失败',
}
function fmtBytes(n){
 if(typeof n!=='number'||!Number.isFinite(n)||n<0)return ''
 if(n<1024)return n+' B'
 if(n<1048576)return (n/1024).toFixed(1)+' KB'
 if(n<1073741824)return (n/1048576).toFixed(1)+' MB'
 return (n/1073741824).toFixed(2)+' GB'
}
function renderJobCard(job,{onRetry,onReplace}={}){
 const status=job.status||'queued'
 const card=el('article',null,{className:'job-card job-status-'+status})
 card.dataset.jobId=job.id||''
 const head=el('div',null,{className:'job-head'})
 const left=el('div',null,{className:'job-title-wrap'})
 left.append(el('strong',job.filename||'未命名文件'))
 const metaBits=[job.source_channel_label,fmtBytes(job.size_bytes),fmtShort(job.updated||job.created)].filter(Boolean)
 if(metaBits.length)left.append(el('span',metaBits.join(' · '),{className:'job-meta'}))
 const badge=el('span',STAGE_LABELS[job.stage||status]||status,{className:'job-badge job-badge-'+status})
 head.append(left,badge)
 card.append(head)

 if(['uploading','queued','validating','converting','indexing'].includes(job.stage||status)){
  const pct=Math.max(0,Math.min(100,Number(job.progress||0)))
  const barWrap=el('div',null,{className:'job-progress-wrap'})
  const bar=el('div',null,{className:'job-progress-bar'})
  bar.style.width=pct+'%'
  barWrap.append(bar)
  card.append(barWrap,el('p',`${STAGE_LABELS[job.stage||status]||'处理中'}（${pct}%）`,{className:'job-desc'}))
  return card
 }

 if(status==='done'){
  card.append(el('p',job.result_title?`已收录：${job.result_title}`:'原件已解析并纳入本机索引。',{className:'job-desc'}))
  const acts=el('div',null,{className:'card-actions'})
  if(job.result_href){
   const a=link('打开阅读 ↗',job.result_href);a.className='btn-primary'
   acts.append(a)
  }
  card.append(acts)
  return card
 }

 if(status==='duplicate'){
  card.append(el('p',job.reason||'库中已存在相同内容原件，未重复入库。',{className:'job-desc'}))
  const acts=el('div',null,{className:'card-actions'})
  if(job.duplicate_href){
   const a=link('查看既有条目 ↗',job.duplicate_href);a.className='btn-primary'
   acts.append(a)
  }
  card.append(acts)
  return card
 }

 if(status==='partial'){
  card.append(el('p','原件已留存，但部分内容提取不全，可查看局部版或原地替换完整原件：',{className:'job-desc'}))
  if(Array.isArray(job.missing)&&job.missing.length){
   const counts=new Map()
   for(const raw of job.missing){
    const key=String(raw||'').trim()
    if(key)counts.set(key,(counts.get(key)||0)+1)
   }
   const ul=el('ul',null,{className:'job-missing-list'})
   for(const [k,n] of counts){
    const label=k==='missing_image'?(n>1?`缺少 ${n} 张原图/插图（建议补齐含图完整原件）`:'缺少 1 张原图/插图（建议补齐含图完整原件）'):(n>1?`${k}（×${n}）`:k)
    ul.append(el('li',label))
   }
   card.append(ul)
  }
  const acts=el('div',null,{className:'card-actions'})
  if(job.result_href){
   const a=link('查看当前局部版 ↗',job.result_href);a.className='btn-link'
   acts.append(a)
  }
  if(job.result_slug&&job.result_revision&&onReplace){
   const repLbl=el('label','替换完整原件',{className:'btn-primary replace-pick'})
   const repInput=el('input',null,{type:'file',accept:'.html,.htm,.pdf,.mp4,.mov,.m4a,.md,.markdown,.txt','aria-label':'替换完整原件'})
   repInput.onchange=()=>{if(repInput.files?.[0])onReplace(repInput.files[0],job.result_slug,job.result_revision,card)}
   repLbl.append(repInput)
   acts.append(repLbl)
  }else if(job.supply_href){
   const s=link('去补完整原件 ↗',job.supply_href);s.className='btn-primary'
   acts.append(s)
  }
  card.append(acts)
  return card
 }

 // failed or review
 card.append(el('p',job.reason||'处理未能完成，请核对原件格式后重试或更换文件。',{className:'job-error-text'}))
 const acts=el('div',null,{className:'card-actions'})
 if(job.retryable&&onRetry){
  const retryBtn=el('button','重试',{type:'button',className:'btn-primary',onclick:()=>onRetry(job.id,card)})
  acts.append(retryBtn)
 }
 if(onReplace){
  const reLbl=el('label','更换文件重新上传',{className:'read-toggle replace-pick'})
  const reInput=el('input',null,{type:'file',accept:'.html,.htm,.pdf,.mp4,.mov,.m4a,.md,.markdown,.txt','aria-label':'更换文件重新上传'})
  reInput.onchange=()=>{if(reInput.files?.[0])onReplace(reInput.files[0],job.target_slug||null,job.target_previous||null,card)}
  reLbl.append(reInput)
  acts.append(reLbl)
 }
 card.append(acts)
 return card
}
function uploadFileXhr(file,{target=null,previous=null,onProgress}){
 return new Promise(resolve=>{
  const params=new URLSearchParams({file:file.name,format:'json'})
  if(target)params.set('target',target)
  if(previous)params.set('previous',previous)
  const xhr=new XMLHttpRequest()
  xhr.open('POST','/upload?'+params.toString())
  xhr.setRequestHeader('Content-Type','application/octet-stream')
  xhr.setRequestHeader('Accept','application/json')
  xhr.setRequestHeader('X-Reader','local')
  xhr.upload.onprogress=e=>{
   if(e.lengthComputable&&onProgress)onProgress(Math.round((e.loaded/e.total)*100))
  }
  xhr.onload=()=>{
   let data=null
   try{data=JSON.parse(xhr.responseText)}catch{}
   resolve({ok:xhr.status>=200&&xhr.status<300,status:xhr.status,data})
  }
  xhr.onerror=()=>resolve({ok:false,status:0,data:{ok:false,status:'failed',error_code:'NETWORK_ERROR',reason:'网络连接中断，请确认本机拾研服务运行后重试',retryable:false}})
  xhr.send(file)
 })
}
function initUploadSystem(){
 const jobsSection=$('#inboxJobs')
 async function pollJob(jobId,slotEl,handlers){
  const startAt=Date.now()
  while(Date.now()-startAt<120000){
   try{
    const res=await fetch('/api/v4/inbox/jobs/'+encodeURIComponent(jobId))
    if(res.ok){
     const {job}=await res.json()
     const nextCard=renderJobCard(job,handlers)
     slotEl.replaceWith(nextCard)
     slotEl=nextCard
     if(['done','duplicate','partial','failed','review'].includes(job.status)){
      if(jobsSection)refreshInboxJobs()
      return job
     }
    }
   }catch{}
   await new Promise(r=>setTimeout(r,350))
  }
  return null
 }
 async function handleRetry(jobId,cardEl){
  try{
   await api('/retry',{id:jobId})
   const queuedCard=renderJobCard({id:jobId,filename:cardEl.querySelector('strong')?.textContent||'任务',status:'queued',stage:'queued',progress:5},{onRetry:handleRetry,onReplace:handleReplace})
   cardEl.replaceWith(queuedCard)
   await pollJob(jobId,queuedCard,{onRetry:handleRetry,onReplace:handleReplace})
  }catch(e){
   toast(e.message||'重试失败')
  }
 }
 async function handleReplace(file,targetSlug,targetPrev,cardEl){
  const queueBox=cardEl.parentElement||$('[data-upload-queue]')||jobsSection
  if(!queueBox)return
  await runSingleUpload(file,queueBox,{target:targetSlug,previous:targetPrev,replaceEl:cardEl})
 }
 async function runSingleUpload(file,queueBox,{target=null,previous=null,replaceEl=null}={}){
  const handlers={onRetry:handleRetry,onReplace:handleReplace}
  const makeSlot=job=>{
   const card=renderJobCard(job,handlers)
   if(replaceEl&&replaceEl.isConnected){replaceEl.replaceWith(card);replaceEl=card}
   else queueBox.prepend(card)
   return card
  }
  // Client pre-flight check
  if(!file.size){
   makeSlot({id:'pre-'+Date.now(),filename:file.name,size_bytes:0,status:'failed',stage:'failed',reason:'文件为空（0 字节），请选择包含有效内容的文件',retryable:false,target_slug:target,target_previous:previous})
   return
  }
  if(!SUPPORTED_EXT_RE.test(file.name)){
   makeSlot({id:'pre-'+Date.now(),filename:file.name,size_bytes:file.size,status:'failed',stage:'failed',reason:'不支持的文件格式；支持 SingleFile HTML（.html/.htm）、PDF、MP4、MOV、M4A、Markdown 与 TXT',retryable:false,target_slug:target,target_previous:previous})
   return
  }
  if(file.size>MAX_CLIENT_BYTES){
   makeSlot({id:'pre-'+Date.now(),filename:file.name,size_bytes:file.size,status:'failed',stage:'failed',reason:'单文件超过 8 GiB 上限，请拆分或压缩后重试',retryable:false,target_slug:target,target_previous:previous})
   return
  }
  let slot=makeSlot({id:'up-'+Date.now(),filename:file.name,size_bytes:file.size,status:'queued',stage:'uploading',progress:5,source_channel_label:target?'待补专属补件':'浏览器上传'})
  const resp=await uploadFileXhr(file,{
   target,
   previous,
   onProgress:pct=>{
    const next=renderJobCard({id:slot.dataset.jobId,filename:file.name,size_bytes:file.size,status:'queued',stage:'uploading',progress:pct,source_channel_label:target?'待补专属补件':'浏览器上传'},handlers)
    slot.replaceWith(next);slot=next
   },
  })
  if(!resp.ok||!resp.data?.job_id){
   const errJob={
    id:resp.data?.job_id||'err-'+Date.now(),
    filename:file.name,
    size_bytes:file.size,
    status:'failed',
    stage:'failed',
    error_code:resp.data?.error_code||'UPLOAD_FAILED',
    reason:resp.data?.reason||`上传失败（HTTP ${resp.status}），请检查格式与当前版本`,
    retryable:Boolean(resp.data?.retryable),
    target_slug:target,
    target_previous:previous,
    source_channel_label:target?'待补专属补件':'浏览器上传',
   }
   const next=renderJobCard(errJob,handlers)
   slot.replaceWith(next)
   if(jobsSection)refreshInboxJobs()
   return
  }
  const queued=renderJobCard({id:resp.data.job_id,filename:file.name,size_bytes:file.size,status:'queued',stage:'queued',progress:10,source_channel_label:target?'待补专属补件':'浏览器上传'},handlers)
  slot.replaceWith(queued);slot=queued
  await pollJob(resp.data.job_id,slot,handlers)
 }
 async function refreshInboxJobs(){
  if(!jobsSection)return
  try{
   const res=await fetch('/api/v4/inbox/jobs')
   if(!res.ok)return
   const {jobs}=await res.json()
   jobsSection.replaceChildren()
   if(!jobs.length)return
   const head=el('div',null,{className:'jobs-head'})
   head.append(el('h3',`近期导入与处理记录（${jobs.length}）`))
   jobsSection.append(head)
   const list=el('div',null,{className:'jobs-list'})
   for(const j of jobs.slice(0,12)){
    list.append(renderJobCard(j,{onRetry:handleRetry,onReplace:handleReplace}))
   }
   jobsSection.append(list)
  }catch{}
 }
 if(jobsSection)refreshInboxJobs()
 for(const zone of all('[data-upload-zone]')){
  const input=zone.querySelector('input[type=file]')
  const queueBox=zone.querySelector('[data-upload-queue]')
  if(!input||!queueBox)continue
  async function handleFiles(fileList){
   const files=[...(fileList||[])]
   if(!files.length||input.disabled)return
   if(input.dataset.target&&files.length>1){toast('指定补件每次限选一个文件');return}
   input.disabled=true
   try{
    for(const file of files){
     await runSingleUpload(file,queueBox,{target:input.dataset.target||null,previous:input.dataset.previous||null})
    }
   }finally{
    input.value=''
    input.disabled=false
   }
  }
  input.onchange=()=>handleFiles(input.files)
  zone.ondragover=e=>{e.preventDefault();zone.classList.add('over')}
  zone.ondragleave=()=>zone.classList.remove('over')
  zone.ondrop=e=>{e.preventDefault();zone.classList.remove('over');handleFiles(e.dataTransfer.files)}
 }
}
async function init(){
 S=await api('/state')
 if(view==='read')read()
 if(view==='issues'){issues();window.addEventListener('hashchange',issues)}
 if(view==='index')home()
 if(view==='search')await initSearchPage()
 document.addEventListener('click',async e=>{
  const btn=e.target.closest('[data-read-toggle]')
  if(!btn)return
  e.preventDefault()
  const targetRev=btn.dataset.rev||null
  const targetSlug=btn.dataset.slug||null
  if((!targetRev&&!targetSlug)||btn.disabled)return
  btn.disabled=true
  try{
   const curDone=targetSlug?isSlugRead(targetSlug):isRevRead(targetRev)
   await toggleReadStatus({targetSlug,targetRev},!curDone)
  }finally{btn.disabled=false}
 })
 if($('#readState'))$('#readState').onclick=async()=>{
  const btn=$('#readState')
  if(btn.disabled)return
  btn.disabled=true
  try{
   const nextDone=!isSlugRead(slug)
   await toggleReadStatus({targetSlug:slug,targetRev:revision},nextDone)
  }finally{btn.disabled=false}
 }
 for(const n of all('[data-retry]'))n.onclick=async()=>{
  await api('/retry',{id:n.dataset.retry});location.reload()
 }
 initUploadSystem()
}
if(globalThis.document){
 init()
 window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
}
