import assert from 'node:assert/strict'
import {captureCardLink, readUrl, validateUrl, STRATEGIES} from './wecom_capture_fallback.mjs'

assert.deepEqual(STRATEGIES, ['ax_visible_url', 'card_detail', 'context_menu', 'keyboard_copy', 'public_text_ocr'])
assert.equal(readUrl('preview https://example.org/a).'), 'https://example.org/a')
assert.equal(validateUrl('no link').diagnostic.kind, 'URL_NOT_FOUND')
assert.equal(validateUrl('https://example.org/a...', {}).diagnostic.kind, 'URL_TRUNCATED')
assert.equal(validateUrl('https://example.org/a', {previousUrl: 'https://example.org/a'}).diagnostic.kind, 'URL_UNCHANGED')
assert.equal(validateUrl('https://example.org/a', {cardUrl: 'https://example.org/b'}).diagnostic.kind, 'URL_MISMATCH')
assert.equal(validateUrl('https://example.org/a', {expectedDomain: 'mp.weixin.qq.com'}).diagnostic.kind, 'DOMAIN_MISMATCH')

const directCalls = []
const direct = await captureCardLink({
  selectCard: async () => { directCalls.push('select'); return {selected: true, screenshot: 'anchor.png'} },
  readAxUrl: async () => { directCalls.push('s1'); return {url: 'https://example.org/direct', screenshot: 'ax.png'} },
  openCardDetail: async () => { directCalls.push('s2'); return {url: 'https://example.org/detail'} },
  openContextMenu: async () => { directCalls.push('s3'); return {ok: true} },
  keyboardCopy: async () => { directCalls.push('s4'); return {ok: true} },
  readClipboard: async () => ({text: 'https://example.org/clipboard', beforeChangeCount: 1, afterChangeCount: 2}),
  readPublicText: async () => { directCalls.push('s5'); return {text: 'https://example.org/text'} }
})
assert.equal(direct.ok, true)
assert.equal(direct.method, 'ax_visible_url')
assert.equal(direct.url, 'https://example.org/direct')
assert.deepEqual(directCalls, ['select', 's1'])
assert.equal(direct.evidence.length, 1)
assert.equal(direct.evidence[0].method, 'ax_visible_url')
assert.equal(direct.evidence[0].selected, true)
assert.equal(direct.evidence[0].url_validation.ok, true)
assert.ok(Object.hasOwn(direct.evidence[0], 'clipboard_status'))
assert.ok(Object.hasOwn(direct.evidence[0], 'screenshot_or_digest'))

// AX providers may return a selected element with the public URL nested under
// attributes/AXURL while also exposing a title as its generic value. S1 must
// inspect the structured link before falling through to S2-S5.
const nestedAxCalls = []
const nestedAx = await captureCardLink({
  selectCard: async () => ({selected: true}),
  readAxUrl: async () => {
    nestedAxCalls.push('s1')
    return {
      element: {
        role: 'AXLink',
        value: '这是一篇公开文章',
        attributes: {AXURL: 'https://mp.weixin.qq.com/s/ax-element-187'}
      }
    }
  },
  openCardDetail: async () => { nestedAxCalls.push('s2'); return {url: 'https://example.org/wrong'} },
  expectedDomain: 'mp.weixin.qq.com'
})
assert.equal(nestedAx.ok, true)
assert.equal(nestedAx.method, 'ax_visible_url')
assert.equal(nestedAx.url, 'https://mp.weixin.qq.com/s/ax-element-187')
assert.deepEqual(nestedAxCalls, ['s1'])
assert.equal(nestedAx.evidence[0].attempt, 1)

