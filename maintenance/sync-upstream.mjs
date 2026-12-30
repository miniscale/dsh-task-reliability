/**
 * 将固定 monorepo 路径的作者历史拆分并安全合并；本模块不执行候选代码、不推送。
 * 发布作业必须重新获取同一原始提交、拆分提交及树，任何并发变化都停止。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const UPSTREAM = 'https://github.com/baosfeng/my-dsh-plugins.git'
const PREFIX = 'plugins/dsh-task-reliability'
const SHA = /^[0-9a-f]{40}$/
export const CONTROLS = [
  '.github', 'maintenance', '.gitmodules', '.gitattributes', '.lfsconfig',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc',
  'vitest.config.mjs', 'test/helpers',
]

/** 固定身份只用于合并提交；参数不经 shell，禁用钩子、签名及替换对象。 */
function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=upstream-sync',
    '-c', 'user.email=upstream-sync@users.noreply.github.com', ...args], {
    cwd, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** 工作区必须干净且包含最初拆分历史；控制路径变动、冲突或验证票据过时均抛错。 */
export function syncUpstream({ cwd = process.cwd(), url = UPSTREAM, expected } = {}) {
  if (git(cwd, ['status', '--porcelain'])) throw new Error('工作区不干净，拒绝同步')
  const base = git(cwd, ['rev-parse', 'HEAD'])
  if (expected) {
    for (const name of ['base', 'upstream', 'split', 'tree']) {
      if (!SHA.test(expected[name] ?? '')) throw new Error('无效的已验证提交参数：' + name)
    }
    if (expected.base !== base) throw new Error('基线已变化，拒绝发布')
  }
  git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', url, 'refs/heads/main'])
  const upstream = git(cwd, ['rev-parse', 'FETCH_HEAD'])
  if (expected && expected.upstream !== upstream) throw new Error('上游已变化，必须重新验证')
  // 与首次提取严格使用同一算法；不能 squash 或把 monorepo 根目录混入插件。
  const split = git(cwd, ['subtree', 'split', '--prefix=' + PREFIX, '--ignore-joins', '--quiet', upstream])
  if (!SHA.test(split)) throw new Error('子目录历史提取没有返回完整提交')
  const sourceTree = git(cwd, ['rev-parse', upstream + ':' + PREFIX])
  if (sourceTree !== git(cwd, ['rev-parse', split + '^{tree}'])) throw new Error('拆分树与上游子目录不一致')
  if (expected && expected.split !== split) throw new Error('拆分历史与验证记录不一致')
  const common = git(cwd, ['merge-base', base, split])
  if (common === split) {
    const tree = git(cwd, ['rev-parse', 'HEAD^{tree}'])
    if (expected && expected.tree !== tree) throw new Error('候选树与测试结果不一致，拒绝发布')
    return { changed: false, base, upstream, split, tree }
  }
  const touched = git(cwd, ['diff', '--no-renames', '--name-only', '-z', common, split])
    .split(String.fromCharCode(0)).filter(Boolean)
  const protectedPaths = touched.filter(p => CONTROLS.some(path => p === path || p.startsWith(path + '/')))
  if (protectedPaths.length) throw new Error('上游修改维护控制文件，需要人工审查：' + protectedPaths.join(', '))
  try {
    git(cwd, ['merge', '--no-ff', '--no-edit', '-m', 'chore: merge upstream subtree ' + upstream, split])
  } catch (error) {
    // 只回收本轮失败合并，不 reset、不清理用户文件，也不跳过冲突。
    try { git(cwd, ['merge', '--abort']) } catch { /* Git 可能尚未建立合并状态。 */ }
    throw new Error('上游不能干净合并，已停止且不会推送', { cause: error })
  }
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}'])
  // 防止重命名等间接影响控制文件；验证与发布比较树，不依赖合并提交时间戳。
  git(cwd, ['diff', '--quiet', base, tree, '--', ...CONTROLS])
  if (expected && expected.tree !== tree) throw new Error('候选树与测试结果不一致，拒绝发布')
  return { changed: true, base, upstream, split, tree }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const mode = process.argv[2]
  if (!['plan', 'publish'].includes(mode)) throw new Error('用法：node maintenance/sync-upstream.mjs plan|publish')
  const expected = mode === 'publish' ? {
    base: process.env.SYNC_BASE, upstream: process.env.SYNC_UPSTREAM,
    split: process.env.SYNC_SPLIT, tree: process.env.SYNC_TREE,
  } : undefined
  const result = syncUpstream({ expected })
  if (process.env.GITHUB_OUTPUT) {
    for (const [name, value] of Object.entries(result)) {
      appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + String.fromCharCode(10))
    }
  }
  console.log(JSON.stringify(result))
}
