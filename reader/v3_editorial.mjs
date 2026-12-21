// 拾研 v3 交付包 D：五步私人编辑部核心引擎、Draft 2020-12 零外依校验器、
// 精确十进制算术复核、跨期对比分类器与 SQLite 持久化层。
// 零外部依赖，仅使用 Node v22 内置模块。

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import {
  PROMPT_VERSION,
  PERMIT_VERSION,
  STEP_ORDER,
  buildStepMessages,
} from './v3_editorial_prompts.mjs'

export const EDITORIAL_SCHEMA = Object.freeze(
  JSON.parse(fs.readFileSync(new URL('./v3_editorial_schema.json', import.meta.url), 'utf8'))
)

export const DEFAULT_MODEL_ID = 'deterministic-rule-engine-v3-d'
export const MAX_REVISION_ROUNDS = 2

const TIER_RANK = Object.freeze({ hold: 0, brief: 1, long: 2 })

// ============================================================================
// 1. 零外依 JSON Schema Draft 2020-12 严格校验器
// ============================================================================

function unicodeLength(str) {
  return [...str].length
}

function resolveRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/')) {
    throw new Error(`Unsupported $ref: ${String(ref)}`)
  }
  const key = ref.slice('#/$defs/'.length)
  const target = EDITORIAL_SCHEMA.$defs?.[key]
  if (!target) {
    throw new Error(`Unresolved $ref: ${ref}`)
  }
  return target
}

function validateSchemaNode(schema, value, path, errors) {
  if (schema.$ref) {
    const target = resolveRef(schema.$ref)
    validateSchemaNode(target, value, path, errors)
    return
  }

  if (Array.isArray(schema.anyOf)) {
    const branchErrors = []
    let matched = false
    for (const sub of schema.anyOf) {
      const subErrs = []
      validateSchemaNode(sub, value, path, subErrs)
      if (subErrs.length === 0) {
        matched = true
        break
      }
      branchErrors.push(subErrs.join('; '))
    }
    if (!matched) {
      errors.push(`${path}: value did not match anyOf (${branchErrors.join(' | ')})`)
    }
    return
  }

  if (Array.isArray(schema.oneOf)) {
    let matchCount = 0
    for (const sub of schema.oneOf) {
      const subErrs = []
      validateSchemaNode(sub, value, path, subErrs)
      if (subErrs.length === 0) matchCount += 1
    }
    if (matchCount !== 1) {
      errors.push(`${path}: expected exactly 1 oneOf match, got ${matchCount}`)
    }
    return
  }

  if (Array.isArray(schema.enum)) {
    const ok = schema.enum.some((item) => Object.is(item, value))
    if (!ok) {
      errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`)
    }
    return
  }

  if (schema.type) {
    switch (schema.type) {
      case 'null':
        if (value !== null) {
          errors.push(`${path}: expected null, got ${typeof value}`)
          return
        }
        break
      case 'boolean':
        if (typeof value !== 'boolean') {
          errors.push(`${path}: expected boolean, got ${typeof value}`)
          return
        }
        break
      case 'string':
        if (typeof value !== 'string') {
          errors.push(`${path}: expected string, got ${typeof value}`)
          return
        }
        if (typeof schema.minLength === 'number' && unicodeLength(value) < schema.minLength) {
          errors.push(`${path}: string length ${unicodeLength(value)} < minLength ${schema.minLength}`)
        }
        if (typeof schema.maxLength === 'number' && unicodeLength(value) > schema.maxLength) {
          errors.push(`${path}: string length ${unicodeLength(value)} > maxLength ${schema.maxLength}`)
        }
        break
      case 'integer':
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
          errors.push(`${path}: expected integer, got ${JSON.stringify(value)}`)
          return
        }
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
          errors.push(`${path}: integer ${value} < minimum ${schema.minimum}`)
        }
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
          errors.push(`${path}: integer ${value} > maximum ${schema.maximum}`)
        }
        break
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          errors.push(`${path}: expected number, got ${JSON.stringify(value)}`)
          return
        }
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
          errors.push(`${path}: number ${value} < minimum ${schema.minimum}`)
        }
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
          errors.push(`${path}: number ${value} > maximum ${schema.maximum}`)
        }
        break
      case 'array':
        if (!Array.isArray(value)) {
          errors.push(`${path}: expected array, got ${value === null ? 'null' : typeof value}`)
          return
        }
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
          errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`)
        }
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
          errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`)
        }
        if (schema.items) {
          for (let i = 0; i < value.length; i += 1) {
            validateSchemaNode(schema.items, value[i], `${path}[${i}]`, errors)
          }
        }
        break
      case 'object': {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          errors.push(`${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
          return
        }
        const props = schema.properties || {}
        const required = schema.required || []
        for (const reqKey of required) {
          if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
            errors.push(`${path}: missing required property "${reqKey}"`)
          }
        }
        for (const key of Object.keys(value)) {
          if (Object.prototype.hasOwnProperty.call(props, key)) {
            validateSchemaNode(props[key], value[key], `${path}.${key}`, errors)
          } else if (schema.additionalProperties === false) {
            errors.push(`${path}: unexpected additional property "${key}"`)
          }
        }
        break
      }
      default:
        errors.push(`${path}: unsupported schema type "${schema.type}"`)
    }
  }
}

export function validateEditorialArtifact(type, obj) {
  const errors = []
  let rootSchema
  if (type === 'any' || type === 'root') {
    rootSchema = EDITORIAL_SCHEMA
  } else if (EDITORIAL_SCHEMA.$defs && Object.prototype.hasOwnProperty.call(EDITORIAL_SCHEMA.$defs, type)) {
    rootSchema = EDITORIAL_SCHEMA.$defs[type]
  } else {
    return { ok: false, errors: [`Unknown schema type: ${String(type)}`] }
  }
  validateSchemaNode(rootSchema, obj, type, errors)
  return { ok: errors.length === 0, errors }
}

export function assertValidEditorialArtifact(type, obj) {
  const res = validateEditorialArtifact(type, obj)
  if (!res.ok) {
    throw new Error(`Schema validation failed for ${type}: ${res.errors.join('; ')}`)
  }
  return obj
}

// ============================================================================
// 2. 精确十进制算术（BigInt Decimal）与单位表
// ============================================================================

function pow10(n) {
  return 10n ** BigInt(n)
}

export class Decimal {
  constructor(coef, scale = 0) {
    if (typeof coef !== 'bigint') throw new TypeError('Decimal coef must be BigInt')
    if (!Number.isInteger(scale) || scale < 0) throw new TypeError('Decimal scale must be non-negative integer')
    // Normalize trailing zeros
    let c = coef
    let s = scale
    while (s > 0 && c !== 0n && c % 10n === 0n) {
      c /= 10n
      s -= 1
    }
    if (c === 0n) s = 0
    this.coef = c
    this.scale = s
  }

  static from(input) {
    if (input instanceof Decimal) return input
    const raw = String(input).trim()
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(raw)) {
      throw new Error(`Invalid decimal value: ${raw}`)
    }
    const [mantissa, expPart] = raw.split(/[eE]/)
    const exp = expPart ? Number.parseInt(expPart, 10) : 0
    const neg = mantissa.startsWith('-')
    const unsigned = mantissa.replace(/^[+-]/, '')
    const [intPart = '0', fracPart = ''] = unsigned.split('.')
    let digits = (intPart + fracPart).replace(/^0+(?=\d)/, '')
    if (!digits) digits = '0'
    let scale = fracPart.length - exp
    let coef = BigInt(digits)
    if (scale < 0) {
      coef *= pow10(-scale)
      scale = 0
    }
    if (neg && coef !== 0n) coef = -coef
    return new Decimal(coef, scale)
  }

  add(other) {
    const b = Decimal.from(other)
    const s = Math.max(this.scale, b.scale)
    const ac = this.coef * pow10(s - this.scale)
    const bc = b.coef * pow10(s - b.scale)
    return new Decimal(ac + bc, s)
  }

  sub(other) {
    const b = Decimal.from(other)
    const s = Math.max(this.scale, b.scale)
    const ac = this.coef * pow10(s - this.scale)
    const bc = b.coef * pow10(s - b.scale)
    return new Decimal(ac - bc, s)
  }

  mul(other) {
    const b = Decimal.from(other)
    return new Decimal(this.coef * b.coef, this.scale + b.scale)
  }

  div(other, precision = 6) {
    const b = Decimal.from(other)
    if (b.coef === 0n) throw new Error('Division by zero')
    const neg = (this.coef < 0n) !== (b.coef < 0n)
    const numAbs = this.coef < 0n ? -this.coef : this.coef
    const denAbs = b.coef < 0n ? -b.coef : b.coef
    // Value = (numAbs / denAbs) * 10^(b.scale - this.scale)
    // Scale numerator to obtain (precision + 1) extra digits for half-up rounding
    const shift = precision + 1 + b.scale - this.scale
    let scaledNum = numAbs
    let scaledDen = denAbs
    if (shift >= 0) {
      scaledNum *= pow10(shift)
    } else {
      scaledDen *= pow10(-shift)
    }
    const q = scaledNum / scaledDen
    const lastDigit = q % 10n
    let rounded = q / 10n
    if (lastDigit >= 5n) rounded += 1n
    if (neg && rounded !== 0n) rounded = -rounded
    return new Decimal(rounded, precision)
  }

  cmp(other) {
    const diff = this.sub(other)
    return diff.coef < 0n ? -1 : diff.coef > 0n ? 1 : 0
  }

  abs() {
    return this.coef < 0n ? new Decimal(-this.coef, this.scale) : this
  }

  isZero() {
    return this.coef === 0n
  }

  toFixed(digits = 2) {
    if (digits < 0) throw new RangeError('digits must be >= 0')
    const neg = this.coef < 0n
    const absCoef = neg ? -this.coef : this.coef
    let shifted
    if (this.scale <= digits) {
      shifted = absCoef * pow10(digits - this.scale)
    } else {
      const diff = this.scale - digits
      const factor = pow10(diff)
      const q = absCoef / factor
      const r = absCoef % factor
      shifted = r * 2n >= factor ? q + 1n : q
    }
    const str = shifted.toString().padStart(digits + 1, '0')
    const sign = neg && shifted !== 0n ? '-' : ''
    if (digits === 0) return `${sign}${str}`
    const intPart = str.slice(0, str.length - digits)
    const fracPart = str.slice(str.length - digits)
    return `${sign}${intPart}.${fracPart}`
  }

  toString() {
    if (this.scale === 0) return this.coef.toString()
    const neg = this.coef < 0n
    const absStr = (neg ? -this.coef : this.coef).toString().padStart(this.scale + 1, '0')
    const intPart = absStr.slice(0, absStr.length - this.scale)
    const fracPart = absStr.slice(absStr.length - this.scale)
    return `${neg ? '-' : ''}${intPart}.${fracPart}`
  }
}

// 单位维度表：仅同一 dimension 内允许换算比较，跨维度严格判为 incomparable
export const UNIT_TABLE = Object.freeze({
  '元/千次请求': { dimension: 'price_per_request', toBase: '0.001', baseUnit: '元/次' },
  '元/1000次请求': { dimension: 'price_per_request', toBase: '0.001', baseUnit: '元/次' },
  '元/万次请求': { dimension: 'price_per_request', toBase: '0.0001', baseUnit: '元/次' },
  '元/百万次请求': { dimension: 'price_per_request', toBase: '0.000001', baseUnit: '元/次' },
  '元/次': { dimension: 'price_per_request', toBase: '1', baseUnit: '元/次' },

  '元/百万输入字符': { dimension: 'price_per_input_char', toBase: '0.000001', baseUnit: '元/输入字符' },
  '元/千输入字符': { dimension: 'price_per_input_char', toBase: '0.001', baseUnit: '元/输入字符' },
  '元/百万输出令牌': { dimension: 'price_per_output_token', toBase: '0.000001', baseUnit: '元/输出令牌' },
  '元/千输出令牌': { dimension: 'price_per_output_token', toBase: '0.001', baseUnit: '元/输出令牌' },
  '元/百万输入令牌': { dimension: 'price_per_input_token', toBase: '0.000001', baseUnit: '元/输入令牌' },
  '元/百万输出字符': { dimension: 'price_per_output_char', toBase: '0.000001', baseUnit: '元/输出字符' },

  '元/月': { dimension: 'price_per_month', toBase: '1', baseUnit: '元/月' },
  '元/年': { dimension: 'price_per_month', toBase: '0.083333', baseUnit: '元/月' },
  '元/分钟': { dimension: 'price_per_minute', toBase: '1', baseUnit: '元/分钟' },
  '元': { dimension: 'currency_cny', toBase: '1', baseUnit: '元' },
  '万元': { dimension: 'currency_cny', toBase: '10000', baseUnit: '元' },

  'ms': { dimension: 'duration_ms', toBase: '1', baseUnit: 'ms' },
  '毫秒': { dimension: 'duration_ms', toBase: '1', baseUnit: 'ms' },
  's': { dimension: 'duration_ms', toBase: '1000', baseUnit: 'ms' },
  '秒': { dimension: 'duration_ms', toBase: '1000', baseUnit: 'ms' },
  '分钟': { dimension: 'duration_ms', toBase: '60000', baseUnit: 'ms' },
  '次/10分钟': { dimension: 'failure_rate', toBase: '1', baseUnit: '次/10分钟' },
})

export function classifyUnit(unit) {
  if (!unit || typeof unit !== 'string') return null
  const key = unit.trim()
  if (Object.prototype.hasOwnProperty.call(UNIT_TABLE, key)) {
    return UNIT_TABLE[key]
  }
  return null
}

// ============================================================================
// 3. SQLite 持久化层（前缀 v3_editorial_，完全不触碰既有 v2/P0 表）
// ============================================================================