const retryCalls = []
const retry = await captureCardLink({
  selectCard: async () => { retryCalls.push('select'); return {selected: true} },
  readAxUrl: async () => { retryCalls.push('s1'); return {ok: false, kind: 'AX_URL_ABSENT', detail: 'card exposes title only'} },
  openCardDetail: async () => { retryCalls.push('s2'); return {ok: false, kind: 'DETAIL_NO_URL', detail: 'no address field'} },
  openContextMenu: async () => { retryCalls.push('s3'); return {ok: false, kind: 'MENU_NOT_OPENED', detail: 'right click had no menu'} },
  keyboardCopy: async () => { retryCalls.push('s4'); return {ok: true, screenshot: 'copy.png'} },
  readClipboard: async context => {
    retryCalls.push(`clipboard:${context.method}`)
    return {text: 'https://example.org/article', beforeChangeCount: 10, afterChangeCount: 11, digest: 'sha256:new'}
  },
  cleanup: async context => { retryCalls.push(`cleanup:${context.method}`); return {ok: true} },
  cardFingerprint: 'sha256:card-fixture',
  runId: 'fixture-run'
})
assert.equal(retry.ok, true)
assert.equal(retry.method, 'keyboard_copy')
assert.equal(retry.url, 'https://example.org/article')
assert.deepEqual(retryCalls, ['select', 's1', 's2', 's3', 's4', 'clipboard:keyboard_copy', 'cleanup:keyboard_copy'])
assert.deepEqual(retry.evidence.map(item => item.method), ['ax_visible_url', 'card_detail', 'context_menu', 'keyboard_copy'])
for (const item of retry.evidence) {
  for (const key of ['method', 'attempt', 'selected', 'clipboard_status', 'url', 'url_validation', 'title_match', 'time_match', 'domain_match', 'screenshot_or_digest', 'at', 'reason', 'next']) {
    assert.ok(Object.hasOwn(item, key), `${item.method} missing ${key}`)
  }
}
assert.equal(retry.evidence[2].reason.kind, 'MENU_NOT_OPENED')
assert.equal(retry.evidence[3].clipboard_status, 'changed')
assert.equal(retry.evidence[3].clipboard.changed, true)
assert.equal(retry.evidence[3].clipboard.before_change_count, 10)
assert.equal(retry.evidence[3].clipboard.after_change_count, 11)
assert.deepEqual(retry.evidence[3].clipboard.uti_types, [])
assert.equal(retry.evidence[3].card_fingerprint, 'sha256:card-fixture')
assert.equal(retry.evidence[3].run_id, 'fixture-run')
assert.equal(retry.evidence[3].screenshot_or_digest.digest, 'sha256:new')

const textCalls = []
const text = await captureCardLink({
  selectCard: async () => ({selected: true}),
  readAxUrl: async () => false,
  openCardDetail: async () => false,
  openContextMenu: async () => false,
  keyboardCopy: async () => false,
  readPublicText: async () => {
    textCalls.push('s5')
    return {text: 'OPC 一人公司注册、入驻社区、申领补贴｜创业者实操全手册 10:48 https://mp.weixin.qq.com/s?__biz=demo&mid=1&idx=1', screenshot: 'ocr.png'}
  },
  title: 'OPC 一人公司注册、入驻社区、申领补贴｜创业者实操全手册',
  forwardedAt: '10:48',
  expectedDomain: 'mp.weixin.qq.com'
})
assert.equal(text.ok, true)
assert.equal(text.method, 'public_text_ocr')
assert.equal(text.evidence.length, 5)
assert.deepEqual(text.evidence.map(item => item.method), STRATEGIES)
assert.deepEqual(text.evidence.at(-1).title_time_domain_match, {title: true, time: true, domain: true})
assert.deepEqual(textCalls, ['s5'])

const stale = await captureCardLink({
  selectCard: async () => true,
  openContextMenu: async () => ({ok: true, menuItem: '复制链接'}),
  readClipboard: async () => ({text: 'https://example.org/old', beforeChangeCount: 7, afterChangeCount: 7}),
  keyboardCopy: async () => false,
  readPublicText: async () => false
})
assert.equal(stale.ok, false)
assert.equal(stale.evidence[0].method, 'ax_visible_url')
assert.equal(stale.evidence[2].reason.kind, 'CLIPBOARD_NO_CHANGE')
assert.equal(stale.evidence[2].clipboard_status, 'unchanged')

