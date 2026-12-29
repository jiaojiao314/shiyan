const fs = await import("node:fs/promises");
const path = await import("node:path");
const { Readable } = await import("node:stream");
const { pipeline } = await import("node:stream/promises");
const { createWriteStream } = await import("node:fs");
const started = new Date().toISOString();
const favorites = "https://www.douyin.com/user/self?showTab=favorite_collection";
const spaceName = options.spaceName;
const spaces = await listTaskSpaces();
const waiting = spaces.find(s => s.ownership === "agentDelegatedToUser" &&
  /^抖音收藏日报 · (采集|读取作品(?: [0-9]+)?)$/.test(s.name));
if (waiting) throw new Error("抖音整批暂停，请先完成登录或验证并在聊天中告知，窗口编号 " + waiting.id);
const matches = spaces.filter(s => s.name === spaceName);
const pending = matches[0];
if (pending && (matches.length !== 1 || pending.ownership !== "agent" ||
    pending.id !== options.resume?.id || pending.name !== options.resume?.name)) throw new Error("已有收藏窗口正在使用。若正在登录或进行抖音验证，请在窗口完成后在聊天中告知，窗口编号 " + pending.id);
const space = pending ? await useTaskSpace(pending.id) : await createTaskSpace(spaceName);
if (pending && space.spaceId !== pending.id) throw new Error("采集窗口已变更");
// Keep the marker if a separate handoff blocked this run before acquisition.
if (options.resumeFile) await fs.unlink(options.resumeFile);
// The default p1 may be ego lite's extension/new-tab target, which blocks
// agent CDP access. Always create a normal about:blank page for collection.
const page = typeof space.newPage === "function" ? await space.newPage() : space.page("p1");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const decode = (s) => JSON.parse(s.base64Encoded ? Buffer.from(s.body, "base64").toString("utf8") : s.body);
const collectionPath = "/aweme/v1/web/aweme/listcollection/";
const detailPath = "/aweme/v1/web/aweme/detail/";
const observedRequests = new Map();
const responses = new Map();
const finished = new Set();

function accessError(error) {
  return /账号|帐号|登录|验证|控制权|接管|窗口|account|login|captcha|verification|ownership|takeover|task.space/i.test(error.code+" "+error.message);
}

async function received(wanted) {
  const data = [];
  for (const event of await page.events()) {
    const { method, params: p } = event;
    if (method === "Network.requestWillBeSent" && new URL(p.request.url).pathname === wanted) {
      const body = new URLSearchParams(p.request.postData || "");
      observedRequests.set(p.requestId, body.get("cursor"));
    }
    if (method === "Network.responseReceived") {
      const u = new URL(p.response.url);
      if (u.pathname === wanted && (u.hostname === "douyin.com" || u.hostname.endsWith(".douyin.com")) && p.response.status === 200) {
        responses.set(p.requestId, true);
      }
    }
    if (method === "Network.loadingFinished") finished.add(p.requestId);
  }
  for (const id of responses.keys()) {
    if (!finished.has(id)) continue;
    responses.delete(id);
    try {
      const j = decode(await page.cdp("Network.getResponseBody", { requestId: id }));
      if (j.status_code === 0) data.push({ j, from: observedRequests.get(id) });
    } catch (error) {
      if (accessError(error)) throw error;
      // Some navigations also emit a second response without a body.
    }
  }
  return data;
}

function item(row) {
  const id = String(row.aweme_id || "");
  if (!/^\d+$/.test(id)) throw new Error("收藏项缺少可用 ID");
  const article=Number(row.aweme_type)===163 || String(row.article_info?.article_id)===id ||
    [row.share_url,row.share_info?.share_url].some(link=>{
      try {
        const u=new URL(link);
        return u.origin==="https://www.douyin.com" && u.pathname.replace(/\/$/,"")==="/article/"+id;
      } catch { return false; }
    });
  const video=!article && !row.images?.length && (row.video?.duration>0 ||
    videoSources(row.video).sources.some(source=>playbackUrls(source).length) ||
    [row.subtitle_infos,row.video?.subtitle?.subtitleInfos].some(tracks=>Array.isArray(tracks) &&
      tracks.some(track=>subtitleUrl(track,id))));
  return {id,title:row.item_title || row.desc || "",author:row.author?.nickname || "",
    kind:article?"原生长文":row.images?.length?"图文":video?"视频":"待核实"};
}

