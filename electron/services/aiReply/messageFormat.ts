/**
 * 消息格式化工具：把微信 Message 转成适合喂给 AI 的纯文本。
 * 从 insightService 抽出，供记忆抽取、检索、生成共用。
 */
import type { Message } from '../chatService'

export function looksLikeWxid(text: string): boolean {
  const s = String(text || '').trim()
  if (!s) return false
  return /^wxid_[a-z0-9]+$/i.test(s) || /^[a-z0-9_]+@chatroom$/i.test(s)
}

export function looksLikeXmlPayload(text: string): boolean {
  const s = String(text || '').trim()
  if (!s) return false
  return /^(<\?xml|<msg\b|<appmsg\b|<img\b|<emoji\b|<voip\b|<sysmsg\b|&lt;\?xml|&lt;msg\b|&lt;appmsg\b)/i.test(s)
}

export function normalizeText(text: string): string {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function toMs(createTime: number): number {
  return createTime > 1_000_000_000_000 ? createTime : createTime * 1000
}

export function formatTimestamp(createTime: number): string {
  const date = new Date(toMs(createTime))
  const y = date.getFullYear()
  const mo = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const h = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const s = String(date.getSeconds()).padStart(2, '0')
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`
}

/** 语音转写查询函数：传入消息，返回已缓存的转写文字或 undefined */
export type VoiceTranscriptResolver = (message: Message) => string | undefined

/**
 * 把非文本消息渲染成"AI 看得懂"的语义占位。
 * 微信 localType：3=图片 34=语音 43=视频 47=动画表情 48=位置 49=链接/文件/引用 等。
 * 目标：哪怕没有多模态，也让 AI 知道"对方发了张图/一个委屈的表情/一段视频"，
 * 而不是看到一个无意义的 [其他消息]，从而回复更贴合。
 */
function describeNonTextMessage(message: Message): string | null {
  const t = Number(message.localType)
  switch (t) {
    case 3:
      return '[图片]'
    case 43:
      return '[视频]'
    case 47: {
      // 动画表情：尽量从 XML 里提取表情描述（如商店表情自带的标题）
      const raw = String(message.rawContent || message.parsedContent || '')
      const descMatch = raw.match(/desc(?:Name)?="([^"]{1,20})"/i) || raw.match(/title="([^"]{1,20})"/i)
      if (descMatch && descMatch[1] && !looksLikeXmlPayload(descMatch[1])) {
        return `[表情:${descMatch[1]}]`
      }
      return '[表情]'
    }
    case 48:
      return '[位置]'
    case 42:
      return '[名片]'
    case 50:
      return '[音视频通话]'
    default:
      return null
  }
}

/** 把一条消息的内容渲染成纯文本（处理引用、XML、空内容、语音转写、图片/表情语义占位） */
export function formatMessageContent(message: Message, voiceResolver?: VoiceTranscriptResolver): string {
  // 语音消息（localType 34）：优先用缓存转写，否则带时长占位
  if (message.localType === 34) {
    const transcript = voiceResolver ? voiceResolver(message) : undefined
    if (transcript) return `[语音]${transcript}`
    const dur = Number(message.voiceDurationSeconds) || 0
    return dur > 0 ? `[语音 ${Math.round(dur)}秒]` : '[语音]'
  }

  // 图片 / 表情 / 视频 / 位置等非文本：给语义占位，让 AI 知道对方发了什么
  const nonText = describeNonTextMessage(message)
  if (nonText) {
    const parsedExtra = normalizeText(String(message.parsedContent || ''))
    // 表情/图片偶尔带文字说明，拼上更有信息量
    if (parsedExtra && !looksLikeXmlPayload(parsedExtra) && parsedExtra.length <= 30 && !parsedExtra.startsWith('[')) {
      return `${nonText}${parsedExtra}`
    }
    return nonText
  }

  const parsed = normalizeText(String(message.parsedContent || ''))
  const quotedPreview = normalizeText(String(message.quotedContent || ''))
  const quotedSender = normalizeText(String(message.quotedSender || ''))

  if (quotedPreview) {
    const cleanQuoted = quotedSender && !looksLikeWxid(quotedSender) ? quotedSender : ''
    const quoteLabel = cleanQuoted ? `${cleanQuoted}：${quotedPreview}` : quotedPreview
    const replyText = parsed && parsed !== '[引用消息]' ? parsed : ''
    return replyText ? `${replyText}[引用 ${quoteLabel}]` : `[引用 ${quoteLabel}]`
  }
  if (parsed) return parsed
  const raw = normalizeText(String(message.rawContent || ''))
  if (raw && !looksLikeXmlPayload(raw)) return raw
  return '[其他消息]'
}

/** 把消息列表渲染成带时间戳/发言人的聊天记录文本 */
export function buildTranscript(
  messages: Message[],
  peerDisplayName: string,
  withHeader = true,
  voiceResolver?: VoiceTranscriptResolver
): string {
  if (!messages.length) return ''
  const lines = messages.map((m) => {
    const sender = m.isSend === 1 ? '我' : peerDisplayName
    return `${formatTimestamp(m.createTime)} '${sender}'\n${formatMessageContent(m, voiceResolver)}`
  })
  const head = withHeader ? `近期聊天记录（最近 ${lines.length} 条）：\n\n` : ''
  return head + lines.join('\n\n')
}

/** 把毫秒时长格式化为人类可读的中文 */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '刚刚'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月`
  return `${Math.floor(days / 365)} 年`
}

/** 新鲜度文本（借鉴 Claude Code memoryAge）：把时间转成"X天前"并按需给过时提醒 */
export function freshnessLabel(updatedAtMs: number): string {
  if (!updatedAtMs) return ''
  const days = Math.max(0, Math.floor((Date.now() - updatedAtMs) / 86_400_000))
  if (days === 0) return '今天更新'
  if (days === 1) return '昨天更新'
  return `${days} 天前更新`
}
