import { createHash } from 'node:crypto'

export const NORM_VERSION = 'v1'

export const INTERNAL_BOTS = Object.freeze(['02', '03', '05', '07', '09'])

export const BOT_NAME_TO_ID = Object.freeze({
  '02': '02',
  '02-IT投标': '02',
  '02-IT投标-MiniM4': '02',
  '03': '03',
  '03-线索研究': '03',
  '03-线索研究-MiniM4': '03',
  '05': '05',
  '05-AI研究': '05',
  '05-AI研究-MiniM4': '05',
  '07': '07',
  '07-创意策划': '07',
  '07-创意策划-MiniM4': '07',
  '09': '09',
  '09-研发经理': '09',
  '09-研发经理-MiniM4': '09',
})

export const DEFAULT_ALIASES_SPEC =
  'rag=检索增强生成,截标时间=投标截止时间,tco=总拥有成本,asr=语音识别,ocr=光学字符识别,灾备演练=灾难恢复演练,ml=机器学习,sla=服务等级协议,个保影响评估=个人信息保护影响评估,poc=概念验证'

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const UTC_RFC3339_SEC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

// Fixed-version Traditional -> Simplified Chinese character table (v1).
// Only unambiguous traditional-to-simplified character mappings; raw text is never modified.
const T2S_PAIRS = [
  ['雲', '云'], ['臺', '台'], ['灣', '湾'], ['體', '体'], ['資', '资'], ['訊', '讯'],
  ['網', '网'], ['絡', '络'], ['錄', '录'], ['證', '证'], ['術', '术'], ['語', '语'],
  ['識', '识'], ['別', '别'], ['檢', '检'], ['測', '测'], ['數', '数'], ['據', '据'],
  ['權', '权'], ['採', '采'], ['購', '购'], ['預', '预'], ['標', '标'], ['準', '准'],
  ['協', '协'], ['議', '议'], ['評', '评'], ['復', '复'], ['複', '复'], ['機', '机'],
  ['學', '学'], ['習', '习'], ['計', '计'], ['劃', '划'], ['專', '专'], ['檔', '档'],
  ['紙', '纸'], ['質', '质'], ['聲', '声'], ['畫', '画'], ['圖', '图'], ['點', '点'],
  ['線', '线'], ['區', '区'], ['國', '国'], ['際', '际'], ['開', '开'], ['關', '关'],
  ['閉', '闭'], ['門', '门'], ['間', '间'], ['時', '时'], ['長', '长'], ['張', '张'],
  ['號', '号'], ['碼', '码'], ['銀', '银'], ['錢', '钱'], ['萬', '万'], ['億', '亿'],
  ['軟', '软'], ['設', '设'], ['備', '备'], ['統', '统'], ['業', '业'], ['務', '务'],
  ['發', '发'], ['進', '进'], ['運', '运'], ['營', '营'], ['銷', '销'], ['產', '产'],
  ['價', '价'], ['費', '费'], ['稅', '税'], ['條', '条'], ['約', '约'], ['簽', '签'],
  ['訂', '订'], ['書', '书'], ['報', '报'], ['單', '单'], ['項', '项'], ['階', '阶'],
  ['層', '层'], ['級', '级'], ['類', '类'], ['種', '种'], ['樣', '样'], ['範', '范'],
  ['圍', '围'], ['規', '规'], ['則', '则'], ['製', '制'], ['組', '组'], ['織', '织'],
  ['構', '构'], ['處', '处'], ['儲', '储'], ['傳', '传'], ['輸', '输'], ['載', '载'],
  ['導', '导'], ['匯', '汇'], ['彙', '汇'], ['總', '总'], ['結', '结'], ['論', '论'],
  ['說', '说'], ['稱', '称'], ['為', '为'], ['與', '与'], ['於', '于'], ['從', '从'],
  ['來', '来'], ['對', '对'], ['將', '将'], ['應', '应'], ['該', '该'], ['當', '当'],
  ['經', '经'], ['過', '过'], ['還', '还'], ['這', '这'], ['個', '个'], ['們', '们'],
  ['無', '无'], ['沒', '没'], ['僅', '仅'], ['許', '许'], ['讓', '让'], ['給', '给'],
  ['動', '动'], ['態', '态'], ['狀', '状'], ['況', '况'], ['變', '变'], ['換', '换'],
  ['轉', '转'], ['寫', '写'], ['讀', '读'], ['詢', '询'], ['尋', '寻'], ['選', '选'],
  ['擇', '择'], ['確', '确'], ['認', '认'], ['審', '审'], ['執', '执'], ['監', '监'],
  ['護', '护'], ['隱', '隐'], ['鎖', '锁'], ['鑰', '钥'], ['風', '风'], ['險', '险'],
  ['災', '灾'], ['難', '难'], ['歷', '历'], ['紀', '纪'], ['聯', '联'], ['繫', '系'],
  ['連', '连'], ['節', '节'], ['腦', '脑'], ['電', '电'], ['話', '话'], ['視', '视'],
  ['頻', '频'], ['樂', '乐'], ['郵', '邮'], ['頁', '页'], ['鏈', '链'], ['擊', '击'],
  ['鍵', '键'], ['盤', '盘'], ['螢', '荧'], ['顯', '显'], ['譯', '译'], ['釋', '释'],
  ['義', '义'], ['詞', '词'], ['庫', '库'], ['倉', '仓'], ['廠', '厂'], ['廣', '广'],
  ['廳', '厅'], ['衛', '卫'], ['醫', '医'], ['藥', '药'], ['療', '疗'], ['農', '农'],
  ['車', '车'], ['軌', '轨'], ['輪', '轮'], ['飛', '飞'], ['艦', '舰'], ['鐵', '铁'],
  ['鋼', '钢'], ['銅', '铜'], ['鋁', '铝'], ['氣', '气'], ['溫', '温'], ['濕', '湿'],
  ['壓', '压'], ['試', '试'], ['驗', '验'], ['實', '实'], ['踐', '践'], ['現', '现'],
  ['場', '场'], ['環', '环'], ['題', '题'], ['註', '注'], ['雜', '杂'], ['簡', '简'],
  ['華', '华'], ['東', '东'], ['蘇', '苏'], ['閩', '闽'], ['粵', '粤'], ['魯', '鲁'],
  ['遼', '辽'], ['陝', '陕'], ['蘭', '兰'], ['寧', '宁'], ['慶', '庆'], ['漢', '汉'],
  ['廈', '厦'], ['島', '岛'], ['嶺', '岭'], ['嶽', '岳'], ['峯', '峰'], ['橋', '桥'],
  ['灘', '滩'], ['鎮', '镇'], ['鄉', '乡'], ['園', '园'], ['館', '馆'], ['師', '师'],
  ['員', '员'], ['顧', '顾'], ['問', '问'], ['戶', '户'], ['買', '买'], ['賣', '卖'],
  ['貸', '贷'], ['帳', '账'], ['賬', '账'], ['財', '财'], ['幣', '币'], ['圓', '圆'],
  ['繳', '缴'], ['納', '纳'], ['罰', '罚'], ['賠', '赔'], ['償', '偿'], ['補', '补'],
  ['貼', '贴'], ['獎', '奖'], ['勵', '励'], ['績', '绩'], ['優', '优'], ['勝', '胜'],
  ['敗', '败'], ['損', '损'], ['潤', '润'], ['虧', '亏'], ['賺', '赚'], ['餘', '余'],
  ['額', '额'], ['筆', '笔'], ['冊', '册'], ['捲', '卷'], ['編', '编'], ['輯', '辑'],
  ['競', '竞'], ['爭', '争'], ['負', '负'], ['創', '创'], ['錯', '错'], ['誤', '误'],
  ['昇', '升'], ['遷', '迁'], ['佈', '布'], ['維', '维'], ['診', '诊'], ['斷', '断'],
  ['癒', '愈'], ['歸', '归'], ['刪', '删'], ['毀', '毁'], ['廢', '废'], ['棄', '弃'],
  ['攔', '拦'], ['濾', '滤'], ['篩', '筛'], ['參', '参'], ['訓', '训'], ['練', '练'],
  ['調', '调'], ['餾', '馏'], ['縮', '缩'], ['遲', '迟'], ['併', '并'], ['並', '并'],
  ['異', '异'], ['隊', '队'], ['緩', '缓'], ['衝', '冲'], ['叢', '丛'], ['擴', '扩'],
  ['鏡', '镜'], ['邊', '边'], ['緣', '缘'], ['離', '离'], ['脫', '脱'], ['憑', '凭'],
  ['湊', '凑'], ['響', '响'], ['請', '请'], ['穩', '稳'], ['賴', '赖'], ['雙', '双'],
  ['遞', '递'], ['迴', '回'], ['疊', '叠'], ['樹', '树'], ['佇', '伫'], ['舉', '举'],
  ['繼', '继'], ['裝', '装'], ['決', '决'], ['藍', '蓝'], ['裏', '里'], ['裡', '里'],
  ['終', '终'], ['啟', '启'], ['蓋', '盖'], ['滲', '渗'], ['躍', '跃'], ['喚', '唤'],
  ['滿', '满'], ['誠', '诚'], ['紅', '红'], ['記', '记'], ['凍', '冻'], ['訴', '诉'],
  ['訟', '讼'], ['聽', '听'], ['鑒', '鉴'], ['鑑', '鉴'], ['陳', '陈'], ['辯', '辩'],
  ['內', '内'], ['屬', '属'], ['溝', '沟'], ['討', '讨'], ['驅', '驱'], ['牽', '牵'],
  ['細', '细'], ['頭', '头'], ['頭', '头'], ['強', '强'], ['強', '强'], ['藝', '艺'],
  ['衛', '卫'], ['達', '达'], ['遠', '远'], ['適', '适'], ['選', '选'], ['還', '还'],
  ['鄰', '邻'], ['郵', '邮'], ['鄭', '郑'], ['釋', '释'], ['針', '针'], ['釣', '钓'],
  ['鈔', '钞'], ['鈕', '钮'], ['鈞', '钧'], ['鈣', '钙'], ['鈉', '钠'], ['鈍', '钝'],
  ['鈴', '铃'], ['鈷', '钴'], ['鉑', '铂'], ['鉛', '铅'], ['鉤', '钩'], ['鉻', '铬'],
  ['銘', '铭'], ['銀', '银'], ['鑄', '铸'], ['鋪', '铺'], ['鏈', '链'], ['銷', '销'],
  ['鎖', '锁'], ['鋤', '锄'], ['鍋', '锅'], ['鋒', '锋'], ['銳', '锐'], ['錯', '错'],
  ['錨', '锚'], ['錫', '锡'], ['錦', '锦'], ['鍵', '键'], ['鍾', '钟'], ['鐘', '钟'],
  ['鎂', '镁'], ['鎮', '镇'], ['鎳', '镍'], ['鏡', '镜'], ['鏽', '锈'], ['鑿', '凿'],
  ['長', '长'], ['閃', '闪'], ['閉', '闭'], ['問', '问'], ['闖', '闯'], ['閏', '闰'],
  ['閑', '闲'], ['閒', '闲'], ['間', '间'], ['悶', '闷'], ['閘', '闸'], ['鬧', '闹'],
  ['聞', '闻'], ['閥', '阀'], ['閣', '阁'], ['閱', '阅'], ['閹', '阉'], ['閻', '阎'],
  ['闡', '阐'], ['關', '关'], ['闡', '阐'], ['陽', '阳'], ['陰', '阴'], ['陣', '阵'],
  ['階', '阶'], ['陸', '陆'], ['陳', '陈'], ['險', '险'], ['隨', '随'], ['隱', '隐'],
  ['隸', '隶'], ['隻', '只'], ['雙', '双'], ['雜', '杂'], ['雞', '鸡'], ['離', '离'],
  ['難', '难'], ['雲', '云'], ['電', '电'], ['霧', '雾'], ['靈', '灵'], ['靜', '静'],
  ['響', '响'], ['頁', '页'], ['頂', '顶'], ['項', '项'], ['順', '顺'], ['須', '须'],
  ['預', '预'], ['頑', '顽'], ['頓', '顿'], ['領', '领'], ['頗', '颇'], ['頻', '频'],
  ['顆', '颗'], ['題', '题'], ['額', '额'], ['顏', '颜'], ['願', '愿'], ['顛', '颠'],
  ['類', '类'], ['顧', '顾'], ['顯', '显'], ['風', '风'], ['飄', '飘'], ['飛', '飞'],
  ['飯', '饭'], ['飲', '饮'], ['飾', '饰'], ['飽', '饱'], ['餅', '饼'], ['養', '养'],
  ['餌', '饵'], ['餐', '餐'], ['餓', '饿'], ['餘', '余'], ['館', '馆'], ['馬', '马'],
  ['馭', '驭'], ['馳', '驰'], ['驅', '驱'], ['駁', '驳'], ['駐', '驻'], ['駛', '驶'],
  ['駝', '驼'], ['駕', '驾'], ['罵', '骂'], ['驕', '骄'], ['駱', '骆'], ['駭', '骇'],
  ['驗', '验'], ['騎', '骑'], ['騙', '骗'], ['騷', '骚'], ['驟', '骤'], ['骨', '骨'],
  ['體', '体'], ['高', '高'], ['髮', '发'], ['鬆', '松'], ['鬧', '闹'], ['鬱', '郁'],
  ['魚', '鱼'], ['魯', '鲁'], ['鮮', '鲜'], ['鯨', '鲸'], ['鳥', '鸟'], ['鳴', '鸣'],
  ['鳳', '凤'], ['鴻', '鸿'], ['鵝', '鹅'], ['鶴', '鹤'], ['鷹', '鹰'], ['麥', '麦'],
  ['麵', '面'], ['黃', '黄'], ['點', '点'], ['黨', '党'], ['齊', '齐'], ['齋', '斋'],
  ['齒', '齿'], ['齡', '龄'], ['龍', '龙'], ['龜', '龟'],
]