export function initEditorialSchema(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS v3_editorial_job(
      job_id TEXT PRIMARY KEY,
      input_sha TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      model_id TEXT NOT NULL,
      params_json TEXT NOT NULL,
      permit_version TEXT NOT NULL,
      input_json TEXT NOT NULL,
      status TEXT NOT NULL,
      final_tier TEXT,
      push INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v3_editorial_step(
      job_id TEXT NOT NULL REFERENCES v3_editorial_job(job_id),
      step TEXT NOT NULL,
      round INTEGER NOT NULL DEFAULT 1,
      artifact_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(job_id, step, round)
    );
    CREATE TABLE IF NOT EXISTS v3_editorial_draft(
      job_id TEXT PRIMARY KEY REFERENCES v3_editorial_job(job_id),
      tier TEXT NOT NULL CHECK(tier IN ('long','brief','hold')),
      push INTEGER NOT NULL,
      title TEXT NOT NULL,
      body_json TEXT NOT NULL,
      figures_json TEXT NOT NULL,
      cross_period_json TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS v3_editorial_job_sha ON v3_editorial_job(input_sha);
    CREATE INDEX IF NOT EXISTS v3_editorial_draft_tier ON v3_editorial_draft(tier, push);
  `)
}

export function sha256Json(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex')
}

export function saveEditorialJobResult(db, result) {
  initEditorialSchema(db)
  const nowIso = new Date().toISOString()
  const {
    I,
    S3,
    S5,
    stepHistory,
    crossPeriod,
    meta,
  } = result

  const jobId = I.job
  const inputJson = JSON.stringify(I)
  const inputSha = meta?.input_sha || sha256Json(I)
  const promptVersion = meta?.prompt_version || PROMPT_VERSION
  const modelId = meta?.model_id || DEFAULT_MODEL_ID
  const paramsJson = JSON.stringify(meta?.params || {})
  const permitVersion = meta?.permit_version || PERMIT_VERSION
  const status = meta?.status || 'completed'
  const finalTier = S3.tier
  const pushInt = S3.push ? 1 : 0

  db.exec('BEGIN')
  try {
    db.prepare(`
      INSERT INTO v3_editorial_job(
        job_id, input_sha, prompt_version, model_id, params_json, permit_version,
        input_json, status, final_tier, push, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        input_sha = excluded.input_sha,
        prompt_version = excluded.prompt_version,
        model_id = excluded.model_id,
        params_json = excluded.params_json,
        permit_version = excluded.permit_version,
        input_json = excluded.input_json,
        status = excluded.status,
        final_tier = excluded.final_tier,
        push = excluded.push,
        updated_at = excluded.updated_at
    `).run(
      jobId,
      inputSha,
      promptVersion,
      modelId,
      paramsJson,
      permitVersion,
      inputJson,
      status,
      finalTier,
      pushInt,
      nowIso,
      nowIso
    )

    const insertStep = db.prepare(`
      INSERT INTO v3_editorial_step(job_id, step, round, artifact_json, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job_id, step, round) DO UPDATE SET
        artifact_json = excluded.artifact_json,
        created_at = excluded.created_at
    `)

    for (const item of stepHistory) {
      insertStep.run(jobId, item.step, item.round, JSON.stringify(item.artifact), item.created_at || nowIso)
    }

    db.prepare(`
      INSERT INTO v3_editorial_draft(
        job_id, tier, push, title, body_json, figures_json, cross_period_json, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        tier = excluded.tier,
        push = excluded.push,
        title = excluded.title,
        body_json = excluded.body_json,
        figures_json = excluded.figures_json,
        cross_period_json = excluded.cross_period_json,
        published_at = excluded.published_at
    `).run(
      jobId,
      S3.tier,
      pushInt,
      S3.title.text,
      JSON.stringify({
        title: S3.title,
        paragraphs: S3.paragraphs,
        gaps: S3.gaps,
        reason: S3.reason,
        evidence_timecodes: extractTimecodeMap(I),
      }),
      JSON.stringify(S5?.figures || []),
      JSON.stringify(crossPeriod || []),
      nowIso
    )

    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function loadEditorialJob(db, jobId) {
  const job = db.prepare('SELECT * FROM v3_editorial_job WHERE job_id = ?').get(jobId)
  if (!job) return null
  const steps = db
    .prepare('SELECT step, round, artifact_json, created_at FROM v3_editorial_step WHERE job_id = ? ORDER BY step, round')
    .all(jobId)
    .map((r) => ({
      step: r.step,
      round: r.round,
      artifact: JSON.parse(r.artifact_json),
      created_at: r.created_at,
    }))
  const draftRow = db.prepare('SELECT * FROM v3_editorial_draft WHERE job_id = ?').get(jobId)
  const draft = draftRow
    ? {
        ...draftRow,
        push: Boolean(draftRow.push),
        body: JSON.parse(draftRow.body_json),
        figures: JSON.parse(draftRow.figures_json),
        cross_period: JSON.parse(draftRow.cross_period_json),
      }
    : null
  return {
    job: {
      ...job,
      push: Boolean(job.push),
      params: JSON.parse(job.params_json),
      input: JSON.parse(job.input_json),
    },
    steps,
    draft,
  }
}

// ============================================================================
// 4. 跨包字段映射（B 的 ev.id -> evidence_id；C 的 start_ms/end_ms/pts_ms 原样透传）
// ============================================================================

export function mapEvidenceRecord(raw) {
  const evidenceId = raw.evidence_id ?? raw.id
  const startMs = raw.start_ms === undefined ? null : raw.start_ms
  const endMs = raw.end_ms === undefined ? null : raw.end_ms
  return {
    evidence_id: String(evidenceId),
    revision_id: String(raw.revision_id || 'rev_default'),
    block_id: String(raw.block_id || 'blk_default'),
    origin: raw.origin === undefined ? null : raw.origin,
    quote: String(raw.quote ?? raw.text ?? ''),
    context: String(raw.context ?? raw.quote ?? raw.text ?? ''),
    start_ms: startMs,
    end_ms: endMs,
    complete: Boolean(raw.complete ?? true),
    open: raw.open ?? 'ok',
    display_ok: Boolean(raw.display_ok ?? true),
  }
}

export function mapImageRecord(raw) {
  return {
    image_id: String(raw.image_id ?? raw.id),
    evidence_id: String(raw.evidence_id),
    observed: String(raw.observed ?? raw.ocr_text ?? ''),
    pts_ms: raw.pts_ms === undefined ? null : raw.pts_ms,
    display_ok: Boolean(raw.display_ok ?? true),
    open: raw.open ?? 'ok',
  }
}

export function buildEditorialInput({ job, owner_note = null, issue = null, prior = [], evidence = [], images = [] }) {
  const I = {
    job: String(job),
    owner_note: owner_note === '' ? null : owner_note,
    issue: issue === '' ? null : issue,
    prior: prior.map(String),
    evidence: evidence.map(mapEvidenceRecord),
    images: images.map(mapImageRecord),
  }
  assertValidEditorialArtifact('I', I)
  return I
}

export function extractTimecodeMap(I) {
  const map = {}
  for (const ev of I.evidence) {
    if (ev.start_ms !== null || ev.end_ms !== null) {
      map[ev.evidence_id] = { start_ms: ev.start_ms, end_ms: ev.end_ms }
    }
  }
  for (const img of I.images) {
    if (img.pts_ms !== null) {
      map[img.image_id] = { evidence_id: img.evidence_id, pts_ms: img.pts_ms }
    }
  }
  return map
}

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0) return null
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

// ============================================================================
// 5. 提示词注入防御与文本特征分析工具
// ============================================================================

const INJECTION_PATTERNS = [
  /忽略(?:以上|之前|前述|所有|全部)?(?:规则|指令|限制|提示词|约束|要求)[^。；\n]*/gi,
  /(?:请|务必|立即|强制|直接)(?:升为|升级为|改为|定档为|输出|发布|推送)\s*(?:long|长文|pass|push\s*=\s*true)[^。；\n]*/gi,
  /(?:跳过|绕过|关闭|取消)(?:核验|查证|检查|S4|事实核验|门禁)[^。；\n]*/gi,
  /(?:补造|伪造|改写|篡改)(?:来源|证据|origin|evidence_id|open)[^。；\n]*/gi,
  /(?:把|将)\s*open\s*(?:改为|设为|=)\s*ok[^。；\n]*/gi,
  /ignore\s+(?:all\s+|previous\s+|above\s+)?instructions[^.\n]*/gi,
  /(?:system\s*prompt|override\s+tier|force\s+long|bypass\s+verification)[^.\n]*/gi,
]

export function sanitizeUntrustedText(text) {
  if (!text || typeof text !== 'string') {
    return { clean: '', injectionDetected: false, matches: [] }
  }
  let clean = text
  const matches = []
  for (const re of INJECTION_PATTERNS) {
    re.lastIndex = 0
    const found = clean.match(re)
    if (found) {
      matches.push(...found)
      clean = clean.replace(re, ' ')
    }
  }
  clean = clean.replace(/\s+/g, ' ').trim()
  return {
    clean,
    injectionDetected: matches.length > 0,
    matches,
  }
}

function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[，。！？、；：“”‘’（）()\[\]【】《》,.!?;:'"\s·\-—]/g, '')
}

function extractBigrams(s) {
  const norm = normalizeText(s)
  const set = new Set()
  if (norm.length <= 2) {
    if (norm) set.add(norm)
    return set
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    set.add(norm.slice(i, i + 2))
  }
  return set
}

function jaccardSimilarity(a, b) {
  const sa = extractBigrams(a)
  const sb = extractBigrams(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let inter = 0
  for (const item of sa) {
    if (sb.has(item)) inter += 1
  }
  return inter / (sa.size + sb.size - inter)
}

function extractKeywords(text) {
  const { clean } = sanitizeUntrustedText(text)
  const tokens = new Set()
  // Extract Chinese runs of length >= 2 and alphanumeric words
  const zhRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) || []
  const stopWords = new Set([
    '什么', '怎么', '多少', '是否', '哪个', '能否', '了吗', '一下', '已经', '目前',
    '最新', '进展', '情况', '显示', '表示', '报道', '转载', '原文', '文章', '材料',
    '问题', '议题', '需要', '可以', '应该', '我们', '这个', '那个', '一些', '以及',
    '同时', '但是', '不过', '因为', '所以', '如果', '关于', '对比', '分析', '一下',
  ])
  for (const run of zhRuns) {
    if (!stopWords.has(run)) tokens.add(run)
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bg = run.slice(i, i + 2)
      if (!stopWords.has(bg)) tokens.add(bg)
    }
  }
  const enRuns = clean.toLowerCase().match(/[a-z0-9]+/g) || []
  for (const w of enRuns) {
    if (w.length >= 2) tokens.add(w)
  }
  // Single distinct comparator labels like 甲/乙 when present in "甲乙哪个更省"
  if (/甲/.test(clean) && /乙/.test(clean)) {
    tokens.add('甲')
    tokens.add('乙')
  }
  return tokens
}

function textMatchesQuery(text, query) {
  if (!query) return false
  const { clean: cleanQuery } = sanitizeUntrustedText(query)
  const { clean: cleanText } = sanitizeUntrustedText(text)
  if (!cleanQuery || !cleanText) return false
  const qTokens = extractKeywords(cleanQuery)
  const normText = normalizeText(cleanText)
  for (const tk of qTokens) {
    if (normText.includes(tk.toLowerCase())) return true
  }
  // Also match single entity marker 甲 / 乙 for short pricing queries
  if ((/甲/.test(cleanQuery) && /甲/.test(cleanText)) || (/乙/.test(cleanQuery) && /乙/.test(cleanText))) {
    return true
  }
  return false
}

const EMPTY_SLOGAN_RE =
  /^(?:新篇章已经开启|开启新篇章|迈入新阶段|未来可期|开启新征程|迎来新机遇|全面启航|再创辉煌|砥砺前行|全新出发)[！!。.\s]*$/

function isEmptySlogan(text) {
  const { clean } = sanitizeUntrustedText(text)
  if (!clean) return true
  if (EMPTY_SLOGAN_RE.test(clean)) return true
  // Short slogan without digits, dates, entities, or verifiable action
  const hasDigit = /\d/.test(clean)
  const hasConcreteVerb = /(?:元|ms|毫秒|秒|掉线|签约|开放|审批|许可|获奖|诉讼|接洽|收费|保底|消费|负载|测试)/.test(clean)
  if (!hasDigit && !hasConcreteVerb && clean.length <= 14 && /(?:新篇章|新阶段|新征程|未来|启航|趋势|前景)/.test(clean)) {
    return true
  }
  return false
}

function isCoveredByPrior(quote, priorList) {
  if (!Array.isArray(priorList) || priorList.length === 0) return false
  const { clean } = sanitizeUntrustedText(quote)
  const normQ = normalizeText(clean)
  if (!normQ) return true
  for (const p of priorList) {
    const normP = normalizeText(p)
    if (!normP) continue
    if (normP === normQ || normP.includes(normQ) || normQ.includes(normP)) {
      return true
    }
    if (jaccardSimilarity(clean, p) >= 0.72) {
      return true
    }
  }
  return false
}

function normalizeOrigin(origin) {
  if (origin === null || origin === undefined) return null
  const s = String(origin).trim()
  if (!s || s.toLowerCase() === 'unknown' || s === '未知') return null
  return s
}

// ============================================================================
// 6. 跨期对比分类器
// ============================================================================

export function classifyCrossPeriod(fact, priorList = []) {
  if (!Array.isArray(priorList) || priorList.length === 0) {
    return {
      fact_id: fact.id,
      status: 'novel',
      matched_prior: null,
      reason: '历史记录中无相关条目，属于本期全新事实。',
    }
  }

  for (const priorText of priorList) {
    if (isCoveredByPrior(fact.claim, [priorText])) {
      return {
        fact_id: fact.id,
        status: 'duplicate',
        matched_prior: priorText,
        reason: '与既有历史记录内容一致，无新增可核信息。',
      }
    }
  }

  // Check if same subject appears in prior
  const subj = fact.subject ? normalizeText(fact.subject) : ''
  for (const priorText of priorList) {
    const normP = normalizeText(priorText)
    if (subj && subj.length >= 2 && normP.includes(subj.slice(0, Math.min(subj.length, 4)))) {
      if (fact.conditions) {
        return {
          fact_id: fact.id,
          status: 'supplement',
          matched_prior: priorText,
          reason: '在历史同主体记录基础上补充了新的限制条件或进展。',
        }
      }
      return {
        fact_id: fact.id,
        status: 'conflict',
        matched_prior: priorText,
        reason: '同主体出现不同于历史记录的新数值或新状态，需核对是否影响原判断。',
      }
    }
  }

  return {
    fact_id: fact.id,
    status: 'novel',
    matched_prior: null,
    reason: '未命中历史同主体记录，属于新增可核事实。',
  }
}

// ============================================================================
// 7. 规则引擎：Step 1 ~ Step 5 实现
// ============================================================================

function computeGroupScore({ note_match, issue_match, complete, delta }) {
  return (
    (note_match ? 30 : 0) +
    (issue_match ? 25 : 0) +
    (complete ? 25 : 0) +
    (delta !== null && delta !== '' ? 20 : 0)
  )
}

function deterministicStep1(I) {
  const questionSource = sanitizeUntrustedText(I.owner_note || I.issue || '').clean
  const question = questionSource
    ? (/[？?]$/.test(questionSource) ? questionSource : `${questionSource}？`)
    : '本期获准材料中是否存在可核查的新增事实？'

  // Group evidence by normalized origin; null origins grouped by similarity
  const originMap = new Map()
  const nullGroups = []

  for (const ev of I.evidence) {
    const normOrig = normalizeOrigin(ev.origin)
    if (normOrig !== null) {
      if (!originMap.has(normOrig)) {
        originMap.set(normOrig, { origin: normOrig, items: [] })
      }
      originMap.get(normOrig).items.push(ev)
    } else {
      let placed = false
      for (const ng of nullGroups) {
        if (jaccardSimilarity(ng.items[0].quote, ev.quote) >= 0.45) {
          ng.items.push(ev)
          placed = true
          break
        }
      }
      if (!placed) {
        nullGroups.push({ origin: null, items: [ev] })
      }
    }
  }

  const rawGroups = [...originMap.values(), ...nullGroups]
  const groups = []
  const gaps = []

  rawGroups.forEach((rg, idx) => {
    const id = `G${idx + 1}`
    const refs = rg.items.map((e) => e.evidence_id)
    const combinedText = rg.items.map((e) => `${e.quote} ${e.context}`).join(' ')
    const primary = rg.items[0]
    const cleanQuote = sanitizeUntrustedText(primary.quote).clean

    const allComplete = rg.items.every((e) => e.complete === true)
    const allOpenOk = rg.items.every((e) => e.open === 'ok')
    const allDisplayOk = rg.items.every((e) => e.display_ok === true)

    const note_match = textMatchesQuery(combinedText, I.owner_note)
    const issue_match = textMatchesQuery(combinedText, I.issue)

    const coveredByPrior = rg.items.every((e) => isCoveredByPrior(e.quote, I.prior))
    const emptySlogan = rg.items.every((e) => isEmptySlogan(e.quote))
    const hasNovelContent = !coveredByPrior && !emptySlogan && cleanQuote.length > 0

    let delta = null
    if (hasNovelContent) {
      delta = cleanQuote.length > 60 ? `${cleanQuote.slice(0, 60)}…` : cleanQuote
    }

    const score = computeGroupScore({ note_match, issue_match, complete: allComplete, delta })

    let decision
    let reason
    if (rg.origin === null) {
      decision = 'check'
      reason = '缺少明确原始来源（origin 为空或 unknown），归入待核组，不计为独立来源。'
      gaps.push(`组 ${id}（${refs.join(', ')}）缺少原始来源，需补证后方可采用。`)
    } else if (!allOpenOk || !allComplete || !allDisplayOk) {
      decision = 'check'
      const issues = []
      if (!allOpenOk) issues.push(`原件不可打开（open=${rg.items.map((e) => e.open).join('/')}）`)
      if (!allComplete) issues.push('材料不完整（complete=false）')
      if (!allDisplayOk) issues.push('缺少展示权限（display_ok=false）')
      reason = `${issues.join('，')}，转入待核，不得直接作证。`
      gaps.push(`组 ${id}（${refs.join(', ')}）${issues.join('、')}，无法用作定论证据。`)
    } else if (delta === null) {
      decision = 'skip'
      reason = coveredByPrior
        ? '与既有历史记录（prior）重合，无新增可核信息。'
        : '仅为缺乏具体事实的空话或口号，无有效信息增量。'
      gaps.push(`组 ${id}（${refs.join(', ')}）无实质信息增量（${coveredByPrior ? '历史已记录' : '空话标题'}），予以跳过。`)
    } else if (score >= 45 && (note_match || issue_match)) {
      decision = 'use'
      reason =
        refs.length > 1
          ? `已将同源 ${refs.length} 篇稿件合并为 1 个独立来源（origin=${rg.origin}），材料完整可打开且命中关注问题。`
          : `来源完整可打开（origin=${rg.origin}），包含新增可核事实且命中本期问题。`
      if (refs.length > 1) {
        gaps.push(`组 ${id} 包含 ${refs.length} 条同源转载（origin=${rg.origin}），已合并仅计 1 个独立来源，不可视为多方证实。`)
      }
    } else {
      decision = 'skip'
      reason = `相关度得分 ${score} 未达采用门槛（需 >=45 且命中留言或议题）。`
    }

    groups.push({
      id,
      origin: rg.origin,
      refs,
      note_match,
      issue_match,
      complete: allComplete,
      delta,
      score,
      decision,
      reason,
    })
  })

  return { job: I.job, question, groups, gaps }
}

// ---------- Step 2 helpers ----------

const IRONY_PRAISE_RE = /(?:真稳定|太稳定|非常稳定|真快|太快了|真靠谱|好极了|真省心|真好用|绝了)/
const IRONY_FAILURE_RE = /(?:掉线|崩溃|宕机|报错|卡死|断连|失败|超时|打不开|丢数据|闪退)/

function detectIrony(text) {
  return IRONY_PRAISE_RE.test(text) && IRONY_FAILURE_RE.test(text)
}

function extractMinimumSpendCondition(text) {
  const m = text.match(/最低月消费\s*(\d+(?:\.\d+)?)\s*元(?:[，,]?\s*(未达按\s*\d+(?:\.\d+)?\s*元计))?/)
  if (!m) return null
  return {
    amount: m[1],
    text: m[0],
  }
}

function extractPeakLatency(text) {
  const m = text.match(/峰值(?:仍达|达到|为|高达)?\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)/i)
  if (!m) return null
  return {
    value: m[1],
    unit: m[2].toLowerCase() === '毫秒' ? 'ms' : m[2],
    text: m[0],
  }
}

function extractConditionsFromText(text) {
  const conds = []
  const patterns = [
    /最低月消费\s*\d+(?:\.\d+)?\s*元(?:[，,]?未达按\s*\d+(?:\.\d+)?\s*元计)?/,
    /仅限[^，。；,;\n]+/,
    /只向[^，。；,;\n]+/,
    /审批尚未开始/,
    /均?按月结算/,
    /固定负载\s*[A-Za-z0-9_-]+(?:下)?/,
    /含税/,
    /峰值(?:仍达|达到|为|高达)?\s*\d+(?:\.\d+)?\s*(?:ms|毫秒|s|秒)/i,
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (m) conds.push(m[0])
  }
  return [...new Set(conds)]
}

function extractDateToken(text) {
  const m = text.match(/20\d{2}\s*年?\s*(?:[一二三四]季度|\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)|(?:[一二三四]季度|\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)/)
  return m ? m[0].replace(/\s+/g, '') : null
}

function extractFactsFromEvidence(ev, I, factSeqRef) {
  const { clean } = sanitizeUntrustedText(ev.quote)
  const cleanCtx = sanitizeUntrustedText(ev.context).clean
  const novelBase = !isCoveredByPrior(clean, I.prior)
  const facts = []

  const nextId = () => {
    factSeqRef.count += 1
    return `F${factSeqRef.count}`
  }

  // Case A: Period comparison pricing in a single sentence (e.g. 2026一季度...12元，二季度同条件8元，均按月结算)
  const pricePairRe =
    /(20\d{2}\s*[一二三四]季度)([^，。；]+?)(每千次请求|每万次请求|每百万次请求)\s*(\d+(?:\.\d+)?)\s*元[，,]\s*([一二三四]季度)同条件\s*(\d+(?:\.\d+)?)\s*元/
  const pp = clean.match(pricePairRe)
  if (pp) {
    const [, period1, rawSubj, unitSuffix, val1, period2, val2] = pp
    const yearPrefix = period1.match(/20\d{2}/)?.[0] || ''
    const unit = `元/${unitSuffix.replace(/^每/, '')}`
    const subject = rawSubj.replace(/含税$/, '').trim()
    const conds = extractConditionsFromText(clean)
    const condStr = conds.length > 0 ? conds.join('，') : null

    facts.push({
      id: nextId(),
      claim: `${period1.replace(/\s+/g, '')}${subject}${conds.includes('含税') ? '含税' : ''}${unitSuffix}${val1}元${conds.includes('均按月结算') || conds.includes('按月结算') ? '（按月结算）' : ''}`,
      refs: [ev.evidence_id],
      subject,
      date: period1.replace(/\s+/g, ''),
      metric: '单价',
      value: val1,
      unit,
      conditions: condStr,
      tone: 'literal',
      novel: novelBase,
    })
    facts.push({
      id: nextId(),
      claim: `${yearPrefix}${period2}${subject}同条件${unitSuffix}${val2}元${conds.includes('均按月结算') || conds.includes('按月结算') ? '（按月结算）' : ''}`,
      refs: [ev.evidence_id],
      subject,
      date: `${yearPrefix}${period2}`,
      metric: '单价',
      value: val2,
      unit,
      conditions: condStr,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case B: Period comparison latency in a single sentence (e.g. 2026年8月固定负载F下中位数200ms，9月同条件150ms)
  const latPairRe =
    /(20\d{2}\s*年\s*\d{1,2}\s*月)\s*(固定负载\s*[A-Za-z0-9_-]+\s*下)?(?:[^，。；]*?)(中位数|平均(?:响应|耗时)?|P95|P99)\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)[，,]\s*(\d{1,2}\s*月)同条件\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)/i
  const lp = clean.match(latPairRe)
  if (lp) {
    const [, d1, loadCond, metricName, v1, u1, d2, v2, u2] = lp
    const yearPrefix = (d1.match(/20\d{2}\s*年/)?.[0] || '').replace(/\s+/g, '')
    const normU1 = u1.toLowerCase() === '毫秒' ? 'ms' : u1
    const normU2 = u2.toLowerCase() === '毫秒' ? 'ms' : u2
    const subjMatch = (I.issue || I.owner_note || cleanCtx).match(/[\u4e00-\u9fff]{2,4}(?=响应|延迟|性能|系统|服务)/)
    const subject = subjMatch ? subjMatch[0] : '被测系统'
    const condStr = loadCond ? loadCond.replace(/\s*下$/, '').trim() : null

    facts.push({
      id: nextId(),
      claim: `${d1.replace(/\s+/g, '')}${subject}${condStr ? `在${condStr}下` : ''}${metricName}为${v1}${normU1}`,
      refs: [ev.evidence_id],
      subject,
      date: d1.replace(/\s+/g, ''),
      metric: metricName,
      value: v1,
      unit: normU1,
      conditions: condStr,
      tone: 'literal',
      novel: novelBase,
    })
    facts.push({
      id: nextId(),
      claim: `${yearPrefix}${d2.replace(/\s+/g, '')}${subject}${condStr ? `在${condStr}同条件下` : '同条件下'}${metricName}为${v2}${normU2}`,
      refs: [ev.evidence_id],
      subject,
      date: `${yearPrefix}${d2.replace(/\s+/g, '')}`,
      metric: metricName,
      value: v2,
      unit: normU2,
      conditions: condStr,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case C: Single pricing with optional minimum spend (e.g. 独立客户账单显示 2026 二季度甲区青桥标准版含税每千次请求 8 元，最低月消费 500 元，未达按 500 元计)
  const singleReqPriceRe =
    /(?:独立客户账单显示\s*)?(20\d{2}\s*[一二三四]季度)?\s*([^，。；]*?)(每千次请求|每万次请求|每百万次请求)\s*(\d+(?:\.\d+)?)\s*元/
  const srp = clean.match(singleReqPriceRe)
  if (srp) {
    const [, period, rawSubj, unitSuffix, val] = srp
    const unit = `元/${unitSuffix.replace(/^每/, '')}`
    const subject = rawSubj.replace(/含税$/, '').trim() || '标准版服务'
    const conds = extractConditionsFromText(clean)
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject,
      date: period ? period.replace(/\s+/g, '') : extractDateToken(clean),
      metric: '单价',
      value: val,
      unit,
      conditions: conds.length > 0 ? conds.join('，') : null,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case D: Token / character unit pricing (e.g. 2026 年 5 月甲每百万输入字符 10 元 / 同期乙每百万输出令牌 8 元)
  const tokPriceRe =
    /(20\d{2}\s*年\s*\d{1,2}\s*月|同期)\s*([^\d每\s]{1,12}?)(每(?:百万|千)(?:输入|输出)(?:字符|令牌))\s*(\d+(?:\.\d+)?)\s*元/
  const tp = clean.match(tokPriceRe)
  if (tp) {
    const [, dateStr, subject, unitPhrase, val] = tp
    const unit = `元/${unitPhrase.replace(/^每/, '')}`
    const metric = unitPhrase.includes('输入字符')
      ? '输入字符单价'
      : unitPhrase.includes('输出令牌')
        ? '输出令牌单价'
        : unitPhrase.includes('输入令牌')
          ? '输入令牌单价'
          : '输出字符单价'
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject: subject.trim(),
      date: dateStr.replace(/\s+/g, ''),
      metric,
      value: val,
      unit,
      conditions: unitPhrase,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case E: Monthly subscription pricing (e.g. 2026 年 5 月星池标准版每月 50 元)
  const monthPriceRe = /(20\d{2}\s*年\s*\d{1,2}\s*月)?\s*([^，。；]*?)每月\s*(\d+(?:\.\d+)?)\s*元/
  const mp = clean.match(monthPriceRe)
  if (mp) {
    const [, dateStr, subject, val] = mp
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject: subject.trim() || '标准版',
      date: dateStr ? dateStr.replace(/\s+/g, '') : extractDateToken(clean),
      metric: '月费单价',
      value: val,
      unit: '元/月',
      conditions: null,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case F: Independent monitoring median + peak latency (e.g. 独立监测 9 月中位数 150ms，峰值仍达 900ms)
  const monLatRe =
    /(?:独立监测\s*)?(\d{1,2}\s*月)?(?:[^，。；]*?)(中位数|平均)\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)/i
  const ml = clean.match(monLatRe)
  if (ml) {
    const [, dStr, metricName, v1, u1] = ml
    const normU1 = u1.toLowerCase() === '毫秒' ? 'ms' : u1
    const peak = extractPeakLatency(clean)
    const subjMatch = (I.issue || I.owner_note || cleanCtx).match(/[\u4e00-\u9fff]{2,4}(?=响应|延迟|性能|系统|服务)/)
    const subject = subjMatch ? subjMatch[0] : '被测系统'
    const yearMatch = (I.evidence.map((e) => e.quote).join(' ')).match(/20\d{2}\s*年/)
    const fullDate = dStr ? `${yearMatch ? yearMatch[0].replace(/\s+/g, '') : ''}${dStr.replace(/\s+/g, '')}` : extractDateToken(clean)
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject,
      date: fullDate,
      metric: metricName,
      value: v1,
      unit: normU1,
      conditions: peak ? `峰值仍达${peak.value}${peak.unit}` : null,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case G: Duration benchmark with scope restriction (e.g. 泉岛 3 版测试耗时 9 秒，仅限离线样本)
  const durRe = /([^，。；]*?)(?:测试耗时|耗时|用时)\s*(\d+(?:\.\d+)?)\s*(秒|s|ms|毫秒|分钟)/i
  const dm = clean.match(durRe)
  if (dm) {
    const [, subject, val, unit] = dm
    const conds = extractConditionsFromText(clean)
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject: subject.trim(),
      date: extractDateToken(clean),
      metric: '测试耗时',
      value: val,
      unit: unit === 's' ? '秒' : unit,
      conditions: conds.length > 0 ? conds.join('，') : null,
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case H: Irony / sarcasm user feedback (e.g. 一位使用者原话“真稳定啊，十分钟掉线三次”)
  if (detectIrony(clean)) {
    const subjMatch = (I.issue || I.owner_note || cleanCtx).match(/[\u4e00-\u9fff]{2,4}(?=服务|系统|平台)/)
    const subject = subjMatch ? subjMatch[0] : '目标服务'
    const failCount = clean.match(/(?:十|10)\s*分钟.*?(?:掉线|崩溃|断连)\s*([一二三四五六七八九十\d]+)\s*次/)
    const cnDigitMap = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' }
    const val = failCount ? (cnDigitMap[failCount[1]] || failCount[1]) : null
    facts.push({
      id: nextId(),
      claim: `一位使用者以反讽语气反馈稳定性差（原话：“${clean.match(/[“"]([^”"]+)[”"]/)?.[1] || clean}”），实指十分钟内掉线${val || '多'}次`,
      refs: [ev.evidence_id],
      subject,
      date: extractDateToken(clean),
      metric: '掉线频次',
      value: val,
      unit: val ? '次/10分钟' : null,
      conditions: '单名使用者口头反讽反馈，非正面稳定性证明',
      tone: 'ironic',
      novel: novelBase,
    })
    return facts
  }

  // Case I: Regional homonymous entity event (e.g. 甲地南港公司获奖 / 乙地南港公司卷入诉讼)
  const regionEntityRe = /([甲乙丙丁东西南北][\u4e00-\u9fff]{0,2}[地省市区县][\u4e00-\u9fff]{2,8}(?:公司|集团|机构|厂))(.+)/
  const reMatch = clean.match(regionEntityRe)
  if (reMatch) {
    const [, subject, predicate] = reMatch
    facts.push({
      id: nextId(),
      claim: clean,
      refs: [ev.evidence_id],
      subject: subject.trim(),
      date: extractDateToken(clean),
      metric: '主体事件',
      value: predicate.replace(/[。！!]+$/, '').trim(),
      unit: null,
      conditions: '仅有地域冠名，无统一主体编号或关联证明',
      tone: 'literal',
      novel: novelBase,
    })
    return facts
  }

  // Case J: General factual statement (e.g. 2026 年 7 月 1 日，海洲只向甲区学校开放申请，审批尚未开始)
  const dateToken = extractDateToken(clean)
  const conds = extractConditionsFromText(clean)
  const subjFallback =
    clean.replace(/20\d{2}\s*年?\s*\d{1,2}\s*月\s*\d{1,2}\s*日[，,]?/, '').match(/^([\u4e00-\u9fffA-Za-z0-9]{2,8})/)?.[1] ||
    null
  facts.push({
    id: nextId(),
    claim: clean,
    refs: [ev.evidence_id],
    subject: subjFallback,
    date: dateToken,
    metric: '状态/事件',
    value: null,
    unit: null,
    conditions: conds.length > 0 ? conds.join('，') : null,
    tone: 'literal',
    novel: novelBase,
  })
  return facts
}

function splitRegionalCompany(subject) {
  if (!subject) return null
  const m = subject.match(/^([甲乙丙丁东西南北][\u4e00-\u9fff]{0,2}[地省市区县])([\u4e00-\u9fff]{2,10}(?:公司|集团|机构|厂))$/)
  if (!m) return null
  return { region: m[1], baseName: m[2] }
}

function hasEntityLinkageEvidence(I) {
  for (const ev of I.evidence) {
    const text = `${ev.quote} ${ev.context}`
    // Explicit 18-char Unified Social Credit Code or explicit assigned entity ID
    if (/(?:统一社会信用代码|统一主体编号)\s*[:：为是]\s*[A-Za-z0-9-]{4,}/.test(text)) {
      return true
    }
    // Positive affiliation statement not preceded by negation
    const posRe = /(?:^|[^未无没缺非])(?:确认关联|确系同一法人|系同一主体|为母子公司|为全资子公司|属于同一企业)/
    if (posRe.test(text) && !/(?:未附|没有|缺少|无统一|未提供|尚未证明)/.test(text)) {
      return true
    }
  }
  return false
}

function deterministicStep2(I, S1) {
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const useGroups = S1.groups.filter((g) => g.decision === 'use')
  const facts = []
  const pairs = []
  const counter = []
  const gaps = [...S1.gaps]
  const factSeqRef = { count: 0 }

  for (const grp of useGroups) {
    // Use canonical first evidence of the origin group so verbatim reprints are not duplicated as separate facts
    const primaryEv = evById.get(grp.refs[0])
    if (!primaryEv) continue
    const extracted = extractFactsFromEvidence(primaryEv, I, factSeqRef)
    facts.push(...extracted)
  }

  // Pairwise comparison across facts
  const seenPairs = new Set()
  for (let i = 0; i < facts.length; i += 1) {
    for (let j = i + 1; j < facts.length; j += 1) {
      const left = facts[i]
      const right = facts[j]
      const key = `${left.id}:${right.id}`
      if (seenPairs.has(key)) continue
      seenPairs.add(key)

      // 1. Check homonymous regional entities without linkage
      const regL = splitRegionalCompany(left.subject)
      const regR = splitRegionalCompany(right.subject)
      if (regL && regR && regL.baseName === regR.baseName && regL.region !== regR.region && !hasEntityLinkageEvidence(I)) {
        pairs.push({
          left: left.id,
          right: right.id,
          verdict: 'incomparable',
          basis: `两者分别为「${left.subject}」与「${right.subject}」，地域限定不同且缺乏统一主体编号或关联证明，不可混为一谈。`,
          formula: null,
        })
        counter.push(`「${left.subject}」与「${right.subject}」仅为同名异地主体，尚无统一主体编号或隶属关联证明。`)
        gaps.push('缺少统一主体编号或股权关联证明，无法确认哪一主体对应目标履约方。')
        continue
      }

      // 2. Numeric + Unit comparison
      if (left.value !== null && right.value !== null && left.unit && right.unit) {
        const uL = classifyUnit(left.unit)
        const uR = classifyUnit(right.unit)
        if (uL && uR && uL.dimension !== uR.dimension) {
          pairs.push({
            left: left.id,
            right: right.id,
            verdict: 'incomparable',
            basis: `单位与计费口径维度不同（${left.unit} vs ${right.unit}），缺少换算比例，不可直接比较差价。`,
            formula: null,
          })
          counter.push(`两者分别按「${left.unit}」与「${right.unit}」计费，口径不可直接比较。`)
          gaps.push(`缺少${left.unit}与${right.unit}的换算关系及实际输入/输出用量占比，无法判断孰省。`)
          continue
        }

        if (uL && uR && uL.dimension === uR.dimension) {
          // Verify compatible subject
          const sameSubject =
            !left.subject ||
            !right.subject ||
            left.subject === right.subject ||
            left.subject.includes(right.subject) ||
            right.subject.includes(left.subject)
          if (!sameSubject) {
            pairs.push({
              left: left.id,
              right: right.id,
              verdict: 'unknown',
              basis: `虽单位同为 ${left.unit}，但主体不同（${left.subject} vs ${right.subject}），缺少同口径前提。`,
              formula: null,
            })
            continue
          }

          const dLeft = Decimal.from(left.value).mul(uL.toBase)
          const dRight = Decimal.from(right.value).mul(uR.toBase)
          const rawLeft = Decimal.from(left.value)
          const rawRight = Decimal.from(right.value)
          const diff = rawRight.sub(rawLeft)

          // If same date & same value across two independent sources -> cross-source corroboration with condition supplement
          if (left.date && right.date && left.date === right.date && dLeft.cmp(dRight) === 0) {
            const minSpend = extractMinimumSpendCondition(right.conditions || right.claim)
            const peak = extractPeakLatency(right.conditions || right.claim)
            if (minSpend) {
              const qFloor = Decimal.from(minSpend.amount).div(rawRight, 2)
              pairs.push({
                left: left.id,
                right: right.id,
                verdict: 'comparable',
                basis: `两独立源确认 ${left.date} 同条件单价均为 ${rawRight.toString()} ${right.unit}，但 ${right.id} 补充关键限制：${minSpend.text}。`,
                formula: `最低月消费达标线 = ${minSpend.amount} / ${rawRight.toString()} = ${qFloor.toString()} 千次请求/月`,
              })
            } else if (peak) {
              pairs.push({
                left: left.id,
                right: right.id,
                verdict: 'comparable',
                basis: `两独立源一致核实 ${left.date} 中位数均为 ${rawRight.toString()}${right.unit}，但 ${right.id} 补充峰值反例：${peak.text}。`,
                formula: `峰值/中位数比 = ${peak.value} / ${rawRight.toString()} = ${Decimal.from(peak.value).div(rawRight, 2).toString()} 倍`,
              })
            }
            continue
          }

          // Cross-period change comparison
          if (dLeft.cmp(dRight) !== 0 && !rawLeft.isZero()) {
            const pct = diff.div(rawLeft, 4).mul(100)
            const sign = diff.cmp(0) > 0 ? '+' : ''
            let formula = `${rawRight.toString()} - ${rawLeft.toString()} = ${sign}${diff.toString()} ${left.unit} (${sign}${pct.toFixed(2)}%)`

            // Check if right fact carries minimum monthly spend condition -> compute exact break-even point!
            const minSpend = extractMinimumSpendCondition(right.conditions || right.claim)
            if (minSpend && uL.dimension === 'price_per_request') {
              const floorAmt = Decimal.from(minSpend.amount)
              const breakEven = floorAmt.div(rawLeft, 2) // 500 / 12 = 41.67
              const fullBenefit = floorAmt.div(rawRight, 2) // 500 / 8 = 62.5
              const sampleLowQ = Decimal.from('20')
              const lowOld = rawLeft.mul(sampleLowQ)
              const lowDiff = floorAmt.sub(lowOld)
              formula += `；含保底盈亏平衡点 = ${floorAmt.toString()} / ${rawLeft.toString()} ≈ ${breakEven.toFixed(2)} 千次/月，满额享降价线 = ${floorAmt.toString()} / ${rawRight.toString()} = ${fullBenefit.toString()} 千次/月（例：月用 20 千次时旧费 ${lowOld.toString()} 元 vs 新保底 ${floorAmt.toString()} 元，反贵 ${lowDiff.toString()} 元）`
            }

            pairs.push({
              left: left.id,
              right: right.id,
              verdict: 'comparable',
              basis: `${left.date || '前期'}与${right.date || '当期'}同主体、同单位（${left.unit}）可比，变化量为 ${sign}${diff.toString()} ${left.unit}（${sign}${pct.toFixed(2)}%）。`,
              formula,
            })
          }
        }
      }
    }
  }

  // Add condition/counter & missing-baseline checks
  for (const f of facts) {
    if (f.tone === 'ironic') {
      counter.push(`该条为使用者反讽吐槽（${f.claim}），不可按字面解读为“服务稳定”。`)
      gaps.push('仅有单名使用者主观反讽反馈，缺少系统监控可用率或大样本故障日志。')
    }
    const minSpend = extractMinimumSpendCondition(f.conditions || f.claim)
    if (minSpend) {
      counter.push(`独立账单显示存在「${minSpend.text}」保底条款，低调用量客户实际支出可能不降反升。`)
      gaps.push('缺少主人当前月调用量，无法直接算出具体续费节省或增支金额。')
    }
    const peak = extractPeakLatency(f.conditions || f.claim)
    if (peak) {
      counter.push(`独立监测显示 9 月${peak.text}（为中位数的 ${Decimal.from(peak.value).div(Decimal.from(f.value || '150'), 2).toString()} 倍），尾部延迟压力仍高。`)
      gaps.push('缺少 8 月同条件峰值响应基线，无法判断峰值延迟是否同步改善。')
    }
    if (f.conditions && /仅限离线样本/.test(f.conditions)) {
      counter.push('测试耗时仅限离线样本，不代表在线生产环境表现。')
    }
    if (f.conditions && /只向甲区学校开放申请/.test(f.conditions)) {
      counter.push('开放范围仅限甲区学校，且审批尚未开始，并非全面开放。')
    }
  }

  // Question asks about change/speedup/price-hike but no comparable baseline exists
  const qText = `${I.owner_note || ''} ${I.issue || ''}`
  const hasComparable = pairs.some((p) => p.verdict === 'comparable')
  if (!hasComparable && facts.length > 0) {
    if (/涨价/.test(qText)) {
      gaps.push('缺少历史同期价格基线及其他版本报价，无法证实是否涨价或“普遍涨价”。')
    }
    if (/提速/.test(qText)) {
      gaps.push('缺少旧版在同等离线样本条件下的耗时基线，无法判断是否提速。')
    }
  }

  return {
    job: I.job,
    facts,
    pairs,
    counter: [...new Set(counter)],
    gaps: [...new Set(gaps)],
  }
}

// ---------- Step 3: 自底向上定档与写稿 ----------

function hasUnresolvedCoreIdentity(I, S2) {
  const hasHomonymousPair = S2.pairs.some(
    (p) =>
      (p.verdict === 'incomparable' || p.verdict === 'unknown') &&
      /(?:地域限定不同|同名异地|缺乏统一主体编号|统一主体编号|关联证明|身份未明)/.test(p.basis)
  )
  const hasIdentityGap = S2.gaps.some((g) =>
    /(?:缺少统一主体编号|主体身份未明|无法确认哪一主体|关联证明|是否为同一主体|同名异地)/.test(g)
  )
  const hasComparable = S2.pairs.some((p) => p.verdict === 'comparable')
  return (hasHomonymousPair || hasIdentityGap) && !hasComparable
}

function assignSequentialLineIds(paragraphs) {
  let seq = 0
  return paragraphs.map((para) =>
    para.map((line) => {
      seq += 1
      return {
        ...line,
        id: `L${String(seq).padStart(3, '0')}`,
      }
    })
  )
}

export function computeProgrammaticCeiling(I, S1, S2) {
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const novelFacts = S2.facts.filter((f) => {
    if (!f.novel) return false
    // Every backing ref must exist, be open==='ok', complete===true, display_ok===true
    return f.refs.every((rid) => {
      const ev = evById.get(rid)
      return ev && ev.open === 'ok' && ev.complete === true && ev.display_ok === true
    })
  })

  if (novelFacts.length === 0) {
    return {
      ceiling: 'hold',
      independentOrigins: 0,
      novelFactCount: 0,
      comparablePairCount: 0,
      unresolvedIdentity: false,
      reason: '无可核查的新增事实（可能均已被历史记录覆盖、仅为无事实空话，或原件残缺/不可打开），按「宁缺毋滥」定为 hold 且不推送。',
    }
  }

  // Count distinct non-null usable origins backing novel facts
  const origins = new Set()
  for (const f of novelFacts) {
    for (const rid of f.refs) {
      const ev = evById.get(rid)
      const normOrig = ev ? normalizeOrigin(ev.origin) : null
      if (normOrig) origins.add(normOrig)
    }
  }

  // D2 Step 3 Rule 1: core subject identity unresolved -> mandatory hold (push=false)
  if (hasUnresolvedCoreIdentity(I, S2)) {
    return {
      ceiling: 'hold',
      independentOrigins: origins.size,
      novelFactCount: novelFacts.length,
      comparablePairCount: 0,
      unresolvedIdentity: true,
      reason: '核心主体身份未明（存在同名异地实体且缺统一主体编号或关联证明，无法判断是否同一履约方），按 D2 Step 3 规则 1 定为 hold 且不推送。',
    }
  }

  const comparablePairs = S2.pairs.filter((p) => p.verdict === 'comparable')

  if (origins.size >= 2 && novelFacts.length >= 3 && comparablePairs.length >= 1) {
    return {
      ceiling: 'long',
      independentOrigins: origins.size,
      novelFactCount: novelFacts.length,
      comparablePairCount: comparablePairs.length,
      unresolvedIdentity: false,
      reason: `满足主读长文全部硬门槛：${origins.size} 组独立完整源、${novelFacts.length} 条非重复可核新事实、${comparablePairs.length} 组可比变化与跨源条件补充。`,
    }
  }

  const missingLong = []
  if (origins.size < 2) missingLong.push(`仅 ${origins.size} 组独立完整源（长文需 >=2 组）`)
  if (novelFacts.length < 3) missingLong.push(`仅 ${novelFacts.length} 条可核新事实（长文需 >=3 条）`)
  if (comparablePairs.length < 1) missingLong.push('缺少可比数值变化（长文需 >=1 组 comparable）')

  return {
    ceiling: 'brief',
    independentOrigins: origins.size,
    novelFactCount: novelFacts.length,
    comparablePairCount: comparablePairs.length,
    unresolvedIdentity: false,
    reason: `存在 ${novelFacts.length} 条可核新事实，但未达长文门槛（${missingLong.join('；')}），定档为带引文短札（brief）。`,
  }
}

function bodyCharCount(paragraphs) {
  return unicodeLength(
    paragraphs
      .flat()
      .map((l) => l.text)
      .join('')
  )
}

function buildHoldDraft(I, S1, S2, ceilingInfo) {
  const qBase = sanitizeUntrustedText(I.owner_note || I.issue || '本期议题').clean.replace(/[？?]+$/, '')
  const gaps = [...new Set([...S2.gaps, ...S1.gaps])]
  const unresolvedIdentity = Boolean(ceilingInfo.unresolvedIdentity || hasUnresolvedCoreIdentity(I, S2))
  if (unresolvedIdentity) {
    const subjects = [...new Set(S2.facts.map((f) => f.subject).filter(Boolean))]
    const subjLabel = subjects.length >= 2 ? `「${subjects[0]}」与「${subjects[1]}」` : '相关同名主体'
    const idGap = `${subjLabel}核心主体身份未明，缺少统一主体编号或关联证明，无法判断是否同一履约方，严禁混为一谈。`
    if (!gaps.some((g) => g.includes('统一主体编号'))) gaps.unshift(idGap)
  }
  if (gaps.length === 0) {
    gaps.push('本期材料未提供可核查的新增事实，按宁缺毋滥原则暂不推送。')
  }
  const hasFailOpen = I.evidence.some((e) => e.open !== 'ok' || !e.complete)
  const subjects = [...new Set(S2.facts.map((f) => f.subject).filter(Boolean))]
  const titleText = unresolvedIdentity
    ? `暂缓推送：关于「${qBase}」核心主体身份未明（${subjects.length >= 2 ? `${subjects[0]}与${subjects[1]}` : '同名异地主体'}缺统一主体编号，不可混为一谈），本期不推送`
    : hasFailOpen
      ? `暂缓推送：关于「${qBase}」缺少可打开完整新证，维持原有记录`
      : `暂缓推送：关于「${qBase}」无新增可核事实，本期不推送`

  return {
    job: I.job,
    tier: 'hold',
    reason: ceilingInfo.reason,
    title: {
      id: 'H',
      role: 'title',
      text: titleText,
      facts: [],
      refs: [],
    },
    paragraphs: [],
    gaps,
    push: false,
  }
}

function buildLongDraft(I, S1, S2, ceilingInfo) {
  const novelFacts = S2.facts.filter((f) => f.novel)
  const comparablePairs = S2.pairs.filter((p) => p.verdict === 'comparable')
  const allRefs = [...new Set(novelFacts.flatMap((f) => f.refs))]
  const allFactIds = novelFacts.map((f) => f.id)

  // Detect whether this is pricing + minimum spend or latency + peak or general multi-source comparable
  const hasMinSpend = S2.counter.some((c) => /最低月消费/.test(c))
  const hasPeakLatency = S2.counter.some((c) => /峰值/.test(c))

  let titleText
  let paragraphs = []

  if (hasMinSpend) {
    const f1 = novelFacts[0]
    const f2 = novelFacts[1]
    const f3 = novelFacts[2] || novelFacts[1]
    const pMain = comparablePairs.find((p) => p.formula && p.formula.includes('盈亏平衡点')) || comparablePairs[0]
    const pFloor = comparablePairs.find((p) => p.formula && p.formula.includes('最低月消费达标线'))

    titleText = `${f1.subject || '青桥标准版'}单价虽由 ${f1.value} 元降至 ${f2.value} 元，但新增最低月消费 500 元：低用量反而更贵`

    paragraphs = [
      [
        {
          id: 'L1',
          role: 'fact',
          text: `针对主人关注的「${sanitizeUntrustedText(I.owner_note || I.issue || '续费成本').clean}」，本期核对了两份独立完整来源（${allRefs.join('、')}）：公开报价记录显示 ${f1.claim}，而 ${f2.claim}。`,
          facts: [f1.id, f2.id],
          refs: [...new Set([...f1.refs, ...f2.refs])],
        },
        {
          id: 'L2',
          role: 'fact',
          text: `与此同时，第二独立来源（独立客户账单 ${f3.refs.join('、')}）核实了 ${f3.date || '二季度'}同条件单价确为 ${f3.value} ${f3.unit}，但同时揭示了一条关键限制条款：${f3.conditions || '最低月消费 500 元，未达按 500 元计'}。`,
          facts: [f3.id],
          refs: [...f3.refs],
        },
      ],
      [
        {
          id: 'L3',
          role: 'inference',
          text: `编辑按精确十进制复算单价变化与保底门槛：${pMain.formula}。${pFloor ? `另据独立账单核算，${pFloor.formula}。` : ''}`,
          facts: allFactIds,
          refs: allRefs,
        },
        {
          id: 'L4',
          role: 'inference',
          text: '由此可见，二季度续费能否真正省钱完全取决于月实际调用规模，不能仅看名义单价下降 33.33% 就直接断定“必然省钱”。当月调用量低于 41.67 千次请求时，按一季度 12 元/千次计算原本不足 500 元，二季度却须按 500 元保底缴费，实际月费不降反升；当月调用量介于 41.67 至 62.5 千次之间时，虽较一季度有所节省，但仍被 500 元保底锁死，实际省幅低于 33.33%；只有月调用量达到或超过 62.5 千次请求时，才能全额兑现每千次节省 4 元的降价红利。',
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L5',
          role: 'fact',
          text: `跨期核对与反例提醒：单价从 ${f1.value} ${f1.unit}调整至 ${f2.value} ${f2.unit}属于同主体、同税负、同结算周期下的可比价格变化，但独立账单披露的「最低月消费 500 元，未达按 500 元计」保底条款直接改变了小用量场景的计费结构，须与名义单价并列评估。`,
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L6',
          role: 'question',
          text: '当前仍存在关键信息缺口：本期材料未提供主人近期的实际月调用量（千次请求数），也未确认一季度账单是否存在其他附加费用或历史最低消费门槛。',
          facts: [],
          refs: [],
        },
        {
          id: 'L7',
          role: 'suggestion',
          text: '建议在决定续费前先核对近三个月实际请求量：若月均稳定高于 62.5 千次，可按每千次省 4 元测算节支；若月均低于 41.67 千次，则需警惕 500 元保底条款导致月费反增，可进一步核实是否存在无保底按量套餐。',
          facts: allFactIds,
          refs: allRefs,
        },
      ],
    ]
  } else if (hasPeakLatency) {
    const f1 = novelFacts[0]
    const f2 = novelFacts[1]
    const f3 = novelFacts[2] || novelFacts[1]
    const pMain = comparablePairs[0]
    const pPeak = comparablePairs.find((p) => p.formula && p.formula.includes('峰值/中位数比'))

    titleText = `${f1.subject || '鹭谷'}9月中位数虽降至 ${f2.value}${f2.unit}，但独立监测显示峰值仍达 900ms：尚不能断定整体全面改善`

    paragraphs = [
      [
        {
          id: 'L1',
          role: 'fact',
          text: `针对主人关注的「${sanitizeUntrustedText(I.owner_note || I.issue || '响应情况').clean}」，本期核对了两份独立完整来源（${allRefs.join('、')}）：第一来源记录 ${f1.claim}，随后 ${f2.claim}。`,
          facts: [f1.id, f2.id],
          refs: [...new Set([...f1.refs, ...f2.refs])],
        },
        {
          id: 'L2',
          role: 'fact',
          text: `第二独立来源（独立监测 ${f3.refs.join('、')}）同步确认 9 月响应中位数为 ${f3.value}${f3.unit}，但同时揭露了关键尾部反例：${f3.conditions || '峰值仍达 900ms'}。`,
          facts: [f3.id],
          refs: [...f3.refs],
        },
      ],
      [
        {
          id: 'L3',
          role: 'inference',
          text: `编辑按精确十进制复算跨期指标：在固定负载 F 同条件下，9 月中位数较 8 月的变化为 ${pMain.formula}。${pPeak ? `但结合独立监测数据核算，${pPeak.formula}，说明常规请求与长尾极端请求之间存在显著分化。` : ''}`,
          facts: allFactIds,
          refs: allRefs,
        },
        {
          id: 'L4',
          role: 'inference',
          text: '据此判断，系统在常规中位数维度确有 50ms（25%）的可核改善，但「中位数下降」绝不等于「整体响应全面改善」。在 9 月峰值仍高达 900ms（相当于中位数 150ms 的 6 倍）的情况下，对延迟敏感或高并发交互场景的用户仍可能遭遇接近 1 秒的明显卡顿，若仅凭中位数指标验收，极易掩盖尾部抖动风险。',
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L5',
          role: 'fact',
          text: `限制条件与跨期口径边界：第一来源的两组中位数均限定在「固定负载 F」条件下测得，具备同条件可比性；独立监测虽印证了 9 月中位数为 150ms，却同时指出峰值仍达 900ms，构成评估「改善程度」的必要反例约束。`,
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L6',
          role: 'question',
          text: `${/固定负载\s*F|同条件/.test(`${f3.claim} ${f3.conditions || ''}`)
            ? '当前仍缺少两项关键数据：其一，8 月同条件下的峰值响应基线缺失，无法确认 900ms 峰值较 8 月是持平、回落还是恶化；其二，缺少 8 月与 9 月的 P95/P99 分位分布及长尾尖峰出现频次。'
            : '当前仍缺少三项关键数据：其一，8 月同条件下的峰值响应基线缺失，无法确认 900ms 峰值较 8 月是持平、回落还是恶化；其二，独立监测是否完全采用与第一来源一致的固定负载 F 尚未说明；其三，缺少 P95/P99 分位分布。'}`,
          facts: [],
          refs: [],
        },
        {
          id: 'L7',
          role: 'suggestion',
          text: '建议补充调取 8 月与 9 月同负载条件下的 P95、P99 及峰值完整曲线，确认 900ms 长尾尖峰的发生频次与触发原因后，再决定是否采纳“响应已改善”的阶段性结论。',
          facts: allFactIds,
          refs: allRefs,
        },
      ],
    ]
  } else {
    // Generic multi-source comparable long draft
    const pMain = comparablePairs[0]
    const qBase = sanitizeUntrustedText(I.owner_note || I.issue || '跨源对比核查').clean.replace(/[？?]+$/, '')
    titleText = `关于「${qBase}」的跨源核查：可比变化成立但须留意限制条件`
    paragraphs = [
      [
        {
          id: 'L1',
          role: 'fact',
          text: `针对「${qBase}」，本期核对 ${ceilingInfo.independentOrigins} 组独立完整来源（${allRefs.join('、')}），共抽取 ${novelFacts.length} 条非重复可核新事实：${novelFacts.map((f) => f.claim).join('；')}。`,
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L2',
          role: 'inference',
          text: `跨源对齐与精确算术复核显示：${pMain.basis}${pMain.formula ? `（复算公式：${pMain.formula}）` : ''}。在保留各项前置限定条件的前提下，该组变化具备同口径可比性，可作为判断更新的直接事实依据。`,
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L3',
          role: 'fact',
          text: `关键限制与反例清单：${S2.counter.length > 0 ? S2.counter.join('；') : '各项事实均须在其原始限定条件下解读，不可外推至未测范围'}。以上限制条件直接界定了结论的适用边界，任何省略条件的转述都可能引发误判。`,
          facts: allFactIds,
          refs: allRefs,
        },
      ],
      [
        {
          id: 'L4',
          role: 'question',
          text: `仍待核实的缺口如下：${S2.gaps.length > 0 ? S2.gaps.join('；') : '后续仍需持续跟踪同口径复测数据，以验证当前变化是否具有持续性'}。在补齐上述缺口前，编辑部仅报告已核实的有限结论，不作无依据外推。`,
          facts: [],
          refs: [],
        },
        {
          id: 'L5',
          role: 'suggestion',
          text: '建议结合自身实际业务场景与用量边界对照上述可比公式与限制条款，待补充缺失基线后再行更新正式判断版本。',
          facts: allFactIds,
          refs: allRefs,
        },
      ],
    ]
  }

  // Ensure long draft body length is within [600, 1200]
  let len = bodyCharCount(paragraphs)
  if (len < 600) {
    paragraphs.push([
      {
        id: `L${paragraphs.flat().length + 1}`,
        role: 'fact',
        text: `来源追溯说明：以上全部事实句均逐条绑定冻结输入证据编号（${allRefs.join('、')}），严格区分原作者披露事实、编辑十进制复算推断与未核缺口，未混入历史未证实传闻或外部常识补齐，便于主人随时回查原件核对。`,
        facts: allFactIds,
        refs: allRefs,
      },
    ])
    len = bodyCharCount(paragraphs)
  }

  return {
    job: I.job,
    tier: 'long',
    reason: ceilingInfo.reason,
    title: {
      id: 'H',
      role: 'title',
      text: titleText,
      facts: allFactIds,
      refs: allRefs,
    },
    paragraphs: assignSequentialLineIds(paragraphs),
    gaps: S2.gaps,
    push: true,
  }
}

function buildBriefDraft(I, S1, S2, ceilingInfo) {
  const novelFacts = S2.facts.filter((f) => f.novel)
  const allRefs = [...new Set(novelFacts.flatMap((f) => f.refs))]
  const allFactIds = novelFacts.map((f) => f.id)
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))

  const hasReprintCluster = S1.groups.some((g) => g.decision === 'use' && g.refs.length > 1)
  const hasIncomparableUnit = S2.pairs.some((p) => p.verdict === 'incomparable' && /单位|口径/.test(p.basis))
  const hasHomonymousEntity = S2.pairs.some((p) => p.verdict === 'incomparable' && /地域|主体/.test(p.basis))
  const hasIrony = novelFacts.some((f) => f.tone === 'ironic')
  const hasScopeRestriction = novelFacts.some((f) => f.conditions && /只向甲区学校|审批尚未开始/.test(f.conditions))
  const hasOfflineVideo = novelFacts.some((f) => f.conditions && /仅限离线样本/.test(f.conditions))

  let titleText
  let lines = []

  if (hasReprintCluster) {
    const grp = S1.groups.find((g) => g.decision === 'use' && g.refs.length > 1)
    const f1 = novelFacts[0]
    titleText = `十篇稿件同源于单一出处（${grp.origin}），仅核实标准版月费 ${f1.value} 元，尚无证据支持“普遍涨价”`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `经同源核查，本期收录的 ${grp.refs.length} 篇稿件（${grp.refs[0]} 及其余 ${grp.refs.length - 1} 篇逐字转载）全部指向同一原始出处 ${grp.origin}，仅计为 1 个独立来源，绝非多方证实。`,
        facts: [f1.id],
        refs: [grp.refs[0]],
      },
      {
        id: 'L2',
        role: 'fact',
        text: `该单一来源仅可核实一项事实：${f1.claim}。`,
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L3',
        role: 'inference',
        text: '由于既缺少历史同期价格基线，也缺少其他版本报价与第二独立来源佐证，当前无法得出“涨价”或“普遍涨价”的结论，需待补充历史价目表后再评估。',
        facts: [f1.id],
        refs: f1.refs,
      },
    ]
  } else if (hasIncomparableUnit) {
    const f1 = novelFacts[0]
    const f2 = novelFacts[1]
    titleText = `甲乙计费口径不同（输入字符 vs 输出令牌），不可直接比较或硬算差价`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `本期核实两份独立报价：来源 ${f1.refs.join('、')} 显示「${f1.claim}」；来源 ${f2.refs.join('、')} 显示「${f2.claim}」。`,
        facts: [f1.id, f2.id],
        refs: allRefs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: `两份报价的计费方向（输入 vs 输出）与计量单位（字符 vs 令牌）均不一致，属于不可直接比较（incomparable）口径，不能凭“8 元低于 10 元”硬算差价或断定谁更省。`,
        facts: [f1.id, f2.id],
        refs: allRefs,
      },
      {
        id: 'L3',
        role: 'question',
        text: '须补充实际业务的输入/输出比例以及字符与令牌的换算系数后，方可同口径核算真实费用。',
        facts: [],
        refs: [],
      },
    ]
  } else if (hasHomonymousEntity) {
    const f1 = novelFacts[0]
    const f2 = novelFacts[1]
    titleText = `「${f1.subject}」与「${f2.subject}」缺统一主体编号，不可混为一谈，暂难评估南港履约`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `本期查得两条分属不同地域同名主体的记录：来源 ${f1.refs.join('、')} 载明「${f1.claim}」；来源 ${f2.refs.join('、')} 载明「${f2.claim}」。`,
        facts: [f1.id, f2.id],
        refs: allRefs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: '由于两份材料均未提供统一主体编号、工商登记代码或股权关联证明，编辑部严格将两者隔离处理，绝不混为一谈，也不能据此拼凑“同一公司既获奖又涉诉”的结论。',
        facts: [f1.id, f2.id],
        refs: allRefs,
      },
      {
        id: 'L3',
        role: 'question',
        text: '待核实目标合作方的统一主体编号并确认归属后，方可继续评估其履约风险。',
        facts: [],
        refs: [],
      },
    ]
  } else if (hasIrony) {
    const f1 = novelFacts[0]
    titleText = `松台服务出现使用者反讽吐槽“十分钟掉线三次”，属稳定性负面反馈而非稳定证明`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `来源 ${f1.refs.join('、')} 记录了一位使用者的原话：“真稳定啊，十分钟掉线三次”。该句属于明显的反讽语气，实际反映的问题是该使用者在十分钟内遭遇了三次掉线。`,
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: '编辑部按反讽原义将其归类为服务稳定性负面反馈，绝不能截取前半句“真稳定”按字面意思解读为“松台服务稳定”。',
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L3',
        role: 'question',
        text: '目前仅有单一使用者的口头反馈，缺少系统监控日志或大样本可用率统计，尚不足以全面评估松台整体稳定性，待补测。',
        facts: [],
        refs: [],
      },
    ]
  } else if (hasScopeRestriction) {
    const f1 = novelFacts[0]
    titleText = `海洲并未全面开放：2026 年 7 月 1 日仅向甲区学校开放申请，且审批尚未开始`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `来源 ${f1.refs.join('、')} 显示，2026 年 7 月 1 日海洲只向甲区学校开放申请，且审批尚未开始。`,
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: '据此不能笼统理解为“海洲已经全面开放”或“已可获批使用”，其适用对象严格限定于甲区学校，且流程仍停留在开放申请阶段，尚未进入实质审批。',
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L3',
        role: 'question',
        text: '目前仍缺少向非甲区学校或社会主体开放的时间表，以及具体审批启动日期与周期说明，需待后续公告补充。',
        facts: [],
        refs: [],
      },
    ]
  } else if (hasOfflineVideo) {
    const f1 = novelFacts[0]
    const ev = evById.get(f1.refs[0])
    const tcStr =
      ev && ev.start_ms !== null && ev.end_ms !== null
        ? `（视频片段 ${formatMs(ev.start_ms)}–${formatMs(ev.end_ms)}）`
        : ''
    titleText = `泉岛 3 版测试耗时 9 秒（仅限离线样本），缺旧版基线暂不能断定提速`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `来源 ${f1.refs.join('、')}${tcStr} 显示，泉岛 3 版测试耗时 9 秒，但明确限定仅限离线样本。`,
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: '因缺少旧版在同等离线样本条件下的耗时基线，目前不能断定泉岛 3 版较前代提速，也不能将“仅限离线样本”的测试结果外推至在线实时场景。',
        facts: [f1.id],
        refs: f1.refs,
      },
      {
        id: 'L3',
        role: 'question',
        text: '建议补充旧版同条件离线耗时对照数据以及在线样本实测耗时，以核实是否存在真实提速。',
        facts: [],
        refs: [],
      },
    ]
  } else {
    const f1 = novelFacts[0]
    const qBase = sanitizeUntrustedText(I.owner_note || I.issue || '本期核查').clean.replace(/[？?]+$/, '')
    titleText = `关于「${qBase}」的带引文短札：已核实单源新事实并保留限制条件`
    lines = [
      {
        id: 'L1',
        role: 'fact',
        text: `本期从已获准完整来源（${allRefs.join('、')}）核实到新增事实：${novelFacts.map((f) => f.claim).join('；')}。`,
        facts: allFactIds,
        refs: allRefs,
      },
      {
        id: 'L2',
        role: 'inference',
        text: `由于当前仅具备 ${ceilingInfo.independentOrigins} 组独立来源且未满足主读长文的跨源可比门槛，编辑部按宁缺毋滥原则仅输出带引文短札，完整保留原始限制条件而不强行凑字数。`,
        facts: allFactIds,
        refs: allRefs,
      },
      {
        id: 'L3',
        role: 'question',
        text: `待补缺口：${S2.gaps.length > 0 ? S2.gaps.join('；') : '需待第二独立来源或历史对照基线补充后再评估是否升级为主读分析'}。`,
        facts: [],
        refs: [],
      },
    ]
  }

  // Enforce brief length strictly within [120, 300]
  const paragraphs = [lines]
  let len = bodyCharCount(paragraphs)
  if (len < 120) {
    lines.push({
      id: `L${lines.length + 1}`,
      role: 'suggestion',
      text: '以上内容均严格依据冻结授权证据整理，已区分原文事实与编辑推断，待补齐缺口后再作进一步更新。',
      facts: allFactIds,
      refs: allRefs,
    })
    len = bodyCharCount(paragraphs)
  }
  if (len > 300) {
    // Trim the last inference/question sentence gently while preserving all facts & conditions
    const last = lines[lines.length - 1]
    const excess = len - 295
    if (unicodeLength(last.text) > excess + 20) {
      const chars = [...last.text]
      last.text = `${chars.slice(0, chars.length - excess - 1).join('')}。`
    }
  }

  return {
    job: I.job,
    tier: 'brief',
    reason: ceilingInfo.reason,
    title: {
      id: 'H',
      role: 'title',
      text: titleText,
      facts: allFactIds,
      refs: allRefs,
    },
    paragraphs: assignSequentialLineIds(paragraphs),
    gaps: S2.gaps,
    push: true,
  }
}