async function snapshot() {
  await page.goto(favorites, { waitUntil: "domcontentloaded", timeout: 30000 });
  const pages = new Map(), items = new Map();
  let cursor = "0", account = "", progress = Date.now(), lastScroll = 0;
  let invalidCount = 0;
  while (Date.now() - progress < 40000) {
    for (const { j, from } of await received(collectionPath)) {
      if (from == null || ![0,1,false,true].includes(j.has_more)) continue;
      // A page of unavailable items still participates in the cursor chain.
      const invalidOnly = from !== "0" && j.aweme_list == null && Number(j.invalid_item_count) > 0;
      const rows = invalidOnly ? [] : j.aweme_list;
      if (!Array.isArray(rows)) continue;
      const user = String(j.sec_uid || j.uid || "");
      if (!user || (account && account !== user)) throw new Error("无法核实收藏所属账号");
      account = user;
      pages.set(from, { rows: rows.map(item), next: String(j.cursor), more: Boolean(j.has_more), invalid: Number(j.invalid_item_count) || 0 });
    }
    while (pages.has(cursor)) {
      const result = pages.get(cursor);
      pages.delete(cursor);
      for (const row of result.rows) items.set(row.id, row);
      invalidCount += result.invalid;
      if (!result.more) {
        const out = {account, started_at:started, finished_at:new Date().toISOString(), complete:true, invalid_item_count:invalidCount, items:[...items.values()]};
        // The list was complete before any optional metadata lookups. Never
        // turn a first baseline or an export into a crawl of all favourites.
        if (options.previous?.account===account) {
          const previous=new Set(options.previous.ids);
          const pending=out.items.filter(entry=>entry.kind==="待核实" && !previous.has(entry.id));
          if (pending.length) await checkProbe();
          for (const entry of pending) {
            let detail;
            try { detail=await openWork(entry.id,"video",true); }
            catch (error) { if (accessError(error)) throw error; }
            await checkProbe();
            if (!detail) {
              console.warn("作品 "+entry.id+" 详情读取失败，停止可选核对，未确定的类型保留待核实。");
              break;
            }
            entry.kind=detail.kind;
          }
        }
        await fs.mkdir(path.dirname(options.output), {recursive:true, mode:0o700});
        const tmp = options.output + "." + process.pid + ".tmp";
        await fs.writeFile(tmp, JSON.stringify(out), {mode:0o600, flag:"wx"});
        try { await fs.link(tmp, options.output); }
        finally { await fs.unlink(tmp); }
        console.log("完整快照已保存，当前可见 " + items.size + " 条，接口报告失效 " + invalidCount + " 条。");return;
      }
      if (cursor === result.next || !/^\d+$/.test(result.next)) throw new Error("未收到连续分页游标");
      cursor = result.next; progress = Date.now();
    }
    if (Date.now() - lastScroll > 850) {
      await page.evaluate(()=>{
        const box=document.querySelector(".route-scroll-container");
        if (box) box.scrollTop = box.scrollHeight;
        else if (document.documentElement) window.scrollTo(0, document.documentElement.scrollHeight);
      });
      lastScroll = Date.now();
    }
    await sleep(180);
  }
  throw new Error("收藏清单未读到末页；已读 " + items.size + " 条，请检查官方网页登录或分页状态。");
}