const T2S_MAP = new Map(T2S_PAIRS.filter(([t, s]) => t !== s))

/**
 * Exact base-10 decimal scaling using BigInt (zero floating-point error).
 * @param {string} numStr Unsigned decimal string matching /^\d+(?:\.\d+)?$/
 * @param {number} pow10 Non-negative integer power of 10
 * @returns {string}
 */
export function scaleDecimal(numStr, pow10) {
  const [intPart, fracPart = ''] = numStr.split('.')
  const digits = intPart + fracPart
  const shift = pow10 - fracPart.length
  if (shift >= 0) {
    return (BigInt(digits) * (10n ** BigInt(shift))).toString()
  }
  const total = BigInt(digits).toString()
  const cut = -shift
  const padded = total.padStart(cut + 1, '0')
  const whole = padded.slice(0, padded.length - cut)
  const frac = padded.slice(padded.length - cut).replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole
}

// Match protected patterns (versions, dates, ranges, prefixed IDs/ordinals) first so they are untouched,
// otherwise convert complete number+unit pairs with exact decimal scaling.
const UNIT_CONVERT_RE =
  /(?:\b(?:no\.|ver\.?|id[:#]?)\s*\d+(?:\.\d+)?(?:亿元|万元|万|秒)?|\b[a-z]\d+(?:\.\d+)*(?:亿元|万元|万|秒)?|\d+(?:\.\d+){2,}(?:亿元|万元|万|秒)?|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d+(?:\.\d+)?\s*(?:-|~|—|–|至|到)\s*\d+(?:\.\d+)?(?:亿元|万元|万|秒)?|[a-z0-9_/#第]\d+(?:\.\d+)?(?:亿元|万元|万|秒))|(\d+(?:\.\d+)?)(亿元|万元|万(?![分元一])|秒(?![表针杀]))/g

/**
 * Normalization v1:
 * NFKC -> Unicode casefold -> collapse whitespace & trim -> fixed T2S map -> exact decimal unit conversion.
 * Raw text is never modified.
 * @param {string} input
 * @returns {string}
 */
export function normalizeText(input) {
  if (input == null) return ''
  let s = String(input).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
  if (!s) return ''
  let t2s = ''
  for (const ch of s) {
    t2s += T2S_MAP.get(ch) ?? ch
  }
  return t2s.replace(UNIT_CONVERT_RE, (full, num, unit) => {
    if (!num || !unit) return full
    if (unit === '亿元') return `${scaleDecimal(num, 8)}元`
    if (unit === '万元') return `${scaleDecimal(num, 4)}元`
    if (unit === '万') return scaleDecimal(num, 4)
    if (unit === '秒') return `${scaleDecimal(num, 3)}毫秒`
    return full
  })
}

/**
 * Always wrap normalized query in ASCII double quotes and double internal quotes.
 * Never exposes user FTS5 query syntax (*, OR, AND, NOT, () are matched literally).
 * @param {string} normQuery
 * @returns {string}
 */
export function toFtsPhrase(normQuery) {
  return `"${String(normQuery).replace(/"/g, '""')}"`
}

export function parseDefaultAliases(spec = DEFAULT_ALIASES_SPEC) {
  return spec
    .split(',')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf('=')
      if (idx <= 0 || idx === pair.length - 1) throw new Error(`Invalid alias pair: ${pair}`)
      return [normalizeText(pair.slice(0, idx)), normalizeText(pair.slice(idx + 1))]
    })
}

export const DEFAULT_ALIASES = Object.freeze(parseDefaultAliases())

export function formatUtcRfc3339(epochSec) {
  if (!Number.isSafeInteger(epochSec)) throw new Error('Invalid epoch seconds')
  return `${new Date(epochSec * 1000).toISOString().slice(0, 19)}Z`
}

export function parseUtcRfc3339(str) {
  if (typeof str !== 'string' || !UTC_RFC3339_SEC_RE.test(str)) return null
  const ms = Date.parse(str)
  if (!Number.isFinite(ms)) return null
  const roundtrip = `${new Date(ms).toISOString().slice(0, 19)}Z`
  if (roundtrip !== str) return null
  return Math.floor(ms / 1000)
}

export function countCodePoints(str) {
  let n = 0
  for (const _ of str) n += 1
  return n
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Safely extract a snippet from `raw` bounded by `maxCodePoints` Unicode code points,
 * strictly respecting grapheme cluster boundaries (never splitting emoji/ZWJ/surrogate pairs).
 * Attempts to center around the closest match of `normQuery` (or alias terms) while preserving
 * preceding negation/condition context.
 * @param {string} raw
 * @param {string} [normQuery]
 * @param {number} [maxCodePoints=160]
 * @param {string[]} [extraTerms=[]]
 * @returns {{ quote: string, truncated: boolean }}
 */
export function extractSnippet(raw, normQuery = '', maxCodePoints = 160, extraTerms = []) {
  const text = String(raw ?? '')
  const segs = []
  let totalCp = 0
  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    const cp = countCodePoints(segment)
    segs.push({ segment, index, cp })
    totalCp += cp
  }
  if (totalCp <= maxCodePoints) {
    return { quote: text, truncated: false }
  }

  let matchStartSeg = -1
  const candidates = [normQuery, ...extraTerms].filter((t) => typeof t === 'string' && t.length > 0)
  if (candidates.length > 0) {
    // Build a grapheme-level normalized mapping to locate the closest hit accurately in raw
    const normPieces = []
    const normOffsetToSeg = []
    for (let i = 0; i < segs.length; i += 1) {
      const piece = normalizeText(segs[i].segment)
      for (let j = 0; j < piece.length; j += 1) {
        normOffsetToSeg.push(i)
      }
      normPieces.push(piece)
    }
    const joinedCharNorm = normPieces.join('')
    for (const term of candidates) {
      const directIdx = text.indexOf(term)
      if (directIdx >= 0) {
        matchStartSeg = segs.findIndex((s) => s.index >= directIdx)
        break
      }
      const normIdx = joinedCharNorm.indexOf(term)
      if (normIdx >= 0 && normIdx < normOffsetToSeg.length) {
        matchStartSeg = normOffsetToSeg[normIdx]
        break
      }
    }
    // Fallback proportional mapping if unit conversion changed length (e.g. 1.5万元 -> 15000元)
    if (matchStartSeg < 0) {
      const fullNorm = normalizeText(text)
      for (const term of candidates) {
        const idx = fullNorm.indexOf(term)
        if (idx >= 0 && fullNorm.length > 0) {
          matchStartSeg = Math.min(segs.length - 1, Math.floor((idx / fullNorm.length) * segs.length))
          break
        }
      }
    }
  }

  let startIdx = 0
  if (matchStartSeg > 0) {
    // Reserve ~35% of budget before match to keep negation and qualifying conditions
    const leadBudget = Math.floor(maxCodePoints * 0.35)
    let leadCp = 0
    let idx = matchStartSeg
    while (idx > 0 && leadCp + segs[idx - 1].cp <= leadBudget) {
      idx -= 1
      leadCp += segs[idx].cp
    }
    startIdx = idx
  }

  let endIdx = startIdx
  let usedCp = 0
  while (endIdx < segs.length && usedCp + segs[endIdx].cp <= maxCodePoints) {
    usedCp += segs[endIdx].cp
    endIdx += 1
  }

  // If we hit the end with leftover budget, expand backwards cleanly on grapheme boundaries
  while (startIdx > 0 && endIdx === segs.length && usedCp + segs[startIdx - 1].cp <= maxCodePoints) {
    startIdx -= 1
    usedCp += segs[startIdx].cp
  }

  const quote = segs
    .slice(startIdx, endIdx)
    .map((s) => s.segment)
    .join('')
  const truncated = startIdx > 0 || endIdx < segs.length
  return { quote, truncated }
}

/**
 * Seed the 10 default normalized aliases idempotently.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function seedDefaultAliases(db) {
  const ins = db.prepare('INSERT OR IGNORE INTO alias(term, canonical) VALUES(?, ?)')
  for (const [term, canonical] of DEFAULT_ALIASES) {
    ins.run(term, canonical)
  }
}

/**
 * Idempotently initialize Pack B1 schema, triggers, judgment table, FTS backfill, and default aliases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function initSearchSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ev(
      k INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      issue TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      raw TEXT NOT NULL,
      norm TEXT NOT NULL,
      known INTEGER NOT NULL,
      gone INTEGER,
      kind TEXT NOT NULL CHECK(kind IN ('source','private')),
      UNIQUE(revision_id, block_id),
      CHECK(gone IS NULL OR gone > known)
    );
    CREATE INDEX IF NOT EXISTS ev_time ON ev(issue, known DESC);
    CREATE TABLE IF NOT EXISTS permit(
      bot TEXT,
      issue TEXT,
      until_s INTEGER NOT NULL,
      PRIMARY KEY(bot, issue)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS alias(
      term TEXT,
      canonical TEXT,
      PRIMARY KEY(term, canonical)
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS ft USING fts5(norm, tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS ev_i AFTER INSERT ON ev BEGIN
      INSERT INTO ft(rowid, norm) VALUES(new.k, new.norm);
    END;
    CREATE TRIGGER IF NOT EXISTS ev_d AFTER DELETE ON ev BEGIN
      DELETE FROM ft WHERE rowid = old.k;
    END;
    CREATE TRIGGER IF NOT EXISTS ev_u BEFORE UPDATE OF k,id,raw,norm,known,block_id,revision_id,issue,kind ON ev BEGIN
      SELECT raise(ABORT, 'append revision');
    END;
    CREATE TABLE IF NOT EXISTS v3_judgment(
      issue TEXT NOT NULL,
      version_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      statement TEXT NOT NULL,
      evidence_ids_json TEXT NOT NULL,
      gone INTEGER,
      PRIMARY KEY(issue, version_id)
    );
    CREATE INDEX IF NOT EXISTS v3_judgment_order ON v3_judgment(issue, confirmed_at DESC, seq DESC);
  `)
  // Backfill ft for any rows inserted before triggers existed
  db.exec(`
    INSERT INTO ft(rowid, norm)
    SELECT e.k, e.norm FROM ev e
    WHERE NOT EXISTS (SELECT 1 FROM ft f WHERE f.rowid = e.k);
  `)
  seedDefaultAliases(db)
}

function makeSafeId(prefix, rawVal) {
  if (typeof rawVal === 'string' && ID_RE.test(rawVal)) return rawVal
  const h = createHash('sha256').update(String(rawVal ?? '')).digest('hex').slice(0, 32)
  return `${prefix}_${h}`
}

function makeEvidenceId(revisionId, blockId) {
  const h = createHash('sha256').update(`${revisionId}\0${blockId}`).digest('hex').slice(0, 32)
  return `ev_${h}`
}

function toEpochSec(isoOrSec, fallbackSec) {
  if (Number.isSafeInteger(isoOrSec)) return isoOrSec
  if (typeof isoOrSec === 'string') {
    const ms = Date.parse(isoOrSec)
    if (Number.isFinite(ms)) return Math.floor(ms / 1000)
  }
  return fallbackSec
}

function extractRevisionBlocks(dataObj) {
  const blocks = []
  if (!dataObj || typeof dataObj !== 'object') return blocks
  if (typeof dataObj.title === 'string' && dataObj.title.trim()) {
    blocks.push({ blockId: 'title', raw: dataObj.title.trim() })
  }
  const rawBlocks = Array.isArray(dataObj.blocks) ? dataObj.blocks : []
  const seenBlockIds = new Set(['title'])
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const b = rawBlocks[i]
    if (!b || typeof b !== 'object') continue
    const parts = []
    const primary = typeof b.edited === 'string' && b.edited.trim()
      ? b.edited.trim()
      : (typeof b.text === 'string' && b.text.trim()
        ? b.text.trim()
        : (typeof b.raw === 'string' && b.raw.trim() ? b.raw.trim() : ''))
    if (primary) parts.push(primary)
    if (typeof b.caption === 'string' && b.caption.trim() && b.caption.trim() !== primary) {
      parts.push(b.caption.trim())
    }
    const text = parts.join('\n').trim()
    if (!text) continue
    let blockId = makeSafeId(`b${i}`, b.id || `b${i}`)
    if (seenBlockIds.has(blockId)) {
      blockId = makeSafeId(`b${i}`, `${blockId}_${i}`)
    }
    seenBlockIds.add(blockId)
    blocks.push({ blockId, raw: text })
  }
  return blocks
}

/**
 * Incrementally sync a single v2 revision into `ev` (never inserts private annotations).
 * Safe to call inside the main DB write transaction.
 */
export function syncRevisionToEv(db, { slug, revisionId, created, data, issue = 'shared', nowSec }) {
  const fallbackSec = Number.isSafeInteger(nowSec) ? nowSec : Math.floor(Date.now() / 1000)
  const known = toEpochSec(created, fallbackSec)
  const parsed = typeof data === 'string' ? JSON.parse(data) : data
  const safeIssue = makeSafeId('iss', issue)
  const safeRevId = makeSafeId('rev', revisionId)
  const blocks = extractRevisionBlocks(parsed)
  const ins = db.prepare(`
    INSERT OR IGNORE INTO ev(id, issue, revision_id, block_id, raw, norm, known, gone, kind)
    VALUES(?, ?, ?, ?, ?, ?, ?, NULL, 'source')
  `)
  let inserted = 0
  for (const { blockId, raw } of blocks) {
    const norm = normalizeText(raw)
    if (!norm) continue
    const id = makeEvidenceId(safeRevId, blockId)
    const info = ins.run(id, safeIssue, safeRevId, blockId, raw, norm, known)
    inserted += Number(info.changes || 0)
  }
  return { slug, revisionId: safeRevId, blocks: blocks.length, inserted }
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name),
  )
}

