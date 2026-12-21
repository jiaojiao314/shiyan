import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'

process.umask(0o077)
const command = process.argv[2]
const home = path.resolve(process.env.SHIYAN_HOME)
const marker = path.join(home, '.shiyan-local')
const markerValue = 'shiyan-local-v1\n'
const reader = path.join(home, 'reader')
function requireLocal(ok, message) {
  if (!ok) throw new Error(message)
}
function regular(name) {
  const st = fs.lstatSync(name)
  return st.isFile() && st.nlink === 1 && fs.realpathSync(name) === name
}
function inspectLibrary(directory) {
  const file = path.join(directory, 'reader.sqlite')
  requireLocal(regular(file), '数据库文件有误')
  const db = new DatabaseSync(file, {readOnly: true})
  try {
    requireLocal(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'SQLite 完整性检查失败')
    requireLocal(!db.prepare('PRAGMA foreign_key_check').get(), 'SQLite 引用检查失败')
    const media = db.prepare('SELECT DISTINCT name FROM files').all()
    for (const {name} of media) {
      requireLocal(/^media\/[a-f0-9]{64}\.[a-z0-9]+$/.test(name), '媒体引用格式有误')
      const target = path.join(directory, name)
      requireLocal(regular(target), '媒体缺失或路径有误')
    }
    return {articles: db.prepare('SELECT count(*) n FROM visible').get().n, media: media.length}
  } finally {
    db.close()
  }
}
function createEmptyRoot() {
  if (!fs.existsSync(home)) fs.mkdirSync(home, {mode: 0o700})
  const st = fs.lstatSync(home)
  requireLocal(fs.realpathSync(home) === home && st.isDirectory() && st.uid === process.getuid()
    && !(st.mode & 0o077), '请选择无符号链接、权限 0700 的个人目录')
  requireLocal(fs.readdirSync(home).length === 0, '请使用空目录，避免覆盖既有资料')
}
async function main() {
  if (command === 'init' || command === 'restore') {
    createEmptyRoot()
    if (command === 'restore') {
      const source = path.resolve(process.argv[3], 'reader')
      const seal = path.join(source,'..','.shiyan-archive')
      requireLocal(regular(seal) && fs.readFileSync(seal,'utf8') === 'shiyan-archive-v1\n',
        '请使用本机 backup 命令完成的封存目录')
      for (const name of ['reader.sqlite-wal','reader.sqlite-journal']) {
        const side = fs.lstatSync(path.join(source,name),{throwIfNoEntry:false})
        requireLocal(!side || (side.isFile() && side.size === 0), '备份仍有未封存的 SQLite 旁文件')
      }
      inspectLibrary(source)
      fs.mkdirSync(reader)
      fs.copyFileSync(path.join(source, 'reader.sqlite'), path.join(reader, 'reader.sqlite'), fs.constants.COPYFILE_EXCL)
      const mediaSource = path.join(source, 'media')
      if (fs.existsSync(mediaSource)) {
        requireLocal(fs.realpathSync(mediaSource) === mediaSource, '备份媒体目录必须为实际目录')
        fs.cpSync(mediaSource, path.join(reader, 'media'), {
          recursive: true, errorOnExist: true, force: false,
          filter: file => fs.lstatSync(file).isDirectory() || regular(file),
        })
      }
    }
    fs.writeFileSync(marker, markerValue, {flag:'wx'})
  } else {
    requireLocal(regular(marker) && fs.readFileSync(marker, 'utf8') === markerValue, '先运行 init 或 restore')
  }
  if (command !== 'doctor') {
    const {dbOpen} = await import('../reader/db.mjs')
    dbOpen().close()
  }
  console.log(JSON.stringify({status:'ok', ...inspectLibrary(reader)}))
}
main().catch(error => {console.error(error.message); process.exitCode = 1})
