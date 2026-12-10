/** 正文聚合成一组所需的字符相似度。编辑距离不超过较长一篇的 10%。 */
export const CONTENT_SIMILARITY_THRESHOLD = 0.9

/** 相似度比较前的正文：NFC，去掉换行，再去掉首尾空白。换行不参与匹配，页面仍显示原文。 */
export function normalizeArchiveContent(content: string): string {
  return content.normalize('NFC').replace(/[\r\n\u2028\u2029]/g, '').trim()
}

/** 展示帖优先保留 idh166.com。其他站点排在后面。 */
export function preferredSourceRank(site: string): number {
  return site.toLowerCase() === 'idh166.com' ? 0 : 1
}

export function orderByPreferredSite<T extends { site: string }>(items: readonly T[], compare: (left: T, right: T) => number): T[] {
  return [...items].sort((left, right) => preferredSourceRank(left.site) - preferredSourceRank(right.site) || compare(left, right))
}

export function contentSimilar(left: string, right: string, threshold = CONTENT_SIMILARITY_THRESHOLD): boolean {
  const a = normalizeArchiveContent(left)
  const b = normalizeArchiveContent(right)
  const maxLength = Math.max(a.length, b.length)
  if (maxLength === 0)
    return false
  // (1 - 0.9) * n 在浮点里会略小于 0.1n，直接 floor 会把恰好 10% 的差异判成不相似。
  return withinEditDistance(a, b, Math.floor((1 - threshold) * maxLength + 1e-9))
}

/**
 * 按正文相似度分组。传入 signatures 时，只有校验字段完全相同的帖子才会比较正文。
 * 空正文不和任何帖子合并，包括其他空正文。返回每组在原数组中的下标，组内保持输入顺序。
 */
export function groupIndexes(contents: readonly string[], threshold = CONTENT_SIMILARITY_THRESHOLD, signatures?: readonly string[]): number[][] {
  if (signatures && signatures.length !== contents.length)
    throw new Error('content signatures must align with posts')
  const scopeOf = (index: number): string => signatures?.[index] ?? ''
  const bodies = contents.map(normalizeArchiveContent)
  const parent = bodies.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root)
      root = parent[root]!
    while (parent[index] !== root) {
      const next = parent[index]!
      parent[index] = root
      index = next
    }
    return root
  }
  const unite = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot)
      parent[rightRoot] = leftRoot
  }

  const firstOf = new Map<string, number>()
  for (let index = 0; index < bodies.length; index++) {
    const body = bodies[index]!
    if (!body)
      continue
    const exactKey = `${scopeOf(index)}\0${body}`
    const previous = firstOf.get(exactKey)
    if (previous === undefined)
      firstOf.set(exactKey, index)
    else
      unite(previous, index)
  }

  const representatives = [...firstOf.values()]
  const buckets = new Map<string, number[]>()
  const add = (key: string, index: number): void => {
    const list = buckets.get(key)
    if (list)
      list.push(index)
    else
      buckets.set(key, [index])
  }
  for (const index of representatives) {
    const body = bodies[index]!
    const scope = scopeOf(index)
    const prefix = body.slice(0, 24)
    add(`p:${scope}\0${prefix}`, index)
    const [high, low] = fingerprint(body)
    add(`s0:${scope}\0${low & 0xffff}`, index)
    add(`s1:${scope}\0${(low >>> 16) & 0xffff}`, index)
    add(`s2:${scope}\0${high & 0xffff}`, index)
    add(`s3:${scope}\0${(high >>> 16) & 0xffff}`, index)
  }

  const clusterMembers = new Map<number, number[]>()
  for (let index = 0; index < bodies.length; index++) {
    const root = find(index)
    const list = clusterMembers.get(root)
    if (list)
      list.push(index)
    else
      clusterMembers.set(root, [index])
  }
  // 0.9 不是等价关系。只有两组里每一篇都彼此达到阈值才合并，避免 A≈B≈C 把差得很远的 A 和 C 收成一组。
  const absorb = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot === rightRoot)
      return
    const leftMembers = clusterMembers.get(leftRoot) ?? []
    const rightMembers = clusterMembers.get(rightRoot) ?? []
    for (const leftIndex of leftMembers) {
      for (const rightIndex of rightMembers) {
        if (!contentSimilar(bodies[leftIndex]!, bodies[rightIndex]!, threshold))
          return
      }
    }
    unite(left, right)
    const root = find(left)
    clusterMembers.set(root, [...leftMembers, ...rightMembers])
    if (root !== leftRoot)
      clusterMembers.delete(leftRoot)
    if (root !== rightRoot)
      clusterMembers.delete(rightRoot)
  }

  const compared = new Set<string>()
  for (const list of buckets.values()) {
    if (list.length < 2)
      continue
    for (let left = 0; left < list.length; left++) {
      for (let right = left + 1; right < list.length; right++) {
        const a = list[left]!
        const b = list[right]!
        const key = a < b ? `${a}:${b}` : `${b}:${a}`
        if (compared.has(key))
          continue
        compared.add(key)
        if (find(a) === find(b))
          continue
        absorb(a, b)
      }
    }
  }

  const members = new Map<number, number[]>()
  for (let index = 0; index < bodies.length; index++) {
    const root = find(index)
    const list = members.get(root)
    if (list)
      list.push(index)
    else
      members.set(root, [index])
  }
  const groups: number[][] = []
  const emitted = new Set<number>()
  for (let index = 0; index < bodies.length; index++) {
    const root = find(index)
    if (emitted.has(root))
      continue
    emitted.add(root)
    groups.push(members.get(root)!)
  }
  return groups
}