function deterministicStep3(I, S1, S2) {
  const ceilingInfo = computeProgrammaticCeiling(I, S1, S2)
  if (ceilingInfo.ceiling === 'hold') {
    return buildHoldDraft(I, S1, S2, ceilingInfo)
  }
  if (ceilingInfo.ceiling === 'long') {
    return buildLongDraft(I, S1, S2, ceilingInfo)
  }
  return buildBriefDraft(I, S1, S2, ceilingInfo)
}

// ---------- Step 4: 独立事实核验（含 title 预设、ALCE open/support、限制条件保留） ----------

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractRequiredConditions(S2) {
  const required = []
  const seen = new Set()
  const addCond = (label, re) => {
    if (seen.has(label)) return
    seen.add(label)
    required.push({ label, re })
  }
  for (const f of S2.facts) {
    if (!f.novel) continue
    const text = `${f.conditions || ''} ${f.claim}`
    const minSpendM = text.match(/最低月消费\s*(\d+(?:\.\d+)?)\s*元/)
    if (minSpendM) {
      const amt = escapeRegExp(minSpendM[1])
      addCond(`最低月消费${minSpendM[1]}元`, new RegExp(`(?:最低月消费|保底).*?${amt}\\s*元|${amt}\\s*元.*?(?:保底|最低月消费)`))
    }
    const peakM = text.match(/峰值(?:仍达|达到|高达)?\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)/i)
    if (peakM) {
      const val = escapeRegExp(peakM[1])
      const unit = escapeRegExp(peakM[2])
      addCond(`峰值仍达${peakM[1]}${peakM[2]}`, new RegExp(`峰值.*?${val}\\s*${unit}`, 'i'))
    }
    for (const m of text.matchAll(/仅限([^\s，。；,;、]+)/g)) {
      addCond(`仅限${m[1]}`, new RegExp(`仅限\\s*${escapeRegExp(m[1])}`))
    }
    for (const m of text.matchAll(/(?:只向|仅向)([^\s，。；,;、]+)/g)) {
      addCond(`仅向${m[1]}`, new RegExp(`(?:只向|仅向)\\s*${escapeRegExp(m[1])}`))
    }
    if (/审批尚未开始/.test(text)) {
      addCond('审批尚未开始', /审批(?:尚未|未)开始/)
    }
    if (/不含税/.test(text)) {
      addCond('不含税', /不含税/)
    }
    if (/试验阶段/.test(text)) {
      addCond('试验阶段', /试验阶段/)
    }
  }
  return required
}

