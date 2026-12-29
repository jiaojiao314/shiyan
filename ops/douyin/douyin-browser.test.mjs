import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Exercise the actual ego script without a browser session or a network request.
const script=fs.readFileSync(new URL('./douyin-browser.mjs',import.meta.url),'utf8')
const runScript=new (async()=>{}).constructor('options','listTaskSpaces','createTaskSpace','fetch','Date','setTimeout','console',script)
function execute(...args){
 let now=Date.now()
 const warnings=args[0].warnings=[]
 return runScript(...args,class extends Date{static now(){return now}},(fn,ms)=>{now+=ms;fn()},
  {log(){},warn:s=>warnings.push(s),error:console.error})
}
test('详情只取匹配作品授权字幕，排除错误 ID、站外地址、摘要与时间行',async t=>{
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-browser-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const options={output:tmp+'/out',receipt:tmp+'/result',id:'100',command:'media'}
 const row={aweme_id:'100',desc:'完整配文',subtitle_infos:[{aweme_id:'101',Url:'https://a.douyinvod.com/other.vtt',LanguageCodeName:'zh'},{url:'https://example.org/wrong'},
  {Url:'https://a.douyinvod.com/sub.vtt',LanguageCodeName:'zh'}]}
 const response={status_code:0,aweme_detail:row}
 const page={goto:async()=>{},url:async()=>destination||'https://www.douyin.com/video/100',evaluate:async()=>null,
  events:async()=>[{method:'Network.responseReceived',params:{response:{url:'https://www.douyin.com/aweme/v1/web/aweme/detail/',status:200},requestId:'1'}},
   {method:'Network.loadingFinished',params:{requestId:'1'}}],
  cdp:async()=>({body:JSON.stringify(response)})}
 let destination
 const calls=[]
 await execute(options,async()=>[],async()=>({page:()=>page}),async url=>{
  calls.push(url)
  return new Response('WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n100\n\n2\n00:00:01.000 --> 00:00:02.000\n第二段 8:30\n3 < 5 且 8 > 6\n<b>&amp;</b>\n\n00:03 --> broken\n坏段')
 })
 assert.deepEqual(calls,['https://a.douyinvod.com/sub.vtt'])
 const item=JSON.parse(fs.readFileSync(options.output+'/item.json'))
 assert.equal(item.subtitle_tracks[0].segments[1].text,'第二段 8:30\n3 < 5 且 8 > 6\n&')
 assert.equal(item.subtitle_tracks[0].segments[0].text,'100')
 assert.equal(item.subtitle_tracks[0].unparsed.length,1)
 assert.equal(item.caption,row.desc)
 row.video={}
 row.item_title='完整标题'
 delete row.desc
 row.images=[{url_list:['https://a.douyinpic.com/1']},{url_list:[]},{url_list:['https://a.douyinpic.com/3']}]
 page.goto=async url=>{destination=url}
 const gallery={...options,kind:'图文',output:tmp+'/images',receipt:tmp+'/gallery'}
 await execute(gallery,async()=>[],async()=>({page:()=>page}),async url=>new Response(url,{headers:{'Content-Type':'image/png'}}))
 assert.equal(destination,'https://www.douyin.com/note/100')
 assert.deepEqual(fs.readdirSync(gallery.output).sort(),['image-0001.img','image-0003.img','item.json'])
 const details=JSON.parse(fs.readFileSync(gallery.output+'/item.json'))
 assert.equal(details.image_count,3)
 assert.equal(details.title,'完整标题')
 assert.equal(details.caption,'')
 const article={...options,kind:'原生长文',output:tmp+'/article',receipt:tmp+'/article.json'}
 page.evaluate=async fn=>fn.name==='visibleOriginal'?{source:'原生长文',images:[''],paragraphs:['图前','图后'],blocks:['图前',{image:1},'图后']}:null
 await execute(article,async()=>[],async()=>({page:()=>page}),async()=>assert.fail())
 assert.equal(destination,'https://www.douyin.com/article/100')
 assert.deepEqual(JSON.parse(fs.readFileSync(article.output+'/item.json')).blocks,['图前',{image:1},'图后'])
})