function mediaUrls(addr) {
  return (addr?.url_list || []).filter(u => {
    try { const v = new URL(u); return v.protocol==="https:" && !v.username && !v.password && !v.port && /(^|\.)(douyin\.com|douyinvod\.com|douyinpic\.com|byteimg\.com|bytecdn\.cn|amemv\.com|snssdk\.com|pstatp\.com|ixigua\.com|volces\.com|byteicdn\.com|zjcdn\.com|bytednsdoc\.com)$/.test(v.hostname); } catch { return false; }
  });
}
async function download(urls, file, kind) {
  for (const url of urls) {
    const tmp = file+".part";
    try {
      const res = await fetch(url,{...(kind==="image"?{redirect:"error"}:{}),headers:{Referer:"https://www.douyin.com/"},signal:AbortSignal.timeout(600000)});
      if(!res.ok || !res.body || !new RegExp(kind==="image"?"^(image/|application/octet-stream)":"^(video/|audio/|application/(octet-stream|mp4))").test(res.headers.get("content-type") || "")) continue;
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp,{mode:0o600}));
      if ((await fs.stat(tmp)).size === 0) throw Error();
      await fs.rename(tmp,file); return;
    } catch { await fs.rm(tmp,{force:true}); }
  }
  throw new Error("当前作品的"+(kind==="image"?"原图":"媒体流")+"未成功取得");
}

function playbackUrls(address) {
  if (!address) return [];
  if (typeof address === "string") return mediaUrls({url_list: [address]});
  if (Array.isArray(address)) return address.flatMap(playbackUrls);
  return [address.url_list, address.main_url, address.backup_url, address.backup_url_1, address.backup_url_2,
    address.play_addr, address.play_url, address.audio_meta, address.url].flatMap(playbackUrls);
}

function subtitleUrl(track,id) {
  if (track?.aweme_id!=null && String(track.aweme_id)!==id) return;
  return mediaUrls({url_list:[track?.Url || track?.url]})[0];
}

function videoSources(video) {
  const rates = Array.isArray(video?.bit_rate) ? video.bit_rate.filter(Boolean) : [];
  const separate = rate => rate.is_dash_video || rate.play_addr?.is_bitrate_adapt;
  const sources = [video?.play_addr_h264, video?.play_addr, video?.play_addr_265, video?.play_addr_bytevc1,
    ...rates.filter(r => !separate(r)).map(r => r.play_addr)];
  let model = video?.video_model;
  if (typeof model === "string") { try { model = JSON.parse(model); } catch { model = null; } }
  const dynamic = model?.dynamic_video;
  const dashSources = [...rates.filter(separate).map(r => r.play_addr), ...(dynamic?.dynamic_video_list || [])];
  return {sources:[...sources,...dashSources],dashSources,rates,dynamic};
}

