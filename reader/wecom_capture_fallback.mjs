/**
 * Controlled WeCom card-link fallback.
 *
 * This adapter has no ingest, gate, or UI side effects of its own. Callers
 * provide the UI/clipboard callbacks. It runs a fixed S1 -> S5 waterfall and
 * returns an auditable URL-evidence record for every attempted method.
 * An optional external/device fallback is invoked exactly once after S1-S5 fail.
 */

const STRATEGIES = [
  'ax_visible_url',
  'card_detail',
  'context_menu',
  'keyboard_copy',
  'public_text_ocr'
]
const COPY_MENU_RE = /^(复制链接|复制网址|copy\s+(?:link|url))$/i

function diagnostic(step, kind, detail, extra = {}) {
  return {step, kind, detail: String(detail || ''), ...extra}
}

function normaliseText(value) {
  return String(value ?? '').trim()
}

function extractUrl(value) {
  const raw = normaliseText(value)
  if (!raw) return {url: null, truncated: false}
  const match = raw.match(/https?:\/\/[^\s<>"']+/i)
  if (!match) return {url: null, truncated: /(?:\.\.\.|…)\s*$/.test(raw)}
  const candidate = match[0]
  const truncated = /(?:\.\.\.|…)\s*$/.test(raw)
  return {
    url: candidate.replace(/[.,，。)\]}]+$/, ''),
    truncated
  }
}

function readUrl(value) {
  return extractUrl(value).url
}

function normaliseHost(host) {
  return normaliseText(host).toLowerCase().replace(/^www\./, '')
}

function isAllowedHost(host, allowedDomains = null) {
  if (!allowedDomains || !allowedDomains.length) return true
  const value = normaliseHost(host)
  return allowedDomains.some(domain => {
    const expected = normaliseHost(domain)
    return value === expected || value.endsWith(`.${expected}`)
  })
}

function validateUrl(raw, {
  previousUrl = null,
  cardUrl = null,
  allowedDomains = null,
  expectedDomain = null
} = {}) {
  const extracted = extractUrl(raw)
  if (extracted.truncated) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_TRUNCATED', 'candidate URL is visibly truncated')}
  }
  if (!extracted.url) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_NOT_FOUND', 'text has no http(s) URL')}
  }
  const url = extracted.url
  let parsed
  try { parsed = new URL(url) } catch (error) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_INVALID', error.message, {url})}
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_INVALID', 'unsupported URL', {url})}
  }
  const domains = expectedDomain ? [expectedDomain] : allowedDomains
  if (!isAllowedHost(parsed.hostname, domains)) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'DOMAIN_MISMATCH', 'URL host is outside the allowed public domain', {url, host: parsed.hostname})}
  }
  if (previousUrl && url === previousUrl) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_UNCHANGED', 'URL equals prior capture', {url})}
  }
  if (cardUrl && url !== cardUrl) {
    return {ok: false, diagnostic: diagnostic('url_validate', 'URL_MISMATCH', 'URL differs from card URL', {url, cardUrl})}
  }
  return {ok: true, url, parsed}
}

function sourceObject(value) {
  if (value && typeof value === 'object') return value
  return {text: value}
}

// AX providers do not agree on whether a link is returned as a flat field or
// as an attribute of the element node. Keep this allow-list deliberately
// narrow so S1 never walks arbitrary UI text or another card's subtree. AX
// fields are checked before generic URL/text aliases, then one level of the
// common element/attributes wrappers is inspected.
const AX_SOURCE_FIELDS = [
  'AXURL', 'AXUrl', 'axURL', 'axUrl', 'ax_url',
  'AXLink', 'axLink', 'ax_link',
  'AXValue', 'axValue', 'ax_value'
]
const AX_WRAPPER_FIELDS = ['element', 'node', 'link', 'ax', 'attributes', 'attribute', 'properties']
const GENERIC_SOURCE_FIELDS = ['url', 'href', 'text', 'clipboard_text', 'clipboardText', 'value', 'visibleText']

