import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {parseLinkedomHTML} from './node_modules/defuddle/dist/utils/linkedom-compat.js'
import {DefuddleClass} from 'defuddle/node'

globalThis.fetch = () => { throw Error('offline') }
const raw = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(process.argv[2]))
const head = raw.slice(0,8192)
const marker = head.match(/<!--\s*Page saved with SingleFile\b([\s\S]*?)-->/i)
const hasHtmlStructure = /<(?:!doctype\s+html|html|head|body)\b/i.test(raw.slice(0,65536))
if (!marker && !hasHtmlStructure) process.exit(43)

function normalizeUrl(val, base) {
  if (!val || typeof val !== 'string') return ''
  const s = val.trim()
  if (!s || /[\s\\]/.test(s)) return ''
  try {
    const u = base ? new URL(s, base) : new URL(s)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return ''
    if (u.hostname.toLowerCase() === 'offline.invalid') return ''
    return u.origin + u.pathname
  } catch {
    return ''
  }
}

const doc = parseLinkedomHTML(raw, 'https://offline.invalid/')
if (!doc.body) process.exit(43)

const explicitRaw = (process.env.SHIYAN_SOURCE_URL_RAW || process.env.SHIYAN_SOURCE_URL || '').trim()
const explicitUrl = normalizeUrl(process.env.SHIYAN_SOURCE_URL || '')
const singlefileRaw = marker?.[1].match(/^\s*url:\s*(https?:\/\/\S+)/mi)?.[1] || ''
const motwRaw = head.match(/<!--\s*saved from url=\(\d+\)\s*(https?:\/\/[^\s>]+)\s*-->/i)?.[1] || ''
const baseRaw = doc.querySelector('base[href]')?.getAttribute('href')?.trim() || ''
const baseNorm = normalizeUrl(baseRaw)
const canonicalEl = [...doc.querySelectorAll('link[rel][href]')].find(el => /\bcanonical\b/i.test(el.getAttribute('rel') || ''))
const canonicalRaw = canonicalEl?.getAttribute('href')?.trim() || ''
const metaUrlSelectors = [
  'meta[property="og:url"][content]',
  'meta[name="og:url"][content]',
  'meta[name="ego:source_url"][content]',
  'meta[name="source_url"][content]',
  'meta[name="twitter:url"][content]',
]
const metaUrlRaw = metaUrlSelectors.map(s => doc.querySelector(s)?.getAttribute('content')?.trim()).find(Boolean) || ''
const source_url =
  explicitUrl ||
  normalizeUrl(singlefileRaw) ||
  normalizeUrl(motwRaw) ||
  normalizeUrl(canonicalRaw, baseNorm || undefined) ||
  normalizeUrl(metaUrlRaw, baseNorm || undefined) ||
  baseNorm ||
  ''
const allRawUrls = [explicitRaw, singlefileRaw, motwRaw, canonicalRaw, metaUrlRaw, baseRaw].filter(Boolean)

const title = doc.title?.trim() ||
  doc.querySelector('meta[property="og:title"][content]')?.getAttribute('content')?.trim() ||
  doc.querySelector('#activity-name')?.textContent?.trim() || ''
const metaAuthor = doc.querySelector('meta[name="author"][content],meta[property="article:author"][content]')?.getAttribute('content')?.trim() ||
  doc.querySelector('#js_name')?.textContent?.trim() || ''
const metaPublished = doc.querySelector('meta[property="article:published_time"][content],meta[name="publish_time"][content],meta[name="pubdate"][content]')?.getAttribute('content')?.trim() || ''

doc.querySelectorAll('script,iframe,object,embed,applet,math,template,noscript,base,link,audio,video,source,input,button,textarea,select').forEach(n=>n.remove())
const css = [...doc.querySelectorAll('style')].map(n=>n.textContent).join('\n')
doc.querySelectorAll('style').forEach(n=>n.remove())

const selectors = ['#js_content','.rich_media_content','#main > h1 + div','article','main','[role=main]']
const selector = selectors.find(s=>doc.querySelector(s))
const root = selector ? doc.querySelector(selector) : doc.body

