/**
 * Glue for the 04 receive chain. It only admits a card after the controlled
 * link adapter and full-public-article fetch both succeed. Gate ownership,
 * deduplication, ingest, and analysis remain the caller's existing services.
 */
import {captureCardLink} from './wecom_capture_fallback.mjs'

function normalisePublicUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  try {
    const url = new URL(value.trim())
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return ''
    if (url.hostname.toLowerCase() === 'mp.weixin.qq.com' && url.hash === '#rd') url.hash = ''
    return url.href
  } catch {
    return ''
  }
}

export async function captureAndReceive({
  capture = captureCardLink,
  captureArgs = {},
  fetchArticle,
  buildEvent,
  receive,
  diagnostics = []
} = {}) {
  const link = await capture({...captureArgs, diagnostics})
  const evidence = link?.evidence || link?.attempts || []
  if (!link?.ok || !link.url) {
    return {ok: false, stage: 'capture', evidence, diagnostics: link?.diagnostics || diagnostics}
  }
  const capturedUrl = normalisePublicUrl(link.url)
  if (!capturedUrl) {
    diagnostics.push({step: 'url_validate', kind: 'URL_INVALID', detail: 'capture returned a non-public URL'})
    return {ok: false, stage: 'capture', evidence, diagnostics}
  }
  if (typeof fetchArticle !== 'function') {
    diagnostics.push({step: 'article_fetch', kind: 'CALLBACK_UNAVAILABLE', detail: 'public article fetch callback is required'})
    return {ok: false, stage: 'article_fetch', evidence, diagnostics}
  }
  let article
  try { article = await fetchArticle(capturedUrl) } catch (error) {
    diagnostics.push({step: 'article_fetch', kind: 'FETCH_FAILED', detail: String(error.message || error)})
    return {ok: false, stage: 'article_fetch', evidence, diagnostics}
  }
  if (!article?.complete || !article?.body || !Array.isArray(article.images)) {
    diagnostics.push({step: 'article_fetch', kind: 'INCOMPLETE_ARTICLE', detail: 'full body and image list are required'})
    return {ok: false, stage: 'article_fetch', evidence, diagnostics}
  }
  if (typeof buildEvent !== 'function' || typeof receive !== 'function') {
    diagnostics.push({step: 'receive', kind: 'CALLBACK_UNAVAILABLE', detail: 'event builder and receive callbacks are required'})
    return {ok: false, stage: 'receive', evidence, diagnostics}
  }
  let event
  try {
    event = await buildEvent({url: capturedUrl, article})
  } catch (error) {
    diagnostics.push({step: 'receive', kind: 'EVENT_BUILD_FAILED', detail: String(error.message || error)})
    return {ok: false, stage: 'receive', evidence, diagnostics}
  }
  const eventUrl = normalisePublicUrl(event?.source_url)
  if (!event || event.status !== 'complete' || eventUrl !== capturedUrl) {
    diagnostics.push({step: 'receive', kind: 'EVENT_NOT_COMPLETE', detail: 'event must retain validated public URL and complete status'})
    return {ok: false, stage: 'receive', evidence, diagnostics}
  }
  const normalizedEvent = event.source_url === eventUrl ? event : {...event, source_url: eventUrl}
  let receipt
  try {
    receipt = await receive(normalizedEvent)
  } catch (error) {
    diagnostics.push({step: 'receive', kind: 'RECEIVE_FAILED', detail: String(error.message || error)})
    return {ok: false, stage: 'receive', url: capturedUrl, method: link.method || null, evidence, event: normalizedEvent, diagnostics}
  }
  if (receipt?.status !== 'accepted' || receipt?.business_status !== 'complete') {
    const kind = receipt?.status === 'rejected'
      ? 'RECEIVE_REJECTED'
      : receipt?.business_status === 'pending' || receipt?.state === 'need'
        ? 'RECEIVE_INCOMPLETE'
        : 'RECEIVE_UNCONFIRMED'
    diagnostics.push({step: 'receive', kind, detail: 'only accepted + complete receipts close the capture'})
    return {ok: false, stage: 'receive', url: capturedUrl, method: link.method || null, evidence, event: normalizedEvent, receipt, diagnostics}
  }
  return {ok: true, stage: 'receive', url: capturedUrl, method: link.method || null, evidence, event: normalizedEvent, receipt, diagnostics}
}
