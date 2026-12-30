import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  BOT_NAME_TO_ID,
  ID_RE,
  countCodePoints,
  formatUtcRfc3339,
  parseUtcRfc3339,
  searchBot,
  getEvidenceForBot,
  getJudgmentForBot,
} from './v3_search.mjs'

export const MAX_LINE_BYTES = 8192
export const DEFAULT_PROD_DB =
  process.env.SHIYAN_PROD_DB || path.join(process.env.SHIYAN_HOME || process.cwd(), 'reader', 'reader.sqlite')
export const ALLOWED_METHODS = new Set(['search', 'get_evidence', 'get_judgment'])
const SPOOF_KEYS = new Set(['bot_id', 'bot', 'role', 'as_bot', 'db', 'db_path', 'sql'])
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function resolveTrustedBotId(rawIdentity) {
  if (typeof rawIdentity !== 'string') return null
  const trimmed = rawIdentity.trim()
  if (!trimmed) return null
  return Object.hasOwn(BOT_NAME_TO_ID, trimmed) ? BOT_NAME_TO_ID[trimmed] : null
}

/**
 * RFC 8259 strict JSON parser that rejects duplicate object keys, NUL characters,
 * trailing commas, invalid escapes, excessive nesting, and tracks non-integer number tokens.
 */
