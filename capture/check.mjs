// Exercise both sandbox children before a failed import cascades into DB assertions.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const capture = fileURLToPath(new URL('.', import.meta.url))
function requireExecutable(file, message) {
  try { fs.accessSync(file, fs.constants.X_OK) }
  catch { throw Error(message) }
}

function check() {
  requireExecutable('/usr/bin/sandbox-exec', '需要支持 sandbox-exec 的 macOS 环境')
  requireExecutable(path.join(capture, '.venv/bin/python'), '缺少 capture Python 环境，请在仓库根目录运行 ./shiyan setup')
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'shiyan-check-'))
  try {
    const body = '合成材料用于核对沙箱中的离线解码与原文留存。'.repeat(12)
    for (const ext of ['md', 'html']) {
      const src = path.join(dir, 'sample.' + ext)
      const out = path.join(dir, ext)
      fs.mkdirSync(out)
      fs.writeFileSync(src, ext === 'md' ? body :
        '<html><head><meta charset="utf-8"><title>离线测试</title></head><body><article><p>' + body + '</p></article></body></html>')
      const result = spawnSync(path.join(capture, 'convert'), [src, out], {
        env: {PATH: process.env.PATH, SHIYAN_NODE: process.execPath}, encoding: 'utf8'
      })
      if (result.status !== 0 || !fs.readFileSync(path.join(out, 'blocks.jsonl'), 'utf8').includes(body)) {
        const hint = ext === 'md' ? '请检查 Python 3.11 与沙箱权限' :
          '请检查 capture 依赖，按 .nvmrc 使用独立发行版 Node 22 LTS，沙箱可能无法加载外部动态库'
        throw Error(`capture/convert (${ext}) 失败 ${result.error?.message || result.stdout.trim()}。请先运行 ./shiyan setup。${hint}。`)
      }
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true})
  }
}

try { check() }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