function sourceText(value, depth = 0, seen = new Set()) {
  if (typeof value === 'string' || typeof value === 'number') return value
  if (value === true || value === false || value == null || depth > 2) return ''
  if (typeof value !== 'object' || seen.has(value)) return ''
  seen.add(value)
  const source = sourceObject(value)
  for (const field of AX_SOURCE_FIELDS) {
    const candidate = source[field]
    if (typeof candidate === 'string' || typeof candidate === 'number') return candidate
    const nested = sourceText(candidate, depth + 1, seen)
    if (nested) return nested
  }
  if (depth < 2) {
    for (const field of AX_WRAPPER_FIELDS) {
      const nested = sourceText(source[field], depth + 1, seen)
      if (nested) return nested
    }
  }
  for (const field of GENERIC_SOURCE_FIELDS) {
    const candidate = source[field]
    if (typeof candidate === 'string' || typeof candidate === 'number') return candidate
    const nested = sourceText(candidate, depth + 1, seen)
    if (nested) return nested
  }
  return ''
}

function evidenceRecord({
  method,
  attempt,
  selected,
  clipboardStatus = 'not_used',
  url = null,
  urlValidation = null,
  titleMatch = null,
  timeMatch = null,
  domainMatch = null,
  screenshotOrDigest = null,
  clipboard = null,
  cardFingerprint = null,
  runId = null,
  reason = null,
  next = null,
  extra = {}
}) {
  return {
    method,
    attempt,
    selected: Boolean(selected),
    clipboard_status: clipboardStatus,
    url,
    url_validation: urlValidation,
    title_match: titleMatch,
    time_match: timeMatch,
    domain_match: domainMatch,
    title_time_domain_match: {title: titleMatch, time: timeMatch, domain: domainMatch},
    screenshot_or_digest: screenshotOrDigest,
    clipboard,
    card_fingerprint: cardFingerprint,
    run_id: runId,
    at: new Date().toISOString(),
    reason,
    next,
    ...extra
  }
}

function evidenceArtifact(source) {
  if (!source || typeof source !== 'object') return null
  if (source.screenshot || source.digest) {
    return {screenshot: source.screenshot ?? null, digest: source.digest ?? null}
  }
  if (source.screenshot_or_digest) return source.screenshot_or_digest
  return null
}

function clipboardInfo(source) {
  const value = sourceObject(source)
  const before = value.beforeChangeCount ?? value.before_change_count ?? value.before ?? null
  const after = value.afterChangeCount ?? value.after_change_count ?? value.after ?? value.changeCount ?? null
  const changed = typeof value.changed === 'boolean'
    ? value.changed
    : Number.isFinite(Number(before)) && Number.isFinite(Number(after))
      ? Number(after) > Number(before)
      : null
  const text = normaliseText(sourceText(value))
  return {
    text,
    before,
    after,
    changed,
    status: !text ? 'empty' : changed === false ? 'unchanged' : changed === true ? 'changed' : 'unknown',
    utiTypes: value.utiTypes ?? value.uti_types ?? [],
    digest: value.digest ?? null,
    screenshot: value.screenshot ?? null
  }
}

function clipboardEvidence(method, info) {
  if (!info) return {used: false, before_change_count: null, after_change_count: null, changed: null, uti_types: [], captured_length: 0}
  return {
    used: Boolean(method === STRATEGIES[2] || method === STRATEGIES[3]),
    before_change_count: info.before,
    after_change_count: info.after,
    changed: info.changed,
    uti_types: info.utiTypes,
    captured_length: info.text.length,
    digest: info.digest ?? null
  }
}

function matchesVisibleMetadata(text, source, {title = null, forwardedAt = null, expectedDomain = null} = {}) {
  const value = sourceObject(source)
  const haystack = normaliseText(text).toLocaleLowerCase()
  const titleMatch = typeof value.title_match === 'boolean'
    ? value.title_match
    : title ? haystack.includes(normaliseText(title).toLocaleLowerCase()) : null
  const timeNeedle = normaliseText(forwardedAt)
  const timeMatch = typeof value.time_match === 'boolean'
    ? value.time_match
    : timeNeedle ? haystack.includes(timeNeedle.toLocaleLowerCase()) : null
  const domainMatch = typeof value.domain_match === 'boolean'
    ? value.domain_match
    : expectedDomain ? (() => {
        const extracted = extractUrl(text)
        if (!extracted.url) return false
        try { return normaliseHost(new URL(extracted.url).hostname) === normaliseHost(expectedDomain) } catch { return false }
      })() : null
  return {titleMatch, timeMatch, domainMatch}
}

