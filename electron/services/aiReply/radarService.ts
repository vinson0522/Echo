/**
 * 关系健康度雷达（Relationship Radar）—— Phase 8 护城河
 *
 * 把"被动工具"升级成"主动军师"：批量扫描重要联系人，对每个人算一个
 * 关系健康度分数 + 待处理信号（谁冷了 / 谁在等你回 / 谁有没兑现的约定），
 * 按"最该处理"排序，一眼看到全局，一键跳进会话生成话术。
 *
 * 全部本地计算（复用 relationshipState + 记忆卡），零 AI 成本。
 * 为避免卡顿：限制扫描数量、按会话活跃度优先、对每个联系人只拉有限历史。
 */
import { ConfigService } from '../config'
import { chatService, type Message } from '../chatService'
import { computeRelationshipState, type RelationshipStage } from './relationshipState'
import { memoryService } from './memoryService'
import { toMs, looksLikeWxid } from './messageFormat'

export type RadarAlertKind = 'awaiting_me' | 'cooling' | 'ghosted' | 'open_loop' | 'imbalance' | 'healthy'

export interface RadarContact {
  sessionId: string
  displayName: string
  /** 关系健康度 0-100（越高越健康） */
  health: number
  stage: string
  temperature: number
  momentum: string
  /** 距最后一条消息多久（毫秒） */
  sinceLastMs: number
  /** 最后一条是不是我发的 */
  lastMessageIsMine: boolean
  /** 主要待处理信号（决定排序与提示语） */
  alert: RadarAlertKind
  /** 给用户看的一句话提示 */
  hint: string
  /** 排序优先级（越大越靠前 = 越该处理） */
  priority: number
}

export interface RadarResult {
  success: boolean
  contacts: RadarContact[]
  scannedAt: number
  error?: string
}

const DAY = 86_400_000
const POOL_PER_CONTACT = 200
const DEFAULT_MAX_CONTACTS = 30

class RadarService {
  private get config(): ConfigService {
    return ConfigService.getInstance()
  }

  private cache: { at: number; result: RadarResult } | null = null
  private static readonly CACHE_TTL = 2 * 60 * 1000
  private inFlight: Promise<RadarResult> | null = null

  /** 扫描联系人，产出关系雷达。带短缓存与并发去重，避免重复重活。 */
  async scan(opts?: { force?: boolean; maxContacts?: number }): Promise<RadarResult> {
    if (!opts?.force && this.cache && Date.now() - this.cache.at < RadarService.CACHE_TTL) {
      return this.cache.result
    }
    if (this.inFlight) return this.inFlight
    this.inFlight = this.doScan(opts?.maxContacts ?? DEFAULT_MAX_CONTACTS)
      .then((result) => {
        this.cache = { at: Date.now(), result }
        return result
      })
      .finally(() => {
        this.inFlight = null
      })
    return this.inFlight
  }

  private async doScan(maxContacts: number): Promise<RadarResult> {
    try {
      const conn = await chatService.connect()
      if (!conn.success) {
        return { success: false, contacts: [], scannedAt: Date.now(), error: conn.error || '数据库连接失败' }
      }
      const sessRes = await chatService.getSessions()
      if (!sessRes.success || !Array.isArray(sessRes.sessions)) {
        return { success: false, contacts: [], scannedAt: Date.now(), error: sessRes.error || '获取会话失败' }
      }

      // 只看一对一私聊（type 通常 0=个人；群聊 username 以 @chatroom 结尾），按最近活跃排序取前 N
      const candidates = sessRes.sessions
        .filter((s) => {
          const u = String(s.username || '')
          if (!u) return false
          if (u.endsWith('@chatroom')) return false
          if (u.startsWith('gh_')) return false // 公众号
          if (u === 'weixin' || u === 'filehelper' || u.startsWith('weflow-')) return false
          return true
        })
        .sort((a, b) => (b.sortTimestamp || 0) - (a.sortTimestamp || 0))
        .slice(0, Math.max(1, Math.min(60, maxContacts)))

      const contacts: RadarContact[] = []
      // 顺序处理（DB 单连接），但每个只拉有限历史，整体可控
      for (const s of candidates) {
        const sessionId = String(s.username)
        try {
          const r = await chatService.getLatestMessages(sessionId, POOL_PER_CONTACT)
          const pool: Message[] = r.success && Array.isArray(r.messages) ? r.messages : []
          if (pool.length < 4) continue // 样本太少，跳过

          const card = memoryService.getCard(sessionId)
          const rel = computeRelationshipState(pool, (card.relationshipStage || '未知') as RelationshipStage)

          const last = pool[pool.length - 1]
          const lastMs = toMs(Number(last.createTime) || 0)
          const sinceLastMs = Math.max(0, Date.now() - lastMs)
          const lastMessageIsMine = last.isSend === 1

          const displayName = this.resolveName(s.displayName, sessionId)
          const hasOpenLoop = Boolean((card.sections.openLoops || '').trim())

          const { health, alert, hint, priority } = this.assess(rel, sinceLastMs, lastMessageIsMine, hasOpenLoop, displayName)

          contacts.push({
            sessionId,
            displayName,
            health,
            stage: rel.stage,
            temperature: rel.temperature,
            momentum: rel.momentum,
            sinceLastMs,
            lastMessageIsMine,
            alert,
            hint,
            priority
          })
        } catch {
          /* 单个联系人失败跳过，不影响整体 */
        }
      }

      // 按优先级（越该处理越靠前）排序
      contacts.sort((a, b) => b.priority - a.priority)
      return { success: true, contacts, scannedAt: Date.now() }
    } catch (e) {
      return { success: false, contacts: [], scannedAt: Date.now(), error: String(e) }
    }
  }