/**
 * Idempotently backfill visible v2 reader revisions into `ev` (kind='source', issue='shared').
 * Never copies private `annotation` rows into `kind='source'`.
 * Marks previously indexed revisions from hidden/withdrawn sources as `gone`.
 */
export function backfillFromReaderDb(db, opts = {}) {
  const {
    issue = 'shared',
    bots = INTERNAL_BOTS,
    grantBots = true,
    nowSec = Math.floor(Date.now() / 1000),
    permitUntilSec = nowSec + 365 * 86400,
  } = opts

  initSearchSchema(db)

  let revisionsProcessed = 0
  let blocksInserted = 0
  let goneMarked = 0

  if (tableExists(db, 'revision') && tableExists(db, 'visible')) {
    const rows = db
      .prepare(`
        SELECT r.id, r.slug, r.created, r.data
        FROM revision r
        JOIN visible v ON v.slug = r.slug
        ORDER BY r.created ASC, r.rowid ASC
      `)
      .all()

    for (const row of rows) {
      revisionsProcessed += 1
      const res = syncRevisionToEv(db, {
        slug: row.slug,
        revisionId: row.id,
        created: row.created,
        data: row.data,
        issue,
        nowSec,
      })
      blocksInserted += res.inserted
    }

    if (tableExists(db, 'hidden')) {
      const hiddenRevs = db
        .prepare(`
          SELECT r.id
          FROM revision r
          JOIN hidden h ON h.slug = r.slug
        `)
        .all()
      const markGone = db.prepare(`
        UPDATE ev
        SET gone = CASE WHEN ? > known THEN ? ELSE known + 1 END
        WHERE revision_id = ? AND gone IS NULL
      `)
      for (const hr of hiddenRevs) {
        const safeRevId = makeSafeId('rev', hr.id)
        const info = markGone.run(nowSec, nowSec, safeRevId)
        goneMarked += Number(info.changes || 0)
      }
    }
  }

  if (grantBots) {
    const upsertPermit = db.prepare(`
      INSERT INTO permit(bot, issue, until_s) VALUES(?, ?, ?)
      ON CONFLICT(bot, issue) DO UPDATE SET until_s = excluded.until_s
    `)
    for (const bot of bots) {
      upsertPermit.run(bot, issue, permitUntilSec)
    }
  }

  return { revisionsProcessed, blocksInserted, goneMarked, issue }
}