export function parseStrictJson(src, maxDepth = 16) {
  let i = 0
  const len = src.length
  const nonIntPaths = new Set()

  function skipWs() {
    while (i < len) {
      const c = src.charCodeAt(i)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i += 1
      } else {
        break
      }
    }
  }

  function parseString() {
    if (src.charCodeAt(i) !== 0x22) throw new SyntaxError('Expected string')
    i += 1
    let out = ''
    while (i < len) {
      const c = src.charCodeAt(i)
      if (c === 0x22) {
        i += 1
        return out
      }
      if (c < 0x20) throw new SyntaxError('Unescaped control character')
      if (c === 0x5c) {
        i += 1
        if (i >= len) throw new SyntaxError('Unterminated escape')
        const esc = src.charCodeAt(i)
        i += 1
        if (esc === 0x22) out += '"'
        else if (esc === 0x5c) out += '\\'
        else if (esc === 0x2f) out += '/'
        else if (esc === 0x62) out += '\b'
        else if (esc === 0x66) out += '\f'
        else if (esc === 0x6e) out += '\n'
        else if (esc === 0x72) out += '\r'
        else if (esc === 0x74) out += '\t'
        else if (esc === 0x75) {
          if (i + 4 > len) throw new SyntaxError('Invalid unicode escape')
          const hex = src.slice(i, i + 4)
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new SyntaxError('Invalid unicode hex')
          const code = parseInt(hex, 16)
          if (code === 0) throw new SyntaxError('NUL character forbidden')
          out += String.fromCharCode(code)
          i += 4
        } else {
          throw new SyntaxError('Invalid escape sequence')
        }
      } else {
        out += src[i]
        i += 1
      }
    }
    throw new SyntaxError('Unterminated string')
  }

  function parseNumber(keyPath) {
    const start = i
    if (src.charCodeAt(i) === 0x2d) i += 1
    if (i >= len) throw new SyntaxError('Invalid number')
    if (src.charCodeAt(i) === 0x30) {
      i += 1
    } else if (src.charCodeAt(i) >= 0x31 && src.charCodeAt(i) <= 0x39) {
      while (i < len && src.charCodeAt(i) >= 0x30 && src.charCodeAt(i) <= 0x39) i += 1
    } else {
      throw new SyntaxError('Invalid number')
    }
    let isFloatToken = false
    if (i < len && src.charCodeAt(i) === 0x2e) {
      isFloatToken = true
      i += 1
      if (i >= len || src.charCodeAt(i) < 0x30 || src.charCodeAt(i) > 0x39) {
        throw new SyntaxError('Invalid fraction')
      }
      while (i < len && src.charCodeAt(i) >= 0x30 && src.charCodeAt(i) <= 0x39) i += 1
    }
    if (i < len && (src.charCodeAt(i) === 0x65 || src.charCodeAt(i) === 0x45)) {
      isFloatToken = true
      i += 1
      if (i < len && (src.charCodeAt(i) === 0x2b || src.charCodeAt(i) === 0x2d)) i += 1
      if (i >= len || src.charCodeAt(i) < 0x30 || src.charCodeAt(i) > 0x39) {
        throw new SyntaxError('Invalid exponent')
      }
      while (i < len && src.charCodeAt(i) >= 0x30 && src.charCodeAt(i) <= 0x39) i += 1
    }
    const token = src.slice(start, i)
    const num = Number(token)
    if (!Number.isFinite(num)) throw new SyntaxError('Non-finite number')
    if (isFloatToken || !Number.isSafeInteger(num)) {
      nonIntPaths.add(keyPath)
    }
    return num
  }

  function parseValue(depth, keyPath) {
    if (depth > maxDepth) throw new SyntaxError('Max JSON depth exceeded')
    skipWs()
    if (i >= len) throw new SyntaxError('Unexpected end of JSON')
    const c = src.charCodeAt(i)
    if (c === 0x7b) return parseObject(depth + 1, keyPath)
    if (c === 0x5b) return parseArray(depth + 1, keyPath)
    if (c === 0x22) return parseString()
    if (c === 0x74 && src.startsWith('true', i)) {
      i += 4
      return true
    }
    if (c === 0x66 && src.startsWith('false', i)) {
      i += 5
      return false
    }
    if (c === 0x6e && src.startsWith('null', i)) {
      i += 4
      return null
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber(keyPath)
    throw new SyntaxError('Unexpected token')
  }

  function parseObject(depth, keyPath) {
    i += 1 // skip '{'
    skipWs()
    const obj = Object.create(null)
    const seen = new Set()
    if (i < len && src.charCodeAt(i) === 0x7d) {
      i += 1
      return obj
    }
    while (true) {
      skipWs()
      if (i >= len || src.charCodeAt(i) !== 0x22) throw new SyntaxError('Expected object key')
      const key = parseString()
      if (seen.has(key)) throw new SyntaxError('Duplicate key')
      seen.add(key)
      skipWs()
      if (i >= len || src.charCodeAt(i) !== 0x3a) throw new SyntaxError('Expected colon')
      i += 1
      const childPath = keyPath ? `${keyPath}.${key}` : key
      obj[key] = parseValue(depth, childPath)
      skipWs()
      if (i >= len) throw new SyntaxError('Unterminated object')
      const next = src.charCodeAt(i)
      if (next === 0x7d) {
        i += 1
        return obj
      }
      if (next !== 0x2c) throw new SyntaxError('Expected comma or closing brace')
      i += 1
    }
  }

  function parseArray(depth, keyPath) {
    i += 1 // skip '['
    skipWs()
    const arr = []
    if (i < len && src.charCodeAt(i) === 0x5d) {
      i += 1
      return arr
    }
    let idx = 0
    while (true) {
      arr.push(parseValue(depth, `${keyPath}[${idx}]`))
      idx += 1
      skipWs()
      if (i >= len) throw new SyntaxError('Unterminated array')
      const next = src.charCodeAt(i)
      if (next === 0x5d) {
        i += 1
        return arr
      }
      if (next !== 0x2c) throw new SyntaxError('Expected comma or closing bracket')
      i += 1
    }
  }

  try {
    const value = parseValue(0, '')
    skipWs()
    if (i !== len) throw new SyntaxError('Trailing characters')
    return { ok: true, value, nonIntPaths }
  } catch (err) {
    return { ok: false, reason: err.message }
  }
}

export function buildSqliteRoUri(dbPath) {
  const encoded = dbPath.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23')
  return `file:${encoded}?mode=ro`
}

