/**
 * 本地语义检索（RAG）—— 纯本地 TF-IDF 加权 token 重叠打分。
 *
 * 无需 embedding / 第三方服务，契合 WeFlow「完全本地」定位。
 * 从较大的历史池中召回与「当前话题」最相关的久远消息，
 * 补足"最近 N 条窗口"之外但与当下相关的内容。
 *
 * 该模块与具体的消息类型解耦：调用方传入「已格式化为纯文本的候选项」。
 */

export interface RetrievalCandidate<T> {
  item: T
  text: string
}

/** 中文/英文混合的轻量分词：英文/数字 token + 中文 2-gram */
export function tokenize(text: string): string[] {
  const clean = String(text || '').toLowerCase().replace(/\s+/g, '')
  if (!clean) return []
  const tokens: string[] = []
  const latin = clean.match(/[a-z0-9]+/g)
  if (latin) tokens.push(...latin)
  const cjk = clean.match(/[\u4e00-\u9fa5]/g)
  if (cjk) {
    const s = cjk.join('')
    if (s.length === 1) tokens.push(s)
    else for (let i = 0; i < s.length - 1; i++) tokens.push(s.slice(i, i + 2))
  }
  return tokens
}

/**
 * 从候选集中按与 query 的相关性返回 topK（保持候选原始顺序）。
 * @param candidates 候选项（item + 已格式化文本）
 * @param queryText 当前话题文本
 * @param topK 召回条数
 * @param minScore 最低分阈值（默认 0，过滤完全不相关）
 */
export function retrieveRelevant<T>(
  candidates: RetrievalCandidate<T>[],
  queryText: string,
  topK: number,
  minScore = 0
): T[] {
  if (!Array.isArray(candidates) || candidates.length === 0) return []
  const queryTokens = tokenize(queryText)
  if (queryTokens.length === 0) return []

  const df = new Map<string, number>()
  const docs = candidates.map((c) => {
    const toks = tokenize(c.text)
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1)
    return toks
  })

  const N = candidates.length
  const querySet = new Set(queryTokens)

  const scored = candidates.map((c, idx) => {
    const toks = docs[idx]
    if (toks.length === 0) return { idx, score: 0 }
    const tf = new Map<string, number>()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    let score = 0
    for (const qt of querySet) {
      const f = tf.get(qt)
      if (!f) continue
      const idf = Math.log(1 + N / (1 + (df.get(qt) || 0)))
      score += f * idf
    }
    if (toks.length < 2) score *= 0.3 // 过短消息降权
    return { idx, score }
  })

  return scored
    .filter((s) => s.score > minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .sort((a, b) => a.idx - b.idx)
    .map((s) => candidates[s.idx].item)
}