async function downloadVideo(video, dir) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const bundle = "/Applications/VideoFusion-macOS.app/Contents/Resources/";
  async function program(name) {
    try { await fs.access(bundle + name); return bundle + name; } catch { return name; }
  }
  const probe = await program("ffprobe");
  async function tracks(file) {
    const {stdout} = await run(probe, ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", file]);
    return new Set(JSON.parse(stdout).streams.map(s => s.codec_type));
  }
  const {sources,dashSources,rates,dynamic} = videoSources(video);
  const audio = [...new Set(playbackUrls([video?.bit_rate_audio, video?.play_addr_audio, video?.audio,
    video?.dash?.audio, dynamic?.dynamic_audio_list, ...rates.map(r => r.audio_meta)]))];
  if (!playbackUrls(sources).length) return null;
  const tmp = await fs.mkdtemp(path.join(dir, ".tracks-"));
  const candidate = path.join(tmp, "candidate.mp4"), picture = path.join(tmp, "picture.mp4");
  const final = path.join(dir, "video.mp4");
  let havePicture = false;
  const tried = new Set();
  try {
    for (const source of sources) {
      if (havePicture && audio.length && dashSources.includes(source)) continue;
      for (const url of playbackUrls(source)) {
        if (tried.has(url)) continue;
        tried.add(url);
        let streams;
        try { await download([url], candidate, "video"); streams = await tracks(candidate); }
        catch (error) { if (error.code === "ENOENT") throw new Error("无法运行 ffprobe 核实媒体轨道"); continue; }
        if (!streams.has("video")) continue;
        if (streams.has("audio")) {
          await fs.rename(candidate, final);
          return "embedded";
        }
        if (!havePicture) {
          await fs.rename(candidate, picture);
          havePicture = true;
        }
        break; // The remaining URLs are mirrors of the same playable variant.
      }
    }
    if (!havePicture) throw new Error("未取得含有可识别视频轨道的播放源");
    if (audio.length) {
      const sound = path.join(tmp, "sound.m4a"), joined = path.join(tmp, "joined.mp4");
      for (const url of audio) {
        try {
          await download([url], sound, "audio");
          if (!(await tracks(sound)).has("audio")) continue;
          await run(await program("ffmpeg"), ["-nostdin", "-y", "-v", "error", "-i", picture, "-i", sound,
            "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", joined]);
          const merged = await tracks(joined);
          if (!merged.has("video") || !merged.has("audio")) continue;
          await fs.chmod(joined, 0o600);
          await fs.rename(joined, final);
          return "merged";
        } catch { /* Try the other advertised audio encodings and mirrors. */ }
      }
    }
    await fs.rename(picture, final);
    console.warn("已取得画面，但未取得可验证的作品音轨；请在报告中注明声音缺失。");
    return "unavailable";
  } finally { await fs.rm(tmp, {recursive:true, force:true}); }
}

async function needsHuman() {
  return page.evaluate(() => {
    const visibleChallenge = [...document.querySelectorAll('iframe[src*="captcha"]')].some(frame => {
      const box = frame.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
        box.top < innerHeight && box.left < innerWidth &&
        frame.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
    });
    return visibleChallenge || /验证码登录|扫码登录|请完成验证/.test(document.body.innerText.slice(0,6000));
  });
}

function parseTrack(content) {
  const segments=[],unparsed=[];
  const seconds=value=>value.replace(",",".").split(":").reduce((sum,n)=>sum*60+Number(n),0);
  const entities={amp:"&",lt:"<",gt:">",nbsp:" ",quot:'"',apos:"'",lrm:"\u200e",rlm:"\u200f"};
  for (const block of content.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n").trim().split(/\n[ \t]*\n/)) {
    if (!block || /^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const rows=block.split("\n");
    const i=rows.findIndex(line=>line.includes("-->"));
    const range=rows[i]?.trim().match(/^((?:\d+:)?\d\d:\d\d[.,]\d+)\s*-->\s*((?:\d+:)?\d\d:\d\d[.,]\d+)(?:\s|$)/);
    if (!range || i>1 || seconds(range[2])<=seconds(range[1])) { unparsed.push(block);continue; }
    const text=rows.slice(i+1).join("\n").replace(/<\/?(?:b|i|u|ruby|rt|c(?:\.[\w-]+)*|(?:v|lang)(?: [^>]*)?)>|<(?:\d+:)?\d\d:\d\d\.\d+>/gi,"")
      .replace(/&(amp|lt|gt|nbsp|quot|apos|lrm|rlm|#\d+|#x[\da-fA-F]+);/g,(raw,key)=>{
        if (entities[key]) return entities[key];
        const point=Number(key.slice(1).replace(/^x/,"0x"));
        return point>0&&point<=0x10ffff?String.fromCodePoint(point):raw;
      }).trim();
    if (!text || text.includes("-->")) { unparsed.push(block);continue; }
    segments.push({start:seconds(range[1]),end:seconds(range[2]),text});
  }
  return {segments,unparsed};
}

async function subtitles(row) {
  const tracks=[row.subtitle_infos,row.video?.subtitle?.subtitleInfos].filter(Array.isArray).flat();
  const results=[];
  const chinese=t=>/zh|cn|chinese/i.test(t?.LanguageCodeName || t?.languageCodeName || "");
  for (const track of tracks.sort((a,b)=>Number(chinese(b))-Number(chinese(a)))) {
    const url=subtitleUrl(track,options.id);
    if (!url) continue;
    try {
      const res=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(15000)});
      if (!res.ok) continue;
      const parsed=parseTrack(await res.text());
      if (parsed.segments.length || parsed.unparsed.length) results.push(parsed);
    } catch { /* The on-device transcript remains available. */ }
  }
  return results;
}