/**
 * Open SQLite database in strict read-only mode (URI mode=ro + readOnly:true + PRAGMA query_only=ON).
 */
export function openReadOnlyDb(dbPath, busyTimeoutMs = 2000) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath.includes('\0')) {
    throw new Error('Invalid database path')
  }
  const stat = fs.statSync(dbPath)
  if (!stat.isFile()) {
    throw new Error('Database path is not a regular file')
  }
  const uri = buildSqliteRoUri(dbPath)
  const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only = ON;')
    const timeoutInt = Math.max(0, Math.min(30000, Math.trunc(Number(busyTimeoutMs) || 2000)))
    db.exec(`PRAGMA busy_timeout = ${timeoutInt};`)
    const check = db.prepare('PRAGMA query_only').get()
    if (!check || Number(check.query_only) !== 1) {
      throw new Error('Failed to enforce PRAGMA query_only = ON')
    }
    return db
  } catch (err) {
    try {
      db.close()
    } catch {}
    throw err
  }
}

function makeErr(rid, code) {
  const retryable = code === 'BUSY' || code === 'TIMEOUT'
  return {
    v: 1,
    rid: typeof rid === 'string' && ID_RE.test(rid) ? rid : null,
    ok: false,
    error: { code, retryable },
  }
}

function makeOk(rid, result) {
  return { v: 1, rid, ok: true, result }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || '').toLowerCase()
  return (
    err?.errcode === 5 ||
    err?.errcode === 6 ||
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('sqlite_busy')
  )
}

/**
 * Create a stateless, single-transaction-per-request read-only RPC handler.
 * @param {object} opts
 * @param {string|null} opts.rawBotId Trusted identity from launcher wrapper
 * @param {() => import('node:sqlite').DatabaseSync} [opts.getDb] Lazy read-only DB getter
 * @param {import('node:sqlite').DatabaseSync} [opts.db] Pre-opened read-only DB instance
 * @param {() => number} [opts.getNowSec] Trusted clock source (UTC seconds)
 * @param {number} [opts.timeoutMs=5000] Per-request budget in milliseconds
 * @param {(entry: object) => void} [opts.onAudit] Audit logger (receives ONLY rid/bot/method/code/ms)
 * @param {(ctx: { method: string, rid: string, botId: string }) => void} [opts.beforeQueryHook] Test hook
 */
