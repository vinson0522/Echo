/**
 * 关系状态机（RelationshipState）—— Phase 2
 *
 * 把"你俩的关系"建模成结构化状态，而非模糊感觉。竞品没有这一层。
 * 状态由两部分得出：
 * - **本地启发式**（便宜、即时）：从历史消息统计互动频率、回复速度、
 *   主动方、近期热度趋势等 → 推出 temperature / momentum / lastInitiator / riskFlags。
 * - **AI 校准**（可选，跟记忆卡一起更新）：stage（关系阶段）等需要语义判断的字段。
 *
 * 该模块只负责"本地推算 + 数据结构 + 注入渲染"，AI 校准在 memoryService/replyService 里触发。
 */
import type { Message } from '../chatService'
import { toMs } from './messageFormat'

export type RelationshipStage =
  | '陌生'
  | '初识'
  | '熟悉'
  | '暧昧'
  | '追求中'
  | '确定关系'
  | '冷却中'
  | '未知'

export type Momentum = '升温' | '平稳' | '降温'

export interface RelationshipState {
  stage: RelationshipStage
  /** 0-100，当前热度 */
  temperature: number
  momentum: Momentum
  /** 最近谁更主动 */
  lastInitiator: 'me' | 'peer' | 'unknown'
  /** 风险提示 */
  riskFlags: string[]
  /** 本地统计快照（供调试/展示） */
  stats: {
    totalAnalyzed: number
    myCount: number
    peerCount: number
    recent7dCount: number
    prev7dCount: number
    avgMyReplyDelayMin: number | null
    avgPeerReplyDelayMin: number | null
  }
  /** 最佳发送时机建议（本地推算，对方活跃时段 + 回复速度） */
  bestTimeHint: string
  updatedAt: number
}

const DAY = 86_400_000

export function createDefaultRelationshipState(): RelationshipState {
  return {
    stage: '未知',
    temperature: 50,
    momentum: '平稳',
    lastInitiator: 'unknown',
    riskFlags: [],
    stats: {
      totalAnalyzed: 0,
      myCount: 0,
      peerCount: 0,
      recent7dCount: 0,
      prev7dCount: 0,
      avgMyReplyDelayMin: null,
      avgPeerReplyDelayMin: null
    },
    bestTimeHint: '',
    updatedAt: 0
  }
}

/**
 * 从历史消息本地推算关系状态（不含 stage 的语义判断，stage 由 AI 校准/沿用旧值）。
 * @param pool 时间正序的消息
 * @param priorStage 已有的关系阶段（AI 校准过的），无则 '未知'
 */
