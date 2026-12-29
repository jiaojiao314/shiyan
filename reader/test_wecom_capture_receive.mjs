import assert from 'node:assert/strict'
import {captureAndReceive} from './wecom_capture_receive.mjs'

let receives = 0
const baseCapture = async () => ({ok: true, url: 'https://example.org/public', diagnostics: []})
const ok = await captureAndReceive({
  capture: baseCapture,
  fetchArticle: async url => ({complete: true, body: 'full body', images: ['hero.png'], url}),
  buildEvent: async ({url, article}) => ({event_id: 'a'.repeat(64), status: 'complete', source_url: url, body: article.body}),
  receive: async event => { receives += 1; return {status: 'accepted', business_status: 'complete', event_id: event.event_id} }
})
assert.equal(ok.ok, true)
assert.equal(ok.evidence.length, 0)
assert.equal(receives, 1)

const blocked = await captureAndReceive({
  capture: baseCapture,
  fetchArticle: async () => ({complete: false, body: 'preview only', images: []}),
  buildEvent: async () => { throw new Error('must not build incomplete event') },
  receive: async () => { throw new Error('must not receive incomplete event') }
})
assert.equal(blocked.ok, false)
assert.equal(blocked.stage, 'article_fetch')
assert.equal(blocked.diagnostics.at(-1).kind, 'INCOMPLETE_ARTICLE')

const failedCapture = await captureAndReceive({capture: async () => ({ok: false, diagnostics: [{step: 'clipboard_read', kind: 'CLIPBOARD_EMPTY'}]}), receive: async () => { throw new Error('must not receive') }})
assert.equal(failedCapture.ok, false)
assert.equal(failedCapture.stage, 'capture')
assert.deepEqual(failedCapture.evidence, [])

const failedEventBuild = await captureAndReceive({
  capture: baseCapture,
  fetchArticle: async url => ({complete: true, body: 'full body', images: [], url}),
  buildEvent: async () => { throw new Error('event schema mismatch') },
  receive: async () => { throw new Error('must not receive failed event') }
})
assert.equal(failedEventBuild.ok, false)
assert.equal(failedEventBuild.stage, 'receive')
assert.equal(failedEventBuild.diagnostics.at(-1).kind, 'EVENT_BUILD_FAILED')
assert.match(failedEventBuild.diagnostics.at(-1).detail, /schema mismatch/)

const normalized = await captureAndReceive({
  capture: async () => ({ok: true, url: 'https://mp.weixin.qq.com/s?__biz=x&mid=1&idx=1&sn='+'a'.repeat(32)+'#rd'}),
  fetchArticle: async url => ({complete: true, body: 'full body', images: [], url}),
  buildEvent: async ({url}) => ({event_id: 'b'.repeat(64), status: 'complete', source_url: url}),
  receive: async event => ({status: 'accepted', business_status: 'complete', source_url: event.source_url})
})
assert.equal(normalized.ok, true)
assert.doesNotMatch(normalized.url, /#rd$/)

const pending = await captureAndReceive({
  capture: baseCapture,
  fetchArticle: async url => ({complete: true, body: 'full body', images: [], url}),
  buildEvent: async ({url}) => ({event_id: 'c'.repeat(64), status: 'complete', source_url: url}),
  receive: async () => ({status: 'accepted', business_status: 'pending', state: 'need', reason: 'unreadable'})
})
assert.equal(pending.ok, false)
assert.equal(pending.stage, 'receive')
assert.equal(pending.diagnostics.at(-1).kind, 'RECEIVE_INCOMPLETE')

const thrown = await captureAndReceive({
  capture: baseCapture,
  fetchArticle: async url => ({complete: true, body: 'full body', images: [], url}),
  buildEvent: async ({url}) => ({event_id: 'd'.repeat(64), status: 'complete', source_url: url}),
  receive: async () => { throw new Error('receive unavailable') }
})
assert.equal(thrown.ok, false)
assert.equal(thrown.diagnostics.at(-1).kind, 'RECEIVE_FAILED')

console.log('wecom_capture_receive fixture: ok')