// Exact Pack B1 parameterized SQL query
export const BOT_SEARCH_SQL = `
WITH allowed AS MATERIALIZED (
 SELECT e.k,e.id,e.issue,e.revision_id,e.block_id,e.raw,e.norm,e.known
 FROM ev e JOIN permit p ON p.issue=e.issue
 WHERE p.bot=:bot AND p.until_s>:now AND e.kind='source'
 AND e.known<=:at AND e.gone IS NULL
),terms(t) AS (
 SELECT :q UNION SELECT canonical FROM alias WHERE term=:q
 UNION SELECT term FROM alias WHERE canonical=:q
),lex AS (
 SELECT a.k, row_number() OVER(ORDER BY ft.rank,a.known DESC,a.id) r
 FROM ft JOIN allowed a ON a.k=ft.rowid
 WHERE ft MATCH :phrase AND length(:q)>=3
),sub AS (
 SELECT a.k,row_number() OVER(ORDER BY
   max(t=:q) DESC,min(instr(a.norm,t)),a.known DESC,a.id) r
 FROM allowed a JOIN terms ON instr(a.norm,t)>0
 WHERE length(:q)<3 OR (SELECT count(*) FROM terms)>1 GROUP BY a.k
),hits AS (
 SELECT k,1.0/(60+r) s FROM lex
 UNION ALL SELECT k,0.85/(60+r) FROM sub
)
SELECT a.id,a.issue,a.revision_id,a.block_id,a.raw,a.norm,a.known,sum(s) score
FROM hits h JOIN allowed a ON a.k=h.k
GROUP BY a.k ORDER BY score DESC,a.known DESC,a.id LIMIT :lim;
`