function fixture(t, row, kind='视频'){
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'shiyan-browser-'))
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
 const options={output:tmp+'/out',receipt:tmp+'/receipt',id:'100',command:'media',kind}
 let current
 const page={
  goto:async url=>{current=url},url:async()=>current,
  events:async()=>[{method:'Network.responseReceived',params:{requestId:'d',response:{status:200,url:'https://www.douyin.com/aweme/v1/web/aweme/detail/'}}},
   {method:'Network.loadingFinished',params:{requestId:'d'}}],
  cdp:async()=>({body:JSON.stringify({status_code:0,aweme_detail:row})}),
  evaluate:async()=>null
 }
 const run=async(fetch=async()=>assert.fail('不应下载媒体'))=>{
  await execute(options,async()=>[],async()=>({page:()=>page}),fetch)
  return JSON.parse(fs.readFileSync(options.output+'/item.json'))
 }
 return {page,options,run}
}

test('无图或残缺分享不作视频推断，长文元数据优先于分享与封面',()=>{
 const item=new Function(script.slice(script.indexOf('function item('),script.indexOf('async function needsHuman('))+';return item')()
 const row={aweme_id:'100',share_url:'https://www.douyin.com/article/101',video:{duration:0}}
 assert.equal(item(row).kind,'待核实')
 assert.equal(item({...row,aweme_type:163,images:[{}]}).kind,'原生长文')
 assert.equal(item({...row,article_info:{article_id:'100'}}).kind,'原生长文')
 assert.equal(item({...row,article_info:{article_id:'101'}}).kind,'待核实')
 assert.equal(item({...row,images:[{}]}).kind,'图文')
 assert.equal(item({...row,video:{duration:312267}}).kind,'视频')
 assert.equal(item({...row,subtitle_infos:[{}, {aweme_id:'100'}, {url:'https://example.org/a'}]}).kind,'待核实')
})

test('误标视频跳转同 ID 长文后等待正文，优先采用正文标题',async t=>{
 const {page,run}=fixture(t,{aweme_id:'100',item_title:'卡片标题',desc:'配文'})
 const url='https://www.douyin.com/article/100'
 page.url=async()=>url
 let checks=0
 page.evaluate=async fn=>fn.name==='visibleOriginal'&&++checks>1?
  {title:'原题',source:'原生长文',work_url:url,blocks:['开头','小节','结尾'],paragraphs:['开头','小节','结尾'],images:[],partial:false}:null
 const details=await run()
 assert.equal(details.kind,'原生长文')
 assert.equal(details.work_url,url)
 assert.equal(details.title,'原题')
 assert.deepEqual(details.blocks,['开头','小节','结尾'])
 assert.equal(details.partial,false)
})

test('详情标识长文但只有配文，必须明确告警，不能算完整视频',async t=>{
 const {run,options}=fixture(t,{aweme_id:'100',desc:'只有配文',aweme_type:163})
 const details=await run()
 assert.equal(details.kind,'原生长文')
 assert.equal(details.partial,true)
 assert.equal(details.work_url,'https://www.douyin.com/article/100')
 assert.equal(details.caption,'只有配文')
 assert.match(options.warnings.join(''),/长文正文未核齐/)
})

test('跳到其他作品不得采集',async t=>{
 const {page,run}=fixture(t,{aweme_id:'100',desc:'配文',video:{duration:300}})
 page.url=async()=>'https://www.douyin.com/article/999'
 await assert.rejects(run,/作品|ID/)
})

test('只探测新增且存疑的清单条目，同 ID 详情缺失仍依跳转保留作品',async t=>{
 const {page,options}=fixture(t,null)
 Object.assign(options,{command:'snapshot',previous:{account:'local',ids:['1']}})
 const requests=[]
 page.goto=async url=>requests.push(new URL(url).pathname)
 page.url=async()=>'https://www.douyin.com/article/4'
 const url='https://www.douyin.com/aweme/v1/web/aweme/listcollection/'
 page.events=async()=>requests.length!==1?[]:[
  {method:'Network.requestWillBeSent',params:{requestId:1,request:{url,postData:'cursor=0'}}},
  {method:'Network.responseReceived',params:{requestId:1,response:{url,status:200}}},
  {method:'Network.loadingFinished',params:{requestId:1}}]
 page.cdp=async()=>({body:JSON.stringify({status_code:0,sec_uid:'local',has_more:false,
  aweme_list:[{aweme_id:'1'},{aweme_id:'2',video:{duration:312267}},
   {aweme_id:'3',images:[{}]},{aweme_id:'4'},{aweme_id:'5',aweme_type:163}]})})
 await execute(options,async()=>[],async()=>({page:()=>page}),async()=>assert.fail())
 assert.deepEqual(requests,['/user/self','/video/4'])
 assert.deepEqual(JSON.parse(fs.readFileSync(options.output)).items.map(x=>x.kind),
  ['待核实','视频','图文','原生长文','原生长文'])
})