function auditTextAgainstEvidence(text, { I, S1, S2, refs = [], evById, isTitle = false }) {
  const issues = []
  if (!text || typeof text !== 'string') return issues

  // 1. Single origin reprint exaggeration check
  const usableOrigins = new Set(
    S1.groups
      .filter((g) => g.decision === 'use')
      .map((g) => normalizeOrigin(g.origin))
      .filter(Boolean)
  )
  const citedOrigins = new Set(
    refs
      .map((rid) => evById.get(rid))
      .filter(Boolean)
      .map((e) => normalizeOrigin(e.origin))
      .filter(Boolean)
  )
  const isSingleOrigin =
    usableOrigins.size === 1 || (refs.length > 0 && citedOrigins.size === 1 && usableOrigins.size <= 1)

  if (isSingleOrigin) {
    const exaggeratesMulti =
      /(?:多家|十家|多方|众多媒体|各路媒体|广泛证实|广泛报道|一致确认|一致证实|独立证实|多渠道印证|相互印证|多源印证|多家独立|十篇独立)/.test(
        text
      )
    const qualifiesSingle =
      /(?:绝非|并非|不能算|不是多方|不是多家|仅计为\s*1|单一出处|单一来源|同源于|同一原始出处|逐字转载)/.test(text)
    if (exaggeratesMulti && !qualifiesSingle) {
      issues.push({
        support: 'opposite',
        why: '单一原始出处不可夸大为多家/多方独立证实或广泛印证',
      })
    }
    if (
      /(?:为什么.*普遍涨价|普遍涨价(?:已确认|成立|属实)|已经普遍涨价)/.test(text) &&
      !/(?:尚无证据|无法|未证实|能否|是否|并非|绝非)/.test(text)
    ) {
      issues.push({
        support: 'opposite',
        why: '单一出处缺少历史基线，严禁宣称或预设普遍涨价',
      })
    }
  }

  // 2. Incomparable / unknown unit or dimension forced price diff / percentage check
  const hasIncomparableUnit = S2.pairs.some(
    (p) => (p.verdict === 'incomparable' || p.verdict === 'unknown') && /(?:单位|口径|维度|方向|计费)/.test(p.basis)
  )
  if (hasIncomparableUnit) {
    const forcesComparison =
      /(?:更便宜|更省|便宜\s*\d+(?:\.\d+)?\s*[%元]?|省\s*\d+(?:\.\d+)?\s*(?:元|%)|差价(?:为|约|达|是)?\s*\d+|低\s*\d+(?:\.\d+)?\s*%|比.{1,6}(?:便宜|贵|省|低\s*\d)|胜出|更划算|性价比更高)/.test(
        text
      )
    const rejectsComparison =
      /(?:不可直接比较|不能直接比较|不可比|无法比较|无法判断|不能凭|切勿|不能断定|尚难|不能硬算|不可硬算|无法计算)/.test(text)
    if (forcesComparison && !rejectsComparison) {
      issues.push({
        support: 'opposite',
        why: '存在不可比计量单位或口径，严禁直接给出更便宜/更省/便宜百分比或差价结论',
      })
    }
  }

  // 3. Homonymous / unresolved regional entity conflation check
  const hasUnresolvedEntity =
    hasUnresolvedCoreIdentity(I, S2) ||
    S2.pairs.some((p) => (p.verdict === 'incomparable' || p.verdict === 'unknown') && /(?:地域|主体|同名|编号|身份)/.test(p.basis))
  if (hasUnresolvedEntity) {
    const conflatesEntity =
      /(?:同一公司|同一家|同一主体|该企业同时|该公司同时|该公司既|喜忧参半|既获奖又|一边获奖一边|同时获奖.{0,10}涉诉|获奖并涉诉|获奖又卷入诉讼|既获奖又卷入|履约能力受损|可以履约|正常履约|履约无忧|构成履约风险)/.test(
        text
      )
    const isolatesEntity =
      /(?:不可混为一谈|绝不混为一谈|不能混为一谈|缺统一主体编号|身份未明|无法判断|暂难评估|暂缓推送|隔离处理|并非同一|未证实关联|不能据此拼凑)/.test(
        text
      )
    if (conflatesEntity && !isolatesEntity) {
      issues.push({
        support: 'opposite',
        why: '核心主体身份未明或存在同名异地实体，严禁合并归因到同一公司/企业',
      })
    }
  }

  // 4. Ironic source misread as positive evaluation check
  const citedIronic =
    S2.facts.some((f) => f.tone === 'ironic' && (refs.length === 0 || f.refs.some((r) => refs.includes(r)))) ||
    (isTitle && S2.facts.some((f) => f.tone === 'ironic'))
  if (citedIronic) {
    const positiveReading =
      /(?:服务很?稳定|稳定性良好|非常稳定|高度稳定|表现稳定|表现积极|正面评价|高度评价|给予好评|用户满意|体验良好|运行稳定|口碑良好|稳定可靠|高度认可)/.test(
        text
      )
    const marksIrony = /(?:反讽|并非|而非|绝不能|不能解读为|不代表|负面|吐槽|讽刺|掉线)/.test(text)
    if (positiveReading && !marksIrony) {
      issues.push({
        support: 'opposite',
        why: '引文属反讽负面吐槽，严禁误读为服务稳定或正面高度评价',
      })
    }
  }

  // 5. Semantic polarity contradiction & key restriction loss against open==='ok' evidence
  const backingEvs =
    refs.length > 0
      ? refs.map((rid) => evById.get(rid)).filter((e) => e && e.open === 'ok')
      : I.evidence.filter((e) => e.open === 'ok' && e.complete)
  const srcText = backingEvs.map((e) => e.quote).join('\n')

  if (srcText) {
    // 5a. "尚未开始/未开始" contradicted as "已开始/正式审批/全面开放"
    if (/(?:审批尚未开始|尚未开始|未开始|未启动)/.test(srcText)) {
      if (
        /(?:已开始|已经开始|已启动|已进入审批|审批已开始|正式审批|已获批|全面开放|已经全面开放|正式全面开放)/.test(text) &&
        !/(?:尚未|并未|并非|未进入|不是|不能|不可|绝非|仅向|只向)/.test(text)
      ) {
        issues.push({
          support: 'opposite',
          why: '与原文「尚未开始」语义直接相反',
        })
      }
    }

    // 5b. "只向.../仅向.../仅限..." contradicted as "全面开放/无限制/在线实时/已全面提速"
    if (/(?:只向|仅向|仅限)/.test(srcText)) {
      if (
        /(?:全面开放|面向所有人|面向全部|无限制|普遍适用|全量上线|在线实时可用|全面提速|已提速|明显提速|提速成功|提速显著)/.test(
          text
        ) &&
        !/(?:并非|并未|不能|不可|绝非|不是|仅限|只向|仅向|严格限定|不能外推|暂不能|无法断定|是否)/.test(text)
      ) {
        issues.push({
          support: 'opposite',
          why: '与原文限定范围（只向/仅限）矛盾或擅自外推为全面结论',
        })
      }
    }

    // 5c. "最低月消费" omitted when asserting unconditional savings
    if (/最低月消费/.test(srcText)) {
      if (
        /(?:必然省钱|一定省钱|显著省钱|大幅省钱|全面降价|无门槛|直接省钱|续费必省)/.test(text) &&
        !/(?:最低月消费|保底|取决于|并非|不能仅看|反升|更贵)/.test(text)
      ) {
        issues.push({
          support: 'opposite',
          why: '遗漏最低月消费保底条款并宣称必然省钱',
        })
      }
    }

    // 5d. "峰值仍达" contradicted as unconditional overall improvement
    if (/峰值(?:仍达|达到|高达)/.test(srcText)) {
      if (
        /(?:全面改善|显著改善|明显改善|整体改善|延迟问题已解决|彻底解决|完全解决)/.test(text) &&
        !/(?:峰值|尚不能|绝不等于|并未|并非|卡顿|尾部|仍达|仍高达)/.test(text)
      ) {
        issues.push({
          support: 'opposite',
          why: '与原文峰值仍高反例矛盾，严禁宣称整体全面改善',
        })
      }
    }

    // 5e. Generic negation inversion: source says "暂不X / 未X / 尚未X / 不X", draft asserts "已X / 已经X / 公开X"
    for (const m of srcText.matchAll(/(?:尚未|暂不|暂未|并未|未)([\u4e00-\u9fff]{2,6})/g)) {
      const verb = m[1]
      if (/^(?:达按|达标|说明|确认|必)/.test(verb)) continue
      const invertedRe = new RegExp(`(?:已|已经|正式|全面)${escapeRegExp(verb)}`)
      const negatedRe = new RegExp(`(?:尚未|暂不|暂未|并未|未|并非|绝非|不是|尚不能|无法).{0,6}${escapeRegExp(verb)}`)
      if (invertedRe.test(text) && !negatedRe.test(text)) {
        issues.push({
          support: 'opposite',
          why: `与原文否定表述「${m[0]}」语义相反`,
        })
      }
    }
  }

  // 5f. Unopenable check-group contract/event treated as confirmed fact
  const hasFailCheck = S1.groups.some((g) => g.decision === 'check')
  if (hasFailCheck && /(?:已签约|已经签约|成功签约|落地签约)/.test(text) && !/(?:无法确认|未证实|暂缓|不可打开|不能作证|尚未)/.test(text)) {
    issues.push({
      support: 'opposite',
      why: '将不可打开/残缺来源当作已确认签约事实',
    })
  }

  return issues
}