async function callCallback(callback, context, method, diagnostics) {
  if (typeof callback !== 'function') {
    const d = diagnostic(method, 'CALLBACK_UNAVAILABLE', `${method} callback is required`)
    diagnostics.push(d)
    return {ok: false, value: null, error: d}
  }
  try {
    const value = await callback(context)
    if (value === false || (value && value.ok === false)) {
      const source = sourceObject(value)
      const d = diagnostic(method, source.kind || 'STEP_FAILED', source.detail || `${method} step failed`, source)
      diagnostics.push(d)
      return {ok: false, value, error: d}
    }
    return {ok: true, value}
  } catch (error) {
    const d = diagnostic(method, 'STEP_EXCEPTION', error.message)
    diagnostics.push(d)
    return {ok: false, value: null, error: d}
  }
}

async function cleanUp(method, cleanup, context, diagnostics) {
  if (typeof cleanup !== 'function') return {ok: true, evidence: null}
  const result = await callCallback(cleanup, {...context, method}, `${method}_cleanup`, diagnostics)
  if (!result.ok) return {ok: false, evidence: result.error}
  const source = sourceObject(result.value)
  if (source.ok === false) {
    const d = diagnostic(method, 'CLEANUP_FAILED', source.detail || 'UI cleanup failed', source)
    diagnostics.push(d)
    return {ok: false, evidence: d}
  }
  return {ok: true, evidence: source}
}

function addEvidence(evidence, diagnostics, record, failure = null) {
  evidence.push(record)
  if (failure) diagnostics.push(failure)
}

/**
 * Run one controlled capture with a fixed S1 -> S5 strategy order.
 * The old selectCard/openContextMenu/keyboardCopy/readClipboard callbacks stay
 * supported as aliases for S3/S4 callers.
 */