export const OWNER_SEARCH_SQL = `
WITH allowed AS MATERIALIZED (
 SELECT e.k,e.id,e.issue,e.revision_id,e.block_id,e.raw,e.norm,e.known,e.kind
 FROM ev e
 WHERE (:include_private = 1 OR e.kind='source')
 AND e.known<=:at AND e.gone IS NULL
),terms(t) AS (
 SELECT :q UNION SELECT canonical FROM alias WHERE term=:q
 UNION SELECT term FROM alias WHERE canonical=:q
),lex AS (
 SELECT a.k, row_number() OVER(ORDER BY ft.rank,a.known DESC,a.id) r
 FROM ft JOIN allowed a ON a.k=ft.rowid
 WHERE ft MATCH :phrase AND length(:q)>=3
),sub AS (
 SELECT a.k,row_number() OVER(ORDER BY
   max(t=:q) DESC,min(instr(a.norm,t)),a.known DESC,a.id) r
 FROM allowed a JOIN terms ON instr(a.norm,t)>0
 WHERE length(:q)<3 OR (SELECT count(*) FROM terms)>1 GROUP BY a.k
),hits AS (
 SELECT k,1.0/(60+r) s FROM lex
 UNION ALL SELECT k,0.85/(60+r) FROM sub
)
SELECT a.id,a.issue,a.revision_id,a.block_id,a.raw,a.norm,a.known,a.kind,sum(s) score
FROM hits h JOIN allowed a ON a.k=h.k
GROUP BY a.k ORDER BY score DESC,a.known DESC,a.id LIMIT :lim;
`