test('正文折叠后缺中段，不能只凭末句相符判为完整',async t=>{
 const markdown='# 标题\n\n第一段\n\n第二段\n\n末段'
 const {page,run}=fixture(t,{aweme_id:'100',article_info:{article_id:'100',article_content:JSON.stringify({markdown})}})
 page.url=async()=>'https://www.douyin.com/article/100'
 let expanded=false
 page.evaluate=async (fn,arg)=>{
  if(fn.name!=='visibleOriginal')return null
  if(arg.expand){assert.equal(expanded,false);expanded=true;return {expanding:true}}
  const paragraphs=['第一段','末段']
  return {title:'标题',source:'原生长文',paragraphs,blocks:paragraphs,images:[],partial:false}
 }
 const details=await run()
 assert.ok(expanded)
 assert.equal(details.partial,true)
})

test('没有同 ID 详情或有效跳转时保留待核实 ID，不取其他作品',async t=>{
 const {run}=fixture(t,{aweme_id:'101',aweme_type:163})
 const result=await run()
 assert.equal(result.id,'100')
 assert.equal(result.kind,'待核实')
 assert.equal(result.partial,true)
})

test('长文插图还没有就绪时不得标为完整，也不得拿封面补位',async t=>{
 const markdown='# 标题\n\n首段\n\n![插图](image)\n\n末段'
 const {page,run}=fixture(t,{aweme_id:'100',article_info:{article_id:'100',article_content:JSON.stringify({markdown})},
  images:[{url_list:['https://a.douyinpic.com/cover']}]})
 page.url=async()=>'https://www.douyin.com/article/100'
 const paragraphs=['首段','末段']
 page.evaluate=async fn=>fn.name==='visibleOriginal'?{source:'原生长文',title:'标题',paragraphs,blocks:paragraphs,images:[],partial:false}:null
 const result=await run()
 assert.equal(result.partial,true)
 assert.equal(result.image_count,1)
 assert.deepEqual(result.blocks,['首段',{image:1},'末段'])
})

test('备选播放源单独出现时仍按视频交给下载器',async t=>{
 const url='https://a.douyinvod.com/test', addr={url_list:[url]}
 for(const video of [{play_addr_h264:addr},{bit_rate:[{play_addr:addr}]},
  {video_model:JSON.stringify({dynamic_video:{dynamic_video_list:[{main_url:url}]}})}]){
  const {run}=fixture(t,{aweme_id:'100',video})
  const calls=[]
  const result=await run(async u=>{calls.push(u);throw Error('模拟下载失败')})
  assert.equal(result.kind,'视频')
  assert.deepEqual(calls,[url])
 }
})

function articleFixture(t,row,read){
 const f=fixture(t,{aweme_id:'100',aweme_type:163,desc:'分享配文',...row},'原生长文')
 let i=0
 f.page.evaluate=async (fn,args)=>{
  if(fn.name!=='visibleOriginal')return false
  const {blocks,images=[],expanding=false}=read(i++,args)
  return {title:'原题',source:'原生长文',paragraphs:blocks.filter(b=>typeof b==='string'),images,blocks,partial:expanding,expanding}
 }
 return f
}

test('无 Markdown 时展开后等待正文增长，超时未变标缺',async t=>{
 for(const grows of [true,false]){
  const {run}=articleFixture(t,{},(i,{expand})=>({
   expanding:expand,blocks:grows&&i>=7?['开头','正文','末段']:['开头']
  }))
  const result=await run()
  assert.deepEqual(result.paragraphs,grows?['开头','正文','末段']:['开头'])
  assert.equal(result.partial,!grows)
 }
})

test('只有摘要或配文，不能作为完整长文',async t=>{
 for(const text of ['摘要','分享配文']){
  const {run}=articleFixture(t,{long_article_abstract:'摘要…'},()=>({blocks:[text]}))
  assert.equal((await run()).partial,true)
 }
})