// Only a dedicated body on the exact work page is evidence. Ignore related
// cards, page-wide innerText, AI summaries and unrelated aggregation pages.
function visibleOriginal({id,expand}) {
  if (location.origin!=="https://www.douyin.com" ||
      !["video","note","article"].some(k=>location.pathname==="/"+k+"/"+id)) return null;
  const foreign='[data-aweme-id]:not([data-aweme-id="'+id+'"])';
  const excluded=foreign+",aside,nav,footer,[role=comment],[hidden],[aria-hidden=true],"+
    '[data-e2e*="comment"],[data-e2e*="recommend"],[class*="recommend" i],[role="complementary"]';
  const belongs=n=>!n.closest(excluded);
  const unique=(selector,root=document)=>{
    const nodes=[...root.querySelectorAll(selector)].filter(n=>n.checkVisibility() && belongs(n));
    return nodes.length===1?nodes[0]:null;
  };
  const isArticle=location.pathname.startsWith("/article/");
  // The desktop reader renders Markdown directly into a div. Its first
  // heading is the title; later h1 elements are part of the text.
  const article=unique('[itemprop="articleBody"]') || (isArticle && (
    unique('.leftContainer div:has(> h1:first-child):has(> p)') || unique("article")));
  const body=article || unique('[aria-label="AI文稿"],[aria-label="AI 文稿"]');
  if (!body) return null;
  const heading=article ? [...(article.closest("article") || article).querySelectorAll("h1")]
    .find(h=>belongs(h) && h.checkVisibility()) : null;
  let title=heading?.innerText.trim();
  if (heading?.querySelector(excluded)) {
    const copy=heading.cloneNode(true);
    for (const other of copy.querySelectorAll(excluded+",script,style")) other.remove();
    title=copy.textContent.trim();
  }
  const blocks=[],images=[],semanticTimes=[];
  let text="",hasTime=false;
  function flush() {
    if (text.trim()) {
      if (hasTime) semanticTimes.push(blocks.length);
      blocks.push(text.trim());
    }
    text="";
    hasTime=false;
  }
  function walk(node) {
    if (node.nodeType===Node.TEXT_NODE) { text+=node.textContent;return; }
    if (node.nodeType!==Node.ELEMENT_NODE || node===heading || node.matches(excluded) ||
        node.matches('script,style,button,header,[role="button"]') ||
        getComputedStyle(node).display==="none" || getComputedStyle(node).visibility==="hidden") return;
    if (!article && !node.hasAttribute("datetime") && node.matches("[data-seek-time],[data-start-time],[data-timestamp]") &&
        /^(?:\d+:)?\d\d:[0-5]\d(?:[.,]\d+)?$/.test(node.textContent.trim())) return;
    if (node.tagName==="TIME") hasTime=true;
    if (node.tagName==="IMG") {
      if (article) {
        flush();
        images.push(node.currentSrc || node.dataset.src || node.src);
        blocks.push({image:images.length});
      }
      return;
    }
    const boundary=node.matches("p,h1,h2,h3,h4,h5,h6,div,section,li,blockquote,pre,tr,br,figure,figcaption");
    if (boundary) flush();
    for (const child of node.childNodes) walk(child);
    if (node.matches("td,th")) text+="\t";
    if (boundary) flush();
  }
  const scope=article && body.parentElement?.matches(".leftContainer > div")?body.parentElement:body;
  const buttons=[...scope.querySelectorAll('button,[role="button"],[aria-expanded="false"],span:only-child')]
    .filter(b=>belongs(b) && b.checkVisibility() && !b.parentElement.closest('button,[role="button"]') &&
      /^(?:展开(?:全文|全部|更多)?|查看(?:更多|全文)|阅读全文)$/.test(b.innerText.trim()));
  walk(body);
  flush();
  const paragraphs=blocks.filter(b=>typeof b==="string");
  if (article && expand && buttons.length===1 && !buttons[0].closest("a,form")) {
    buttons[0].click();
    return {expanding:true,paragraphs};
  }
  if (!blocks.length) return null;
  const clipped=n=>n.scrollHeight>n.clientHeight+1 && ["hidden","clip"].includes(getComputedStyle(n).overflowY);
  const partial=buttons.length>0 || !!article && (clipped(body) || clipped(scope) ||
    !!body.closest('[aria-busy="true"]') || !paragraphs.length || /(?:…|\.\.\.)$/.test(paragraphs.at(-1)));
  return {paragraphs,blocks,images,partial,work_url:location.origin+location.pathname,
    semanticTimes,title:article?title:"",source:article?"原生长文":"平台 AI 文稿"};
}

