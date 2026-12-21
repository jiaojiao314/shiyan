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
const page = space.page("p1");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const decode = (s) => JSON.parse(s.base64Encoded ? Buffer.from(s.body, "base64").toString("utf8") : s.body);
const collectionPath = "/aweme/v1/web/aweme/listcollection/";
const detailPath = "/aweme/v1/web/aweme/detail/";
const observedRequests = new Map();
const responses = new Map();
const finished = new Set();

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
    } catch { /* Some navigations also emit a second response without a body. */ }
  }
  return data;
}

function item(row) {
  const id = String(row.aweme_id || "");
  if (!/^\d+$/.test(id)) throw new Error("收藏项缺少可用 ID");
  return { id, title: row.desc || row.item_title || "", author: row.author?.nickname || "", kind: row.images?.length ? "图文" : "视频" };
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
    try { const v = new URL(u); return v.protocol==="https:" && /(^|\.)(douyin\.com|douyinvod\.com|douyinpic\.com|byteimg\.com|bytecdn\.cn|amemv\.com|snssdk\.com|pstatp\.com|ixigua\.com|volces\.com|byteicdn\.com|zjcdn\.com|bytednsdoc\.com)$/.test(v.hostname); } catch { return false; }
  });
}
async function download(urls, file, kind) {
  for (const url of urls) {
    const tmp = file+".part";
    try {
      const res = await fetch(url,{headers:{Referer:"https://www.douyin.com/"},signal:AbortSignal.timeout(600000)});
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
  const rates = video?.bit_rate || [];
  const separate = rate => rate.is_dash_video || rate.play_addr?.is_bitrate_adapt;
  const sources = [video?.play_addr_h264, video?.play_addr, video?.play_addr_265, video?.play_addr_bytevc1,
    ...rates.filter(r => !separate(r)).map(r => r.play_addr)];
  let model = video?.video_model;
  if (typeof model === "string") { try { model = JSON.parse(model); } catch { model = null; } }
  const dynamic = model?.dynamic_video;
  const dashSources = [...rates.filter(separate).map(r => r.play_addr), ...(dynamic?.dynamic_video_list || [])];
  const audio = [...new Set(playbackUrls([video?.bit_rate_audio, video?.play_addr_audio, video?.audio,
    video?.dash?.audio, dynamic?.dynamic_audio_list, ...rates.map(r => r.audio_meta)]))];
  if (!playbackUrls([...sources, ...dashSources]).length) return null;
  const tmp = await fs.mkdtemp(path.join(dir, ".tracks-"));
  const candidate = path.join(tmp, "candidate.mp4"), picture = path.join(tmp, "picture.mp4");
  const final = path.join(dir, "video.mp4");
  let havePicture = false;
  const tried = new Set();
  try {
    for (const source of [...sources, ...dashSources]) {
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

async function media() {
  await fs.mkdir(options.output,{recursive:true,mode:0o700});
  if ((await fs.readdir(options.output)).length) throw new Error("媒体输出目录须为空");
  await page.goto("https://www.douyin.com/video/"+options.id,{waitUntil:"domcontentloaded",timeout:30000});
  let row;
  const deadline=Date.now()+22000;
  while(!row && Date.now()<deadline) {
    const matches = await received(detailPath);
    row=matches.map(x=>x.j.aweme_detail).find(x=>String(x?.aweme_id)===options.id);
    if(!row) await sleep(230);
  }
  if(!row) throw new Error("官方作品页未取得该 ID 的详情，请检查页面是否仍可观看。");
  if (await needsHuman()) throw new Error("请先完成登录或验证");
  const dir=options.output;
  let audioDelivery;
  if(row.images?.length) {
    if (row.images.some(image => !mediaUrls(image).length)) return "unavailable";
    for (let i=0;i<row.images.length;i++) await download(mediaUrls(row.images[i]),path.join(dir,"image-"+String(i+1).padStart(4,"0")+".img"),"image");
    const music=mediaUrls(row.music?.play_url);
    if(music.length) await download(music,path.join(dir,"soundtrack.audio"),"audio");
  } else {
    audioDelivery = await downloadVideo(row.video, dir);
    if (audioDelivery === null) return "unavailable";
  }
  await fs.writeFile(path.join(dir,"item.json"),JSON.stringify({...item(row),duration_ms:row.video?.duration||null,image_count:row.images?.length||0,
    ...(audioDelivery ? {audio_delivery: audioDelivery} : {})}),{mode:0o600});
  console.log("已取得作品 "+options.id+" 的媒体。");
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
