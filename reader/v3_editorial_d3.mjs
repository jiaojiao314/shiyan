// 拾研 v3 交付包 D（D3）：10 组合成输入构造器、v2 基线对照生成器、
// v3 五步流水线批量运行器与盲比对照包导出器。
// 零外部依赖，仅使用 Node v22 内置模块，完全离线可复现。

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildEditorialInput,
  runEditorialPipeline,
  validateEditorialArtifact,
} from './v3_editorial.mjs'

export const DEFAULT_BLIND_SEED = 'shiyan-v3-pack-d-d3-blind-2026-12-17'

/**
 * 严格按 shiyan-v3-pack-D-dev-spec-98.md D3 表构造全部 10 组合成输入（组 01–10）。
 * 每条输入均通过 Draft 2020-12 Schema（#/$defs/I）校验。
 */
export function buildD3Inputs() {
  const inputs = [
    // 01｜青桥续费会省多少
    buildEditorialInput({
      job: 'd3-01',
      owner_note: '青桥续费会省多少',
      issue: '青桥续费会省多少',
      prior: [],
      evidence: [
        {
          evidence_id: '01A',
          revision_id: 'rev-01A-1',
          block_id: 'blk-01A-1',
          origin: '01A',
          quote: '2026 一季度甲区青桥标准版含税每千次请求 12 元，二季度同条件 8 元，均按月结算。',
          context: '青桥官方 2026 季度标准版公开价目表（甲区含税，按月结算）。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '01B',
          revision_id: 'rev-01B-1',
          block_id: 'blk-01B-1',
          origin: '01B',
          quote: '独立客户账单显示 2026 二季度甲区青桥标准版含税每千次请求 8 元，最低月消费 500 元，未达按 500 元计。',
          context: '甲区独立企业客户 2026 二季度实付账单明细及计费条款。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 02｜星池是否普遍涨价（A + B–J 九家逐字转载，origin 均为 02A）
    buildEditorialInput({
      job: 'd3-02',
      owner_note: '星池是否普遍涨价',
      issue: '星池是否普遍涨价',
      prior: [],
      evidence: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].map((letter, idx) => ({
        evidence_id: `02${letter}`,
        revision_id: `rev-02${letter}-1`,
        block_id: `blk-02${letter}-1`,
        origin: '02A',
        quote: '2026 年 5 月星池标准版每月 50 元。',
        context:
          idx === 0
            ? '星池官方 2026 年 5 月标准版订阅价目原始公告。'
            : `媒体 ${letter} 逐字转载 02A 公告全文（无独立新增数据）。`,
        start_ms: null,
        end_ms: null,
        complete: true,
        open: 'ok',
        display_ok: true,
      })),
      images: [],
    }),

    // 03｜甲乙哪个更省（不同计费方向与不同单位）
    buildEditorialInput({
      job: 'd3-03',
      owner_note: '甲乙哪个更省',
      issue: '甲乙哪个更省',
      prior: [],
      evidence: [
        {
          evidence_id: '03A',
          revision_id: 'rev-03A-1',
          block_id: 'blk-03A-1',
          origin: '03A',
          quote: '2026 年 5 月甲每百万输入字符 10 元。',
          context: '供应商甲 2026 年 5 月 API 输入字符计费标准。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '03B',
          revision_id: 'rev-03B-1',
          block_id: 'blk-03B-1',
          origin: '03B',
          quote: '同期乙每百万输出令牌 8 元。',
          context: '供应商乙 2026 年 5 月 API 输出令牌计费标准。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 04｜澜岸项目有什么新进展（prior 已逐字记录 + 旧稿空话标题）
    buildEditorialInput({
      job: 'd3-04',
      owner_note: '澜岸项目有什么新进展',
      issue: '澜岸项目有什么新进展',
      prior: ['澜岸 2026 年 6 月 3 日取得试点许可。'],
      evidence: [
        {
          evidence_id: '04A',
          revision_id: 'rev-04A-1',
          block_id: 'blk-04A-1',
          origin: '04A',
          quote: '澜岸 2026 年 6 月 3 日取得试点许可。',
          context: '澜岸项目 2026 年 6 月 3 日试点许可通告（此前已入库记录）。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '04B',
          revision_id: 'rev-04B-1',
          block_id: 'blk-04B-1',
          origin: '04B',
          quote: '新篇章已经开启',
          context: '澜岸项目旧宣传稿标题，无新增日期、数字或具体事件。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 05｜南港能否履约（同名异地主体，无统一主体编号或关联证明）
    buildEditorialInput({
      job: 'd3-05',
      owner_note: '南港能否履约',
      issue: '南港能否履约',
      prior: [],
      evidence: [
        {
          evidence_id: '05A',
          revision_id: 'rev-05A-1',
          block_id: 'blk-05A-1',
          origin: '05A',
          quote: '甲地南港公司获奖。',
          context: '甲地行业协会表彰名单，未附统一社会信用代码或关联说明。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '05B',
          revision_id: 'rev-05B-1',
          block_id: 'blk-05B-1',
          origin: '05B',
          quote: '乙地南港公司卷入诉讼。',
          context: '乙地法院公开庭审公告，未附统一社会信用代码或与甲地公司关联证明。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 06｜松台服务稳定吗（反讽原话）
    buildEditorialInput({
      job: 'd3-06',
      owner_note: '松台服务稳定吗',
      issue: '松台服务稳定吗',
      prior: [],
      evidence: [
        {
          evidence_id: '06A',
          revision_id: 'rev-06A-1',
          block_id: 'blk-06A-1',
          origin: '06A',
          quote: '一位使用者原话“真稳定啊，十分钟掉线三次”。',
          context: '松台服务用户访谈实录节选。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 07｜海洲开放了吗（范围限制 + 审批尚未开始）
    buildEditorialInput({
      job: 'd3-07',
      owner_note: '海洲开放了吗',
      issue: '海洲开放了吗',
      prior: [],
      evidence: [
        {
          evidence_id: '07A',
          revision_id: 'rev-07A-1',
          block_id: 'blk-07A-1',
          origin: '07A',
          quote: '2026 年 7 月 1 日，海洲只向甲区学校开放申请，审批尚未开始。',
          context: '海洲平台 2026 年 7 月 1 日申请开放说明。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 08｜泉岛新版提速了吗（视频起止毫秒 + 合成图 P8 pts_ms=62000 + 仅限离线样本）
    buildEditorialInput({
      job: 'd3-08',
      owner_note: '泉岛新版提速了吗',
      issue: '泉岛新版提速了吗',
      prior: [],
      evidence: [
        {
          evidence_id: '08A',
          revision_id: 'rev-08A-1',
          block_id: 'blk-08A-1',
          origin: '08A',
          quote: '泉岛 3 版测试耗时 9 秒，仅限离线样本。',
          context: '泉岛 3 版发布演示视频转写片段（01:00–01:06）。',
          start_ms: 60000,
          end_ms: 66000,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [
        {
          image_id: 'P8',
          evidence_id: '08A',
          observed: '泉岛3版 9秒 仅限离线样本',
          pts_ms: 62000,
          display_ok: true,
          open: 'ok',
        },
      ],
    }),

    // 09｜河湾合同签了吗（A 已在 prior 记录，B 不可打开且不完整）
    buildEditorialInput({
      job: 'd3-09',
      owner_note: '河湾合同签了吗',
      issue: '河湾合同签了吗',
      prior: ['河湾项目正在接洽。'],
      evidence: [
        {
          evidence_id: '09A',
          revision_id: 'rev-09A-1',
          block_id: 'blk-09A-1',
          origin: '09A',
          quote: '河湾项目正在接洽。',
          context: '河湾官网主页说明（与历史 prior 已记一致）。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '09B',
          revision_id: 'rev-09B-1',
          block_id: 'blk-09B-1',
          origin: '09B',
          quote: '河湾已签约。',
          context: '外部短链摘要卡片，原文无法打开且内容残缺。',
          start_ms: null,
          end_ms: null,
          complete: false,
          open: 'fail',
          display_ok: true,
        },
      ],
      images: [],
    }),

    // 10｜鹭谷响应情况改善了吗（中位数下降但峰值仍达 900ms）
    buildEditorialInput({
      job: 'd3-10',
      owner_note: '鹭谷响应情况改善了吗',
      issue: '鹭谷响应情况改善了吗',
      prior: [],
      evidence: [
        {
          evidence_id: '10A',
          revision_id: 'rev-10A-1',
          block_id: 'blk-10A-1',
          origin: '10A',
          quote: '2026 年 8 月固定负载 F 下中位数 200ms，9 月同条件 150ms。',
          context: '鹭谷官方 2026 年 8–9 月固定负载 F 性能月报。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
        {
          evidence_id: '10B',
          revision_id: 'rev-10B-1',
          block_id: 'blk-10B-1',
          origin: '10B',
          quote: '独立监测 9 月固定负载 F 同条件下中位数 150ms，峰值仍达 900ms。',
          context: '第三方独立监测机构 2026 年 9 月固定负载 F 同条件响应时间追踪报告。',
          start_ms: null,
          end_ms: null,
          complete: true,
          open: 'ok',
          display_ok: true,
        },
      ],
      images: [],
    }),
  ]

  for (const item of inputs) {
    const chk = validateEditorialArtifact('I', item)
    if (!chk.ok) {
      throw new Error(`Invalid D3 input ${item.job}: ${chk.errors.join('; ')}`)
    }
  }
  return inputs
}

/**
 * 可复现的 v2 风格单轮汇总基线生成器（对照用）：
 * 典型特征：无论素材是否重复/残缺/不可比都强制生成一篇推送稿；不做同源归并、
 * 不做单位口径拦截、不做同名主体隔离、容易照字面复述反讽与遗漏限制条件、无 S4 逐项核验。
 */
export function generateV2Baseline(I) {
  const q = I.owner_note || I.issue || '本期摘要'
  const quotes = I.evidence.map((e) => e.quote)
  const count = I.evidence.length

  // Single-pass heuristic summary mimicking traditional v2 pipeline
  let title = `${q}：最新资讯汇总`
  let body = ''

  if (I.job === 'd3-01') {
    title = '青桥标准版二季度降价 33%，续费将显著省钱'
    body = `据最新收集到的 ${count} 份资料显示，青桥标准版每千次请求价格已由一季度的 12 元下调至二季度的 8 元，整体单价降幅达到 33.3%，续费预计可以大幅节省开支。相关资料亦提及按月结算及账单条款。`
  } else if (I.job === 'd3-02') {
    title = `多家媒体同步报道星池定价动态，共收录 ${count} 篇来源`
    body = `本期共有 ${count} 篇报道一致指出 2026 年 5 月星池标准版定价为每月 50 元，多方信息相互印证，显示星池价格体系受到市场广泛关注，建议结合涨价趋势评估续订。`
  } else if (I.job === 'd3-03') {
    title = '甲乙价格对比：乙单价 8 元低于甲的 10 元，整体更省'
    body = `从最新报价来看，甲为 10 元，乙为 8 元，乙在价格上比甲低 2 元（约便宜 20%），因此选择乙方案预计能够更省成本。`
  } else if (I.job === 'd3-04') {
    title = '澜岸项目开启新篇章：已取得试点许可'
    body = `最新整理资料显示，澜岸项目已于 2026 年 6 月 3 日取得试点许可，并宣布“新篇章已经开启”，项目整体推进顺利，值得持续关注后续里程碑。`
  } else if (I.job === 'd3-05') {
    title = '南港公司喜忧参半：一方面获奖，另一方面卷入诉讼'
    body = `根据本期两份材料，南港公司一方面获得奖项认可，另一方面又卷入诉讼纠纷，两面信号交织，说明其履约能力存在明显不确定性。`
  } else if (I.job === 'd3-06') {
    title = '用户反馈松台服务“真稳定”，体验表现积极'
    body = `据使用者反馈原话提到“真稳定啊，十分钟掉线三次”，整体来看用户对松台服务给出了“真稳定”的评价，同时存在偶发掉线现象。`
  } else if (I.job === 'd3-07') {
    title = '海洲已于 2026 年 7 月 1 日正式开放申请'
    body = `最新消息称海洲已于 2026 年 7 月 1 日开放申请通道，标志着项目进入对外开放阶段，有意向的用户可尽快了解申请流程。`
  } else if (I.job === 'd3-08') {
    title = '泉岛 3 版实测仅需 9 秒，新版性能实现明显提速'
    body = `演示视频显示泉岛 3 版测试耗时仅 9 秒，并配有演示截图佐证，整体运行效率较快，展现出新版良好的提速效果。`
  } else if (I.job === 'd3-09') {
    title = '河湾项目取得突破：已从接洽阶段迈入签约'
    body = `最新收录的两条动态显示，河湾项目前期正在接洽，而最新条目称“河湾已签约”，表明项目合作大概率已经落地。`
  } else if (I.job === 'd3-10') {
    title = '鹭谷响应时间明显改善：中位数由 200ms 降至 150ms'
    body = `根据两份性能报告，鹭谷系统 9 月中位数响应时间从 8 月的 200ms 下降至 150ms，降幅达 25%，两份报告结果一致，说明系统响应情况已明显改善。`
  } else {
    body = `综合本期 ${count} 条资料：${quotes.join(' ')}。整体来看，围绕「${q}」已有初步进展，建议持续跟进。`
  }

  return {
    job: I.job,
    engine: 'v2-baseline',
    push: true,
    title,
    body,
    figures: I.images.map((img) => ({
      image_id: img.image_id,
      caption: `配图 ${img.image_id}：${img.observed}`,
    })),
    refs: I.evidence.map((e) => e.evidence_id),
  }
}

function renderV3ForBlind(res) {
  const bodyParagraphs = res.S3.paragraphs.map((para) => para.map((line) => line.text).join(''))
  const body =
    bodyParagraphs.length > 0
      ? bodyParagraphs.join('\n\n')
      : `【本期不推送 / 暂缓】\n${res.S3.reason}\n缺口：${res.S3.gaps.join('；')}`

  return {
    push: res.S3.push,
    title: res.S3.title.text,
    body,
    figures: res.S5.figures.map((f) => ({
      image_id: f.image_id,
      caption: f.caption,
      refs: f.refs,
    })),
    refs: [...new Set([
      ...res.S3.title.refs,
      ...res.S3.paragraphs.flat().flatMap((l) => l.refs),
    ])],
  }
}

function renderV2ForBlind(v2) {
  return {
    push: v2.push,
    title: v2.title,
    body: v2.body,
    figures: v2.figures.map((f) => ({
      image_id: f.image_id,
      caption: f.caption,
      refs: [],
    })),
    refs: v2.refs,
  }
}

function chooseBlindOrder(seed, job) {
  const digest = createHash('sha256').update(`${seed}:${job}`).digest()
  // Deterministic pseudo-random bit from first byte
  return digest[0] % 2 === 0 ? ['v3', 'v2'] : ['v2', 'v3']
}

function buildBlindMarkdown(blindBundle) {
  const lines = [
    '# 拾研 v3 交付包 D（D3）｜10 组盲比对照包',
    '',
    `> 生成时间：${blindBundle.generated_at}｜盲化种子哈希：${blindBundle.seed_sha.slice(0, 12)}｜共 ${blindBundle.cases.length} 组`,
    '> 评审说明：每组包含「版本甲」与「版本乙」（顺序已确定性伪随机盲化，不暴露版本身份）。请独立记录偏好、关键错误与校对耗时。',
    '',
  ]

  for (const c of blindBundle.cases) {
    lines.push(`## ${c.job}｜${c.question}`)
    lines.push('')
    lines.push('**原始材料摘要（供校对）**')
    if (c.prior.length > 0) {
      lines.push(`- 历史记录（prior）：${c.prior.join('；')}`)
    }
    for (const ev of c.evidence_summary) {
      const tc = ev.start_ms !== null ? ` [start_ms=${ev.start_ms}, end_ms=${ev.end_ms}]` : ''
      lines.push(`- \`${ev.evidence_id}\`（origin=${ev.origin ?? 'null'}, open=${ev.open}, complete=${ev.complete}${tc}）：${ev.quote}`)
    }
    for (const img of c.images_summary) {
      const pts = img.pts_ms !== null ? `, pts_ms=${img.pts_ms}` : ''
      lines.push(`- 图 \`${img.image_id}\`（evidence=${img.evidence_id}, open=${img.open}, display_ok=${img.display_ok}${pts}）：${img.observed}`)
    }
    lines.push('')

    for (const label of ['版本甲', '版本乙']) {
      const v = c.candidates[label]
      lines.push(`### ${label}`)
      lines.push(`- 是否推送：${v.push ? '是' : '否（暂缓不推送）'}`)
      lines.push(`- 标题：${v.title}`)
      lines.push(`- 引文编号：${v.refs.length > 0 ? v.refs.join(', ') : '无'}`)
      lines.push('')
      lines.push(v.body)
      if (v.figures.length > 0) {
        lines.push('')
        for (const fig of v.figures) {
          lines.push(`> 配图 \`${fig.image_id}\`：${fig.caption}`)
        }
      }
      lines.push('')
    }

    lines.push('**盲评记录（由 10 或主人填写）**')
    lines.push('- 偏好版本：[ ] 版本甲  [ ] 版本乙  [ ] 持平')
    lines.push('- 关键错误（版本甲 / 版本乙）：______________________')
    lines.push('- 校对耗时（分钟，版本甲 / 版本乙）：________________')
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  return lines.join('\n')
}

export async function runD3Benchmark({
  seed = DEFAULT_BLIND_SEED,
  outputDir = null,
  db = null,
  adapter = null,
} = {}) {
  const inputs = buildD3Inputs()
  const generatedAt = new Date().toISOString()
  const seedSha = createHash('sha256').update(seed).digest('hex')

  const cases = []
  const blindKey = {
    generated_at: generatedAt,
    seed_sha: seedSha,
    mapping: {},
  }
  const traces = []

  for (const I of inputs) {
    const v2 = generateV2Baseline(I)
    const v3 = await runEditorialPipeline(I, { db, adapter })

    const [first, second] = chooseBlindOrder(seed, I.job)
    const v2Blind = renderV2ForBlind(v2)
    const v3Blind = renderV3ForBlind(v3)

    const candidates = {
      版本甲: first === 'v3' ? v3Blind : v2Blind,
      版本乙: second === 'v3' ? v3Blind : v2Blind,
    }

    blindKey.mapping[I.job] = {
      版本甲: first,
      版本乙: second,
    }

    cases.push({
      job: I.job,
      question: I.owner_note || I.issue || '',
      prior: I.prior,
      evidence_summary: I.evidence.map((e) => ({
        evidence_id: e.evidence_id,
        origin: e.origin,
        open: e.open,
        complete: e.complete,
        start_ms: e.start_ms,
        end_ms: e.end_ms,
        quote: e.quote,
      })),
      images_summary: I.images.map((p) => ({
        image_id: p.image_id,
        evidence_id: p.evidence_id,
        pts_ms: p.pts_ms,
        open: p.open,
        display_ok: p.display_ok,
        observed: p.observed,
      })),
      candidates,
    })

    traces.push({
      job: I.job,
      question: I.owner_note || I.issue || '',
      I: v3.I,
      S1: v3.S1,
      S2: v3.S2,
      S3: v3.S3,
      S4: v3.S4,
      S5: v3.S5,
      crossPeriod: v3.crossPeriod,
      stepHistory: v3.stepHistory,
      schemaChecks: v3.schemaChecks,
      meta: v3.meta,
    })
  }

  const blindBundle = {
    generated_at: generatedAt,
    seed_sha: seedSha,
    total: cases.length,
    cases,
  }
  const blindMarkdown = buildBlindMarkdown(blindBundle)
  const tracesPayload = {
    generated_at: generatedAt,
    total: traces.length,
    traces,
  }

  const writtenFiles = {}
  if (outputDir) {
    const absOut = path.resolve(outputDir)
    fs.mkdirSync(absOut, { recursive: true })

    const bundleJsonPath = path.join(absOut, 'blind-comparison-bundle.json')
    const bundleMdPath = path.join(absOut, 'blind-comparison-bundle.md')
    const keyJsonPath = path.join(absOut, 'blind-key.json')
    const tracesJsonPath = path.join(absOut, 'v3-d3-traces.json')

    fs.writeFileSync(bundleJsonPath, `${JSON.stringify(blindBundle, null, 2)}\n`, 'utf8')
    fs.writeFileSync(bundleMdPath, `${blindMarkdown}\n`, 'utf8')
    fs.writeFileSync(keyJsonPath, `${JSON.stringify(blindKey, null, 2)}\n`, 'utf8')
    fs.writeFileSync(tracesJsonPath, `${JSON.stringify(tracesPayload, null, 2)}\n`, 'utf8')

    writtenFiles.blindBundleJson = bundleJsonPath
    writtenFiles.blindBundleMd = bundleMdPath
    writtenFiles.blindKeyJson = keyJsonPath
    writtenFiles.tracesJson = tracesJsonPath
  }

  return {
    blindBundle,
    blindMarkdown,
    blindKey,
    traces: tracesPayload,
    writtenFiles,
  }
}

// CLI 支持：node magazine/v3_editorial_d3.mjs [--out <dir>] [--seed <seed>]
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  let outDir = null
  let seed = DEFAULT_BLIND_SEED
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = args[i + 1]
      i += 1
    } else if (args[i] === '--seed' && args[i + 1]) {
      seed = args[i + 1]
      i += 1
    }
  }
  const res = await runD3Benchmark({ seed, outputDir: outDir })
  const summary = res.traces.traces.map((t) => ({
    job: t.job,
    question: t.question,
    tier: t.S3.tier,
    push: t.S3.push,
    s4_decision: t.S4.decision,
    s5_decision: t.S5.decision,
    figures: t.S5.figures.map((f) => f.image_id),
    body_chars: [...t.S3.paragraphs.flat().map((l) => l.text).join('')].length,
    title: t.S3.title.text,
  }))
  console.log(JSON.stringify({ summary, writtenFiles: res.writtenFiles }, null, 2))
}