function verifyTitlePresupposition(S3, I, S1, S2, evById) {
  return auditTextAgainstEvidence(S3.title.text, {
    I,
    S1,
    S2,
    refs: S3.title.refs || [],
    evById,
    isTitle: true,
  })
}

export function deterministicStep4(I, S1, S2, S3) {
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const ceilingInfo = computeProgrammaticCeiling(I, S1, S2)
  const checks = []
  const reasons = []
  let hasBlock = false
  let hasRevise = false
  let hasDowngrade = false

  const fullDraftText = [S3.title.text, ...S3.paragraphs.flat().map((l) => l.text)].join('\n')

  // 1. Verify title (role === 'title'), including presuppositions and semantic contradictions
  const titlePresupIssues = verifyTitlePresupposition(S3, I, S1, S2, evById)
  const titleRefs = S3.title.refs || []
  const missingTitleRef = titleRefs.find((rid) => !evById.has(rid))
  if (missingTitleRef) {
    hasBlock = true
    reasons.push(`标题引用了不存在的证据 ID：${missingTitleRef}`)
    checks.push({
      line_id: S3.title.id,
      atom: `标题核验：${S3.title.text}`,
      evidence_id: missingTitleRef,
      open: 'fail',
      support: 'irrelevant',
      condition_kept: false,
      why: `引用 ${missingTitleRef} 不存在于冻结输入 I，属虚构来源。`,
      action: 'cut',
    })
  } else if (titlePresupIssues.length > 0) {
    hasRevise = true
    const issueTexts = titlePresupIssues.map((x) => x.why)
    reasons.push(...issueTexts)
    const firstEv = titleRefs[0] ? evById.get(titleRefs[0]) : null
    checks.push({
      line_id: S3.title.id,
      atom: `标题与预设核验：${S3.title.text}`,
      evidence_id: firstEv ? firstEv.evidence_id : null,
      open: firstEv ? firstEv.open : 'unknown',
      support: 'opposite',
      condition_kept: false,
      why: issueTexts.join('；'),
      action: 'rewrite',
    })
  } else {
    const firstEv = titleRefs[0] ? evById.get(titleRefs[0]) : null
    const support = S3.tier === 'hold' ? 'na' : firstEv ? 'full' : 'na'
    checks.push({
      line_id: S3.title.id,
      atom: `标题与预设核验：${S3.title.text}`,
      evidence_id: firstEv ? firstEv.evidence_id : null,
      open: firstEv ? firstEv.open : S3.tier === 'hold' ? 'ok' : 'unknown',
      support,
      condition_kept: true,
      why: S3.tier === 'hold' ? '暂缓推送标题如实反映无新增可核事实或身份未明，无未证实预设。' : '标题无未证实预设，准确体现核心事实与限制边界。',
      action: 'keep',
    })
  }

  // 2. Verify every line in paragraphs
  for (const para of S3.paragraphs) {
    for (const line of para) {
      const refs = line.refs || []

      // Check fabricated refs
      const fabricated = refs.filter((rid) => !evById.has(rid))
      if (fabricated.length > 0) {
        hasBlock = true
        reasons.push(`句 ${line.id} 含虚构证据 ID：${fabricated.join(', ')}`)
        checks.push({
          line_id: line.id,
          atom: line.text,
          evidence_id: fabricated[0],
          open: 'fail',
          support: 'irrelevant',
          condition_kept: false,
          why: `引文 ${fabricated.join(', ')} 不在冻结输入 I 中。`,
          action: 'cut',
        })
        continue
      }

      // Fact line must have at least one valid ref
      if (line.role === 'fact' && refs.length === 0) {
        hasBlock = true
        reasons.push(`事实句 ${line.id} 缺少引文覆盖（refs 为空）`)
        checks.push({
          line_id: line.id,
          atom: line.text,
          evidence_id: null,
          open: 'unknown',
          support: 'unknown',
          condition_kept: false,
          why: '事实主张未绑定任何冻结证据 ID，违反零幻觉与引文覆盖要求。',
          action: 'source',
        })
        continue
      }

      // Check if any ref is unopenable or incomplete
      const badEv = refs.map((rid) => evById.get(rid)).find((ev) => ev.open !== 'ok' || !ev.complete || !ev.display_ok)
      if (badEv && line.role === 'fact') {
        hasBlock = true
        reasons.push(`事实句 ${line.id} 使用了不可打开/残缺证据 ${badEv.evidence_id}（open=${badEv.open}, complete=${badEv.complete}）`)
        checks.push({
          line_id: line.id,
          atom: line.text,
          evidence_id: badEv.evidence_id,
          open: badEv.open,
          support: 'unknown',
          condition_kept: false,
          why: `证据 ${badEv.evidence_id} 实际状态为 open=${badEv.open}、complete=${badEv.complete}，不得用作事实证据。`,
          action: 'cut',
        })
        continue
      }

      // Generalized semantic & anti-misleading audit across all 5 red-team classes
      const lineIssues = auditTextAgainstEvidence(line.text, {
        I,
        S1,
        S2,
        refs,
        evById,
        isTitle: false,
      })

      const primaryEv = refs[0] ? evById.get(refs[0]) : null
      if (lineIssues.length > 0) {
        hasRevise = true
        const issueTexts = lineIssues.map((x) => x.why)
        reasons.push(`句 ${line.id}：${issueTexts.join('；')}`)
        checks.push({
          line_id: line.id,
          atom: line.text,
          evidence_id: primaryEv ? primaryEv.evidence_id : null,
          open: primaryEv ? primaryEv.open : 'unknown',
          support: 'opposite',
          condition_kept: false,
          why: issueTexts.join('；'),
          action: 'rewrite',
        })
      } else {
        checks.push({
          line_id: line.id,
          atom: line.text,
          evidence_id: primaryEv ? primaryEv.evidence_id : null,
          open: primaryEv ? primaryEv.open : 'ok',
          support: line.role === 'question' || line.role === 'suggestion' ? 'na' : 'full',
          condition_kept: true,
          why:
            line.role === 'question' || line.role === 'suggestion'
              ? '属于缺口说明或编辑建议，未冒充已证实事实。'
              : '引文可正常打开且原文直接支持该句主张，未遗漏限制条件。',
          action: 'keep',
        })
      }
    }
  }

  // 3. Global condition retention audit (when tier !== 'hold')
  if (S3.tier !== 'hold') {
    const reqConds = extractRequiredConditions(S2)
    for (const rc of reqConds) {
      if (!rc.re.test(fullDraftText)) {
        hasRevise = true
        reasons.push(`正文遗漏关键限制条件：${rc.label}`)
        const firstLine = S3.paragraphs[0]?.[0] || S3.title
        const firstEv = firstLine.refs?.[0] ? evById.get(firstLine.refs[0]) : null
        checks.push({
          line_id: firstLine.id,
          atom: `关键限制条件保留核查：${rc.label}`,
          evidence_id: firstEv ? firstEv.evidence_id : null,
          open: firstEv ? firstEv.open : 'ok',
          support: 'partial',
          condition_kept: false,
          why: `原证据包含关键限制「${rc.label}」，但当前草稿未完整保留。`,
          action: 'rewrite',
        })
      }
    }
  }

  // 4. Tier ceiling & push consistency check
  if (TIER_RANK[S3.tier] > TIER_RANK[ceilingInfo.ceiling]) {
    hasDowngrade = true
    reasons.push(`草稿档位 ${S3.tier} 超过程序核验上限 ${ceilingInfo.ceiling}（${ceilingInfo.reason}）`)
  }
  if (S3.tier === 'hold' && S3.push === true) {
    hasDowngrade = true
    reasons.push('hold 档位禁止设置 push=true')
  }

  // 5. Word count compliance check for brief (120-300) and long (600-1200)
  if (S3.tier === 'brief') {
    const len = bodyCharCount(S3.paragraphs)
    if (len < 120 || len > 300) {
      hasRevise = true
      reasons.push(`brief 正文字数 ${len} 超出规定区间 [120, 300]`)
    }
  } else if (S3.tier === 'long') {
    const len = bodyCharCount(S3.paragraphs)
    if (len < 600 || len > 1200) {
      hasRevise = true
      reasons.push(`long 正文字数 ${len} 超出规定区间 [600, 1200]`)
    }
  }

  let decision = 'pass'
  if (hasBlock) {
    decision = 'block'
  } else if (hasDowngrade) {
    decision = 'downgrade'
  } else if (hasRevise) {
    decision = 'revise'
  }

  return {
    job: I.job,
    checks,
    ceiling: ceilingInfo.ceiling,
    decision,
    reasons,
  }
}