export async function captureCardLink({
  selectCard,
  readAxUrl,
  axVisibleUrl,
  openCardDetail,
  cardDetail,
  openContextMenu,
  keyboardCopy,
  readClipboard,
  readPublicText,
  publicText,
  ocrText,
  cleanup,
  previousUrl = null,
  cardUrl = null,
  allowedDomains = null,
  expectedDomain = null,
  cardFingerprint = null,
  runId = null,
  title = null,
  forwardedAt = null,
  requireFreshClipboard = true,
  // S6 is an evidence-only callback. It must own its device lease/lock and
  // return a candidate URL plus provenance. It is never called before S1-S5 fail.
  externalFallback = null,
  deviceFallback = null,
  diagnostics = []
} = {}) {
  const evidence = []
  const anchor = await callCallback(selectCard, {previousUrl, cardUrl, title, forwardedAt}, 'select_card', diagnostics)
  if (!anchor.ok) {
    return {ok: false, stage: 'select', diagnostics, evidence, attempts: evidence}
  }
  const anchorSource = sourceObject(anchor.value)
  const selected = anchorSource.selected !== false
  let attempt = 0

  const methods = [
    {method: STRATEGIES[0], callback: readAxUrl ?? axVisibleUrl, clipboard: false},
    {method: STRATEGIES[1], callback: openCardDetail ?? cardDetail, clipboard: false},
    {method: STRATEGIES[2], callback: openContextMenu, clipboard: true},
    {method: STRATEGIES[3], callback: keyboardCopy, clipboard: true},
    {method: STRATEGIES[4], callback: readPublicText ?? publicText ?? ocrText, clipboard: false, text: true}
  ]

  for (const strategy of methods) {
    attempt += 1
    const {method, callback} = strategy
    const context = {method, attempt, selected, previousUrl, cardUrl, title, forwardedAt}
    const action = await callCallback(callback, context, method, diagnostics)
    let source = sourceObject(action.value)
    let candidate = null
    let clipboardStatus = 'not_used'
    let clipboardMeta = null
    let titleMatch = null
    let timeMatch = null
    let domainMatch = null
    let urlValidation = null
    let reason = null
    let artifact = evidenceArtifact(source)

    if (!action.ok) {
      reason = action.error
    } else if (strategy.clipboard) {
      if (method === STRATEGIES[2] && source.menuItem && !COPY_MENU_RE.test(String(source.menuItem).trim())) {
        reason = diagnostic(method, 'MENU_ITEM_NOT_ALLOWED', 'context menu did not expose an approved copy-link item', {menuItem: source.menuItem})
        diagnostics.push(reason)
      } else {
        let copied = source
        if (!sourceText(copied) && typeof readClipboard === 'function') {
          const read = await callCallback(readClipboard, context, 'clipboard_read', diagnostics)
          if (!read.ok) {
            reason = read.error
          } else {
            copied = sourceObject(read.value)
          }
        }
        const clip = clipboardInfo(copied)
        clipboardMeta = clip
        clipboardStatus = clip.status
        const clipArtifact = evidenceArtifact(clip)
        if (artifact && clipArtifact) {
          artifact = {screenshot: artifact.screenshot ?? clipArtifact.screenshot ?? null, digest: artifact.digest ?? clipArtifact.digest ?? null}
        } else {
          artifact = artifact ?? clipArtifact
        }
        if (!clip.text) {
          reason = reason ?? diagnostic('clipboard_read', 'CLIPBOARD_EMPTY', 'clipboard is empty')
          diagnostics.push(reason)
        } else if (requireFreshClipboard && clip.changed !== true) {
          reason = diagnostic('clipboard_read', clip.changed === false ? 'CLIPBOARD_NO_CHANGE' : 'CLIPBOARD_CHANGE_UNKNOWN', clip.changed === false ? 'clipboard changeCount did not advance' : 'clipboard changeCount was not provided')
          diagnostics.push(reason)
        } else {
          candidate = clip.text
        }
      }
    } else {
      candidate = sourceText(source)
    }

    if (candidate) {
      const checked = validateUrl(candidate, {previousUrl, cardUrl, allowedDomains, expectedDomain})
      urlValidation = {ok: checked.ok, kind: checked.diagnostic?.kind ?? null, detail: checked.diagnostic?.detail ?? null}
      if (checked.ok) {
        const metadata = strategy.text
          ? matchesVisibleMetadata(candidate, source, {title, forwardedAt, expectedDomain})
          : {titleMatch: source.title_match ?? null, timeMatch: source.time_match ?? null, domainMatch: source.domain_match ?? null}
        titleMatch = metadata.titleMatch
        timeMatch = metadata.timeMatch
        domainMatch = metadata.domainMatch
        if (strategy.text && ((title && titleMatch !== true) || (forwardedAt && timeMatch !== true) || (expectedDomain && domainMatch !== true))) {
          reason = diagnostic(method, 'TEXT_METADATA_MISMATCH', 'visible URL text did not match expected title/time/domain', {titleMatch, timeMatch, domainMatch})
          diagnostics.push(reason)
        } else {
          const cleaned = await cleanUp(method, cleanup, context, diagnostics)
          if (!cleaned.ok) {
            reason = diagnostic(method, 'CLEANUP_FAILED', 'UI cleanup could not be verified')
            diagnostics.push(reason)
          } else {
            const record = evidenceRecord({method, attempt, selected, clipboardStatus, clipboard: clipboardEvidence(method, clipboardMeta), cardFingerprint, runId, url: checked.url, urlValidation, titleMatch, timeMatch, domainMatch, screenshotOrDigest: artifact, reason: null, next: null})
            addEvidence(evidence, diagnostics, record)
            diagnostics.push({step: method, kind: 'URL_ACCEPTED', detail: checked.url, method, attempt})
            return {ok: true, stage: 'capture', url: checked.url, method, evidence, attempts: evidence, diagnostics}
          }
        }
      } else {
        reason = checked.diagnostic
        diagnostics.push(reason)
      }
    }

    const next = STRATEGIES[attempt] ?? null
    const record = evidenceRecord({method, attempt, selected, clipboardStatus, clipboard: clipboardEvidence(method, clipboardMeta), cardFingerprint, runId, url: candidate ? readUrl(candidate) : null, urlValidation, titleMatch, timeMatch, domainMatch, screenshotOrDigest: artifact, reason: reason ? {kind: reason.kind, detail: reason.detail} : {kind: 'NO_URL', detail: 'strategy did not produce a validated URL'}, next})
    addEvidence(evidence, diagnostics, record)
  }

  // S6 is deliberately outside the desktop waterfall. The callback is invoked
  // once, after every desktop strategy has produced an auditable failure. It
  // may read a leased device, but it must return evidence only. No ingest, gate,
  // receive, or database callback is passed into this surface.
  const fallback = typeof externalFallback === 'function' ? externalFallback
    : typeof deviceFallback === 'function' ? deviceFallback : null
  if (fallback) {
    attempt += 1
    const method = 'android_s6_device'
    const context = {
      method, attempt, selected, previousUrl, cardUrl, title, forwardedAt,
      desktopEvidence: evidence.slice(),
      desktopDiagnostics: diagnostics.slice(),
      singleTask: true,
      evidenceOnly: true,
      releaseRequired: true
    }
    const action = await callCallback(fallback, context, method, diagnostics)
    const source = sourceObject(action.value)
    const artifact = evidenceArtifact(source)
    const candidate = action.ok ? sourceText(source) : null
    let clipboardStatus = source.clipboard_status ?? source.clipboardStatus ?? 'not_used'
    let clipboardMeta = null
    if (source.clipboard && typeof source.clipboard === 'object') {
      clipboardMeta = clipboardInfo(source.clipboard)
      clipboardStatus = clipboardMeta.status
    }
    let urlValidation = null
    let titleMatch = typeof source.title_match === 'boolean' ? source.title_match : null
    let timeMatch = typeof source.time_match === 'boolean' ? source.time_match : null
    let domainMatch = typeof source.domain_match === 'boolean' ? source.domain_match : null
    let reason = action.ok ? null : action.error
    let checkedUrl = null
    if (action.ok && candidate) {
      const checked = validateUrl(candidate, {previousUrl, cardUrl, allowedDomains, expectedDomain})
      urlValidation = {ok: checked.ok, kind: checked.diagnostic?.kind ?? null, detail: checked.diagnostic?.detail ?? null}
      if (checked.ok) {
        checkedUrl = checked.url
        domainMatch = domainMatch ?? (expectedDomain
          ? normaliseHost(new URL(checked.url).hostname) === normaliseHost(expectedDomain)
          : null)
      } else {
        reason = checked.diagnostic
        diagnostics.push(reason)
      }
    } else if (action.ok && !candidate) {
      reason = diagnostic(method, 'URL_NOT_FOUND', 'S6 device fallback returned no URL candidate')
      diagnostics.push(reason)
    }
    // Device cleanup is mandatory even when the callback failed or the URL was
    // rejected, so a stale lease cannot block the next message.
    const cleaned = await cleanUp(method, cleanup, context, diagnostics)
    const cleanupEvidence = sourceObject(cleaned.evidence)
    if (!cleaned.ok) {
      reason = diagnostic(method, 'CLEANUP_FAILED', 'S6 device lease/lock cleanup could not be verified')
      diagnostics.push(reason)
    }
    if (checkedUrl && cleaned.ok) {
      const record = evidenceRecord({
        method, attempt, selected, clipboardStatus,
        clipboard: clipboardEvidence(method, clipboardMeta),
        cardFingerprint, runId, url: checkedUrl, urlValidation,
        titleMatch, timeMatch, domainMatch, screenshotOrDigest: artifact,
        reason: null, next: null,
        extra: {
          fallback: true,
          device: source.device ?? null,
          lease: source.lease ?? source.device_lease ?? null,
          lock: source.lock ?? source.single_task_lock ?? null,
          reclaimed: source.reclaimed ?? cleanupEvidence.reclaimed ?? null,
          cleanup_status: cleanupEvidence.status ?? (cleanupEvidence.ok === false ? 'failed' : 'verified')
        }
      })
      addEvidence(evidence, diagnostics, record)
      diagnostics.push({step: method, kind: 'URL_ACCEPTED', detail: checkedUrl, method, attempt})
      return {ok: true, stage: 'capture', url: checkedUrl, method, evidence, attempts: evidence, diagnostics}
    }
    const record = evidenceRecord({
      method, attempt, selected, clipboardStatus,
      clipboard: clipboardEvidence(method, clipboardMeta),
      cardFingerprint, runId, url: candidate ? readUrl(candidate) : null,
      urlValidation, titleMatch, timeMatch, domainMatch,
      screenshotOrDigest: artifact,
      reason: reason ? {kind: reason.kind, detail: reason.detail} : {kind: 'NO_URL', detail: 'S6 device fallback did not produce a validated URL'},
      next: null,
      extra: {
        fallback: true,
        device: source.device ?? null,
        lease: source.lease ?? source.device_lease ?? null,
        lock: source.lock ?? source.single_task_lock ?? null,
        reclaimed: source.reclaimed ?? null,
        cleanup_status: cleanupEvidence.status ?? (cleaned.ok ? 'verified' : 'failed')
      }
    })
    addEvidence(evidence, diagnostics, record)
  }

  return {ok: false, stage: 'capture', diagnostics, evidence, attempts: evidence}
}

export {readUrl, validateUrl, STRATEGIES}