async function checkProbe() {
  if (space.spaceId!=null) {
    const entry=(await listTaskSpaces()).find(s=>s.id===space.spaceId);
    if (entry?.ownership!=="agent" || entry.name!==spaceName) throw new Error("采集窗口或控制权已变更");
  }
  if (await needsHuman()) throw new Error("请先完成登录或验证");
}

async function openWork(id,route,probe=false) {
  const target="https://www.douyin.com/"+route+"/"+id;
  try {
    await page.goto(target,{waitUntil:"domcontentloaded",timeout:30000});
  } catch (error) {
    if (!probe && await needsHuman()) throw new Error("请先完成登录或验证");
    throw error;
  }
  const start=Date.now();
  let row;
  while (true) {
    const matches=await received(detailPath);
    row=matches.map(x=>x.j.aweme_detail).find(x=>String(x?.aweme_id)===id) || row;
    const url=new URL(await page.url());
    const current=["article","note","video"].find(k=>url.origin==="https://www.douyin.com" && url.pathname==="/"+k+"/"+id);
    if (!current) {
      if (probe) return {kind:"待核实"};
      if (await needsHuman()) throw new Error("请先完成登录或验证");
      throw new Error("当前页面并非同 ID 的官方作品");
    }
    const kind=current==="article"?"原生长文":row?item(row).kind:"待核实";
    const elapsed=Date.now()-start;
    const ready=kind!=="待核实" && (row || probe || elapsed>=2500);
    if (ready || elapsed>=(probe||row?5000:22000)) {
      if (!probe && await needsHuman()) throw new Error("请先完成登录或验证");
      return {row,kind,route:current};
    }
    await sleep(230);
  }
}