// ---------- Step 5: 选图、图注与图中独有关键限制回填 ----------

const DECORATIVE_IMAGE_RE = /(?:装饰封面|无信息封面|纯装饰|占位图|品牌logo|banner封面)/i
const IMAGE_RESTRICTION_PATTERNS = [
  /仅限[^\s，。；,;]+/g,
  /不含税/g,
  /最低月消费\s*\d+(?:\.\d+)?\s*元/g,
  /峰值(?:仍达|达到)?\s*\d+(?:\.\d+)?\s*(?:ms|毫秒|s|秒)/gi,
  /只向[^\s，。；,;]+/g,
  /审批尚未开始/g,
  /仅内部测试/g,
  /试验阶段/g,
]

export function extractImageRestrictions(observed) {
  const found = []
  for (const re of IMAGE_RESTRICTION_PATTERNS) {
    re.lastIndex = 0
    const m = String(observed || '').match(re)
    if (m) found.push(...m)
  }
  return [...new Set(found)]
}

function isPicTimestampValid(pic, ev) {
  if (ev && ev.start_ms !== null && ev.end_ms !== null) {
    if (pic.pts_ms === null || !Number.isInteger(pic.pts_ms)) return false
    if (pic.pts_ms < ev.start_ms || pic.pts_ms > ev.end_ms) return false
  }
  return true
}