export function createRoHandler(opts = {}) {
  const botId = resolveTrustedBotId(opts.rawBotId ?? opts.botId ?? '')
  const getNowSec = typeof opts.getNowSec === 'function' ? opts.getNowSec : () => Math.floor(Date.now() / 1000)
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000
  const onAudit = typeof opts.onAudit === 'function' ? opts.onAudit : null
  const beforeQueryHook = typeof opts.beforeQueryHook === 'function' ? opts.beforeQueryHook : null

  let dbInstance = opts.db || null
  let dbTouchCount = 0

  function acquireDb() {
    if (!dbInstance && typeof opts.getDb === 'function') {
      dbInstance = opts.getDb()
    }
    if (!dbInstance) {
      throw new Error('Database not configured')
    }
    return dbInstance
  }

  function emitAudit(rid, method, code, startHr) {
    if (!onAudit) return
    const ms = Number(process.hrtime.bigint() - startHr) / 1e6
    onAudit({
      ts: new Date().toISOString(),
      rid: rid ?? null,
      bot: botId ?? 'UNREGISTERED',
      method: method ?? null,
      code,
      ms: Math.round(ms * 1000) / 1000,
    })
  }

  function verifyPermitFresh(db, issue, nowSec) {
    const row = db
      .prepare('SELECT 1 FROM permit WHERE bot = :bot AND issue = :issue AND until_s > :now')
      .get({ ':bot': botId, ':issue': issue, ':now': nowSec })
    return Boolean(row)
  }

  /**
   * Handle a single raw UTF-8 line (Buffer or string).
   * Never throws; always returns an OK or ERR protocol object.
   */
  function handleLine(rawInput) {
    const startHr = process.hrtime.bigint()
    const buf = Buffer.isBuffer(rawInput) ? rawInput : Buffer.from(String(rawInput), 'utf8')

    if (buf.length > MAX_LINE_BYTES) {
      const resp = makeErr(null, 'TOO_LARGE')
      emitAudit(null, null, 'TOO_LARGE', startHr)
      return resp
    }
    if (buf.length === 0) {
      const resp = makeErr(null, 'INVALID')
      emitAudit(null, null, 'INVALID', startHr)
      return resp
    }
    // Reject UTF-8 BOM
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      const resp = makeErr(null, 'INVALID')
      emitAudit(null, null, 'INVALID', startHr)
      return resp
    }
    // Reject NUL bytes
    if (buf.includes(0x00)) {
      const resp = makeErr(null, 'INVALID')
      emitAudit(null, null, 'INVALID', startHr)
      return resp
    }

    let text
    try {
      text = utf8Decoder.decode(buf)
    } catch {
      const resp = makeErr(null, 'INVALID')
      emitAudit(null, null, 'INVALID', startHr)
      return resp
    }

    const parsed = parseStrictJson(text)
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      const resp = makeErr(null, 'INVALID')
      emitAudit(null, null, 'INVALID', startHr)
      return resp
    }

    const req = parsed.value
    const nonIntPaths = parsed.nonIntPaths
    const rid = typeof req.rid === 'string' && ID_RE.test(req.rid) ? req.rid : null
    const methodName = typeof req.method === 'string' ? req.method : null

    // Check unregistered bot identity BEFORE any DB touch
    if (!botId) {
      const resp = makeErr(rid, 'DENIED')
      emitAudit(rid, methodName, 'DENIED', startHr)
      return resp
    }

    // Check top-level keys (strict allowlist; spoofing keys => DENIED without DB touch)
    const topKeys = Object.keys(req)
    for (const k of topKeys) {
      if (SPOOF_KEYS.has(k)) {
        const resp = makeErr(rid, 'DENIED')
        emitAudit(rid, methodName, 'DENIED', startHr)
        return resp
      }
      if (k !== 'v' && k !== 'rid' && k !== 'method' && k !== 'params') {
        const resp = makeErr(rid, 'INVALID')
        emitAudit(rid, methodName, 'INVALID', startHr)
        return resp
      }
    }

    // Check params spoofing keys early (before DB touch)
    if (isPlainObject(req.params)) {
      for (const pk of Object.keys(req.params)) {
        if (SPOOF_KEYS.has(pk)) {
          const resp = makeErr(rid, 'DENIED')
          emitAudit(rid, methodName, 'DENIED', startHr)
          return resp
        }
      }
    }

    // Validate v and rid
    if (req.v !== 1 || nonIntPaths.has('v') || !rid) {
      const resp = makeErr(rid, 'INVALID')
      emitAudit(rid, methodName, 'INVALID', startHr)
      return resp
    }

    // Validate method
    if (typeof req.method !== 'string') {
      const resp = makeErr(rid, 'INVALID')
      emitAudit(rid, null, 'INVALID', startHr)
      return resp
    }
    if (!ALLOWED_METHODS.has(req.method)) {
      const resp = makeErr(rid, 'DENIED')
      emitAudit(rid, req.method, 'DENIED', startHr)
      return resp
    }

    if (!isPlainObject(req.params)) {
      const resp = makeErr(rid, 'INVALID')
      emitAudit(rid, req.method, 'INVALID', startHr)
      return resp
    }

    const params = req.params
    const nowSec = getNowSec()
    let validated

    if (req.method === 'search') {
      for (const k of Object.keys(params)) {
        if (k !== 'query' && k !== 'as_of' && k !== 'limit') {
          const resp = makeErr(rid, 'INVALID')
          emitAudit(rid, req.method, 'INVALID', startHr)
          return resp
        }
      }
      if (typeof params.query !== 'string' || params.query.includes('\0')) {
        const resp = makeErr(rid, 'INVALID')
        emitAudit(rid, req.method, 'INVALID', startHr)
        return resp
      }
      const trimmedQuery = params.query.trim()
      const cpLen = countCodePoints(trimmedQuery)
      if (cpLen < 1 || cpLen > 128) {
        const resp = makeErr(rid, 'INVALID')
        emitAudit(rid, req.method, 'INVALID', startHr)
        return resp
      }
      let limit = 5
      if ('limit' in params) {
        if (
          typeof params.limit !== 'number' ||
          nonIntPaths.has('params.limit') ||
          !Number.isInteger(params.limit) ||
          params.limit < 1 ||
          params.limit > 10
        ) {
          const resp = makeErr(rid, 'INVALID')
          emitAudit(rid, req.method, 'INVALID', startHr)
          return resp
        }
        limit = params.limit
      }
      let asOfSec = nowSec
      if ('as_of' in params) {
        const parsedTime = parseUtcRfc3339(params.as_of)
        if (parsedTime === null || parsedTime > nowSec) {
          const resp = makeErr(rid, 'INVALID')
          emitAudit(rid, req.method, 'INVALID', startHr)
          return resp
        }
        asOfSec = parsedTime
      }
      validated = { query: trimmedQuery, limit, asOfSec }
    } else if (req.method === 'get_evidence') {
      const pKeys = Object.keys(params)
      if (pKeys.length !== 1 || pKeys[0] !== 'id' || typeof params.id !== 'string' || !ID_RE.test(params.id)) {
        const resp = makeErr(rid, 'INVALID')
        emitAudit(rid, req.method, 'INVALID', startHr)
        return resp
      }
      validated = { id: params.id }
    } else if (req.method === 'get_judgment') {
      for (const k of Object.keys(params)) {
        if (k !== 'issue' && k !== 'as_of') {
          const resp = makeErr(rid, 'INVALID')
          emitAudit(rid, req.method, 'INVALID', startHr)
          return resp
        }
      }
      if (typeof params.issue !== 'string' || !ID_RE.test(params.issue)) {
        const resp = makeErr(rid, 'INVALID')
        emitAudit(rid, req.method, 'INVALID', startHr)
        return resp
      }
      let asOfSec = nowSec
      if ('as_of' in params) {
        const parsedTime = parseUtcRfc3339(params.as_of)
        if (parsedTime === null || parsedTime > nowSec) {
          const resp = makeErr(rid, 'INVALID')
          emitAudit(rid, req.method, 'INVALID', startHr)
          return resp
        }
        asOfSec = parsedTime
      }
      validated = { issue: params.issue, asOfSec }
    }

    // Execute inside a single read-only transaction snapshot
    let db
    try {
      db = acquireDb()
    } catch {
      const resp = makeErr(rid, 'INTERNAL')
      emitAudit(rid, req.method, 'INTERNAL', startHr)
      return resp
    }

    const deadlineMs = Date.now() + timeoutMs
    let inTx = false
    try {
      dbTouchCount += 1
      db.exec('BEGIN DEFERRED')
      inTx = true

      if (beforeQueryHook) {
        beforeQueryHook({ method: req.method, rid, botId, db })
      }
      if (Date.now() > deadlineMs) {
        throw Object.assign(new Error('Query timeout'), { code: 'SHIYAN_TIMEOUT' })
      }

      if (req.method === 'search') {
        const rows = searchBot(db, {
          botId,
          query: validated.query,
          asOfSec: validated.asOfSec,
          nowSec,
          limit: validated.limit,
        })
        if (Date.now() > deadlineMs) {
          throw Object.assign(new Error('Query timeout'), { code: 'SHIYAN_TIMEOUT' })
        }
        db.exec('ROLLBACK')
        inTx = false

        // Pre-egress permit re-verification against latest committed revocation state
        const permittedIssues = new Map()
        const egressNow = getNowSec()
        const hits = []
        for (const row of rows) {
          if (!permittedIssues.has(row.issue)) {
            permittedIssues.set(row.issue, verifyPermitFresh(db, row.issue, egressNow))
          }
          if (!permittedIssues.get(row.issue)) continue
          hits.push({
            id: row.id,
            issue: row.issue,
            revision_id: row.revision_id,
            block_id: row.block_id,
            quote: row.quote,
            truncated: Boolean(row.truncated),
            known: formatUtcRfc3339(row.known),
            untrusted: true,
          })
        }
        const resp = makeOk(rid, { hits })
        emitAudit(rid, req.method, 'OK', startHr)
        return resp
      }

      if (req.method === 'get_evidence') {
        const ev = getEvidenceForBot(db, { botId, id: validated.id, nowSec })
        if (Date.now() > deadlineMs) {
          throw Object.assign(new Error('Query timeout'), { code: 'SHIYAN_TIMEOUT' })
        }
        db.exec('ROLLBACK')
        inTx = false

        if (!ev || !verifyPermitFresh(db, ev.issue, getNowSec())) {
          const resp = makeErr(rid, 'NOT_FOUND')
          emitAudit(rid, req.method, 'NOT_FOUND', startHr)
          return resp
        }
        const resp = makeOk(rid, {
          evidence: {
            id: ev.id,
            issue: ev.issue,
            revision_id: ev.revision_id,
            block_id: ev.block_id,
            quote: ev.quote,
            truncated: Boolean(ev.truncated),
            known: formatUtcRfc3339(ev.known),
            untrusted: true,
          },
        })
        emitAudit(rid, req.method, 'OK', startHr)
        return resp
      }

      // get_judgment
      const judgment = getJudgmentForBot(db, {
        botId,
        issue: validated.issue,
        asOfSec: validated.asOfSec,
        nowSec,
      })
      if (Date.now() > deadlineMs) {
        throw Object.assign(new Error('Query timeout'), { code: 'SHIYAN_TIMEOUT' })
      }
      db.exec('ROLLBACK')
      inTx = false

      if (!judgment || !verifyPermitFresh(db, judgment.issue, getNowSec())) {
        const resp = makeErr(rid, 'NOT_FOUND')
        emitAudit(rid, req.method, 'NOT_FOUND', startHr)
        return resp
      }
      const resp = makeOk(rid, {
        judgment: {
          issue: judgment.issue,
          version_id: judgment.version_id,
          confirmed_at: formatUtcRfc3339(judgment.confirmed_at),
          statement: judgment.statement,
          evidence_ids: judgment.evidence_ids,
        },
      })
      emitAudit(rid, req.method, 'OK', startHr)
      return resp
    } catch (err) {
      if (inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {}
      }
      if (err?.code === 'SHIYAN_TIMEOUT') {
        const resp = makeErr(rid, 'TIMEOUT')
        emitAudit(rid, req.method, 'TIMEOUT', startHr)
        return resp
      }
      if (isSqliteBusyError(err)) {
        const resp = makeErr(rid, 'BUSY')
        emitAudit(rid, req.method, 'BUSY', startHr)
        return resp
      }
      const resp = makeErr(rid, 'INTERNAL')
      emitAudit(rid, req.method, 'INTERNAL', startHr)
      return resp
    }
  }

  return {
    botId,
    handleLine,
    getDbTouchCount: () => dbTouchCount,
    close() {
      if (dbInstance && !opts.db) {
        try {
          dbInstance.close()
        } catch {}
        dbInstance = null
      }
    },
  }
}