async function articleBody(id,row) {
  // A share caption and long_article_abstract can both be truncated.
  const info=String(row.article_info?.article_id)===id?row.article_info:null;
  let markdown="";
  if (info) {
    try { markdown=JSON.parse(info.article_content).markdown || ""; } catch {}
  }
  const plain=s=>s.replace(/!\[[^\]]*\]\([^)]+\)/g,"").replace(/\[([^\]]*)\]\([^)]+\)/g,"$1")
    .replace(/^\s*\d+[.)]\s+/,"").replace(/[^\p{L}\p{N}]/gu,"");
  const normalize=s=>s.split("\n").map(plain).join("");
  const parts=typeof markdown==="string"?markdown.split(/!\[[^\]]*\]\([^)]+\)/g).map(normalize):[];
  const expected=parts.join("");
  const previews=[row.desc,row.long_article_abstract,info?.long_article_abstract,info?.abstract]
    .filter(s=>typeof s==="string").map(normalize).filter(Boolean);

  const imageCount=Math.max(0,parts.length-1);
  function withoutPositions(body) {
    return {source:"原生长文",...body,partial:true,blocks:undefined,uncertain:true,
      images:body?.images?.length===imageCount?body.images:Array(imageCount).fill("")};
  }
  // Match by text on both sides of each illustration. DOM sequence numbers
  // alone shift every later image when a whole node is missing.
  function align(body,text) {
    const title=normalize(body.title||"");
    const withTitle=expected===title+text;
    const matches=withTitle || expected===text;
    if (!imageCount) return matches || !expected ? body : {...body,partial:true};
    if (!matches) return withoutPositions(body);
    const anchors=new Map();
    let offset=withTitle?-title.length:0;
    for (const part of parts.slice(0,-1)) {
      offset+=part.length;
      anchors.set(offset,(anchors.get(offset)||0)+1);
    }
    const found=new Map();
    offset=0;
    for (const block of body.blocks) {
      if (typeof block==="string") { offset+=normalize(block).length; continue; }
      if (!anchors.has(offset)) return withoutPositions(body);
      if (!found.has(offset)) found.set(offset,[]);
      found.get(offset).push(body.images[block.image-1]);
    }
    const blocks=[],images=[];
    let uncertain=false;
    offset=0;
    function insert() {
      const n=anchors.get(offset);
      if (!n) return;
      const urls=found.get(offset)||[];
      if (urls.length && urls.length!==n) uncertain=true;
      for (let i=0;i<n;i++) {
        images.push(urls.length===n?urls[i]:"");
        blocks.push({image:images.length});
      }
      anchors.delete(offset);
    }
    insert();
    for (const paragraph of body.paragraphs) {
      blocks.push(paragraph);
      offset+=normalize(paragraph).length;
      insert();
    }
    if (anchors.size) return withoutPositions(body);
    return {...body,blocks,images,uncertain,partial:body.partial||images.some(url=>!url)};
  }
  const deadline=Date.now()+6000;
  let last,stableSince,beforeExpand,previous;
  do {
    const body=await page.evaluate(visibleOriginal,{id,expand:beforeExpand==null});
    if (body?.expanding) {
      beforeExpand=normalize((body.paragraphs||[]).join("\n"));
      previous=null;
    } else if (body?.source==="原生长文" && body.paragraphs?.length) {
      const text=body.paragraphs.map(normalize).join("");
      const state=JSON.stringify([body.blocks,body.images,body.partial]);
      if (state!==previous) stableSince=Date.now();
      previous=state;
      last=align(body,text);
      const preview=!text || previews.includes(text);
      if (preview) last={...last,blocks:undefined,paragraphs:undefined,partial:true};
      const grew=beforeExpand==null || text.length>beforeExpand.length;
      const ready=expected || (body.paragraphs.length>1 && Date.now()-stableSince>=600);
      if (!last.partial && !info?.has_more && grew && ready) return last;
    } else {
      previous=null;
      if (body?.source==="原生长文") last=body;
    }
    await sleep(200);
  } while (Date.now()<deadline);
  if (await needsHuman()) throw new Error("请先完成登录或验证");
  if (imageCount && !last?.paragraphs?.length) return withoutPositions(last);
  return last && {...last,partial:true};
}

