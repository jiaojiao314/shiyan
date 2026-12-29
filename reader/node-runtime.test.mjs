import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const read = name => fs.readFileSync(path.join(project, name), 'utf8').trim()

test('版本文件、两个包及锁文件统一到 Node 22 LTS', () => {
  assert.equal(read('.node-version'), read('.nvmrc'))
  assert.match(read('.nvmrc'), /^22\.\d+\.\d+$/)
  for (const dir of ['reader', 'capture']) {
    const pkg = JSON.parse(read(dir + '/package.json'))
    const lock = JSON.parse(read(dir + '/package-lock.json'))
    assert.equal(pkg.engines.node, '>=22.22.0 <23')
    assert.equal(lock.packages[''].engines.node, pkg.engines.node)
  }
})

test('安装与测试在修改依赖或解码前拒绝不支持的 Node', t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'shiyan-node-'))
  t.after(() => fs.rmSync(bin, {recursive: true, force: true}))
  fs.writeFileSync(path.join(bin, 'node'),
    '#!/bin/sh\n[ "$1" = --version ] || exit 91\necho "$VERSION"\n', {mode: 0o700})
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 92\n', {mode: 0o700})
  const run = (VERSION, command, arg) => spawnSync(command, [arg], {
    cwd: project, encoding: 'utf8', env: {PATH: bin + ':/usr/bin:/bin', VERSION}
  })
  for (const version of ['v22.22.0', 'v' + read('.nvmrc'), 'v22.23.0']) {
    const result = run(version, '/bin/sh', 'ops/check-node.sh')
    assert.equal(result.status, 0, result.stderr)
  }
  for (const version of ['v22.21.9', 'v22.22.0-rc.1', 'v23.0.0', 'v24.14.1', 'v26.12.1']) {
    for (const [cmd, arg] of [['./shiyan', 'setup'], ['./reader/run', 'test']]) {
      const result = run(version, cmd, arg)
      assert.equal(result.status, 1, result.stderr)
      assert.ok(result.stderr.includes(version))
      assert.match(result.stderr, /Node 22 LTS.*\.nvmrc/)
    }
  }
})