export function resolveAliasTerms(db, normQuery) {
  if (!normQuery) return []
  const rows = db
    .prepare(
      'SELECT canonical AS t FROM alias WHERE term = ? UNION SELECT term AS t FROM alias WHERE canonical = ?',
    )
    .all(normQuery, normQuery)
  return rows.map((r) => r.t).filter((t) => t && t !== normQuery)
}

/**
 * ACL-enforced bot search implementing exact B1 RRF fusion query.
 */
export function searchBot(db, { botId, query, asOfSec, nowSec, limit = 5 }) {
  const normQ = normalizeText(query)
  if (!normQ) return []
  const effectiveNow = Number.isSafeInteger(nowSec) ? nowSec : Math.floor(Date.now() / 1000)
  const effectiveAt = Number.isSafeInteger(asOfSec) ? asOfSec : effectiveNow
  const phrase = toFtsPhrase(normQ)
  const rows = db.prepare(BOT_SEARCH_SQL).all({
    ':bot': botId,
    ':now': effectiveNow,
    ':at': effectiveAt,
    ':q': normQ,
    ':phrase': phrase,
    ':lim': limit,
  })
  const aliasTerms = resolveAliasTerms(db, normQ)
  return rows.map((row) => {
    const { quote, truncated } = extractSnippet(row.raw, normQ, 160, aliasTerms)
    return {
      id: row.id,
      issue: row.issue,
      revision_id: row.revision_id,
      block_id: row.block_id,
      raw: row.raw,
      quote,
      truncated,
      known: row.known,
      score: row.score,
    }
  })
}