console.log('wecom_capture_fallback fixture: ok')

// S6 Android/device fallback is evidence-only, serialized after every desktop
// strategy, and must release its single-task lease on both success and failure.
let s6Locked = false
const s6Calls = []
const s6Url = 'https://mp.weixin.qq.com/s/abc123'
const s6 = await captureCardLink({
  selectCard: async () => ({selected: true}),
  readAxUrl: async () => false,
  openCardDetail: async () => false,
  openContextMenu: async () => false,
  keyboardCopy: async () => false,
  readPublicText: async () => false,
  externalFallback: async context => {
    s6Calls.push(['fallback', context.method, context.singleTask, context.evidenceOnly, context.desktopEvidence.length])
    assert.equal(context.method, 'android_s6_device')
    assert.equal(context.singleTask, true)
    assert.equal(context.evidenceOnly, true)
    assert.equal(context.desktopEvidence.length, 5)
    s6Locked = true
    return {
      text: s6Url,
      device: {serial: 'fixture-redmi', model: 'Redmi K50 Ultra'},
      lease: {id: 'lease-s6-1', status: 'acquired'},
      lock: {id: 'lock-s6-1', mode: 'single-task'},
      screenshot: 's6.png',
      title_match: true,
      domain_match: true
    }
  },
  cleanup: async context => {
    s6Calls.push(['cleanup', context.method])
    assert.equal(context.method, 'android_s6_device')
    s6Locked = false
    return {ok: true, status: 'reclaimed', reclaimed: true}
  },
  expectedDomain: 'mp.weixin.qq.com',
  cardFingerprint: 'sha256:s6-card',
  runId: 's6-fixture'
})
assert.equal(s6.ok, true)
assert.equal(s6.method, 'android_s6_device')
assert.equal(s6.url, s6Url)
assert.equal(s6.evidence.length, 6)
assert.equal(s6.evidence.at(-1).method, 'android_s6_device')
assert.deepEqual(s6.evidence.at(-1).device, {serial: 'fixture-redmi', model: 'Redmi K50 Ultra'})
assert.equal(s6.evidence.at(-1).lease.id, 'lease-s6-1')
assert.equal(s6.evidence.at(-1).lock.id, 'lock-s6-1')
assert.equal(s6.evidence.at(-1).reclaimed, true)
assert.equal(s6.evidence.at(-1).cleanup_status, 'reclaimed')
assert.equal(s6Locked, false)
assert.deepEqual(s6Calls, [
  ['fallback', 'android_s6_device', true, true, 5],
  ['cleanup', 'android_s6_device']
])

let badCleanup = false
const s6Bad = await captureCardLink({
  selectCard: async () => true,
  readAxUrl: async () => false,
  openCardDetail: async () => false,
  openContextMenu: async () => false,
  keyboardCopy: async () => false,
  readPublicText: async () => false,
  deviceFallback: async () => ({text: 'https://evil.example/article', device: {serial: 'fixture-redmi'}, lease: {id: 'lease-s6-2'}}),
  cleanup: async () => { badCleanup = true; return {ok: true, status: 'reclaimed', reclaimed: true} },
  expectedDomain: 'mp.weixin.qq.com'
})
assert.equal(s6Bad.ok, false)
assert.equal(s6Bad.evidence.at(-1).method, 'android_s6_device')
assert.equal(s6Bad.evidence.at(-1).reason.kind, 'DOMAIN_MISMATCH')
assert.equal(s6Bad.evidence.at(-1).cleanup_status, 'reclaimed')
assert.equal(badCleanup, true)

console.log('wecom_capture_s6 fixture: ok')