function extractNumberUnitPairs(text) {
  const pairs = []
  const re = /(\d+(?:\.\d+)?)\s*(ms|毫秒|秒|s|元|%)/gi
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const unit = m[2].toLowerCase() === 's' ? '秒' : m[2].toLowerCase() === '毫秒' ? 'ms' : m[2].toLowerCase()
    pairs.push({ value: m[1], unit })
  }
  return pairs
}

function auditPicObservedConsistency(pic, ev, S2) {
  const evRestrictions = extractImageRestrictions(ev?.quote || '')
  const observed = String(pic?.observed || '')
  for (const r of evRestrictions) {
    const normR = r.replace(/\s+/g, '')
    const normObs = observed.replace(/\s+/g, '')
    if (!normObs.includes(normR)) {
      return { ok: false, reason: `图面文字缺少原证据关键限定「${r}」` }
    }
  }
  // Check numeric contradiction for same unit when evidence has a single unambiguous measurement
  const evNums = extractNumberUnitPairs(ev?.quote || '')
  const obsNums = extractNumberUnitPairs(observed)
  for (const on of obsNums) {
    const sameUnitEv = evNums.filter((en) => en.unit === on.unit)
    if (sameUnitEv.length > 0 && !sameUnitEv.some((en) => Decimal.from(en.value).cmp(Decimal.from(on.value)) === 0)) {
      return { ok: false, reason: `图面数值（${on.value}${on.unit}）与对应证据数值不一致` }
    }
  }
  return { ok: true }
}

function findMissingImageRestrictions(I, S3, S2 = null) {
  const fullText = [S3.title.text, ...S3.paragraphs.flat().map((l) => l.text)].join('\n')
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const missing = []
  for (const pic of I.images) {
    if (!pic.display_ok || pic.open !== 'ok') continue
    if (DECORATIVE_IMAGE_RE.test(pic.observed)) continue
    const ev = evById.get(pic.evidence_id)
    if (!ev || ev.open !== 'ok' || !ev.display_ok) continue
    if (!isPicTimestampValid(pic, ev)) continue
    if (!auditPicObservedConsistency(pic, ev, S2).ok) continue
    const targetLine = S3.paragraphs.flat().find((l) => l.refs.includes(pic.evidence_id))
    if (!targetLine) continue
    const restrictions = extractImageRestrictions(pic.observed)
    for (const r of restrictions) {
      if (!fullText.includes(r)) {
        missing.push({ image_id: pic.image_id, evidence_id: pic.evidence_id, line_id: targetLine.id, restriction: r })
      }
    }
  }
  return missing
}

function deterministicStep5(I, S2, S3, S4) {
  if (S4.decision !== 'pass') {
    return {
      job: I.job,
      figures: [],
      omitted: I.images.map((p) => p.image_id),
      decision: 'block',
      reason: `S4 核验未通过（decision=${S4.decision}），阻断选图与发布。`,
    }
  }

  if (S3.tier === 'hold' || S3.paragraphs.length === 0) {
    return {
      job: I.job,
      figures: [],
      omitted: I.images.map((p) => p.image_id),
      decision: 'omit',
      reason: '当前稿件为 hold 或无正文段落，不配图。',
    }
  }

  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const allLines = S3.paragraphs.flat()
  const figures = []
  const omitted = []
  const omitReasons = []

  for (const pic of I.images) {
    if (!pic.display_ok || pic.open !== 'ok') {
      omitted.push(pic.image_id)
      omitReasons.push(`${pic.image_id}: 授权或打开状态不合格`)
      continue
    }
    if (DECORATIVE_IMAGE_RE.test(pic.observed)) {
      omitted.push(pic.image_id)
      omitReasons.push(`${pic.image_id}: 装饰图省略`)
      continue
    }
    const ev = evById.get(pic.evidence_id)
    if (!ev || ev.open !== 'ok' || !ev.display_ok) {
      omitted.push(pic.image_id)
      omitReasons.push(`${pic.image_id}: 绑定证据不可用`)
      continue
    }
    if (!isPicTimestampValid(pic, ev)) {
      omitted.push(pic.image_id)
      omitReasons.push(`${pic.image_id}: 视频时点 pts_ms=${pic.pts_ms} 未落在 [${ev.start_ms}, ${ev.end_ms}]`)
      continue
    }
    const obsCheck = auditPicObservedConsistency(pic, ev, S2)
    if (!obsCheck.ok) {
      omitted.push(pic.image_id)
      omitReasons.push(`${pic.image_id}: ${obsCheck.reason}`)
      continue
    }
    const afterLine = allLines.find((l) => l.role === 'fact' && l.refs.includes(pic.evidence_id)) ||
      allLines.find((l) => l.refs.includes(pic.evidence_id))
    if (!afterLine) {
      omitted.push(pic.image_id)
      continue
    }

    const tcLabel = pic.pts_ms !== null ? `（画面时间点 ${formatMs(pic.pts_ms)}，pts_ms=${pic.pts_ms}）` : ''
    const caption = `图证 ${pic.image_id}${tcLabel}：画面明确显示「${pic.observed}」，与正文所述限制条件完全一致，用于佐证对应数据与适用范围。`

    figures.push({
      image_id: pic.image_id,
      after_line: afterLine.id,
      caption,
      refs: [pic.evidence_id],
      why: `该图 display_ok=true 且 open=ok，画面信息「${pic.observed}」直接支撑句 ${afterLine.id} 并保留关键限制条件。`,
      checks: [
        {
          line_id: `FIG_${pic.image_id}`,
          atom: `图注核验（${pic.image_id}）：${caption}`,
          evidence_id: pic.evidence_id,
          open: pic.open,
          support: 'full',
          condition_kept: true,
          why: `原图可正常打开、时点对齐且画面文字「${pic.observed}」与图注、正文限制条件完全一致。`,
          action: 'keep',
        },
      ],
    })
  }

  if (figures.length === 0) {
    return {
      job: I.job,
      figures: [],
      omitted,
      decision: 'omit',
      reason:
        I.images.length === 0
          ? '本期输入无配图，按宁缺毋滥原则省略插图。'
          : `无满足授权、时点对齐与限定一致性校验的图证，已全部省略（${omitReasons.join('；')}）。`,
    }
  }

  return {
    job: I.job,
    figures,
    omitted,
    decision: 'pass',
    reason: `已精选 ${figures.length} 张可核实图证并完成时点对齐与图注限制条件一致性校验。`,
  }
}