/**
 * Local owner search for 18784 reader `/find` (supports 1-2 char CJK, T2S, casefold, units, aliases, FTS5).
 */
export function searchOwner(db, query, { limit = 20, asOfSec, includePrivate = false } = {}) {
  const normQ = normalizeText(query)
  if (!normQ) return []
  const effectiveAt = Number.isSafeInteger(asOfSec) ? asOfSec : Math.floor(Date.now() / 1000)
  const phrase = toFtsPhrase(normQ)
  const rows = db.prepare(OWNER_SEARCH_SQL).all({
    ':include_private': includePrivate ? 1 : 0,
    ':at': effectiveAt,
    ':q': normQ,
    ':phrase': phrase,
    ':lim': limit,
  })
  const aliasTerms = resolveAliasTerms(db, normQ)
  return rows.map((row) => {
    const { quote, truncated } = extractSnippet(row.raw, normQ, 160, aliasTerms)
    return {
      id: row.id,
      issue: row.issue,
      revision_id: row.revision_id,
      block_id: row.block_id,
      quote,
      truncated,
      known: row.known,
      kind: row.kind,
      score: row.score,
    }
  })
}

/**
 * ACL-enforced evidence lookup for a bot (max 512 code points snippet).
 */
export function getEvidenceForBot(db, { botId, id, nowSec }) {
  const effectiveNow = Number.isSafeInteger(nowSec) ? nowSec : Math.floor(Date.now() / 1000)
  const row = db
    .prepare(`
      SELECT e.id, e.issue, e.revision_id, e.block_id, e.raw, e.known
      FROM ev e
      JOIN permit p ON p.issue = e.issue
      WHERE e.id = :id
        AND p.bot = :bot
        AND p.until_s > :now
        AND e.kind = 'source'
        AND e.known <= :now
        AND e.gone IS NULL
    `)
    .get({ ':id': id, ':bot': botId, ':now': effectiveNow })
  if (!row) return null
  const { quote, truncated } = extractSnippet(row.raw, '', 512)
  return {
    id: row.id,
    issue: row.issue,
    revision_id: row.revision_id,
    block_id: row.block_id,
    quote,
    truncated,
    known: row.known,
  }
}