/**
 * Stream JSONL lines from readable input to writable output with strict byte cap (<= 8192 bytes).
 */
export async function runRpcStream({ input, output, handler }) {
  let chunks = []
  let bufferedBytes = 0
  let oversized = false

  function flushLine(lineBuf) {
    let trimmed = lineBuf
    if (trimmed.length > 0 && trimmed[trimmed.length - 1] === 0x0d) {
      trimmed = trimmed.subarray(0, trimmed.length - 1)
    }
    const resp = handler.handleLine(trimmed)
    output.write(`${JSON.stringify(resp)}\n`)
  }

  const oversizedSentinel = Buffer.alloc(MAX_LINE_BYTES + 1, 0x20)
  function flushOversized() {
    const resp = handler.handleLine(oversizedSentinel)
    output.write(`${JSON.stringify(resp)}\n`)
  }

  for await (const rawChunk of input) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    let pos = 0
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos)
      if (nl === -1) {
        const slice = chunk.subarray(pos)
        if (!oversized) {
          if (bufferedBytes + slice.length > MAX_LINE_BYTES + 1) {
            oversized = true
            chunks = []
            bufferedBytes = 0
          } else {
            chunks.push(slice)
            bufferedBytes += slice.length
          }
        }
        break
      }

      const slice = chunk.subarray(pos, nl)
      if (oversized) {
        flushOversized()
        oversized = false
        chunks = []
        bufferedBytes = 0
      } else {
        if (bufferedBytes + slice.length > MAX_LINE_BYTES + 1) {
          flushOversized()
        } else {
          const lineBuf = chunks.length === 0 ? slice : Buffer.concat([...chunks, slice])
          flushLine(lineBuf)
        }
        chunks = []
        bufferedBytes = 0
      }
      pos = nl + 1
    }
  }

  if (oversized) {
    flushOversized()
  } else if (bufferedBytes > 0) {
    const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    flushLine(lineBuf)
  }
}

