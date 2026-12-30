/**
 * 独立仓库的条件等待工具；从上游 shared/test-kit 的 waitFor 最小提取。
 * Copyright (c) 2026 bsfeng，MIT（见根 LICENSE）；保留超时诊断与异步条件语义。
 * 来源：baosfeng/my-dsh-plugins@5680e2842f154f7be24b7ba07e86a56c9c886c47。
 */

/** 将条件源码压成一行，供超时报错定位。 */
function describe(predicate) {
  const text = String(predicate).replace(/s+/g, ' ').trim()
  return text.length > 120 ? text.slice(0, 117) + '...' : text
}

/** 条件成立即返回其真值；超过毫秒级截止时间时抛错，不静默通过。 */
export async function waitFor(predicate, { timeout = 5000, interval = 10, message } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) {
      throw new Error(`waitFor 超时：${message ?? `等待条件成立：${describe(predicate)}`}（${timeout}ms 内未满足）`)
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}