/**
 * ACL-enforced judgment lookup for a bot at `asOfSec`.
 * Orders by confirmed_at DESC, seq DESC.
 * If ANY referenced evidence_id is missing or not visible to this bot at `asOfSec`/`nowSec`,
 * returns null (caller maps to NOT_FOUND).
 */
export function getJudgmentForBot(db, { botId, issue, asOfSec, nowSec }) {
  const effectiveNow = Number.isSafeInteger(nowSec) ? nowSec : Math.floor(Date.now() / 1000)
  const effectiveAt = Number.isSafeInteger(asOfSec) ? asOfSec : effectiveNow

  const hasPermit = db
    .prepare('SELECT 1 FROM permit WHERE bot = :bot AND issue = :issue AND until_s > :now')
    .get({ ':bot': botId, ':issue': issue, ':now': effectiveNow })
  if (!hasPermit) return null

  if (tableExists(db, 'v3_judgment')) {
    const j = db
      .prepare(`
        SELECT issue, version_id, seq, confirmed_at, statement, evidence_ids_json
        FROM v3_judgment
        WHERE issue = :issue AND confirmed_at <= :at AND gone IS NULL
        ORDER BY confirmed_at DESC, seq DESC
        LIMIT 1
      `)
      .get({ ':issue': issue, ':at': effectiveAt })

    if (j) {
      let evidenceIds
      try {
        evidenceIds = JSON.parse(j.evidence_ids_json)
      } catch {
        return null
      }
      if (!Array.isArray(evidenceIds)) return null

      const checkEv = db.prepare(`
        SELECT 1
        FROM ev e
        JOIN permit p ON p.issue = e.issue
        WHERE e.id = :id
          AND p.bot = :bot
          AND p.until_s > :now
          AND e.kind = 'source'
          AND e.known <= :at
          AND e.gone IS NULL
      `)
      for (const evId of evidenceIds) {
        if (typeof evId !== 'string' || !ID_RE.test(evId)) return null
        const ok = checkEv.get({ ':id': evId, ':bot': botId, ':now': effectiveNow, ':at': effectiveAt })
        if (!ok) return null
      }

      const { quote: statement } = extractSnippet(j.statement, '', 512)
      return {
        issue: j.issue,
        version_id: j.version_id,
        confirmed_at: j.confirmed_at,
        statement,
        evidence_ids: evidenceIds,
      }
    }
  }

  // Compatibility fallback for v2 judgment_version + evidence tables
  if (tableExists(db, 'judgment_version')) {
    const rows = db
      .prepare(`
        SELECT id, issue, verdict, scope, reason, review, created, rowid
        FROM judgment_version
        WHERE sample = 0 AND issue = :issue
        ORDER BY created DESC, rowid DESC
      `)
      .all({ ':issue': issue })
    for (const row of rows) {
      const confirmedSec = toEpochSec(row.created, null)
      if (!Number.isSafeInteger(confirmedSec) || confirmedSec > effectiveAt) continue
      const evidenceIds = []
      if (tableExists(db, 'evidence') && tableExists(db, 'annotation')) {
        const evLinks = db
          .prepare(`
            SELECT e.id AS eid, a.revision, a.block, e.created
            FROM evidence e
            LEFT JOIN annotation a ON a.id = e.annotation
            WHERE e.issue = :issue
            ORDER BY e.rowid ASC
          `)
          .all({ ':issue': issue })
        const checkVisibleEv = db.prepare(`
          SELECT e.id
          FROM ev e
          JOIN permit p ON p.issue = e.issue
          WHERE e.revision_id = :rev AND e.block_id = :blk
            AND p.bot = :bot AND p.until_s > :now
            AND e.kind = 'source' AND e.known <= :at AND e.gone IS NULL
        `)
        for (const link of evLinks) {
          const linkSec = toEpochSec(link.created, 0)
          if (linkSec > effectiveAt) continue
          if (!link.revision || !link.block) return null
          const found = checkVisibleEv.get({
            ':rev': makeSafeId('rev', link.revision),
            ':blk': makeSafeId('b0', link.block),
            ':bot': botId,
            ':now': effectiveNow,
            ':at': effectiveAt,
          })
          if (!found) return null
          evidenceIds.push(found.id)
        }
      }
      const rawStatement = [row.verdict, row.scope, row.reason].filter(Boolean).join('；')
      const { quote: statement } = extractSnippet(rawStatement, '', 512)
      return {
        issue: row.issue,
        version_id: makeSafeId('jv', row.id),
        confirmed_at: confirmedSec,
        statement,
        evidence_ids: evidenceIds,
      }
    }
  }

  return null
}