async function media() {
  await fs.mkdir(options.output,{recursive:true,mode:0o700});
  if ((await fs.readdir(options.output)).length) throw new Error("媒体输出目录须为空");
  const id=options.id;
  const initial=options.kind==="原生长文"?"article":options.kind==="图文"?"note":"video";
  let {row,kind,route}=await openWork(id,initial);
  let visible=kind==="原生长文"?null:await page.evaluate(visibleOriginal,{id});
  if (visible?.source==="原生长文") kind="原生长文";
  const article=kind==="原生长文";
  if (article && route!=="article") {
    const next=await openWork(id,"article");
    if (next.route!=="article") throw new Error("未能定位同 ID 的长文正文");
    row=next.row || row;
    route=next.route;
  }
  row ||= {aweme_id:id};
  const dir=options.output;
  if (article) visible=await articleBody(id,row);
  if (kind==="待核实" && visible?.source==="平台 AI 文稿") kind="视频";
  const pictures=article?(visible?.images||[]).map(url=>({url_list:[url]})):row.images||[];
  const details={...item(row),kind,title:visible?.title||row.item_title||"",caption:row.desc||"",
    work_url:visible?.work_url||"https://www.douyin.com/"+route+"/"+options.id,duration_ms:row.video?.duration||null,image_count:pictures.length};
  if (kind==="待核实") {
    details.partial=true;
    console.warn("作品 "+id+" 缺少可靠类型证据，保留 ID 待核实。");
    await fs.writeFile(path.join(dir,"item.json"),JSON.stringify(details),{mode:0o600,flag:"wx"});
    return "unavailable";
  }
  if (article || pictures.length) {
    if (article) {
      const body=visible?.source==="原生长文"?visible:null;
      Object.assign(details,{paragraphs:body?.paragraphs,blocks:body?.blocks,
        partial:!body||body.partial||pictures.length<(row.images?.length||0)});
      if (body?.uncertain) console.warn("作品 "+id+" 插图位置或图号未核实，无法定位的原图保留缺页。");
      if (details.partial) console.warn("作品 "+id+" 长文正文未核齐，配文或摘要不能作为全文。");
    } else details.kind="图文";
    for (let i=0;i<pictures.length;i++) {
      const file=path.join(dir,"image-"+String(i+1).padStart(4,"0")+".img");
      try { await download(mediaUrls(pictures[i]),file,"image"); }
      catch { details.partial=true;console.warn("第 "+(i+1)+" 张原图未取得，保留缺页。"); }
    }
  } else {
    if (visible) await fs.writeFile(path.join(dir,"page.json"),JSON.stringify({
      id:options.id,work_url:visible.work_url,
      source:visible.source,paragraphs:visible.paragraphs,semanticTimes:visible.semanticTimes,partial:visible.partial
    }),{mode:0o600,flag:"wx"});
    details.subtitle_tracks=await subtitles(row);
    try { details.audio_delivery=await downloadVideo(row.video,dir); }
    catch (error) { console.warn(error.message); }
  }
  await fs.writeFile(path.join(dir,"item.json"),JSON.stringify(details),{mode:0o600,flag:"wx"});
  if (!article&&!pictures.length&&!details.audio_delivery&&!visible&&!details.subtitle_tracks.some(t=>t.segments.length)) return "unavailable";
  console.log("已取得作品 "+options.id+(details.partial?" 的部分内容。":" 的媒体。"));
}

try {
  if (pending) {
    // A resumed page must never contribute responses from its interrupted run.
    if (await needsHuman()) throw new Error("请先完成登录或验证");
    await page.cdp("Network.disable");
    await page.events();
  }
  await page.cdp("Network.enable",{maxTotalBufferSize:96000000,maxResourceBufferSize:20000000});
  const status = options.command === "snapshot" ? await snapshot() : await media();
  await fs.writeFile(options.receipt, JSON.stringify({
    id:space.spaceId, name:spaceName, unavailable:status === "unavailable"
  }), {mode:0o600, flag:"wx"});
} catch (error) {
  // Leave an actual sign-in or verification page available for the account owner.
  const entry=(await listTaskSpaces()).find(s => s.id===space.spaceId);
  if (entry?.ownership === "agent" && entry.name === spaceName) {
    const human = await needsHuman().catch(()=>false);
    if (human) {
      await space.handOff();
      console.error("抖音整批暂停，请在抖音官方窗口完成登录或验证，然后在聊天里告知。");
    } else {
      await fs.writeFile(options.failed, JSON.stringify({id:space.spaceId, name:spaceName}), {mode:0o600, flag:"wx"});
    }
  }
  throw error;
}