const rawBodyText = (doc.body.textContent || '').replace(/\s+/g,' ').trim()
const rawRootText = (root.textContent || '').replace(/\s+/g,' ').trim()
const compactRootLen = rawRootText.replace(/\s+/g,'').length
const urlBlob = allRawUrls.join(' ')

const verification = /环境异常|完成验证|访问验证|人机验证|安全验证|滑块验证|拖动(?:下方)?滑块|向右滑动(?:完成)?(?:拼图|验证)?|拼图验证|行为验证|请输入验证码|验证后(?:即可)?继续|请在微信客户端打开|请在微信中打开|访问过于频繁|操作频繁|请求过于频繁|verify you are human|just a moment|checking your browser|attention required|captcha|wappoc_appmsgcaptcha|secitptpage/i
const verifyUrl = /wappoc_appmsgcaptcha|secitptpage|waf_verify|captcha|challenge/i
const verifySelectors = '#captcha,#js_verify,#verify_container,.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form,#cf-challenge-running,#nc_1_n1z,.geetest_holder,.tcaptcha-transform,.yidun_popup'
if (verification.test([title, urlBlob, rawBodyText.slice(0,800), rawRootText.slice(0,800)].join(' ')) ||
    verifyUrl.test(urlBlob) ||
    doc.querySelector(verifySelectors)) process.exit(42)

