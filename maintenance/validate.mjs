/** 在干净候选上运行冻结完整门禁，验证前后提交与树必须不变。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pnpm = process.env.npm_execpath
if (!pnpm) throw new Error('请通过 pnpm verify 执行，确保使用固定包管理器')
const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd: root, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim()
const before = git('rev-parse', 'HEAD')
const tree = git('rev-parse', 'HEAD^{tree}')
assert.equal(git('status', '--porcelain'), '', '验证必须从干净工作区开始')
if (process.env.SYNC_TREE) assert.equal(tree, process.env.SYNC_TREE, '候选树与计划不一致')
for (const args of [
  ['install', '--frozen-lockfile', '--ignore-scripts'],
  ['typecheck'], ['build'], ['test'], ['test:routes'], ['test:sync'], ['smoke'],
]) {
  execFileSync(process.execPath, [pnpm, ...args], { cwd: root, stdio: 'inherit', timeout: 600000 })
}
assert.equal(git('rev-parse', 'HEAD'), before, '候选代码改变了验证提交')
assert.equal(git('rev-parse', 'HEAD^{tree}'), tree, '验证后树已变化')
git('diff', '--exit-code', 'HEAD', '--')
assert.equal(git('ls-files', '--others', '--exclude-standard'), '', '验证产生未跟踪文件')
console.log(JSON.stringify({ verified: before, tree }))
