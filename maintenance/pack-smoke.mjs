/** 对真实 npm 归档验证运行入口、客户端语法和展示资源；不安装、不修改 profile。 */
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const temporary = mkdtempSync(join(root, '.pack-smoke-'))
try {
  // 命令为固定字面量；npm 只打包 files 白名单，所有生命周期脚本均禁用。
  const packed = JSON.parse(execSync('npm pack .. --json --ignore-scripts', {
    cwd: temporary, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }))[0]
  const paths = new Set(packed.files.map(file => file.path))
  for (const required of ['lib/index.js', 'lib/resident-route.js', 'lib/client.js', 'package.json',
    'README.md', 'MAINTENANCE.md', 'UPSTREAM.json', 'LICENSE', 'cordis.patch.yml',
    'locale/zh.json', 'locale/en.json', 'icon.svg']) {
    assert.ok(paths.has(required), '归档缺少：' + required)
  }
  for (const path of paths) {
    assert.ok(!path.startsWith('/') && !path.split('/').includes('..'), '异常归档路径：' + path)
    const parts = path.split('/')
    assert.ok(!['node_modules', 'maintenance', 'test', 'src', '.github', '.dsh'].includes(parts[0]), '开发或本地内容进入归档：' + path)
    assert.ok(!parts.some(part => part === '.env' || part.startsWith('.env.') || ['cordis.yml', 'task-reliability.json'].includes(part)), '运行状态进入归档：' + path)
  }
  execFileSync('tar', ['-xzf', join(temporary, packed.filename), '-C', temporary], { stdio: 'inherit', timeout: 30000 })
  const extracted = join(temporary, 'package')
  const manifest = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-shared'], '0.2.0')
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(manifest.scripts?.[hook], undefined)
  for (const language of ['zh', 'en']) {
    const locale = JSON.parse(readFileSync(join(extracted, 'locale', language + '.json'), 'utf8'))
    assert.ok(locale.meta?.title && locale.meta?.description, '本地化展示字段缺失：' + language)
  }
  for (const path of paths) {
    if (path.endsWith('.js')) execFileSync(process.execPath, ['--check', join(extracted, path)], { stdio: 'inherit', timeout: 10000 })
  }
  const entry = await import(pathToFileURL(join(extracted, 'lib/index.js')).href)
  assert.equal(entry.name, 'dsh-task-reliability')
  assert.equal(typeof entry.apply, 'function')
  console.log(JSON.stringify({ version: manifest.version, files: paths.size, bytes: packed.size, entry: 'imported packed runtime' }))
} finally {
  // 仅删除本脚本在仓库内刚创建的随机临时目录；保留所有正常归档与用户数据。
  rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