export function computeRelationshipState(pool: Message[], priorStage: RelationshipStage = '未知'): RelationshipState {
  const state = createDefaultRelationshipState()
  state.stage = priorStage
  if (!pool || pool.length === 0) return state

  const now = Date.now()
  let myCount = 0
  let peerCount = 0
  let recent7d = 0
  let prev7d = 0
  const myDelays: number[] = []
  const peerDelays: number[] = []
  // 对方"发消息所在小时"的分布（用于推断活跃时段），与对方在各小时的快速回复次数
  const peerHourCount = new Array<number>(24).fill(0)
  const peerHourFastReplies = new Array<number>(24).fill(0)

  for (let i = 0; i < pool.length; i++) {
    const m = pool[i]
    const ms = toMs(Number(m.createTime) || 0)
    const isMine = m.isSend === 1
    if (isMine) myCount++
    else peerCount++

    const age = now - ms
    if (age <= 7 * DAY) recent7d++
    else if (age <= 14 * DAY) prev7d++

    // 对方消息的活跃小时分布
    if (!isMine && ms > 0) {
      const hr = new Date(ms).getHours()
      if (hr >= 0 && hr < 24) peerHourCount[hr]++
    }

    // 回复延迟：当前消息与上一条「异方」消息的时间差
    if (i > 0) {
      const prev = pool[i - 1]
      const prevMine = prev.isSend === 1
      if (prevMine !== isMine) {
        const delayMin = (ms - toMs(Number(prev.createTime) || 0)) / 60000
        if (delayMin >= 0 && delayMin < 7 * 24 * 60) {
          if (isMine) myDelays.push(delayMin)
          else {
            peerDelays.push(delayMin)
            // 对方对我消息的快速回复(<=15min)，归到回复所在小时
            if (delayMin <= 15 && ms > 0) {
              const hr = new Date(ms).getHours()
              if (hr >= 0 && hr < 24) peerHourFastReplies[hr]++
            }
          }
        }
      }
    }
  }

  const total = myCount + peerCount
  const avg = (arr: number[]): number | null => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null)
  const avgMy = avg(myDelays)
  const avgPeer = avg(peerDelays)

  state.stats = {
    totalAnalyzed: total,
    myCount,
    peerCount,
    recent7dCount: recent7d,
    prev7dCount: prev7d,
    avgMyReplyDelayMin: avgMy,
    avgPeerReplyDelayMin: avgPeer
  }

  // ── 主动方：最近 20 条里谁发起的会话更多（粗略：连续同方消息的"段首"计为发起）──
  const tail = pool.slice(-20)
  let myInit = 0
  let peerInit = 0
  for (let i = 0; i < tail.length; i++) {
    const m = tail[i]
    const prev = tail[i - 1]
    // 段首：与上一条不同方，且间隔 > 2 小时（视为新发起）
    const isNewStart =
      !prev ||
      (prev.isSend === 1) !== (m.isSend === 1) &&
        toMs(Number(m.createTime) || 0) - toMs(Number(prev.createTime) || 0) > 2 * 3600 * 1000
    if (isNewStart) {
      if (m.isSend === 1) myInit++
      else peerInit++
    }
  }
  state.lastInitiator = myInit > peerInit ? 'me' : peerInit > myInit ? 'peer' : 'unknown'

  // ── 热度 temperature：近 7 天活跃度 + 对方回复速度 + 双向均衡度 ──
  let temp = 50
  if (recent7d >= 30) temp += 25
  else if (recent7d >= 12) temp += 15
  else if (recent7d >= 4) temp += 5
  else if (recent7d === 0) temp -= 25
  else temp -= 5

  if (avgPeer !== null) {
    if (avgPeer <= 10) temp += 12
    else if (avgPeer <= 60) temp += 4
    else if (avgPeer >= 24 * 60) temp -= 15
    else if (avgPeer >= 6 * 60) temp -= 6
  }
  // 双向均衡（一方占比过高 = 不健康）
  if (total > 0) {
    const ratio = Math.min(myCount, peerCount) / Math.max(myCount, peerCount || 1)
    if (ratio >= 0.6) temp += 8
    else if (ratio < 0.3) temp -= 10
  }
  state.temperature = Math.max(0, Math.min(100, Math.round(temp)))

  // ── 趋势 momentum：近 7 天 vs 前 7 天 ──
  if (prev7d === 0 && recent7d === 0) state.momentum = '降温'
  else if (recent7d >= prev7d * 1.3 + 1) state.momentum = '升温'
  else if (recent7d <= prev7d * 0.6) state.momentum = '降温'
  else state.momentum = '平稳'

  // ── 风险提示 ──
  const flags: string[] = []
  const last = pool[pool.length - 1]
  const lastMs = toMs(Number(last.createTime) || 0)
  const sinceLast = now - lastMs
  if (last.isSend === 1 && sinceLast >= 2 * DAY) {
    flags.push(`你最后发言后对方已 ${Math.floor(sinceLast / DAY)} 天未回`)
  }
  if (avgPeer !== null && avgMy !== null && avgPeer > avgMy * 4 && avgPeer >= 3 * 60) {
    flags.push('对方回复明显比你慢，热度可能不对等')
  }
  if (total >= 10 && myCount > peerCount * 2.5) {
    flags.push('最近你发得比对方多很多，注意别用力过猛')
  }
  if (state.momentum === '降温' && recent7d > 0) {
    flags.push('近期互动频率在下降')
  }
  state.riskFlags = flags

  // ── 最佳发送时机：对方活跃时段 + 回复速度 ──
  state.bestTimeHint = computeBestTimeHint(peerHourCount, peerHourFastReplies, avgPeer)

  state.updatedAt = now
  return state
}

/**
 * 推断"最适合发消息的时间段"。
 * 优先用"对方快速回复"集中的时段；样本不足时退化用"对方活跃发言"集中的时段。
 * 返回空字符串表示数据不足、不给建议（避免误导）。
 */
