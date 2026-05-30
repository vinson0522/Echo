/**
 * 反馈服务（FeedbackService）—— Phase 3 即时反馈闭环
 *
 * 采集用户对候选回复的行为：
 * - adopt：直接采纳（复制）某条 → 正反馈，强化该风格
 * - edit：采纳后改了再发 → 最高质量的风格学习信号（AI 版 vs 我的版本）
 * - ignore：全部忽略重新生成 → 负反馈
 *
 * 编辑信号会被沉淀进记忆卡的 myStyle 章节锚点（"我真实会怎么改"）。
 */
import { ConfigService } from '../config'
import { memoryService } from './memoryService'

export type FeedbackAction = 'adopt' | 'edit' | 'ignore'

export interface FeedbackEvent {
  id: string
  action: FeedbackAction
  style?: string
  original?: string
  edited?: string
  createdAt: number
}

const MAX_LOG_PER_CONTACT = 100
/** edit 样本进入风格锚点的最小长度 */
const MIN_EDIT_LEN = 4
const MAX_EDIT_LEN = 60

class FeedbackService {
  private get config(): ConfigService {
    return ConfigService.getInstance()
  }

  record(sessionId: string, event: Omit<FeedbackEvent, 'id' | 'createdAt'>): { success: boolean } {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false }
    const all = { ...((this.config.get('replyFeedbackLog') as Record<string, FeedbackEvent[]>) || {}) }
    const list = Array.isArray(all[id]) ? [...all[id]] : []
    list.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      action: event.action,
      style: event.style,
      original: event.original,
      edited: event.edited,
      createdAt: Date.now()
    })
    if (list.length > MAX_LOG_PER_CONTACT) list.splice(0, list.length - MAX_LOG_PER_CONTACT)
    all[id] = list
    this.config.set('replyFeedbackLog', all)

    // edit / adopt：把"我真实发出的版本"作为风格锚点沉淀
    const finalText = event.action === 'edit' ? event.edited : event.action === 'adopt' ? event.original : undefined
    if (finalText) this.promoteStyleAnchor(id, finalText)

    return { success: true }
  }

  /** 把用户真实采用/编辑后的句子提升为风格锚点（去重、限长，置顶） */
  private promoteStyleAnchor(sessionId: string, text: string): void {
    const t = String(text || '').trim()
    if (t.length < MIN_EDIT_LEN || t.length > MAX_EDIT_LEN) return
    if (t.startsWith('[') && t.endsWith(']')) return
    try {
      const card = memoryService.getCard(sessionId)
      const anchors = card.styleAnchors.filter((a) => a.slice(0, 16) !== t.slice(0, 16))
      anchors.unshift(t) // 真实采用的优先级最高，置顶
      card.styleAnchors = anchors.slice(0, 14)
      memoryService.saveCard(card)
    } catch {
      /* ignore */
    }
  }

  /** 读取某联系人的反馈统计（供 UI / 分析） */
  getStats(sessionId: string): { adopt: number; edit: number; ignore: number; total: number } {
    const all = this.config.get('replyFeedbackLog') as Record<string, FeedbackEvent[]> | undefined
    const list = all && typeof all === 'object' ? all[sessionId] : undefined
    const stats = { adopt: 0, edit: 0, ignore: 0, total: 0 }
    if (!Array.isArray(list)) return stats
    for (const e of list) {
      if (e.action === 'adopt') stats.adopt++
      else if (e.action === 'edit') stats.edit++
      else if (e.action === 'ignore') stats.ignore++
    }
    stats.total = list.length
    return stats
  }
}

export const feedbackService = new FeedbackService()