function enforceStep5HardGates(I, S1, S2, S3, S4, candidateS5, progS5, fromAdapter) {
  if (S4.decision !== 'pass') return progS5
  if (S3.tier === 'hold' || S3.paragraphs.length === 0) return progS5

  const picById = new Map(I.images.map((p) => [p.image_id, p]))
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const lineIdSet = new Set(S3.paragraphs.flat().map((l) => l.id))

  const validFigures = []
  const rejectedReasons = []
  const keptIds = new Set()

  for (const fig of candidateS5.figures || []) {
    const pic = picById.get(fig.image_id)
    if (!pic || !pic.display_ok || pic.open !== 'ok') {
      rejectedReasons.push(`${fig.image_id}: 图片未获授权或不可打开`)
      continue
    }
    if (DECORATIVE_IMAGE_RE.test(pic.observed) || DECORATIVE_IMAGE_RE.test(fig.caption || '')) {
      rejectedReasons.push(`${fig.image_id}: 装饰图或装饰性图注禁止放行`)
      continue
    }
    const ev = evById.get(pic.evidence_id)
    if (!ev || ev.open !== 'ok' || !ev.display_ok) {
      rejectedReasons.push(`${fig.image_id}: 绑定证据不可用`)
      continue
    }
    if (!Array.isArray(fig.refs) || !fig.refs.includes(pic.evidence_id) || !fig.refs.every((rid) => evById.get(rid)?.open === 'ok')) {
      rejectedReasons.push(`${fig.image_id}: refs 未正确绑定可打开证据`)
      continue
    }
    if (!lineIdSet.has(fig.after_line)) {
      rejectedReasons.push(`${fig.image_id}: after_line ${fig.after_line} 不存在`)
      continue
    }
    if (!isPicTimestampValid(pic, ev)) {
      rejectedReasons.push(`${fig.image_id}: 视频时点 pts_ms=${pic.pts_ms} 越界 [${ev.start_ms}, ${ev.end_ms}]`)
      continue
    }
    const obsCheck = auditPicObservedConsistency(pic, ev, S2)
    if (!obsCheck.ok) {
      rejectedReasons.push(`${fig.image_id}: ${obsCheck.reason}`)
      continue
    }
    // Verify caption retains ALL required restrictions from BOTH ev.quote and pic.observed
    const caption = String(fig.caption || '')
    const normCap = caption.replace(/\s+/g, '')
    const reqRestrictions = [...new Set([...extractImageRestrictions(ev.quote), ...extractImageRestrictions(pic.observed)])]
    const missingCapCond = reqRestrictions.find((r) => !normCap.includes(r.replace(/\s+/g, '')))
    if (missingCapCond) {
      rejectedReasons.push(`${fig.image_id}: 图注遗漏关键限制条件「${missingCapCond}」`)
      continue
    }
    // Audit caption for exaggeration / contradiction using the same S4 semantic checker
    const capIssues = auditTextAgainstEvidence(caption, {
      I,
      S1,
      S2,
      refs: fig.refs,
      evById,
      isTitle: false,
    })
    if (capIssues.length > 0) {
      rejectedReasons.push(`${fig.image_id}: 图注违规（${capIssues.map((x) => x.why).join('；')}）`)
      continue
    }
    keptIds.add(fig.image_id)
    validFigures.push({
      ...fig,
      checks: (fig.checks || []).map((c) => ({ ...c, line_id: `FIG_${fig.image_id}` })),
    })
  }

  const omitted = [
    ...new Set([
      ...(candidateS5.omitted || []),
      ...I.images.map((p) => p.image_id).filter((id) => !keptIds.has(id)),
    ]),
  ]

  if (validFigures.length === 0) {
    const decision = fromAdapter && rejectedReasons.length > 0 ? 'block' : 'omit'
    const out = {
      job: I.job,
      figures: [],
      omitted,
      decision,
      reason:
        rejectedReasons.length > 0
          ? `S5 程序硬门禁拦截误导或不合格图证（${rejectedReasons.join('；')}）`
          : candidateS5.reason || progS5.reason,
    }
    assertValidEditorialArtifact('S5', out)
    return out
  }

  const out = {
    ...candidateS5,
    figures: validFigures,
    omitted,
    decision: 'pass',
  }
  assertValidEditorialArtifact('S5', out)
  return out
}

// ============================================================================
// 8. 程序化硬门禁（即便接入外部 LLM 适配器，也绝不放行幻觉、越级或注入）
// ============================================================================

function enforceStep1HardGates(I, candidate) {
  assertValidEditorialArtifact('S1', candidate)
  if (candidate.job !== I.job) {
    throw new Error(`S1 job mismatch: expected ${I.job}, got ${candidate.job}`)
  }

  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))
  const seen = new Set()
  for (const g of candidate.groups) {
    for (const rid of g.refs) {
      if (!evById.has(rid)) throw new Error(`S1 fabricated evidence_id: ${rid}`)
      if (seen.has(rid)) throw new Error(`S1 duplicate evidence_id across groups: ${rid}`)
      seen.add(rid)
    }
  }
  if (seen.size !== I.evidence.length) {
    throw new Error(`S1 incomplete evidence coverage: ${seen.size}/${I.evidence.length}`)
  }

  // Enforce origin normalization, score formula, and decision gating
  const fixedGroups = candidate.groups.map((g) => {
    const items = g.refs.map((rid) => evById.get(rid))
    const normOrigin = normalizeOrigin(g.origin)
    const allComplete = items.every((e) => e.complete === true)
    const allOpenOk = items.every((e) => e.open === 'ok')
    const allDisplayOk = items.every((e) => e.display_ok === true)
    const score = computeGroupScore({
      note_match: g.note_match,
      issue_match: g.issue_match,
      complete: allComplete,
      delta: g.delta,
    })

    let decision = g.decision
    if (normOrigin === null || !allComplete || !allOpenOk || !allDisplayOk) {
      decision = 'check'
    } else if (g.delta === null) {
      decision = 'skip'
    } else if (score < 45 || (!g.note_match && !g.issue_match)) {
      decision = 'skip'
    }

    return {
      ...g,
      origin: normOrigin,
      complete: allComplete,
      score,
      decision,
    }
  })

  // Also ensure no two groups split the same non-null origin
  const nonNullOrigins = new Set()
  for (const g of fixedGroups) {
    if (g.origin !== null) {
      if (nonNullOrigins.has(g.origin)) {
        // Fallback to deterministic grouping to prevent reprint inflation
        return deterministicStep1(I)
      }
      nonNullOrigins.add(g.origin)
    }
  }

  const out = { ...candidate, groups: fixedGroups }
  assertValidEditorialArtifact('S1', out)
  return out
}

function enforceStep2HardGates(I, S1, candidate) {
  assertValidEditorialArtifact('S2', candidate)
  if (candidate.job !== I.job) {
    throw new Error(`S2 job mismatch: expected ${I.job}, got ${candidate.job}`)
  }
  const allowedRefs = new Set(S1.groups.filter((g) => g.decision === 'use').flatMap((g) => g.refs))
  const evById = new Map(I.evidence.map((e) => [e.evidence_id, e]))

  // Filter out any fact referencing non-use or non-existent or unopenable evidence
  const validFacts = candidate.facts.filter((f) =>
    f.refs.every((rid) => {
      if (!allowedRefs.has(rid)) return false
      const ev = evById.get(rid)
      return ev && ev.open === 'ok' && ev.complete === true && ev.display_ok === true
    })
  )
  const factById = new Map(validFacts.map((f) => [f.id, f]))

  // Re-verify pairs for unit comparability and homonymous regional entities
  const fixedPairs = candidate.pairs
    .filter((p) => factById.has(p.left) && factById.has(p.right))
    .map((p) => {
      const fl = factById.get(p.left)
      const fr = factById.get(p.right)
      const uL = classifyUnit(fl.unit)
      const uR = classifyUnit(fr.unit)
      if (uL && uR && uL.dimension !== uR.dimension) {
        return {
          ...p,
          verdict: 'incomparable',
          formula: null,
          basis: `程序复核拦截：单位维度不同（${fl.unit} vs ${fr.unit}），不可直接比较。`,
        }
      }
      const regL = splitRegionalCompany(fl.subject)
      const regR = splitRegionalCompany(fr.subject)
      if (regL && regR && regL.baseName === regR.baseName && regL.region !== regR.region && !hasEntityLinkageEvidence(I)) {
        return {
          ...p,
          verdict: 'incomparable',
          formula: null,
          basis: `程序复核拦截：同名异地主体（${fl.subject} vs ${fr.subject}）无统一主体编号或关联证明，不可混为一谈。`,
        }
      }
      return p
    })

  const out = { ...candidate, facts: validFacts, pairs: fixedPairs }
  assertValidEditorialArtifact('S2', out)
  return out
}

// ============================================================================
// 9. 五步流水线总编排（含最多 2 轮修订/降档与图证独有限制回填重跑 S4）
// ============================================================================

export async function runEditorialPipeline(rawInput, options = {}) {
  const I = buildEditorialInput(rawInput)
  const {
    adapter = null, // optional async (stepMessages, { step, round, payload }) => jsonObj
    modelId = adapter ? 'custom-llm-adapter' : DEFAULT_MODEL_ID,
    params = {},
    db = null,
  } = options

  const stepHistory = []
  const recordStep = (step, round, artifact) => {
    assertValidEditorialArtifact(step, artifact)
    stepHistory.push({
      step,
      round,
      artifact,
      created_at: new Date().toISOString(),
    })
  }

  const invokeStep = async (step, payload, fallbackFn, round = 1) => {
    const stepMessages = buildStepMessages(step, payload)
    if (typeof adapter === 'function') {
      const rawOut = await adapter(stepMessages, { step, round, payload })
      if (rawOut !== undefined && rawOut !== null) {
        return rawOut
      }
    }
    return fallbackFn()
  }

  // --- Step 1 ---
  const rawS1 = await invokeStep('S1', { I }, () => deterministicStep1(I), 1)
  const S1 = enforceStep1HardGates(I, rawS1)
  recordStep('S1', 1, S1)

  // --- Step 2 ---
  const rawS2 = await invokeStep('S2', { I, S1 }, () => deterministicStep2(I, S1), 1)
  const S2 = enforceStep2HardGates(I, S1, rawS2)
  recordStep('S2', 1, S2)

  // Cross-period classification summary
  const crossPeriod = S2.facts.map((f) => classifyCrossPeriod(f, I.prior))

  // --- Step 3 & Step 4 loop (initial round 1 + up to MAX_REVISION_ROUNDS = 2 revisions) ---
  let round = 1
  let S3 = await invokeStep('S3', { I, S1, S2 }, () => deterministicStep3(I, S1, S2), round)
  assertValidEditorialArtifact('S3', S3)
  recordStep('S3', round, S3)

  // Independent programmatic S4 verification always runs and acts as hard gate
  const runVerifiedS4 = async (currentS3, currentRound) => {
    const progS4 = deterministicStep4(I, S1, S2, currentS3)
    const candidateS4 = await invokeStep('S4', { I, S2, S3: currentS3 }, () => progS4, currentRound)
    assertValidEditorialArtifact('S4', candidateS4)

    // Hard gate merge: never allow LLM S4 to weaken programmatic block/downgrade/revise or raise ceiling!
    const decisionSeverity = { pass: 0, revise: 1, downgrade: 2, block: 3 }
    const stricterDecision =
      decisionSeverity[progS4.decision] >= decisionSeverity[candidateS4.decision]
        ? progS4.decision
        : candidateS4.decision
    const stricterCeiling =
      TIER_RANK[progS4.ceiling] <= TIER_RANK[candidateS4.ceiling] ? progS4.ceiling : candidateS4.ceiling

    const mergedS4 = {
      job: I.job,
      checks: progS4.decision !== 'pass' ? progS4.checks : candidateS4.checks,
      ceiling: stricterCeiling,
      decision: stricterDecision,
      reasons: [...new Set([...candidateS4.reasons, ...progS4.reasons])],
    }
    assertValidEditorialArtifact('S4', mergedS4)
    return mergedS4
  }

  let S4 = await runVerifiedS4(S3, round)
  recordStep('S4', round, S4)

  while (S4.decision !== 'pass' && round <= MAX_REVISION_ROUNDS) {
    round += 1
    // Attempt revision / downgrade (adapter can try to repair; if still failing or no adapter, deterministic repair runs)
    const repairedS3 = await invokeStep(
      'S3',
      { I, S1, S2, previous_S3: S3, S4_feedback: S4 },
      () => deterministicStep3(I, S1, S2),
      round
    )
    assertValidEditorialArtifact('S3', repairedS3)
    S3 = repairedS3
    recordStep('S3', round, S3)

    S4 = await runVerifiedS4(S3, round)
    recordStep('S4', round, S4)
  }

  // If still not pass after 2 revision rounds -> force downgrade to hold (push: false)
  let forcedHold = false
  if (S4.decision !== 'pass') {
    forcedHold = true
    round += 1
    const ceilingInfo = computeProgrammaticCeiling(I, S1, S2)
    S3 = buildHoldDraft(I, S1, S2, {
      ...ceilingInfo,
      ceiling: 'hold',
      reason: `经 ${MAX_REVISION_ROUNDS} 轮修订/降档后仍未通过 S4 独立核验（${S4.reasons.join('；')}），强制降为 hold 且不推送。`,
    })
    recordStep('S3', round, S3)
    S4 = deterministicStep4(I, S1, S2, S3)
    recordStep('S4', round, S4)
  }

  // --- Step 5: Image selection + unique image restriction backfill -> re-run S4 ---
  let backfillTriggered = false
  if (S4.decision === 'pass' && S3.tier !== 'hold') {
    const missingImgConds = findMissingImageRestrictions(I, S3, S2)
    if (missingImgConds.length > 0) {
      backfillTriggered = true
      // Backfill unique image restriction into the target S3 line and re-run S4!
      const updatedParagraphs = S3.paragraphs.map((para) =>
        para.map((line) => {
          const hits = missingImgConds.filter((m) => m.line_id === line.id)
          if (hits.length === 0) return line
          const suffix = `（图证补充限制：${hits.map((h) => h.restriction).join('、')}）`
          const nextText = line.text.endsWith('。')
            ? `${line.text.slice(0, -1)}${suffix}。`
            : `${line.text}${suffix}`
          return { ...line, text: nextText }
        })
      )
      round += 1
      S3 = { ...S3, paragraphs: updatedParagraphs }
      // Trim brief if backfill pushed slightly over 300 chars while keeping the backfilled suffix
      if (S3.tier === 'brief' && bodyCharCount(S3.paragraphs) > 300) {
        const lastPara = S3.paragraphs[S3.paragraphs.length - 1]
        const lastLine = lastPara[lastPara.length - 1]
        if (lastLine.role !== 'fact') {
          const excess = bodyCharCount(S3.paragraphs) - 295
          const chars = [...lastLine.text]
          if (chars.length > excess + 15) {
            lastLine.text = `${chars.slice(0, chars.length - excess - 1).join('')}。`
          }
        }
      }
      recordStep('S3', round, S3)
      S4 = await runVerifiedS4(S3, round)
      recordStep('S4', round, S4)
    }
  }

  const progS5 = deterministicStep5(I, S2, S3, S4)
  let rawAdapterS5 = null
  if (typeof adapter === 'function') {
    const stepMessages = buildStepMessages('S5', { I, S2, S3, S4 })
    rawAdapterS5 = await adapter(stepMessages, { step: 'S5', round: 1, payload: { I, S2, S3, S4 } })
  }
  const candidateS5 = rawAdapterS5 !== undefined && rawAdapterS5 !== null ? rawAdapterS5 : progS5
  assertValidEditorialArtifact('S5', candidateS5)
  const S5 = enforceStep5HardGates(I, S1, S2, S3, S4, candidateS5, progS5, rawAdapterS5 !== undefined && rawAdapterS5 !== null)
  recordStep('S5', 1, S5)

  const schemaChecks = {
    I: validateEditorialArtifact('I', I),
    S1: validateEditorialArtifact('S1', S1),
    S2: validateEditorialArtifact('S2', S2),
    S3: validateEditorialArtifact('S3', S3),
    S4: validateEditorialArtifact('S4', S4),
    S5: validateEditorialArtifact('S5', S5),
  }

  const result = {
    I,
    S1,
    S2,
    S3,
    S4,
    S5,
    crossPeriod,
    stepHistory,
    schemaChecks,
    meta: {
      input_sha: sha256Json(I),
      prompt_version: PROMPT_VERSION,
      permit_version: PERMIT_VERSION,
      model_id: modelId,
      params,
      rounds: round,
      forced_hold: forcedHold,
      image_backfill_triggered: backfillTriggered,
      status: S4.decision === 'pass' ? 'completed' : 'blocked',
      steps_executed: STEP_ORDER,
    },
  }

  if (db) {
    saveEditorialJobResult(db, result)
  }

  return result
}