function computeBestTimeHint(
  peerHourCount: number[],
  peerHourFastReplies: number[],
  avgPeerDelayMin: number | null
): string {
  const sumFast = peerHourFastReplies.reduce((a, b) => a + b, 0)
  const sumActive = peerHourCount.reduce((a, b) => a + b, 0)

  // 把 24 小时聚合到 6 个时段
  const bands = [
    { label: '清晨(5–9点)', lo: 5, hi: 9 },
    { label: '上午(9–12点)', lo: 9, hi: 12 },
    { label: '午间(12–14点)', lo: 12, hi: 14 },
    { label: '下午(14–18点)', lo: 14, hi: 18 },
    { label: '晚间(18–23点)', lo: 18, hi: 23 },
    { label: '深夜(23–次日5点)', lo: 23, hi: 29 } // 23..28%24
  ]
  const bandScore = (arr: number[]): number[] =>
    bands.map((b) => {
      let s = 0
      for (let h = b.lo; h < b.hi; h++) s += arr[h % 24] || 0
      return s
    })

  // 优先"快速回复"分布（样本够），否则用活跃发言分布
  const useFast = sumFast >= 5
  const scores = useFast ? bandScore(peerHourFastReplies) : bandScore(peerHourCount)
  const total = useFast ? sumFast : sumActive
  if (total < 6) return '' // 样本太少，不给建议

  let bestIdx = 0
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bestIdx]) bestIdx = i
  if (scores[bestIdx] <= 0) return ''
  // 该时段需有一定占比，否则分布太散不建议
  if (scores[bestIdx] / total < 0.28) return ''

  const band = bands[bestIdx].label
  if (useFast) {
    return `TA 通常在${band}回得最快，这个点发更容易被秒回`
  }
  // 活跃但未必快：给较弱的措辞
  const speed = avgPeerDelayMin !== null && avgPeerDelayMin <= 60 ? '在线活跃' : '比较常出现'
  return `TA ${speed}的时段多在${band}，这个点发更可能被看到`
}

/** 渲染关系状态为注入 prompt 的文本 */
export function renderRelationshipForPrompt(state: RelationshipState): string {
  const lines: string[] = ['你俩当前的关系状态（供你把握分寸与策略）：']
  if (state.stage && state.stage !== '未知') lines.push(`- 关系阶段：${state.stage}`)
  lines.push(`- 热度：${state.temperature}/100（${state.momentum}）`)
  if (state.lastInitiator !== 'unknown') {
    lines.push(`- 最近更主动的一方：${state.lastInitiator === 'me' ? '我' : '对方'}`)
  }
  if (state.riskFlags.length > 0) {
    lines.push(`- 需要注意：${state.riskFlags.join('；')}`)
  }
  return lines.join('\n')
}

/** 基于关系状态给出"策略边界"指引（驱动生成的分寸） */
export function buildStrategyGuidance(state: RelationshipState, mode: 'reply' | 'icebreaker' | 'followup'): string {
  const parts: string[] = []
  const { temperature, momentum, stage } = state

  // 暧昧度上限：热度越高、关系越近，越可以推进
  if (stage === '确定关系') {
    parts.push('你们已确定关系，可以自然亲密，但仍要有新鲜感，别像例行公事。')
  } else if (stage === '暧昧' || stage === '追求中') {
    if (temperature >= 65 && momentum !== '降温') {
      parts.push('关系在升温且热度不错，这一条可以适度往前推一点（轻调情/小邀约），但点到为止，留余地。')
    } else if (momentum === '降温' || temperature < 45) {
      parts.push('关系在降温，别急着推进，先用轻松的方式重新拉近，给对方舒适感，避免施压。')
    } else {
      parts.push('暧昧期，保持似有若无的张力，用共同话题和小玩笑维持温度，不要急。')
    }
  } else if (stage === '熟悉' || stage === '初识') {
    parts.push('关系还在建立信任阶段，先把人聊舒服、找到共鸣，不要过早暧昧，以免吓退。')
  }

  if (mode === 'icebreaker') {
    parts.push('当前是破冰：用一个低压力、对方好接的新由头，别提"你怎么不回我"。')
  }

  // 风险驱动
  if (state.riskFlags.some((f) => f.includes('用力过猛'))) {
    parts.push('你最近发得偏多，这一条宁可短、宁可矜持，把球抛给对方。')
  }
  if (state.riskFlags.some((f) => f.includes('不对等'))) {
    parts.push('热度不对等，降低期待值，用轻松不粘人的语气。')
  }

  return parts.length > 0 ? `策略提示：\n${parts.map((p) => `- ${p}`).join('\n')}` : ''
}