const strongLoginGate = /请?登录(?:[/／或]注册)?后(?:可|即可)?(?:查看|看|阅读|继续|解锁)|登录后查看更多|请先登录(?:后查看|再查看|以继续|继续|查看|阅读|观看|解锁)|立即登录查看|请登录账号|该内容仅对登录用户开放|内容仅登录可见|仅限登录用户|登录即可(?:查看|阅读|解锁|观看)|sign in to (?:continue|view|read)|log in to (?:continue|view|read)|login required|please (?:sign|log) in to/i
const loginTitle = /^(?:请先?)?登录(?:\s*[-–—|_]|$)|[-–—|_]\s*(?:账号)?登录$|^(?:sign\s*in|log\s*in)\b/i
const softLoginWall = /请先登录|扫码登录|微信扫码登录|手机(?:号|验证码)?登录|验证码登录|密码登录|短信登录|账号密码登录|登录小红书|登录哔哩哔哩|登录bilibili|登录知乎|使用微信扫一扫|立即登录|去登录|sign in|log in/i
const loginUrl = /\/(?:login|signin|passport|account\/login|user\/login)(?:[/?#]|$)/i
const gateProbe = [title, rawRootText.slice(0,800), rawRootText.slice(-400), rawBodyText.slice(0,800)].join(' ')
const softProbe = [title, (compactRootLen < 80 ? rawBodyText : rawRootText).slice(0,800)].join(' ')
if (strongLoginGate.test(gateProbe) ||
    (compactRootLen < 500 && (loginTitle.test(title) || softLoginWall.test(softProbe) || loginUrl.test(urlBlob))) ||
    (loginTitle.test(title) && softLoginWall.test(rawBodyText.slice(0,800)))) process.exit(44)

const warnings = []
const pictures = new Map()
const variables = new Map([...css.matchAll(/(--[\w-]+)\s*:\s*url\(\s*["']?(data:image\/[^"')\s]+)/gi)]
  .map(m=>[m[1],m[2]]))
const localMap = existsSync('runtime/local_map.json') ? JSON.parse(readFileSync('runtime/local_map.json','utf8')) : {}
const mediaTasks = {svg:[], figures:[]}
const tokenPrefix = 'urn:shiyan-svg-pending:' + randomBytes(16).toString('hex') + ':'
let count = 0
let svgSeq = 0

function isRemoteRef(val) {
  return /^(?:https?:)?\/\//i.test((val || '').trim())
}

function isStrictBase64(str) {
  const s = str.replace(/\s+/g,'')
  return s.length > 0 && s.length % 4 !== 1 && /^[A-Za-z0-9+/]*={0,2}$/.test(s)
}

function validateRasterMagic(ext, bytes) {
  if (!bytes || bytes.length < 4) return false
  if (ext === 'png') {
    return bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
      bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  }
  if (ext === 'jpg') return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF
  if (ext === 'gif') {
    const hdr = bytes.subarray(0,6).toString('ascii')
    return bytes.length >= 14 && (hdr === 'GIF87a' || hdr === 'GIF89a')
  }
  if (ext === 'webp') {
    return bytes.length >= 16 && bytes.subarray(0,4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8,12).toString('ascii') === 'WEBP'
  }
  return false
}

function isTinyPlaceholder(ext, bytes) {
  if (ext === 'png' && bytes.length >= 24) {
    return bytes.readUInt32BE(16) <= 2 && bytes.readUInt32BE(20) <= 2
  }
  if (ext === 'gif' && bytes.length >= 10) {
    return bytes.readUInt16LE(6) <= 2 && bytes.readUInt16LE(8) <= 2
  }
  return false
}

function svgHasExternalRef(svgText) {
  return /(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/)/i.test(svgText) ||
    /url\(\s*["']?\s*(?:https?:|\/\/)/i.test(svgText)
}

function queueSvgFigure(svgBytes, hasRemoteLazy) {
  const svgText = svgBytes.toString('utf8')
  if (!/<svg\b/i.test(svgText)) return {ok:false, corrupt:true}
  if (svgHasExternalRef(svgText)) return {ok:false, corrupt:false}
  const svgFile = 'runtime/svg-' + (++svgSeq) + '.svg'
  writeFileSync(svgFile, svgBytes)
  const outFile = 'figure-' + (++count) + '.png'
  const token = tokenPrefix + svgSeq
  mediaTasks.svg.push({token, svg_file:svgFile, out_file:outFile, has_remote_lazy:Boolean(hasRemoteLazy)})
  if (!pictures.has(token)) pictures.set(token, [])
  pictures.get(token).push(outFile)
  return {ok:true, token}
}

function parseSvgDim(svg) {
  const num = v => {
    const m = (v || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)(?:px)?$/i)
    return m ? parseFloat(m[1]) : 0
  }
  let w = num(svg.getAttribute('width'))
  let h = num(svg.getAttribute('height'))
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
  if (vb.length === 4 && vb.every(Number.isFinite)) {
    if (!w && vb[2] > 0) w = vb[2]
    if (!h && vb[3] > 0) h = vb[3]
  }
  return {w, h}
}

for (const svg of [...doc.querySelectorAll('svg')]) {
  if (svg.parentElement?.closest('svg')) continue
  if (!root.contains(svg)) {
    svg.remove()
    continue
  }
  const inFigure = Boolean(svg.closest('figure,.imageblock'))
  const hasPrimitives = Boolean(svg.querySelector('path,rect,circle,ellipse,line,polyline,polygon,text,image'))
  const {w, h} = parseSvgDim(svg)
  const meaningful = hasPrimitives && (inFigure || (w >= 64 && h >= 48) || w >= 80 || h >= 80)
  if (!meaningful) {
    svg.remove()
    continue
  }
  if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns','http://www.w3.org/2000/svg')
  const svgXml = svg.toString()
  const queued = queueSvgFigure(Buffer.from(svgXml,'utf8'), false)
  if (!queued.ok) {
    if (queued.corrupt) warnings.push('corrupt_image')
    warnings.push('missing_image')
    svg.remove()
    continue
  }
  const replacement = doc.createElement('img')
  replacement.setAttribute('src', queued.token)
  const alt = svg.getAttribute('aria-label') || svg.querySelector('title')?.textContent?.trim() || ''
  if (alt) replacement.setAttribute('alt', alt)
  svg.replaceWith(replacement)
}
doc.querySelectorAll('svg').forEach(n=>n.remove())

for (const img of [...doc.querySelectorAll('img')]) {
  const currentSrc = img.getAttribute('src') || ''
  if (currentSrc.startsWith(tokenPrefix)) continue
  const inRoot = root.contains(img)
  const style = img.getAttribute('style') || ''
  const embedded = variables.get(style.match(/var\(\s*(--[\w-]+)/)?.[1])
  const lazyAttrs = ['data-src','data-original','data-actualsrc','data-lazy-src']
    .map(k => img.getAttribute(k)?.trim()).filter(Boolean)
  const srcAttr = currentSrc.trim()
  const hasRemoteLazy = lazyAttrs.some(isRemoteRef)
  const ordered = [
    ...lazyAttrs.map(v => ({val:v, fromSrcOnly:false})),
    ...(embedded ? [{val:embedded, fromSrcOnly:false}] : []),
    ...(srcAttr ? [{val:srcAttr, fromSrcOnly:true}] : []),
  ]

  let resolved = null
  let sawCorruptData = false

  for (const cand of ordered) {
    const mRaster = cand.val.match(/^data:image\/(png|jpe?g|gif|webp);base64,([\s\S]+)$/i)
    if (mRaster) {
      const ext = mRaster[1].toLowerCase().replace('jpeg','jpg')
      if (!isStrictBase64(mRaster[2])) {
        sawCorruptData = true
        continue
      }
      const bytes = Buffer.from(mRaster[2],'base64')
      if (!validateRasterMagic(ext, bytes)) {
        sawCorruptData = true
        continue
      }
      if (hasRemoteLazy && cand.fromSrcOnly && isTinyPlaceholder(ext, bytes)) {
        continue
      }
      resolved = {kind:'raster', ext, bytes, hasRemoteLazy:hasRemoteLazy && cand.fromSrcOnly}
      break
    }
    if (/^data:image\/(png|jpe?g|gif|webp)\b/i.test(cand.val)) {
      sawCorruptData = true
      continue
    }
    const mSvg = cand.val.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i)
    if (mSvg) {
      if (!inRoot) continue
      let bytes = null
      if (mSvg[1]) {
        if (!isStrictBase64(mSvg[2])) {
          sawCorruptData = true
          continue
        }
        bytes = Buffer.from(mSvg[2],'base64')
      } else {
        try {
          bytes = Buffer.from(decodeURIComponent(mSvg[2]),'utf8')
        } catch {
          sawCorruptData = true
          continue
        }
      }
      resolved = {kind:'svg', bytes, hasRemoteLazy:hasRemoteLazy && cand.fromSrcOnly}
      break
    }
    if (Object.prototype.hasOwnProperty.call(localMap, cand.val)) {
      const stagedPath = localMap[cand.val]
      const extMatch = stagedPath.match(/\.([a-z]+)$/i)
      const ext = extMatch ? extMatch[1].toLowerCase().replace('jpeg','jpg') : ''
      const bytes = readFileSync(stagedPath)
      if (ext === 'svg') {
        if (!inRoot) continue
        resolved = {kind:'svg', bytes, hasRemoteLazy:hasRemoteLazy && cand.fromSrcOnly}
        break
      }
      if (!validateRasterMagic(ext, bytes)) {
        sawCorruptData = true
        continue
      }
      if (hasRemoteLazy && cand.fromSrcOnly && isTinyPlaceholder(ext, bytes)) {
        continue
      }
      resolved = {kind:'raster', ext, bytes, hasRemoteLazy:hasRemoteLazy && cand.fromSrcOnly}
      break
    }
  }

  if (!resolved) {
    if (inRoot) {
      if (sawCorruptData) warnings.push('corrupt_image')
      warnings.push('missing_image')
    }
    img.remove()
    continue
  }

  img.removeAttribute('data-src')
  img.removeAttribute('data-original')
  img.removeAttribute('data-actualsrc')
  img.removeAttribute('data-lazy-src')

  if (resolved.kind === 'svg') {
    const queued = queueSvgFigure(resolved.bytes, resolved.hasRemoteLazy)
    if (!queued.ok) {
      if (inRoot) {
        if (queued.corrupt) warnings.push('corrupt_image')
        warnings.push('missing_image')
      }
      img.remove()
      continue
    }
    img.setAttribute('src', queued.token)
    continue
  }

  const mime = resolved.ext === 'jpg' ? 'jpeg' : resolved.ext
  const data = 'data:image/' + mime + ';base64,' + resolved.bytes.toString('base64')
  img.setAttribute('src', data)
  if (inRoot) {
    const name = 'figure-' + (++count) + '.' + resolved.ext
    writeFileSync(name, resolved.bytes)
    if (!pictures.has(data)) pictures.set(data, [])
    pictures.get(data).push(name)
    mediaTasks.figures.push({file:name, data_uri:data, has_remote_lazy:Boolean(resolved.hasRemoteLazy)})
  }
}

// Serialize from a closed vocabulary. Never pass through untrusted serialized HTML.
const tags = new Set(('body a abbr address article aside b blockquote br caption center code col colgroup dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p picture pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr').split(' '))
const attrs = new Set('class id style dir lang alt width height colspan rowspan open title'.split(' '))
const escape = s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
function render(n) {
  if (n.nodeType===3) return escape(n.textContent)
  if (n.nodeType!==1) return ''
  const t = n.localName
  const body = [...n.childNodes].map(render).join('')
  if (!tags.has(t)) return body
  const properties = [...n.attributes].filter(a=>attrs.has(a.name) || (t==='img' && a.name==='src'))
    .map(a=>' '+a.name+'="'+escape(a.value)+'"').join('')
  const start = '<'+t+properties+'>'
  return ['br','col','hr','img','wbr'].includes(t) ? start : start+body+'</'+t+'>'
}
const policy = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'none'; connect-src 'none'"
const snapshot = '<!doctype html><html><head><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="'+policy+'"><meta name="referrer" content="no-referrer"><style>'+css.replaceAll('<','\\3c ')+'</style></head>'+render(doc.body)+'</html>'
writeFileSync('snapshot.html',snapshot)

root.querySelectorAll('nav,#nav').forEach(n=>n.remove())
const parsed = new DefuddleClass(doc,{contentSelector:selector,useAsync:false,removeSmallImages:false,
  removeLowScoring:false,removeContentPatterns:false,removeHiddenElements:false}).parse()
const cleaned = parseLinkedomHTML('<html><body>'+parsed.content+'</body></html>').body
const rows = []
let buffer = ''
function flush(type='paragraph') {
  const text = buffer.trim()
  if (text) rows.push({type,text})
  buffer = ''
}
function walk(n) {
  if (n.nodeType===3) { buffer += n.textContent; return }
  if (n.nodeType!==1) return
  if (n.localName==='br') { buffer+='\n'; return }
  if (n.localName==='img') {
    flush()
    const src = pictures.get(n.getAttribute('src'))?.shift()
    if (!src) return
    const caption = n.closest('.imageblock,figure')?.querySelector('.title,figcaption')?.textContent?.trim() || n.getAttribute('alt') || ''
    rows.push({type:'image',caption,text:caption,src})
    return
  }
  if (n.matches('.imageblock .title,figure figcaption')) return
  const heading = n.matches('h1,h2,h3,h4,h5,h6')
  const block = heading || n.matches('pre,p,div,li,td,th,tr,section,figure,blockquote,article')
  if (block) flush()
  for (const child of n.childNodes) walk(child)
  if (block) flush(heading?'heading':'paragraph')
}
const cleanedPictures = [...cleaned.querySelectorAll('img')].filter(img=>pictures.has(img.getAttribute('src')))
const recoverImages = !selector && cleanedPictures.length<count
if (recoverImages) warnings.push('dom_image_recovery')
walk(selector || recoverImages ? root : cleaned)
flush()
const compact = s=>s.replace(/\s/g,'')
const cleanText = compact(cleaned.textContent)
if (!cleanText) throw Error('no cleaned text')
const compactTitle = compact(title || '')
const compactParsedTitle = compact(parsed.title || '')
const isTitleHeading = r => r.type==='heading' && compact(r.text) && (
  (compactParsedTitle && compactParsedTitle.includes(compact(r.text))) ||
  (compactTitle && compactTitle.includes(compact(r.text)))
)
if (rows.some(r=>r.type!=='image' && !cleanText.includes(compact(r.text)) && !isTitleHeading(r))) warnings.push('dom_supplement')
if (rows.filter(r=>r.type==='image').length<count) warnings.push('image_coverage_incomplete')
const result = {kind:'article',source_url,snapshot:'snapshot.html',rows,warnings,grade:warnings.length?'partial':'full'}
if (title || parsed.title) result.title = title || parsed.title
if (parsed.author || metaAuthor) result.author = parsed.author || metaAuthor
if (parsed.published || metaPublished) result.published = parsed.published || metaPublished
if (mediaTasks.svg.length || mediaTasks.figures.length) {
  writeFileSync('runtime/media_tasks.json', JSON.stringify(mediaTasks))
}
writeFileSync('result.json',JSON.stringify(result))