  private resolveName(displayName: string | undefined, sessionId: string): string {
    const n = String(displayName || '').trim()
    if (n && !looksLikeWxid(n)) return n
    return sessionId
  }

  /**
   * 评估单个联系人的健康度 + 待办信号。
   * health：从关系热度出发，按"久未联系/被晾着/不对等"扣分。
   * priority：越该处理越大。"对方在等我回""我被晾很久该破冰""有没兑现的约定"优先级最高。
   */
  private assess(
    rel: ReturnType<typeof computeRelationshipState>,
    sinceLastMs: number,
    lastMessageIsMine: boolean,
    hasOpenLoop: boolean,
    displayName: string
  ): { health: number; alert: RadarAlertKind; hint: string; priority: number } {
    const days = Math.floor(sinceLastMs / DAY)
    let health = rel.temperature
    // 久未联系扣健康分
    if (days >= 14) health -= 30
    else if (days >= 7) health -= 20
    else if (days >= 3) health -= 10
    if (rel.momentum === '降温') health -= 10
    health = Math.max(0, Math.min(100, Math.round(health)))

    let alert: RadarAlertKind = 'healthy'
    let hint = ''
    let priority = 0

    // 1) 对方在等我回（对方最后发言）—— 最该立刻处理
    if (!lastMessageIsMine && sinceLastMs >= 30 * 60_000) {
      alert = 'awaiting_me'
      const t = this.fmtSince(sinceLastMs)
      hint = `${displayName} ${t}前发的消息，你还没回`
      priority = 1000 - Math.min(900, days) // 越久越靠前，但都高于其它类
      // 越久越紧急
      priority = 900 + Math.min(99, Math.floor(sinceLastMs / (30 * 60_000)))
    }
    // 2) 我发完被晾着很久 —— 该破冰
    else if (lastMessageIsMine && days >= 2) {
      alert = 'ghosted'
      hint = `你发完后 ${displayName} 已 ${days} 天没回，考虑换个由头破冰`
      priority = 700 + Math.min(99, days)
    }
    // 3) 有没兑现的约定/未回的问题
    else if (hasOpenLoop) {
      alert = 'open_loop'
      hint = `和 ${displayName} 还有没了结的事，别忘了跟进`
      priority = 600 + (rel.momentum === '降温' ? 30 : 0)
    }
    // 4) 关系在降温
    else if (rel.momentum === '降温' && rel.temperature < 55) {
      alert = 'cooling'
      hint = `和 ${displayName} 的热度在降，主动找点话题升温`
      priority = 500
    }
    // 5) 互动不对等
    else if (rel.riskFlags.some((f) => f.includes('不对等') || f.includes('用力过猛'))) {
      alert = 'imbalance'
      hint = `和 ${displayName} 的互动不太对等，注意节奏`
      priority = 400
    }
    // 6) 健康
    else {
      alert = 'healthy'
      hint = `和 ${displayName} 关系状态不错`
      priority = Math.max(0, 100 - health) // 健康的排最后，越健康越靠后
    }

    return { health, alert, hint, priority }
  }

  private fmtSince(ms: number): string {
    const min = Math.floor(ms / 60_000)
    if (min < 60) return `${min} 分钟`
    const h = Math.floor(min / 60)
    if (h < 24) return `${h} 小时`
    const d = Math.floor(h / 24)
    return `${d} 天`
  }
}

export const radarService = new RadarService()