function fingerprint(text: string): [number, number] {
  const weights = new Int32Array(64)
  const last = Math.max(0, text.length - 2)
  for (let index = 0; index < last; index++) {
    let high = 0x811c9dc5
    let low = 0x9e3779b1
    for (let offset = 0; offset < 3; offset++) {
      const code = text.charCodeAt(index + offset)
      high = Math.imul(high ^ code, 0x01000193)
      low = Math.imul(low ^ code, 0x85ebca6b)
    }
    for (let bit = 0; bit < 32; bit++) {
      weights[bit] += ((high >>> bit) & 1) === 1 ? 1 : -1
      weights[bit + 32] += ((low >>> bit) & 1) === 1 ? 1 : -1
    }
  }
  let high = 0
  let low = 0
  for (let bit = 0; bit < 32; bit++) {
    if (weights[bit]! > 0)
      low |= 1 << bit
    if (weights[bit + 32]! > 0)
      high |= 1 << bit
  }
  return [high >>> 0, low >>> 0]
}

function withinEditDistance(left: string, right: string, limit: number): boolean {
  if (Math.abs(left.length - right.length) > limit)
    return false
  if (limit === 0)
    return left === right
  const cap = limit + 1
  let previous = new Uint16Array(right.length + 1)
  let current = new Uint16Array(right.length + 1)
  for (let column = 0; column <= right.length; column++)
    previous[column] = column <= limit ? column : cap
  for (let row = 1; row <= left.length; row++) {
    current[0] = row <= limit ? row : cap
    let rowBest = current[0]!
    const code = left.charCodeAt(row - 1)
    const start = Math.max(1, row - limit)
    const end = Math.min(right.length, row + limit)
    for (let column = 1; column < start; column++)
      current[column] = cap
    for (let column = start; column <= end; column++) {
      const best = Math.min(
        previous[column - 1]! + (code === right.charCodeAt(column - 1) ? 0 : 1),
        previous[column]! + 1,
        current[column - 1]! + 1,
      )
      current[column] = best > limit ? cap : best
      if (current[column]! < rowBest)
        rowBest = current[column]!
    }
    for (let column = end + 1; column <= right.length; column++)
      current[column] = cap
    if (rowBest > limit)
      return false
    const swap = previous
    previous = current
    current = swap
  }
  return previous[right.length]! <= limit
}
