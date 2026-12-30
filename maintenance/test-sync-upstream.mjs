/** 通过本地临时 Git 夹具验证拆分、合并与发布票据；不联网、不推送、不访问 profile。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { syncUpstream } from './sync-upstream.mjs'

const PREFIX = 'plugins/dsh-task-reliability/'

/** 所有 Git 操作限定到本用例创建的目录，避免继承机器上的提交钩子或签名。 */
function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
  }).trim()
}
function put(cwd, path, content) {
  const file = join(cwd, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}
function commit(cwd, subject) {
  git(cwd, ['add', '--all'])
  return git(cwd, ['commit', '-qm', subject])
}

/** 初始 split 与真实同步同算法；fork 上另有维护提交，才能检验是否保留双边历史。 */
function fixture(t) {
  const top = mkdtempSync(join(tmpdir(), 'reliability-sync-'))
  t.after(() => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const mono = join(top, 'mono'), fork = join(top, 'fork')
  mkdirSync(mono)
  git(mono, ['init', '-q', '-b', 'main'])
  put(mono, 'outside.txt', 'monorepo only\n')
  put(mono, PREFIX + 'src/upstream.mjs', 'export const value = 1\n')
  put(mono, PREFIX + 'package.json', '{"name":"fixture","version":"1.0.0"}\n')
  put(mono, PREFIX + 'maintenance/policy', 'trusted controls\n')
  commit(mono, 'initial monorepo')
  const initial = git(mono, ['subtree', 'split', '--prefix=' + PREFIX.slice(0, -1), '--ignore-joins', '--quiet', '-b', 'fixture-base', 'main'])
  git(top, ['clone', '-q', '--no-hardlinks', '--single-branch', '-b', 'fixture-base', mono, fork])
  put(fork, 'maintenance/local.txt', 'fork maintenance\n')
  commit(fork, 'local maintenance')
  const base = git(fork, ['rev-parse', 'HEAD'])
  return { top, mono, fork, initial, base,
    sync: expected => syncUpstream({ cwd: fork, url: mono, expected }),
    update(path, content) { put(mono, PREFIX + path, content); commit(mono, 'upstream change') },
  }
}

test('没有插件变更时不提交、不混入 monorepo 根文件', t => {
  const f = fixture(t), result = f.sync()
  assert.equal(result.changed, false)
  assert.equal(result.split, f.initial)
  assert.equal(git(f.fork, ['rev-parse', 'HEAD']), f.base)
  assert.equal(existsSync(join(f.fork, 'outside.txt')), false)
  assert.equal(git(f.fork, ['status', '--porcelain']), '')
})

test('只修改 monorepo 其他目录时仍然无候选', t => {
  const f = fixture(t)
  put(f.mono, 'outside.txt', 'new unrelated content\n'); commit(f.mono, 'unrelated change')
  assert.equal(f.sync().changed, false)
})

test('干净候选保留作者拆分历史、维护文件与双亲合并', t => {
  const f = fixture(t)
  f.update('src/new.mjs', 'export const added = true\n')
  const result = f.sync()
  assert.equal(result.changed, true)
  assert.equal(readFileSync(join(f.fork, 'maintenance/local.txt'), 'utf8'), 'fork maintenance\n')
  assert.equal(git(f.fork, ['show', '-s', '--format=%P', 'HEAD']), f.base + ' ' + result.split)
  assert.equal(git(f.fork, ['rev-parse', result.split + '^{tree}']), git(f.mono, ['rev-parse', 'main:' + PREFIX.slice(0, -1)]))
  assert.equal(f.sync().changed, false)
})

test('有冲突时终止本轮合并且保留原分支', t => {
  const f = fixture(t)
  put(f.fork, 'src/upstream.mjs', 'export const value = 2\n'); commit(f.fork, 'local fix')
  const before = git(f.fork, ['rev-parse', 'HEAD'])
  f.update('src/upstream.mjs', 'export const value = 3\n')
  assert.throws(() => f.sync(), /不能干净合并/)
  assert.equal(git(f.fork, ['rev-parse', 'HEAD']), before)
  assert.equal(git(f.fork, ['status', '--porcelain']), '')
})

for (const path of ['.github/workflows/ci.yml', 'maintenance/validate.mjs', '.gitmodules',
  '.gitattributes', '.lfsconfig', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  '.npmrc', 'vitest.config.mjs', 'test/helpers/wait.mjs']) {
  test('控制文件改动必须人工审查：' + path, t => {
    const f = fixture(t)
    f.update(path, 'changed control\n')
    assert.throws(() => f.sync(), /维护控制文件/)
    assert.equal(git(f.fork, ['rev-parse', 'HEAD']), f.base)
  })
}

test('工作区不干净时拒绝，不丢弃用户修改', t => {
  const f = fixture(t)
  put(f.fork, 'untracked.txt', 'keep me')
  assert.throws(() => f.sync(), /工作区不干净/)
  assert.equal(readFileSync(join(f.fork, 'untracked.txt'), 'utf8'), 'keep me')
})

test('受保护路径重命名不能绕过检查', t => {
  const f = fixture(t)
  git(f.mono, ['mv', PREFIX + 'maintenance/policy', PREFIX + 'policy.mjs']); commit(f.mono, 'rename control')
  assert.throws(() => f.sync(), /维护控制文件/)
})

test('分离发布作业可重建相同树且不执行候选脚本', t => {
  const f = fixture(t)
  const publish = join(f.top, 'publish')
  git(f.top, ['clone', '-q', '--no-hardlinks', f.fork, publish])
  f.update('scripts/build.mjs', 'throw new Error("candidate must not execute")\n')
  const expected = f.sync()
  const result = syncUpstream({ cwd: publish, url: f.mono, expected })
  assert.equal(result.changed, true)
  assert.equal(result.tree, expected.tree)
})

test('验证后上游前进时拒绝发布', t => {
  const f = fixture(t)
  const publish = join(f.top, 'publish'); git(f.top, ['clone', '-q', '--no-hardlinks', f.fork, publish])
  f.update('src/first.mjs', 'first\n'); const expected = f.sync()
  f.update('src/second.mjs', 'second\n')
  assert.throws(() => syncUpstream({ cwd: publish, url: f.mono, expected }), /上游已变化/)
  assert.equal(git(publish, ['rev-parse', 'HEAD']), f.base)
})

test('发布票据必须为完整提交值', t => {
  const f = fixture(t)
  assert.throws(() => f.sync({ base: 'HEAD' }), /无效的已验证提交参数/)
})

test('基线、拆分与候选树不一致时分别拒绝', t => {
  const f = fixture(t), expected = f.sync()
  const wrong = '0'.repeat(40)
  assert.throws(() => f.sync({ ...expected, base: wrong }), /基线已变化/)
  assert.throws(() => f.sync({ ...expected, split: wrong }), /拆分历史/)
  assert.throws(() => f.sync({ ...expected, tree: wrong }), /候选树/)
})

test('上游重写为不相关历史时不能跳过合并基线', t => {
  const f = fixture(t)
  git(f.mono, ['switch', '--orphan', 'rewritten'])
  put(f.mono, PREFIX + 'src/unrelated.mjs', 'unrelated\n'); commit(f.mono, 'new unrelated root')
  git(f.mono, ['branch', '-M', 'main'])
  assert.throws(() => f.sync())
  assert.equal(git(f.fork, ['rev-parse', 'HEAD']), f.base)
})