function createAuditWriter() {
  const auditFile = process.env.SHIYAN_RO_AUDIT_LOG
  const auditStderr = process.env.SHIYAN_RO_AUDIT_STDERR === '1'
  if (!auditFile && !auditStderr) return null
  return (entry) => {
    const line = `${JSON.stringify(entry)}\n`
    if (auditStderr) {
      try {
        process.stderr.write(line)
      } catch {}
    }
    if (auditFile) {
      try {
        fs.appendFileSync(auditFile, line, { mode: 0o600 })
      } catch {}
    }
  }
}

async function main() {
  process.umask(0o077)
  const args = process.argv.slice(2)
  if (args.length !== 1 || args[0] !== 'rpc') {
    process.stderr.write('Usage: shiyan-ro rpc\n')
    process.exit(2)
  }

  const rawBotId = process.env.SHIYAN_RO_BOT_ID || ''
  const botId = resolveTrustedBotId(rawBotId)
  const dbPath = process.env.SHIYAN_RO_DB || DEFAULT_PROD_DB
  const timeoutMs = Number(process.env.SHIYAN_RO_TIMEOUT_MS || 5000)
  const busyTimeoutMs = Number(process.env.SHIYAN_RO_BUSY_TIMEOUT_MS || 2000)

  let db = null
  // Only open the database if the identity is registered; unregistered bots are DENIED without touching DB.
  if (botId) {
    try {
      db = openReadOnlyDb(dbPath, busyTimeoutMs)
    } catch (err) {
      process.stderr.write(`shiyan-ro startup error: ${err.message}\n`)
      process.exit(2)
    }
  }

  const handler = createRoHandler({
    rawBotId,
    db,
    timeoutMs,
    onAudit: createAuditWriter(),
  })

  try {
    await runRpcStream({
      input: process.stdin,
      output: process.stdout,
      handler,
    })
  } catch (err) {
    process.stderr.write(`shiyan-ro transport error: ${err.message}\n`)
    process.exit(2)
  } finally {
    if (db) {
      try {
        db.close()
      } catch {}
    }
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  main()
}