const articleInfo=markdown=>({article_info:{article_id:'100',article_content:JSON.stringify({markdown})}})
test('正文超时但 Markdown 已给出图数时保留缺页，不推测位置',async t=>{
 const {run,options}=fixture(t,{aweme_id:'100',...articleInfo('首段\n![图](a)\n末段')},'原生长文')
 const result=await run()
 assert.equal(result.partial,true)
 assert.equal(result.image_count,1)
 assert.equal(result.blocks,undefined)
 assert.match(options.warnings.join(''),/位置/)
})

test('中间夹带无法归属的额外文字时 Markdown 核对不通过',async t=>{
 const {run}=articleFixture(t,articleInfo('# 原题\n开头\n末段'),()=>({blocks:['开头','其他文字','末段']}))
 assert.equal((await run()).partial,true)
})

test('首图节点缺失时按 Markdown 锚定第二张原图，不确定的相邻图不猜图号',async t=>{
 const url='https://a.douyinpic.com/2'
 for(const adjacent of [false,true]){
  const md=adjacent?'开头\n第二段\n![甲](a)\n![乙](b)\n末段':'开头\n![甲](a)\n第二段\n![乙](b)\n末段'
  const {run,options}=articleFixture(t,articleInfo('# 原题\n'+md),()=>({
   blocks:['开头','第二段',{image:1},'末段'],images:[url]
  }))
  const result=await run(async u=>new Response(u,{headers:{'Content-Type':'image/png'}}))
  assert.equal(result.partial,true)
  assert.equal(result.image_count,2)
  assert.ok(!fs.existsSync(options.output+'/image-0001.img'))
  if(adjacent){
   assert.match(options.warnings.join(''),/图号|位置/)
  }else{
   assert.deepEqual(result.blocks,['开头',{image:1},'第二段',{image:2},'末段'])
   assert.equal(fs.readFileSync(options.output+'/image-0002.img','utf8'),url)
  }
 }
})

test('清单已齐时可选详情读取失败保留 ID，验证、账号异常和接管仍停止',async t=>{
 for(const scenario of ['stalled','human','prelogin','account','takeover','blockedCdp']){
  const {page,options}=fixture(t,null)
  Object.assign(options,{command:'snapshot',spaceName:'采集',previous:{account:'local',ids:['1']},failed:options.output+'.failed'})
  const requests=[]
  const url='https://www.douyin.com/aweme/v1/web/aweme/listcollection/'
  page.goto=async u=>requests.push(new URL(u).pathname)
  page.events=async()=>{
   if(requests.length>1){
    if(scenario==='blockedCdp')return [
     {method:'Network.responseReceived',params:{requestId:2,response:{url:'https://www.douyin.com/aweme/v1/web/aweme/detail/',status:200}}},
     {method:'Network.loadingFinished',params:{requestId:2}}]
    throw Error(scenario==='account'?'无法核实收藏所属账号':'mock CDP stalled')
   }
   return [
    {method:'Network.requestWillBeSent',params:{requestId:1,request:{url,postData:'cursor=0'}}},
    {method:'Network.responseReceived',params:{requestId:1,response:{url,status:200}}},
    {method:'Network.loadingFinished',params:{requestId:1}}]
  }
  page.cdp=async()=>{
   if(requests.length>1)throw Error('控制权已变更')
   return {body:JSON.stringify({status_code:0,sec_uid:'local',has_more:false,
    aweme_list:[{aweme_id:'1'},{aweme_id:'2',subtitle_infos:[{}]},{aweme_id:'3'}]})}
  }
  let handed=false
  page.evaluate=async()=>scenario==='prelogin'||scenario==='human'&&requests.length>1
  const spaces=async()=>requests.length?[{id:1,name:'采集',ownership:scenario==='takeover'&&requests.length>1?'user':'agent'}]:[]
  const run=()=>execute(options,spaces,async()=>({spaceId:1,page:()=>page,handOff:async()=>{handed=true}}),async()=>assert.fail())
  if(scenario==='stalled'){
   await run()
   const saved=JSON.parse(fs.readFileSync(options.output))
   assert.equal(saved.complete,true)
   assert.deepEqual(saved.items.map(x=>[x.id,x.kind]),[['1','待核实'],['2','待核实'],['3','待核实']])
  }else{
   await assert.rejects(run)
   assert.equal(fs.existsSync(options.output),false)
   assert.equal(handed,scenario==='human'||scenario==='prelogin')
  }
  assert.deepEqual(requests,scenario==='prelogin'?['/user/self']:['/user/self','/video/2'])
 }
})
