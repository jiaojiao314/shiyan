import fs from 'node:fs'
import {dbOpen} from '../reader/db.mjs'
import {runEditorialPipeline} from '../reader/v3_editorial.mjs'

function fromRevision(db, revision) {
  if (!/^[a-f0-9]{64}$/.test(revision || '')) throw new Error('请提供详情页的版本 ID')
  const row = db.prepare('SELECT r.data FROM revision r JOIN visible s ON r.slug=s.slug WHERE r.id=?').get(revision)
  if (!row) throw new Error('找不到可见版本')
  const data = JSON.parse(row.data)
  if (!data.complete || data.grade === 'partial') throw new Error('先补齐原件再做完整分析')
  const blocks = data.blocks.filter(block => block.type !== 'image' && block.text?.trim()).slice(0, 24)
  return {
    job: 'local-' + revision,
    owner_note: data.title,
    evidence: blocks.map(block => ({
      evidence_id: block.id, revision_id: revision, block_id: block.id,
      origin: data.url || null, quote: block.text.slice(0, 1500), context: block.text.slice(0, 1500),
    })),
  }
}

// Local rule engine by default. An authorized model adapter can use the same pipeline and evidence schema.
const [input, revision] = process.argv.slice(2)
const db = dbOpen()
try {
  const material = input === '--revision' ? fromRevision(db, revision) : JSON.parse(fs.readFileSync(input, 'utf8'))
  const result = await runEditorialPipeline(material, {db})
  console.log(JSON.stringify({job:result.I.job, tier:result.S3.tier, title:result.S3.title.text,
    draft:result.draft || result.S5, evidence:result.I.evidence.map(x=>({id:x.evidence_id,revision:x.revision_id,block:x.block_id}))}))
} finally {
  db.close()
}
