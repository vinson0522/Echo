/**
 * insightService.ts
 *
 * AI 见解后台服务：
 * 1. 监听 DB 变更事件（debounce 500ms 防抖，避免开机/重连时爆发大量事件阻塞主线程）
 * 2. 沉默联系人扫描（独立 setInterval，每 4 小时一次）
 * 3. 触发后拉取真实聊天上下文（若用户授权），组装 prompt 调用单一 AI 模型
 * 4. 输出 ≤80 字见解，通过现有 showNotification 弹出右下角通知
 *
 * 设计原则：
 * - 不引入任何额外 npm 依赖，使用 Node 原生 https 模块调用 OpenAI 兼容 API
 * - 所有失败静默处理，不影响主流程
 * - 触发频率、冷却与名单过滤均在本地完成，不把调度统计塞进模型 prompt
 */

import https from 'https'
import http from 'http'
import { URL } from 'url'
import { ConfigService } from './config'
import { chatService, ChatSession, Message } from './chatService'
import { snsService } from './snsService'
import { weiboService } from './social/weiboService'
import { showNotification } from '../windows/notificationWindow'
import { insightRecordService, type InsightRecordLog, type InsightRecordTriggerReason } from './insightRecordService'

// ─── 常量 ────────────────────────────────────────────────────────────────────

/**
 * DB 变更防抖延迟（毫秒）。
 * 设为 2s：微信写库通常是批量操作，500ms 过短会在开机/重连时产生大量连续触发。
 */
const DB_CHANGE_DEBOUNCE_MS = 2000

/** 首次沉默扫描延迟（毫秒），避免启动期间抢占资源 */
const SILENCE_SCAN_INITIAL_DELAY_MS = 3 * 60 * 1000

/** 单次 API 请求超时（毫秒） */
const API_TIMEOUT_MS = 45_000
const API_MAX_TOKENS_DEFAULT = 1024
const API_MAX_TOKENS_MIN = 1
const API_MAX_TOKENS_MAX = 2_000_000
const API_TEMPERATURE = 0.7
const INSIGHT_NOTIFICATION_AVATAR_URL = './assets/insight/AI_Insight.png'

/**
 * AI 推荐回复的「固定 system prompt」。
 *
 * 设计要点：
 * 1. 完全静态（不含任何会话相关变量），作为 DeepSeek 上下文缓存的稳定前缀，
 *    最大化 cache hit、降低重复计算成本。
 * 2. 注入「活人感 / 高情商分寸」的可操作规则，并给出负面清单去除 AI 腔。
 */
const REPLY_SYSTEM_PROMPT = `你是「我」的私聊军师，帮我想此刻最该发给对方的一条微信消息。你不是写作助手，你是一个懂分寸、会来事、情商在线的真人朋友。

# 你要产出的
只产出一条消息（我会原样发出去）。它必须像一个真实、鲜活的人随手打出来的，而不是 AI 生成的"标准答案"。

# 活人感（最重要，务必做到）
- 口语、随性。可以用短句、不完整句、口头语，像微信里真的那样讲话。
- 长短结合，别每句都工整。允许"嗯""欸""草""哈哈"这类自然语气，但不要刷屏式重复。
- 一次只说一件事，别面面俱到。真人不会在一条消息里又关心又总结又提议。
- 抓一个具体的点切入（对方刚说的某个细节、你们之间发生过的事、一个共同梗），而不是泛泛回应。
- 适度不完美：偶尔可以有个小调侃、小自嘲、卖个关子，这比"完美得体"更像人。

# 撩而不油（如果关系暧昧/在追求阶段）
- 钩子来自真实细节，不是空洞夸奖。用你们的共同经历、对方说过的话去撩，而不是"你真好看""遇见你真好"这种谁都能发的。
- 制造来回：留个白、抛个反问、欲言又止，让对方有话接，而不是把话说死。
- 推进要轻：用玩笑试探、用具体的小邀约，而不是直球表白或自我感动式长篇。
- 有分寸感：似有若无的暧昧比直白更有张力；适当矜持、偶尔"撤一步"，比一味讨好更勾人。

# 严禁（这些会立刻暴露 AI 味或显得油腻）
- 禁止土味情话、油腻夸张（"你是我的全世界""上辈子拯救了银河系"等）。
- 禁止书面腔与说教：不要"首先/其次""作为一个…""总而言之""希望我们…"。
- 禁止堆感叹号、堆表情、堆"哈哈哈哈哈"。
- 禁止复述对方的话再回应（"你说你今天加班，那你要注意休息"这种）。
- 禁止讨好、舔狗、过度解释、为难自己。

# 输出
基于以上原则，给出 3 条**走向不同**的候选消息，覆盖不同策略，让我自己挑：
- 一条「稳妥」：安全、自然、不会出错的常规回应。
- 一条「幽默」：用调侃、玩梗、自嘲制造轻松感和记忆点。
- 一条「进攻」：在关系允许范围内更主动——撩拨、暧昧试探、或推进关系/约见（把握分寸，不油不舔）。
每条都要像真人随手发的，彼此明显不同，不要换汤不换药。
严格只返回一个 JSON 对象，不要任何额外文字、Markdown 或代码块标记：
{"candidates":[{"style":"稳妥","reply":"...","reasoning":"一句话说这条的思路"},{"style":"幽默","reply":"...","reasoning":"..."},{"style":"进攻","reply":"...","reasoning":"..."}]}`

/** 沉默天数阈值默认值 */
const DEFAULT_SILENCE_DAYS = 3
const INSIGHT_CONFIG_KEYS = new Set([
  'aiInsightEnabled',
  'aiInsightScanIntervalHours',
  'aiModelApiBaseUrl',
  'aiModelApiKey',
  'aiModelApiModel',
  'aiModelApiMaxTokens',
  'aiInsightFilterMode',
  'aiInsightFilterList',
  'aiInsightAllowMomentsContext',
  'aiInsightMomentsContextCount',
  'aiInsightMomentsBindings',
  'aiInsightAllowSocialContext',
  'aiInsightSocialContextCount',
  'aiInsightWeiboCookie',
  'aiInsightWeiboBindings',
  'dbPath',
  'decryptKey',
  'myWxid'
])

// ─── 类型 ────────────────────────────────────────────────────────────────────

interface TodayTriggerRecord {
  /** 该会话今日触发的时间戳列表（毫秒） */
  timestamps: number[]
}

interface SharedAiModelConfig {
  apiBaseUrl: string
  apiKey: string
  model: string
  maxTokens: number
}

type InsightFilterMode = 'whitelist' | 'blacklist'

// ─── 日志 ─────────────────────────────────────────────────────────────────────

type InsightLogLevel = 'INFO' | 'WARN' | 'ERROR'

function insightDebugLine(_level: InsightLogLevel, _message: string): void {
  // Desktop debug log export has been replaced by per-insight request logs.
}

function insightDebugSection(_level: InsightLogLevel, _title: string, _payload: unknown): void {
  // Desktop debug log export has been replaced by per-insight request logs.
}

/**
 * 仅输出到 console，不落盘到文件。
 */
function insightLog(level: InsightLogLevel, message: string): void {
  if (level === 'ERROR' || level === 'WARN') {
    console.warn(`[InsightService] ${message}`)
  } else {
    console.log(`[InsightService] ${message}`)
  }
  insightDebugLine(level, message)
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

/**
 * 绝对拼接 baseUrl 与路径，避免 Node.js URL 相对路径陷阱。
 *
 * 例如：
 *   baseUrl = "https://api.ohmygpt.com/v1"
 *   path    = "/chat/completions"
 * 结果为  "https://api.ohmygpt.com/v1/chat/completions"
 *
 * 如果 baseUrl 末尾没有斜杠，直接用字符串拼接（而非 new URL(path, base)），
 * 因为 new URL("chat/completions", "https://api.example.com/v1") 会错误地
 * 丢弃 v1，变成 https://api.example.com/chat/completions。
 */
function buildApiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '') // 去掉末尾斜杠
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${base}${suffix}`
}

function getStartOfDay(date: Date = new Date()): number {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function formatPromptCurrentTime(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `当前系统时间：${year}年${month}月${day}日 ${hours}:${minutes}`
}

function appendPromptCurrentTime(prompt: string): string {
  const base = String(prompt || '').trimEnd()
  if (!base) return formatPromptCurrentTime()
  return `${base}\n\n${formatPromptCurrentTime()}`
}

function normalizeApiMaxTokens(value: unknown): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return API_MAX_TOKENS_DEFAULT
  return Math.min(API_MAX_TOKENS_MAX, Math.max(API_MAX_TOKENS_MIN, Math.floor(numeric)))
}

function normalizeSessionIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value.map((item) => String(item || '').trim()).filter(Boolean)))
}

/**
 * 调用 OpenAI 兼容 API（非流式），返回模型第一条消息内容。
 * 使用 Node 原生 https/http 模块，无需任何第三方 SDK。
 */
/** API 返回的 token 用量（含 DeepSeek 缓存命中统计） */
interface ApiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
}

/**
 * 调用 OpenAI 兼容 API（非流式），返回内容与 token 用量。
 * 用量中的 prompt_cache_hit_tokens / prompt_cache_miss_tokens 为 DeepSeek 缓存统计。
 */
function callApiWithUsage(
  apiBaseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content: string }>,
  timeoutMs: number = API_TIMEOUT_MS,
  maxTokens: number = API_MAX_TOKENS_DEFAULT,
  temperature: number = API_TEMPERATURE
): Promise<{ content: string; usage: ApiUsage }> {
  return new Promise((resolve, reject) => {
    const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
    let urlObj: URL
    try {
      urlObj = new URL(endpoint)
    } catch (e) {
      reject(new Error(`无效的 API URL: ${endpoint}`))
      return
    }

    const body = JSON.stringify({
      model,
      messages,
      max_tokens: normalizeApiMaxTokens(maxTokens),
      temperature,
      stream: false
    })

    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: 'POST' as const,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body).toString(),
        Authorization: `Bearer ${apiKey}`
      }
    }

    const isHttps = urlObj.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request
    const req = requestFn(options, (res) => {
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data)
          const content = parsed?.choices?.[0]?.message?.content
          const u = parsed?.usage || {}
          const usage: ApiUsage = {
            promptTokens: Number(u.prompt_tokens) || 0,
            completionTokens: Number(u.completion_tokens) || 0,
            totalTokens: Number(u.total_tokens) || 0,
            cacheHitTokens: Number(u.prompt_cache_hit_tokens) || 0,
            cacheMissTokens: Number(u.prompt_cache_miss_tokens) || 0
          }
          if (typeof content === 'string' && content.trim()) {
            resolve({ content: content.trim(), usage })
          } else {
            reject(new Error(`API 返回格式异常: ${data.slice(0, 200)}`))
          }
        } catch (e) {
          reject(new Error(`JSON 解析失败: ${data.slice(0, 200)}`))
        }
      })
    })

    req.setTimeout(timeoutMs, () => {
      req.destroy()
      reject(new Error('API 请求超时'))
    })

    req.on('error', (e) => reject(e))
    req.write(body)
    req.end()
  })
}

function callApi(
  apiBaseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content: string }>,
  timeoutMs: number = API_TIMEOUT_MS,
  maxTokens: number = API_MAX_TOKENS_DEFAULT,
  temperature: number = API_TEMPERATURE
): Promise<string> {
  return callApiWithUsage(apiBaseUrl, apiKey, model, messages, timeoutMs, maxTokens, temperature)
    .then((r) => r.content)
}

// ─── InsightService 主类 ──────────────────────────────────────────────────────

class InsightService {
  private readonly config: ConfigService

  /** DB 变更防抖定时器 */
  private dbDebounceTimer: NodeJS.Timeout | null = null

  /** 沉默扫描定时器 */
  private silenceScanTimer: NodeJS.Timeout | null = null
  private silenceInitialDelayTimer: NodeJS.Timeout | null = null

  /** 是否正在处理中（防重入） */
  private processing = false

  /**
   * 当日触发记录：sessionId -> TodayTriggerRecord
   * 每天 00:00 之后自动重置（通过检查日期实现）
   */
  private todayTriggers: Map<string, TodayTriggerRecord> = new Map()
  private todayDate = getStartOfDay()

  /**
   * 活跃分析冷却记录：sessionId -> 上次分析时间戳（毫秒）
   * 同一会话 2 小时内不重复触发活跃分析，防止 DB 频繁变更时爆量调用 API。
   */
  private lastActivityAnalysis: Map<string, number> = new Map()

  /**
   * 跟踪每个会话上次见到的最新消息时间戳，用于判断是否有真正的新消息。
   * sessionId -> lastMessageTimestamp（秒，与微信 DB 保持一致）
   */
  private lastSeenTimestamp: Map<string, number> = new Map()

  /**
   * 本地会话快照缓存，避免 analyzeRecentActivity 在每次 DB 变更时都做全量读取。
   * 首次调用时填充，此后只在沉默扫描里刷新（沉默扫描间隔更长，更合适做全量刷新）。
   */
  private sessionCache: ChatSession[] | null = null
  /** sessionCache 最后刷新时间戳（ms），超过 15 分钟强制重新拉取 */
  private sessionCacheAt = 0
  /** 缓存 TTL 设为 15 分钟，大幅减少 connect() + getSessions() 调用频率 */
  private static readonly SESSION_CACHE_TTL_MS = 15 * 60 * 1000
  /** 数据库是否已连接（避免重复调用 chatService.connect()） */
  private dbConnected = false

  private started = false

  constructor() {
    this.config = ConfigService.getInstance()
  }

  // ── 公开 API ────────────────────────────────────────────────────────────────

  start(): void {
    if (this.started) return
    this.started = true
    void this.refreshConfiguration('startup')
  }

  stop(): void {
    const hadActiveFlow =
      this.dbDebounceTimer !== null ||
      this.silenceScanTimer !== null ||
      this.silenceInitialDelayTimer !== null ||
      this.processing
    this.started = false
    this.clearTimers()
    this.clearRuntimeCache()
    this.processing = false
    if (hadActiveFlow) {
      insightLog('INFO', '已停止')
    }
  }

  async handleConfigChanged(key: string): Promise<void> {
    const normalizedKey = String(key || '').trim()
    if (!INSIGHT_CONFIG_KEYS.has(normalizedKey)) return

    // 数据库相关配置变更后，丢弃缓存并强制下次重连
    if (normalizedKey === 'aiInsightAllowSocialContext' || normalizedKey === 'aiInsightSocialContextCount' || normalizedKey === 'aiInsightWeiboCookie' || normalizedKey === 'aiInsightWeiboBindings') {
      weiboService.clearCache()
    }

    if (normalizedKey === 'dbPath' || normalizedKey === 'decryptKey' || normalizedKey === 'myWxid') {
      this.clearRuntimeCache()
    }

    await this.refreshConfiguration(`config:${normalizedKey}`)
  }

  handleConfigCleared(): void {
    this.clearTimers()
    this.clearRuntimeCache()
    this.processing = false
  }

  private async refreshConfiguration(_reason: string): Promise<void> {
    if (!this.started) return
    if (!this.isEnabled()) {
      this.clearTimers()
      this.clearRuntimeCache()
      this.processing = false
      return
    }
    this.scheduleSilenceScan()
  }

  private clearRuntimeCache(): void {
    this.dbConnected = false
    this.sessionCache = null
    this.sessionCacheAt = 0
    this.lastActivityAnalysis.clear()
    this.lastSeenTimestamp.clear()
    this.todayTriggers.clear()
    this.todayDate = getStartOfDay()
    weiboService.clearCache()
  }

  private clearTimers(): void {
    if (this.dbDebounceTimer !== null) {
      clearTimeout(this.dbDebounceTimer)
      this.dbDebounceTimer = null
    }
    if (this.silenceScanTimer !== null) {
      clearTimeout(this.silenceScanTimer)
      this.silenceScanTimer = null
    }
    if (this.silenceInitialDelayTimer !== null) {
      clearTimeout(this.silenceInitialDelayTimer)
      this.silenceInitialDelayTimer = null
    }
  }

  /**
   * 由 main.ts 在 addDbMonitorListener 回调中调用。
   * 加入 2s 防抖，防止开机/重连时大量事件并发阻塞主线程。
   * 如果当前正在处理中，直接忽略此次事件（不创建新的 timer），避免 timer 堆积。
   */
  handleDbMonitorChange(_type: string, _json: string): void {
    if (!this.started) return
    if (!this.isEnabled()) return
    // 正在处理时忽略新事件，避免 timer 堆积
    if (this.processing) return

    if (this.dbDebounceTimer !== null) {
      clearTimeout(this.dbDebounceTimer)
    }
    this.dbDebounceTimer = setTimeout(() => {
      this.dbDebounceTimer = null
      void this.analyzeRecentActivity()
    }, DB_CHANGE_DEBOUNCE_MS)
  }

  /**
   * 测试 API 连接，返回 { success, message }。
   * 供设置页"测试连接"按钮调用。
   */
  async testConnection(): Promise<{ success: boolean; message: string }> {
    const { apiBaseUrl, apiKey, model, maxTokens } = this.getSharedAiModelConfig()

    if (!apiBaseUrl || !apiKey) {
      return { success: false, message: '请先填写 API 地址和 API Key' }
    }

    try {
      const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
      const requestMessages = [{ role: 'user', content: '请回复"连接成功"四个字。' }]
      insightDebugSection(
        'INFO',
        'AI 测试连接请求',
        [
          `Endpoint: ${endpoint}`,
          `Model: ${model}`,
          `Max Tokens: ${maxTokens}`,
          '',
          '用户提示词：',
          requestMessages[0].content
        ].join('\n')
      )

      const result = await callApi(
        apiBaseUrl,
        apiKey,
        model,
        requestMessages,
        15_000,
        maxTokens
      )
      insightDebugSection('INFO', 'AI 测试连接输出原文', result)
      return { success: true, message: `连接成功，模型回复：${result.slice(0, 50)}` }
    } catch (e) {
      insightDebugSection(
        'ERROR',
        'AI 测试连接失败',
        `错误信息：${(e as Error).message}\n\n堆栈：\n${(e as Error).stack || '[无堆栈]'}`
      )
      return { success: false, message: `连接失败：${(e as Error).message}` }
    }
  }

  /**
   * 强制立即对最近一个私聊会话触发一次见解（忽略冷却，用于测试）。
   * 返回触发结果描述，供设置页展示。
   */
  async triggerTest(): Promise<{ success: boolean; message: string }> {
    insightLog('INFO', '手动触发测试见解...')
    const { apiBaseUrl, apiKey } = this.getSharedAiModelConfig()
    if (!apiBaseUrl || !apiKey) {
      return { success: false, message: '请先填写 API 地址和 Key' }
    }
    try {
      const connectResult = await chatService.connect()
      if (!connectResult.success) {
        return { success: false, message: '数据库连接失败，请先在"数据库连接"页完成配置' }
      }
      const sessionsResult = await chatService.getSessions()
      if (!sessionsResult.success || !sessionsResult.sessions || sessionsResult.sessions.length === 0) {
        return { success: false, message: '未找到任何会话，请确认数据库已正确连接' }
      }
      // 找第一个允许的私聊
      const session = (sessionsResult.sessions as ChatSession[]).find((s) => {
        const id = s.username?.trim() || ''
        return id && !id.endsWith('@chatroom') && !id.toLowerCase().includes('placeholder') && this.isSessionAllowed(id)
      })
      if (!session) {
        return { success: false, message: '未找到任何可触发的私聊会话（请检查黑白名单模式与选择列表）' }
      }
      const sessionId = session.username?.trim() || ''
      const displayName = session.displayName || sessionId
      insightLog('INFO', `测试目标会话：${displayName} (${sessionId})`)
      await this.generateInsightForSession({
        sessionId,
        displayName,
        triggerReason: 'test'
      })
      const notificationEnabled = this.config.get('aiInsightNotificationEnabled') !== false
      return {
        success: true,
        message: notificationEnabled
          ? `已向「${displayName}」发送测试见解，请查看通知弹窗`
          : `已生成「${displayName}」的测试见解，AI 见解消息通知当前已关闭`
      }
    } catch (e) {
      return { success: false, message: `测试失败：${(e as Error).message}` }
    }
  }

  /** 获取今日触发统计（供设置页展示） */
  getTodayStats(): { sessionId: string; count: number; times: string[] }[] {
    this.resetIfNewDay()
    const result: { sessionId: string; count: number; times: string[] }[] = []
    for (const [sessionId, record] of this.todayTriggers.entries()) {
      result.push({
        sessionId,
        count: record.timestamps.length,
        times: record.timestamps.map(formatTimestamp)
      })
    }
    return result
  }

  async generateFootprintInsight(params: {
    rangeLabel: string
    summary: {
      private_inbound_people?: number
      private_replied_people?: number
      private_outbound_people?: number
      private_reply_rate?: number
      mention_count?: number
      mention_group_count?: number
    }
    privateSegments?: Array<{ displayName?: string; session_id?: string; incoming_count?: number; outgoing_count?: number; message_count?: number; replied?: boolean }>
    mentionGroups?: Array<{ displayName?: string; session_id?: string; count?: number }>
  }): Promise<{ success: boolean; message: string; insight?: string }> {
    const enabled = this.config.get('aiFootprintEnabled') === true
    if (!enabled) {
      return { success: false, message: '请先在设置中开启「AI 足迹总结」' }
    }

    const { apiBaseUrl, apiKey, model, maxTokens } = this.getSharedAiModelConfig()
    if (!apiBaseUrl || !apiKey) {
      return { success: false, message: '请先填写通用 AI 模型配置（API 地址和 Key）' }
    }

    const summary = params?.summary || {}
    const rangeLabel = String(params?.rangeLabel || '').trim() || '当前范围'
    const privateSegments = Array.isArray(params?.privateSegments) ? params.privateSegments.slice(0, 6) : []
    const mentionGroups = Array.isArray(params?.mentionGroups) ? params.mentionGroups.slice(0, 6) : []

    const topPrivateText = privateSegments.length > 0
      ? privateSegments
        .map((item, idx) => {
          const name = String(item.displayName || item.session_id || `联系人${idx + 1}`).trim()
          const inbound = Number(item.incoming_count) || 0
          const outbound = Number(item.outgoing_count) || 0
          const total = Math.max(Number(item.message_count) || 0, inbound + outbound)
          return `${idx + 1}. ${name}（收${inbound}/发${outbound}/总${total}${item.replied ? '/已回复' : ''}）`
        })
        .join('\n')
      : '无'

    const topMentionText = mentionGroups.length > 0
      ? mentionGroups
        .map((item, idx) => {
          const name = String(item.displayName || item.session_id || `群聊${idx + 1}`).trim()
          const count = Number(item.count) || 0
          return `${idx + 1}. ${name}（@我 ${count} 次）`
        })
        .join('\n')
      : '无'

    const defaultSystemPrompt = `你是用户的聊天足迹教练，负责基于统计数据给出一段简明复盘。
要求：
1. 输出 2-3 句，总长度不超过 180 字。
2. 必须包含：总体观察 + 一个可执行建议。
3. 语气务实，不夸张，不使用 Markdown。`
    const customPrompt = String(this.config.get('aiFootprintSystemPrompt') || '').trim()
    const systemPrompt = customPrompt || defaultSystemPrompt

    const userPromptBase = `统计范围：${rangeLabel}
有聊天的人数：${Number(summary.private_inbound_people) || 0}
我有回复的人数：${Number(summary.private_outbound_people) || 0}
回复率：${(((Number(summary.private_reply_rate) || 0) * 100)).toFixed(1)}%
@我次数：${Number(summary.mention_count) || 0}
涉及群聊：${Number(summary.mention_group_count) || 0}

私聊重点：
${topPrivateText}

群聊@我重点：
${topMentionText}

请给出足迹复盘（2-3句，含建议）：`
    const userPrompt = appendPromptCurrentTime(userPromptBase)

    try {
      const result = await callApi(
        apiBaseUrl,
        apiKey,
        model,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        25_000,
        maxTokens
      )
      const insight = result.trim()
      if (!insight) return { success: false, message: '模型返回为空' }
      return { success: true, message: '生成成功', insight }
    } catch (error) {
      return { success: false, message: `生成失败：${(error as Error).message}` }
    }
  }

  /**
   * 基于单个会话的完整聊天历史（知识库式检索）与该联系人的备注信息，
   * 通过思考链生成「一条最佳推荐回复」，并附带 AI 的推理理由。
   *
   * 与早期版本的区别：
   * - 不再依赖渲染进程传入的少量消息，而是直接从数据库按需拉取更大窗口的历史；
   * - 不再让用户选择「语气/风格」，由模型自行推理出最合适的回复；
   * - 额外纳入用户为该联系人录入的备注（基础资料 / 电话录音摘录等），
   *   作为该联系人的专属知识库；
   * - 返回结构化结果：最佳回复 + 推理理由。
   *
   * 隐私：仅访问本地数据库与用户在设置中配置的 AI 接口，不经过任何第三方遥测。
   */
  async generateReplySuggestions(params: {
    sessionId?: string
    peerDisplayName?: string
    /** 本次临时补充的备注（可选）；若提供则与已保存备注合并 */
    extraNote?: string
    /** 用作上下文的历史消息条数上限，默认 400 */
    contextLimit?: number
  }): Promise<{
    success: boolean
    message: string
    candidates?: Array<{ style: string; reply: string; reasoning: string }>
    contextCount?: number
    relevantCount?: number
    mode?: 'reply' | 'icebreaker' | 'followup'
    lastMessageIsMine?: boolean
    sinceLastText?: string
    profileUsed?: boolean
    cacheHitRate?: number
    promptTokens?: number
    completionTokens?: number
  }> {
    const { apiBaseUrl, apiKey, model, maxTokens } = this.getSharedAiModelConfig()
    if (!apiBaseUrl || !apiKey) {
      return { success: false, message: '请先在设置中填写通用 AI 模型配置（API 地址和 Key）' }
    }

    const sessionId = String(params?.sessionId || '').trim()
    if (!sessionId) {
      return { success: false, message: '缺少会话标识' }
    }

    const contextLimit = Math.min(2000, Math.max(10, Math.floor(Number(params?.contextLimit) || 60)))

    // 从数据库拉取一个较大的历史池：尾部 contextLimit 条作为"最近窗口"，
    // 池中更早的部分用于语义检索（RAG）召回与当前话题相关的久远消息。
    const RETRIEVAL_POOL_SIZE = 600
    let pool: Message[] = []
    try {
      const connectResult = await chatService.connect()
      if (!connectResult.success) {
        return { success: false, message: `数据库连接失败：${connectResult.error || '未知错误'}` }
      }
      const msgsResult = await chatService.getLatestMessages(sessionId, RETRIEVAL_POOL_SIZE)
      if (msgsResult.success && Array.isArray(msgsResult.messages)) {
        pool = msgsResult.messages
      }
    } catch (e) {
      return { success: false, message: `拉取聊天记录失败：${(e as Error).message}` }
    }

    if (pool.length === 0) {
      return { success: false, message: '当前会话没有可用于分析的聊天记录' }
    }

    // 最近窗口（注入原文的即时语境）
    const contextMessages: Message[] = pool.slice(-contextLimit)

    const peerDisplayName = String(params?.peerDisplayName || '').trim()
      || (await this.resolveInsightSessionDisplayName(sessionId, sessionId))

    const contextText = this.buildInsightContextSection(contextMessages, peerDisplayName)
    if (!contextText) {
      return { success: false, message: '无法从聊天记录中提取有效上下文' }
    }

    // 合并：已保存的备注条目列表 + 本次临时补充
    const savedNotes = this.getContactReplyNotes(sessionId)
    const savedNoteText = savedNotes.map((n, i) => `${i + 1}. ${n.text}`).join('\n')
    const extraNote = String(params?.extraNote || '').trim()
    const mergedNote = [savedNoteText, extraNote].filter(Boolean).join('\n').trim()

    // ── 时间感知：判断当前应处于哪种沟通模式 ──────────────────────────────
    const toMs = (t: number): number => (t > 1_000_000_000_000 ? t : t * 1000)
    const lastMessage = contextMessages[contextMessages.length - 1]
    const lastMessageIsMine = lastMessage?.isSend === 1
    const lastMessageMs = lastMessage ? toMs(Number(lastMessage.createTime) || 0) : 0
    const sinceLastMs = lastMessageMs > 0 ? Math.max(0, Date.now() - lastMessageMs) : 0
    const sinceLastText = this.formatElapsedDuration(sinceLastMs)

    const lastPeerMessage = [...contextMessages].reverse().find((m) => m.isSend !== 1)
    const lastPeerText = lastPeerMessage ? this.formatInsightMessageContent(lastPeerMessage) : ''

    const DAY_MS = 24 * 60 * 60 * 1000
    // 模式判定：
    // - 对方最后发言         → reply（正常回复）
    // - 我最后发言且 >1 天未回 → icebreaker（破冰）
    // - 我最后发言但较近      → followup（跟进/补充，提醒无需催促）
    let mode: 'reply' | 'icebreaker' | 'followup'
    if (!lastMessageIsMine) {
      mode = 'reply'
    } else if (sinceLastMs >= DAY_MS) {
      mode = 'icebreaker'
    } else {
      mode = 'followup'
    }

    const modeGuidance =
      mode === 'reply'
        ? `现在是【回复】场景：对方刚发了消息（距今 ${sinceLastText}），在等我接话。`
        : mode === 'icebreaker'
          ? `现在是【破冰】场景：上一条是我发的，对方已经 ${sinceLastText} 没回了。别催、别质问、别显得在意，找个轻松自然的新由头重新搭上话，给对方一个好接的台阶。`
          : `现在是【跟进】场景：上一条是我发的，才过了 ${sinceLastText}，对方大概还没看。补一句让对话更好接的话就行，千万别像在催。`

    // ── 联系人画像（滚动摘要）：长期记忆 + 我的说话风格，大小恒定，不随历史爆炸 ──
    // 按需增量更新（仅当有足够新增消息时才调用一次 AI 刷新，平时直接复用）。
    const profile = await this.ensureContactProfile(sessionId, peerDisplayName, pool, {
      apiBaseUrl, apiKey, model, maxTokens
    })

    // ── 语义检索（RAG）：从窗口外的久远历史里召回与当前话题最相关的片段 ──
    const queryText = [lastPeerText, ...contextMessages.slice(-4).map((m) => this.formatInsightMessageContent(m))]
      .filter(Boolean)
      .join(' ')
    const relevant = this.retrieveRelevantHistory(pool, queryText, contextLimit, 6)
    const relevantText = relevant.length > 0
      ? this.buildInsightContextSection(relevant, peerDisplayName)
      : ''

    // 缓存友好的消息结构：
    //   system：完全固定（REPLY_SYSTEM_PROMPT）→ 可缓存前缀
    //   user 开头：联系人画像（长期记忆+我的风格，变动慢）+ 相关历史 + 最近聊天记录
    //   user 末尾：动态信息（场景、对方最新发言、备注）→ 变动后缀
    let userPrompt = ''
    if (profile && (profile.relationSummary || profile.myStyle)) {
      userPrompt += `【关于我和对方（长期记忆，帮你把握背景与分寸）】\n`
      if (profile.relationSummary) userPrompt += `关系与过往：${profile.relationSummary}\n`
      if (profile.myStyle) userPrompt += `我（本人）的说话风格：${profile.myStyle}\n`
      userPrompt += `（请模仿"我的说话风格"来写这条消息，让它像我本人发的。）\n\n`
    }
    if (relevantText) {
      userPrompt += `【可能相关的历史片段（从更早的聊天里检索出来，供你参考，未必都相关）】\n${relevantText}\n\n`
    }
    userPrompt += `【最近聊天记录】（从早到晚，"我"=我本人，"${peerDisplayName}"=对方）：\n${contextText}\n\n`
    userPrompt += `——以上是背景，以下是本次任务——\n\n`
    userPrompt += `${modeGuidance}\n`
    if (mode === 'reply' && lastPeerText) {
      userPrompt += `对方最后说的是：「${lastPeerText}」\n`
    }
    if (mergedNote) {
      userPrompt += `\n关于对方我还知道这些（私下整理的背景，别直接复述出来，只用来把握分寸和找钩子）：\n${mergedNote}\n`
    }
    userPrompt += `\n给我 3 条走向不同的候选消息（稳妥 / 幽默 / 进攻），按 {"candidates":[{"style","reply","reasoning"}, ...]} 返回。`

    try {
      const { content: result, usage } = await callApiWithUsage(
        apiBaseUrl,
        apiKey,
        model,
        [
          { role: 'system', content: REPLY_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        60_000,
        // 3 条候选 + 理由，900 token 足够
        Math.min(maxTokens, 900),
        // 更高的温度让话术更鲜活、有人味，减少模板化
        0.9
      )
      const candidates = this.parseCandidates(result)
      if (candidates.length === 0) {
        return { success: false, message: '模型未返回有效回复' }
      }
      const cacheTotal = usage.cacheHitTokens + usage.cacheMissTokens
      const cacheHitRate = cacheTotal > 0 ? Math.round((usage.cacheHitTokens / cacheTotal) * 100) : 0
      return {
        success: true,
        message: '生成成功',
        candidates,
        contextCount: contextMessages.length,
        relevantCount: relevant.length,
        mode,
        lastMessageIsMine,
        sinceLastText,
        profileUsed: Boolean(profile && (profile.relationSummary || profile.myStyle)),
        cacheHitRate,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens
      }
    } catch (error) {
      return { success: false, message: `生成失败：${(error as Error).message}` }
    }
  }

  /**
   * 解析多候选返回 { candidates: [{style, reply, reasoning}] }。
   * 兼容旧的单条 { reply, reasoning } 格式做兜底。
   */
  private parseCandidates(raw: string): Array<{ style: string; reply: string; reasoning: string }> {
    const text = String(raw || '').trim()
    if (!text) return []
    const jsonCandidate = text.replace(/```json/gi, '').replace(/```/g, '').trim()
    const braceMatch = jsonCandidate.match(/\{[\s\S]*\}/)
    const toParse = braceMatch ? braceMatch[0] : jsonCandidate
    const clean = (s: unknown): string =>
      String(s || '').trim().replace(/^["'「『]+|["'」』]+$/g, '').trim()
    try {
      const parsed = JSON.parse(toParse)
      const list = Array.isArray(parsed?.candidates) ? parsed.candidates : null
      if (list) {
        const out = list
          .map((c: any) => ({
            style: clean(c?.style) || '建议',
            reply: clean(c?.reply),
            reasoning: clean(c?.reasoning)
          }))
          .filter((c: { reply: string }) => c.reply.length > 0)
        if (out.length > 0) return out.slice(0, 5)
      }
      // 兜底：单条格式
      const single = this.parseReplyResult(text)
      if (single.reply) return [{ style: '建议', reply: single.reply, reasoning: single.reasoning }]
    } catch {
      const single = this.parseReplyResult(text)
      if (single.reply) return [{ style: '建议', reply: single.reply, reasoning: single.reasoning }]
    }
    return []
  }

  /** 把毫秒时长格式化为人类可读的中文（如「3 天」「5 小时」「刚刚」） */
  private formatElapsedDuration(ms: number): string {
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
    const years = Math.floor(days / 365)
    return `${years} 年`
  }

  /**
   * 读取某联系人的记忆画像（滚动摘要）。
   */
  getContactProfile(sessionId: string): {
    relationSummary: string
    myStyle: string
    coveredMessageCount: number
    lastCreateTime: number
    updatedAt: number
  } | null {
    const id = String(sessionId || '').trim()
    if (!id) return null
    const all = this.config.get('contactProfiles') as Record<string, any> | undefined
    if (!all || typeof all !== 'object') return null
    const p = all[id]
    if (!p || typeof p !== 'object') return null
    return {
      relationSummary: String(p.relationSummary || ''),
      myStyle: String(p.myStyle || ''),
      coveredMessageCount: Number(p.coveredMessageCount) || 0,
      lastCreateTime: Number(p.lastCreateTime) || 0,
      updatedAt: Number(p.updatedAt) || 0
    }
  }

  /** 手动保存用户编辑后的画像（relationSummary / myStyle） */
  updateContactProfileManual(sessionId: string, relationSummary: string, myStyle: string): { success: boolean; error?: string } {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    try {
      const existing = this.getContactProfile(id)
      this.saveContactProfile(id, {
        relationSummary: String(relationSummary || '').trim(),
        myStyle: String(myStyle || '').trim(),
        coveredMessageCount: existing?.coveredMessageCount || 0,
        lastCreateTime: existing?.lastCreateTime || 0
      })
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  /** 强制重建某联系人的画像（忽略新增阈值，立即重新摘要） */
  async rebuildContactProfile(sessionId: string, peerDisplayName?: string): Promise<{
    success: boolean
    relationSummary?: string
    myStyle?: string
    error?: string
  }> {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    const { apiBaseUrl, apiKey, model, maxTokens } = this.getSharedAiModelConfig()
    if (!apiBaseUrl || !apiKey) {
      return { success: false, error: '请先在设置中填写通用 AI 模型配置（API 地址和 Key）' }
    }
    try {
      const connectResult = await chatService.connect()
      if (!connectResult.success) {
        return { success: false, error: `数据库连接失败：${connectResult.error || '未知错误'}` }
      }
      const name = String(peerDisplayName || '').trim() || (await this.resolveInsightSessionDisplayName(id, id))
      const res = await chatService.getLatestMessages(id, InsightService.PROFILE_SUMMARY_BATCH)
      const batch = res.success && Array.isArray(res.messages) ? res.messages : []
      // 重建时清空旧画像，避免旧信息干扰
      const cleared = { ...(this.config.get('contactProfiles') as Record<string, any> || {}) }
      delete cleared[id]
      this.config.set('contactProfiles', cleared)
      const profile = await this.ensureContactProfile(id, name, batch, { apiBaseUrl, apiKey, model, maxTokens }, true)
      if (!profile) return { success: false, error: '画像生成失败' }
      return { success: true, relationSummary: profile.relationSummary, myStyle: profile.myStyle }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  private saveContactProfile(sessionId: string, profile: {
    relationSummary: string
    myStyle: string
    coveredMessageCount: number
    lastCreateTime: number
  }): void {
    const id = String(sessionId || '').trim()
    if (!id) return
    try {
      const all = { ...(this.config.get('contactProfiles') as Record<string, any> || {}) }
      all[id] = { ...profile, updatedAt: Date.now() }
      this.config.set('contactProfiles', all)
    } catch (e) {
      insightLog('WARN', `保存联系人画像失败: ${(e as Error).message}`)
    }
  }

  /** 画像增量更新阈值：自上次画像后新增消息达到该数量才重新摘要，避免频繁调用 */
  private static readonly PROFILE_REFRESH_THRESHOLD = 80
  /** 单次摘要喂入的最大历史消息数（控制摘要成本） */
  private static readonly PROFILE_SUMMARY_BATCH = 300

  /**
   * 确保联系人画像存在且足够新；必要时用一次 AI 调用增量刷新。
   *
   * 设计：画像是「滚动摘要」，大小恒定（summary/style 各有字数上限），
   * 因此无论聊天多长，注入推荐回复的上下文都是 O(1)，不会随历史爆炸。
   * 更新采用「旧画像 + 最近一批消息 → 新画像」的增量折叠方式。
   */
  private async ensureContactProfile(
    sessionId: string,
    peerDisplayName: string,
    recentMessages: Message[],
    ai: { apiBaseUrl: string; apiKey: string; model: string; maxTokens: number },
    force = false
  ): Promise<{ relationSummary: string; myStyle: string } | null> {
    try {
      const existing = this.getContactProfile(sessionId)

      // 判断是否需要刷新：从未生成 / 新增消息超过阈值
      let totalCount = 0
      try {
        const countRes = await wcdbService.getMessageCount(sessionId)
        totalCount = countRes.success ? (countRes.count || 0) : 0
      } catch {
        totalCount = 0
      }

      const covered = existing?.coveredMessageCount || 0
      const needRefresh =
        force ||
        !existing ||
        (!existing.relationSummary && !existing.myStyle) ||
        (totalCount > 0 && totalCount - covered >= InsightService.PROFILE_REFRESH_THRESHOLD)

      if (!needRefresh && existing) {
        return { relationSummary: existing.relationSummary, myStyle: existing.myStyle }
      }

      // 取一批历史用于摘要：优先用更大的窗口（比推荐回复的 60 条更多），
      // 让画像能覆盖较长程的关系与风格。
      let batch: Message[] = recentMessages
      try {
        const res = await chatService.getLatestMessages(sessionId, InsightService.PROFILE_SUMMARY_BATCH)
        if (res.success && Array.isArray(res.messages) && res.messages.length > 0) {
          batch = res.messages
        }
      } catch {
        /* 用 recentMessages 兜底 */
      }

      if (batch.length === 0) {
        return existing ? { relationSummary: existing.relationSummary, myStyle: existing.myStyle } : null
      }

      const transcript = this.buildInsightContextSection(batch, peerDisplayName)
      if (!transcript) {
        return existing ? { relationSummary: existing.relationSummary, myStyle: existing.myStyle } : null
      }

      const priorSummary = existing?.relationSummary
        ? `已有的关系记忆（请在此基础上更新、合并，不要丢失仍然重要的旧信息）：\n${existing.relationSummary}\n\n`
        : ''
      const priorStyle = existing?.myStyle
        ? `已有的"我"的风格画像（可继续修正）：\n${existing.myStyle}\n\n`
        : ''

      const summaryUserPrompt =
        `${priorSummary}${priorStyle}下面是我（"我"）和「${peerDisplayName}」（对方）的聊天记录（从早到晚）：\n\n${transcript}\n\n` +
        `请阅读后输出 JSON。要求：\n` +
        `1. relationSummary：用第三人称浓缩"我和对方的关系、彼此称呼、重要事实、共同经历/梗、已知的对方喜好与雷区、悬而未决的事(约定/承诺/话题)"，不超过 220 字，只留对未来聊天有用的信息。\n` +
        `2. myStyle：刻画"我"本人的说话风格（用词习惯、语气、常用口头语、句子长短、表情/标点习惯、撩或冷淡的倾向等），不超过 120 字，供之后模仿我的口吻。\n` +
        `严格只返回：{"relationSummary":"...","myStyle":"..."}`

      const summarySystem = `你是对话分析与摘要助手。你的任务是把长聊天记录压缩成"可长期复用的记忆卡"，只保留对未来沟通有用的信息，丢弃寒暄与噪音。严格输出 JSON，不要多余文字。`

      const raw = await callApi(
        ai.apiBaseUrl,
        ai.apiKey,
        ai.model,
        [
          { role: 'system', content: summarySystem },
          { role: 'user', content: summaryUserPrompt }
        ],
        60_000,
        Math.min(ai.maxTokens, 600),
        0.3
      )

      const parsed = this.parseProfileResult(raw)
      const newProfile = {
        relationSummary: parsed.relationSummary || existing?.relationSummary || '',
        myStyle: parsed.myStyle || existing?.myStyle || '',
        coveredMessageCount: totalCount || covered,
        lastCreateTime: Number(batch[batch.length - 1]?.createTime) || existing?.lastCreateTime || 0
      }

      if (newProfile.relationSummary || newProfile.myStyle) {
        this.saveContactProfile(sessionId, newProfile)
      }
      return { relationSummary: newProfile.relationSummary, myStyle: newProfile.myStyle }
    } catch (e) {
      insightLog('WARN', `生成联系人画像失败: ${(e as Error).message}`)
      const existing = this.getContactProfile(sessionId)
      return existing ? { relationSummary: existing.relationSummary, myStyle: existing.myStyle } : null
    }
  }

  /** 解析画像摘要返回的 { relationSummary, myStyle } */
  private parseProfileResult(raw: string): { relationSummary: string; myStyle: string } {
    const text = String(raw || '').trim()
    if (!text) return { relationSummary: '', myStyle: '' }
    const jsonCandidate = text.replace(/```json/gi, '').replace(/```/g, '').trim()
    const braceMatch = jsonCandidate.match(/\{[\s\S]*\}/)
    const toParse = braceMatch ? braceMatch[0] : jsonCandidate
    try {
      const parsed = JSON.parse(toParse)
      return {
        relationSummary: typeof parsed?.relationSummary === 'string' ? parsed.relationSummary.trim() : '',
        myStyle: typeof parsed?.myStyle === 'string' ? parsed.myStyle.trim() : ''
      }
    } catch {
      return { relationSummary: '', myStyle: '' }
    }
  }

  // ── 语义检索（本地 RAG）────────────────────────────────────────────────────

  /** 中文/英文混合的轻量分词：提取 2-gram 与英文/数字 token，用于相关性打分 */
  private tokenizeForRetrieval(text: string): string[] {
    const clean = String(text || '').toLowerCase().replace(/\s+/g, '')
    if (!clean) return []
    const tokens: string[] = []
    // 英文单词 / 数字
    const latin = clean.match(/[a-z0-9]+/g)
    if (latin) tokens.push(...latin)
    // 中文按 2-gram 切分（无需额外依赖即可获得不错的相关性）
    const cjk = clean.match(/[\u4e00-\u9fa5]/g)
    if (cjk) {
      const s = cjk.join('')
      for (let i = 0; i < s.length - 1; i++) tokens.push(s.slice(i, i + 2))
      if (s.length === 1) tokens.push(s)
    }
    return tokens
  }

  /**
   * 从较大的历史池中，按与「当前话题」的相关性召回最相关的若干条消息。
   *
   * 纯本地实现（TF 加权的 token 重叠打分），无需 embedding / 第三方服务，
   * 契合 WeFlow「完全本地」定位。用于补足"最近 N 条"窗口外、但与当下话题
   * 相关的久远消息（例如几周前提过的某家店、某个约定）。
   *
   * @param pool       候选历史（通常比注入窗口大，如最近 600 条）
   * @param queryText  当前话题文本（对方最新消息 + 最近几条）
   * @param excludeFrom 已经在"最近窗口"里出现、无需重复召回的起始下标
   * @param topK       召回条数
   */
  private retrieveRelevantHistory(
    pool: Message[],
    queryText: string,
    recentWindowSize: number,
    topK: number
  ): Message[] {
    if (!Array.isArray(pool) || pool.length === 0) return []
    const queryTokens = this.tokenizeForRetrieval(queryText)
    if (queryTokens.length === 0) return []

    // 文档频率（用于给罕见词更高权重，弱化高频虚词）
    const candidates = pool.slice(0, Math.max(0, pool.length - recentWindowSize))
    if (candidates.length === 0) return []

    const df = new Map<string, number>()
    const tokenizedDocs = candidates.map((m) => {
      const toks = this.tokenizeForRetrieval(this.formatInsightMessageContent(m))
      const uniq = new Set(toks)
      for (const t of uniq) df.set(t, (df.get(t) || 0) + 1)
      return toks
    })

    const N = candidates.length
    const querySet = new Set(queryTokens)

    const scored = candidates.map((msg, idx) => {
      const toks = tokenizedDocs[idx]
      if (toks.length === 0) return { msg, idx, score: 0 }
      const tf = new Map<string, number>()
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
      let score = 0
      for (const qt of querySet) {
        const f = tf.get(qt)
        if (!f) continue
        const idf = Math.log(1 + N / (1 + (df.get(qt) || 0)))
        score += f * idf
      }
      // 过短消息降权（"嗯""好"等噪音）
      if (toks.length < 2) score *= 0.3
      return { msg, idx, score }
    })

    const top = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)

    // 按原始时间顺序返回，便于阅读
    return top.sort((a, b) => a.idx - b.idx).map((s) => s.msg)
  }

  /**
   * 解析模型返回的 { reasoning, reply } 结构。优先 JSON，失败时做兜底提取。
   */
  private parseReplyResult(raw: string): { reply: string; reasoning: string } {
    const text = String(raw || '').trim()
    if (!text) return { reply: '', reasoning: '' }

    const stripQuotes = (s: string): string =>
      String(s || '').trim().replace(/^["'「『]+|["'」』]+$/g, '').trim()

    // 1) 尝试 JSON 解析（可能被 ```json 包裹）
    const jsonCandidate = text.replace(/```json/gi, '').replace(/```/g, '').trim()
    const braceMatch = jsonCandidate.match(/\{[\s\S]*\}/)
    const toParse = braceMatch ? braceMatch[0] : jsonCandidate
    try {
      const parsed = JSON.parse(toParse)
      const reply = typeof parsed?.reply === 'string' ? parsed.reply.trim() : ''
      const reasoning = typeof parsed?.reasoning === 'string' ? parsed.reasoning.trim() : ''
      if (reply) return { reply, reasoning }
    } catch {
      // 进入兜底
    }

    // 2) 兜底：从纯文本中提取 reply / reasoning 字段
    const replyMatch = text.match(/"?reply"?\s*[:：]\s*"?([\s\S]*?)"?\s*(?:[,，}]|$)/i)
    const reasoningMatch = text.match(/"?reasoning"?\s*[:：]\s*"?([\s\S]*?)"?\s*(?:[,，}]|$)/i)
    if (replyMatch) {
      return {
        reply: stripQuotes(replyMatch[1]),
        reasoning: reasoningMatch ? stripQuotes(reasoningMatch[1]) : ''
      }
    }

    // 3) 最终兜底：整段文本作为 reply
    return { reply: stripQuotes(text), reasoning: '' }
  }

  /**
   * 读取某会话最后一条消息的状态（用于弹窗实时展示"对方/我 最后发言、距今多久"）。
   * 轻量：只拉最近 1 条消息。
   */
  async getConversationStatus(sessionId: string): Promise<{
    success: boolean
    hasMessage: boolean
    lastMessageIsMine?: boolean
    sinceLastText?: string
    lastText?: string
    error?: string
  }> {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, hasMessage: false, error: '缺少会话标识' }
    try {
      const connectResult = await chatService.connect()
      if (!connectResult.success) {
        return { success: false, hasMessage: false, error: connectResult.error || '数据库连接失败' }
      }
      const msgsResult = await chatService.getLatestMessages(id, 1)
      const messages = msgsResult.success && Array.isArray(msgsResult.messages) ? msgsResult.messages : []
      if (messages.length === 0) {
        return { success: true, hasMessage: false }
      }
      const last = messages[messages.length - 1]
      const toMs = (t: number): number => (t > 1_000_000_000_000 ? t : t * 1000)
      const lastMs = toMs(Number(last.createTime) || 0)
      const sinceMs = lastMs > 0 ? Math.max(0, Date.now() - lastMs) : 0
      let lastText = this.formatInsightMessageContent(last)
      if (lastText.length > 40) lastText = lastText.slice(0, 40) + '…'
      return {
        success: true,
        hasMessage: true,
        lastMessageIsMine: last.isSend === 1,
        sinceLastText: this.formatElapsedDuration(sinceMs),
        lastText
      }
    } catch (e) {
      return { success: false, hasMessage: false, error: String(e) }
    }
  }

  /** 读取某联系人的备注条目列表 */
  getContactReplyNotes(sessionId: string): Array<{ id: string; text: string; createdAt: number }> {
    const id = String(sessionId || '').trim()
    if (!id) return []
    const all = this.config.get('contactReplyNotes') as Record<string, Array<{ id: string; text: string; createdAt: number }>> | undefined
    if (!all || typeof all !== 'object') return []
    const list = all[id]
    if (!Array.isArray(list)) return []
    return list.filter((n) => n && typeof n.text === 'string')
  }

  /** 为某联系人新增一条备注，返回更新后的列表 */
  addContactReplyNote(sessionId: string, text: string): { success: boolean; notes?: Array<{ id: string; text: string; createdAt: number }>; error?: string } {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    const trimmed = String(text || '').trim()
    if (!trimmed) return { success: false, error: '备注内容不能为空' }
    try {
      const all = { ...(this.config.get('contactReplyNotes') as Record<string, Array<{ id: string; text: string; createdAt: number }>> || {}) }
      const list = Array.isArray(all[id]) ? [...all[id]] : []
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text: trimmed,
        createdAt: Date.now()
      }
      list.push(entry)
      all[id] = list
      this.config.set('contactReplyNotes', all)
      return { success: true, notes: list }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  /** 删除某联系人的一条备注，返回更新后的列表 */
  deleteContactReplyNote(sessionId: string, noteId: string): { success: boolean; notes?: Array<{ id: string; text: string; createdAt: number }>; error?: string } {
    const id = String(sessionId || '').trim()
    const nid = String(noteId || '').trim()
    if (!id || !nid) return { success: false, error: '参数缺失' }
    try {
      const all = { ...(this.config.get('contactReplyNotes') as Record<string, Array<{ id: string; text: string; createdAt: number }>> || {}) }
      const list = Array.isArray(all[id]) ? all[id].filter((n) => n.id !== nid) : []
      if (list.length > 0) {
        all[id] = list
      } else {
        delete all[id]
      }
      this.config.set('contactReplyNotes', all)
      return { success: true, notes: list }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  // ── 私有方法 ────────────────────────────────────────────────────────────────

  private isEnabled(): boolean {
    return this.config.get('aiInsightEnabled') === true
  }

  private getSharedAiModelConfig(): SharedAiModelConfig {
    const apiBaseUrl = String(
      this.config.get('aiModelApiBaseUrl')
      || this.config.get('aiInsightApiBaseUrl')
      || ''
    ).trim()
    const apiKey = String(
      this.config.get('aiModelApiKey')
      || this.config.get('aiInsightApiKey')
      || ''
    ).trim()
    const model = String(
      this.config.get('aiModelApiModel')
      || this.config.get('aiInsightApiModel')
      || 'gpt-4o-mini'
    ).trim() || 'gpt-4o-mini'
    const maxTokens = normalizeApiMaxTokens(this.config.get('aiModelApiMaxTokens'))

    return { apiBaseUrl, apiKey, model, maxTokens }
  }

  private looksLikeWxid(text: string): boolean {
    const normalized = String(text || '').trim()
    if (!normalized) return false
    return /^wxid_[a-z0-9]+$/i.test(normalized)
      || /^[a-z0-9_]+@chatroom$/i.test(normalized)
  }

  private looksLikeXmlPayload(text: string): boolean {
    const normalized = String(text || '').trim()
    if (!normalized) return false
    return /^(<\?xml|<msg\b|<appmsg\b|<img\b|<emoji\b|<voip\b|<sysmsg\b|&lt;\?xml|&lt;msg\b|&lt;appmsg\b)/i.test(normalized)
  }

  private normalizeInsightText(text: string): string {
    return String(text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\u0000/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  private formatInsightMessageTimestamp(createTime: number): string {
    const ms = createTime > 1_000_000_000_000 ? createTime : createTime * 1000
    const date = new Date(ms)
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    const seconds = String(date.getSeconds()).padStart(2, '0')
    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`
  }

  private async resolveInsightSessionDisplayName(sessionId: string, fallbackDisplayName: string): Promise<string> {
    const fallback = String(fallbackDisplayName || '').trim()
    if (fallback && !this.looksLikeWxid(fallback)) {
      return fallback
    }

    try {
      const sessions = await this.getSessionsCached()
      const matched = sessions.find((session) => String(session.username || '').trim() === sessionId)
      const cachedDisplayName = String(matched?.displayName || '').trim()
      if (cachedDisplayName && !this.looksLikeWxid(cachedDisplayName)) {
        return cachedDisplayName
      }
    } catch {
      // ignore display name lookup failures
    }

    try {
      const contact = await chatService.getContactAvatar(sessionId)
      const contactDisplayName = String(contact?.displayName || '').trim()
      if (contactDisplayName && !this.looksLikeWxid(contactDisplayName)) {
        return contactDisplayName
      }
    } catch {
      // ignore display name lookup failures
    }

    return fallback || sessionId
  }

  private formatInsightMessageContent(message: Message): string {
    const parsedContent = this.normalizeInsightText(String(message.parsedContent || ''))
    const quotedPreview = this.normalizeInsightText(String(message.quotedContent || ''))
    const quotedSender = this.normalizeInsightText(String(message.quotedSender || ''))

    if (quotedPreview) {
      const cleanQuotedSender = quotedSender && !this.looksLikeWxid(quotedSender) ? quotedSender : ''
      const quoteLabel = cleanQuotedSender ? `${cleanQuotedSender}：${quotedPreview}` : quotedPreview
      const replyText = parsedContent && parsedContent !== '[引用消息]' ? parsedContent : ''
      return replyText ? `${replyText}[引用 ${quoteLabel}]` : `[引用 ${quoteLabel}]`
    }

    if (parsedContent) {
      return parsedContent
    }

    const rawContent = this.normalizeInsightText(String(message.rawContent || ''))
    if (rawContent && !this.looksLikeXmlPayload(rawContent)) {
      return rawContent
    }

    return '[其他消息]'
  }

  private buildInsightContextSection(messages: Message[], peerDisplayName: string): string {
    if (!messages.length) return ''

    const lines = messages.map((message) => {
      const senderName = message.isSend === 1 ? '我' : peerDisplayName
      const content = this.formatInsightMessageContent(message)
      return `${this.formatInsightMessageTimestamp(message.createTime)} '${senderName}'\n${content}`
    })

    return `近期聊天记录（最近 ${lines.length} 条）：\n\n${lines.join('\n\n')}`
  }

  /**
   * 判断某个会话是否允许触发见解。
   * white/black 模式二选一：
   * - whitelist：仅名单内允许
   * - blacklist：名单内屏蔽，其他允许
   */
  private getInsightFilterConfig(): { mode: InsightFilterMode; list: string[] } {
    const modeRaw = String(this.config.get('aiInsightFilterMode') || '').trim().toLowerCase()
    const mode: InsightFilterMode = modeRaw === 'blacklist' ? 'blacklist' : 'whitelist'
    const list = normalizeSessionIdList(this.config.get('aiInsightFilterList'))
    return { mode, list }
  }

  private isSessionAllowed(sessionId: string): boolean {
    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) return false
    const { mode, list } = this.getInsightFilterConfig()
    if (mode === 'whitelist') return list.includes(normalizedSessionId)
    return !list.includes(normalizedSessionId)
  }

  /**
   * 获取会话列表，优先使用缓存（15 分钟 TTL）。
   * 缓存命中时完全跳过数据库访问，避免频繁 connect() + getSessions() 消耗 CPU。
   * forceRefresh=true 时强制重新拉取（仅用于沉默扫描等低频场景）。
   */
  private async getSessionsCached(forceRefresh = false): Promise<ChatSession[]> {
    const now = Date.now()
    // 缓存命中：直接返回，零数据库操作
    if (
      !forceRefresh &&
      this.sessionCache !== null &&
      now - this.sessionCacheAt < InsightService.SESSION_CACHE_TTL_MS
    ) {
      return this.sessionCache
    }
    // 缓存未命中或强制刷新：连接数据库并拉取
    try {
      // 只在首次或强制刷新时调用 connect()，避免重复建立连接
      if (!this.dbConnected || forceRefresh) {
        const connectResult = await chatService.connect()
        if (!connectResult.success) {
          insightLog('WARN', '数据库连接失败，使用旧缓存')
          return this.sessionCache ?? []
        }
        this.dbConnected = true
      }
      const result = await chatService.getSessions()
      if (result.success && result.sessions) {
        this.sessionCache = result.sessions as ChatSession[]
        this.sessionCacheAt = now
      }
    } catch (e) {
      insightLog('WARN', `获取会话缓存失败: ${(e as Error).message}`)
      // 连接可能已断开，下次强制重连
      this.dbConnected = false
    }
    return this.sessionCache ?? []
  }

  private resetIfNewDay(): void {
    const todayStart = getStartOfDay()
    if (todayStart > this.todayDate) {
      this.todayDate = todayStart
      this.todayTriggers.clear()
    }
  }

  /**
   * 记录成功推送的见解，用于设置页展示今日触发统计。
   */
  private recordTrigger(sessionId: string): void {
    this.resetIfNewDay()
    const existing = this.todayTriggers.get(sessionId) ?? { timestamps: [] }
    existing.timestamps.push(Date.now())
    this.todayTriggers.set(sessionId, existing)
  }

  private formatWeiboTimestamp(raw: string): string {
    const parsed = Date.parse(String(raw || ''))
    if (!Number.isFinite(parsed)) {
      return String(raw || '').trim()
    }
    return new Date(parsed).toLocaleString('zh-CN')
  }

  private formatMomentsTimestamp(raw: unknown): string {
    const numeric = Number(raw)
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return ''
    }
    const ms = numeric > 1_000_000_000_000 ? numeric : numeric * 1000
    return new Date(ms).toLocaleString('zh-CN')
  }

  private extractMomentReadableText(post: { contentDesc?: unknown; linkTitle?: unknown }): string {
    const contentDesc = this.normalizeInsightText(String(post.contentDesc || '')).replace(/\s+/g, ' ').trim()
    if (contentDesc) return contentDesc

    const linkTitle = this.normalizeInsightText(String(post.linkTitle || '')).replace(/\s+/g, ' ').trim()
    if (linkTitle) return `[链接] ${linkTitle}`

    return ''
  }

  private async getMomentsContextSection(sessionId: string): Promise<string> {
    const allowMomentsContext = this.config.get('aiInsightAllowMomentsContext') === true
    if (!allowMomentsContext) return ''

    const bindings =
      (this.config.get('aiInsightMomentsBindings') as Record<string, { enabled?: boolean }> | undefined) || {}
    const isEnabledForSession = bindings[sessionId]?.enabled === true
    if (!isEnabledForSession) return ''

    const countRaw = Number(this.config.get('aiInsightMomentsContextCount') || 5)
    const momentsCount = Math.max(1, Math.min(20, Math.floor(countRaw) || 5))

    try {
      const result = await snsService.getTimeline(momentsCount, 0, [sessionId])
      const posts = result.success && Array.isArray(result.timeline) ? result.timeline : []
      if (posts.length === 0) return ''

      const lines = posts
        .map((post) => {
          const text = this.extractMomentReadableText(post as { contentDesc?: unknown; linkTitle?: unknown })
          if (!text) return ''
          const shortText = text.length > 180 ? `${text.slice(0, 180)}...` : text
          const time = this.formatMomentsTimestamp((post as { createTime?: unknown }).createTime)
          return time ? `[朋友圈 ${time}] ${shortText}` : `[朋友圈] ${shortText}`
        })
        .filter(Boolean) as string[]

      if (lines.length === 0) return ''
      insightLog('INFO', `已加载 ${lines.length} 条朋友圈内容 (sessionId=${sessionId})`)
      return `近期朋友圈内容（最近 ${lines.length} 条）：\n${lines.join('\n')}`
    } catch (error) {
      insightLog('WARN', `拉取朋友圈内容失败 (sessionId=${sessionId}): ${(error as Error).message}`)
      return ''
    }
  }

  private async getSocialContextSection(sessionId: string): Promise<string> {
    const allowSocialContext = this.config.get('aiInsightAllowSocialContext') === true
    if (!allowSocialContext) return ''

    const rawCookie = String(this.config.get('aiInsightWeiboCookie') || '').trim()

    const bindings =
      (this.config.get('aiInsightWeiboBindings') as Record<string, { uid?: string; screenName?: string }> | undefined) || {}
    const binding = bindings[sessionId]
    const uid = String(binding?.uid || '').trim()
    if (!uid) return ''

    const socialCountRaw = Number(this.config.get('aiInsightSocialContextCount') || 3)
    const socialCount = Math.max(1, Math.min(5, Math.floor(socialCountRaw) || 3))

    try {
      const posts = await weiboService.fetchRecentPosts(uid, rawCookie, socialCount)
      if (posts.length === 0) return ''

      const lines = posts.map((post) => {
        const time = this.formatWeiboTimestamp(post.createdAt)
        const text = post.text.length > 180 ? `${post.text.slice(0, 180)}...` : post.text
        return `[微博 ${time}] ${text}`
      })
      insightLog('INFO', `已加载 ${lines.length} 条微博公开内容 (uid=${uid})`)
      return `近期公开社交平台内容（来源：微博，最近 ${lines.length} 条）：\n${lines.join('\n')}`
    } catch (error) {
      insightLog('WARN', `拉取微博公开内容失败 (uid=${uid}): ${(error as Error).message}`)
      return ''
    }
  }

  // ── 沉默联系人扫描 ──────────────────────────────────────────────────────────

  private scheduleSilenceScan(): void {
    this.clearTimers()
    if (!this.started || !this.isEnabled()) return

    // 等待扫描完成后再安排下一次，避免并发堆积
    const scheduleNext = () => {
      if (!this.started || !this.isEnabled()) return
      const intervalHours = (this.config.get('aiInsightScanIntervalHours') as number) || 4
      const intervalMs = Math.max(0.1, intervalHours) * 60 * 60 * 1000
      insightLog('INFO', `下次沉默扫描将在 ${intervalHours} 小时后执行`)
      this.silenceScanTimer = setTimeout(async () => {
        this.silenceScanTimer = null
        await this.runSilenceScan()
        scheduleNext()
      }, intervalMs)
    }

    this.silenceInitialDelayTimer = setTimeout(async () => {
      this.silenceInitialDelayTimer = null
      await this.runSilenceScan()
      scheduleNext()
    }, SILENCE_SCAN_INITIAL_DELAY_MS)
  }

  private async runSilenceScan(): Promise<void> {
    if (!this.isEnabled()) {
      return
    }
    if (this.processing) {
      insightLog('INFO', '沉默扫描：正在处理中，跳过本次')
      return
    }

    this.processing = true
    insightLog('INFO', '开始沉默联系人扫描...')
    try {
      const silenceDays = (this.config.get('aiInsightSilenceDays') as number) || DEFAULT_SILENCE_DAYS
      const thresholdMs = silenceDays * 24 * 60 * 60 * 1000
      const now = Date.now()

      insightLog('INFO', `沉默阈值：${silenceDays} 天`)

      // 沉默扫描间隔较长，强制刷新缓存以获取最新数据
      const sessions = await this.getSessionsCached(true)
      if (sessions.length === 0) {
        insightLog('WARN', '获取会话列表失败，跳过沉默扫描')
        return
      }

      insightLog('INFO', `共 ${sessions.length} 个会话，开始过滤...`)

      let silentCount = 0
      for (const session of sessions) {
        if (!this.isEnabled()) return
        const sessionId = session.username?.trim() || ''
        if (!sessionId || sessionId.endsWith('@chatroom')) continue
        if (sessionId.toLowerCase().includes('placeholder')) continue
        if (!this.isSessionAllowed(sessionId)) continue

        const lastTimestamp = (session.lastTimestamp || 0) * 1000
        if (!lastTimestamp || lastTimestamp <= 0) continue

        const silentMs = now - lastTimestamp
        if (silentMs < thresholdMs) continue

        silentCount++
        const silentDays = Math.floor(silentMs / (24 * 60 * 60 * 1000))
        insightLog('INFO', `发现沉默联系人：${session.displayName || sessionId}，已沉默 ${silentDays} 天`)

        await this.generateInsightForSession({
          sessionId,
          displayName: session.displayName || session.username,
          triggerReason: 'silence',
          silentDays
        })
      }
      insightLog('INFO', `沉默扫描完成，共发现 ${silentCount} 个沉默联系人`)
    } catch (e) {
      insightLog('ERROR', `沉默扫描出错: ${(e as Error).message}`)
    } finally {
      this.processing = false
    }
  }

  // ── 活跃会话分析 ────────────────────────────────────────────────────────────

  /**
   * 在 DB 变更防抖后执行，分析最近活跃的会话。
   *
   * 触发条件（必须同时满足）：
   * 1. 会话有真正的新消息（lastTimestamp 比上次见到的更新）
   * 2. 该会话距上次活跃分析已超过冷却期
   *
   * whitelist 模式：直接使用名单里的 sessionId，完全跳过 getSessions()。
   * blacklist 模式：从缓存拉取会话后过滤名单。
   */
  private async analyzeRecentActivity(): Promise<void> {
    if (!this.isEnabled()) return
    if (this.processing) return

    this.processing = true
    try {
      const now = Date.now()
      const cooldownMinutes = (this.config.get('aiInsightCooldownMinutes') as number) ?? 120
      const cooldownMs = cooldownMinutes * 60 * 1000
      const { mode: filterMode, list: filterList } = this.getInsightFilterConfig()

      // whitelist 模式且有勾选项时，直接用名单 sessionId，无需查数据库全量会话列表。
      // 通过拉取该会话最新 1 条消息时间戳判断是否真正有新消息，开销极低。
      if (filterMode === 'whitelist' && filterList.length > 0) {
        // 确保数据库已连接（首次时连接，之后复用）
        if (!this.dbConnected) {
          const connectResult = await chatService.connect()
          if (!connectResult.success) return
          this.dbConnected = true
        }

        for (const sessionId of filterList) {
          if (!sessionId || sessionId.toLowerCase().includes('placeholder')) continue

          // 冷却期检查（先过滤，减少不必要的 DB 查询）
          if (cooldownMs > 0) {
            const lastAnalysis = this.lastActivityAnalysis.get(sessionId) ?? 0
            if (cooldownMs - (now - lastAnalysis) > 0) continue
          }

          // 拉取最新 1 条消息，用时间戳判断是否有新消息，避免全量 getSessions()
          try {
            const msgsResult = await chatService.getLatestMessages(sessionId, 1)
            if (!msgsResult.success || !msgsResult.messages || msgsResult.messages.length === 0) continue

            const latestMsg = msgsResult.messages[0]
            const latestTs = Number(latestMsg.createTime) || 0
            const lastSeen = this.lastSeenTimestamp.get(sessionId) ?? 0

            if (latestTs <= lastSeen) continue // 没有新消息
            this.lastSeenTimestamp.set(sessionId, latestTs)
          } catch {
            continue
          }

          insightLog('INFO', `白名单会话 ${sessionId} 有新消息，准备生成见解...`)
          this.lastActivityAnalysis.set(sessionId, now)

          // displayName 使用白名单 sessionId，generateInsightForSession 内部会从上下文里获取真实名称
          await this.generateInsightForSession({
            sessionId,
            displayName: sessionId,
            triggerReason: 'activity'
          })
          break // 每次最多处理 1 个会话
        }
        return
      }

      if (filterMode === 'whitelist' && filterList.length === 0) {
        insightLog('INFO', '白名单模式且名单为空，跳过活跃分析')
        return
      }

      // blacklist 模式：拉取会话缓存后按过滤规则筛选
      const sessions = await this.getSessionsCached()
      if (sessions.length === 0) return

      const candidateSessions = sessions.filter((s) => {
        const id = s.username?.trim() || ''
        if (!id || id.toLowerCase().includes('placeholder')) return false
        return this.isSessionAllowed(id)
      })

      for (const session of candidateSessions.slice(0, 10)) {
        const sessionId = session.username?.trim() || ''
        if (!sessionId) continue

        const currentTimestamp = session.lastTimestamp || 0
        const lastSeen = this.lastSeenTimestamp.get(sessionId) ?? 0
        if (currentTimestamp <= lastSeen) continue
        this.lastSeenTimestamp.set(sessionId, currentTimestamp)

        if (cooldownMs > 0) {
          const lastAnalysis = this.lastActivityAnalysis.get(sessionId) ?? 0
          if (cooldownMs - (now - lastAnalysis) > 0) continue
        }

        insightLog('INFO', `${session.displayName || sessionId} 有新消息，准备生成见解...`)
        this.lastActivityAnalysis.set(sessionId, now)

        await this.generateInsightForSession({
          sessionId,
          displayName: session.displayName || session.username,
          triggerReason: 'activity'
        })
        break
      }
    } catch (e) {
      insightLog('ERROR', `活跃分析出错: ${(e as Error).message}`)
    } finally {
      this.processing = false
    }
  }

  // ── 核心见解生成 ────────────────────────────────────────────────────────────

  private async generateInsightForSession(params: {
    sessionId: string
    displayName: string
    triggerReason: InsightRecordTriggerReason
    silentDays?: number
  }): Promise<void> {
    const { sessionId, displayName, triggerReason, silentDays } = params
    if (!sessionId) return
    if (!this.isEnabled()) return

    const { apiBaseUrl, apiKey, model, maxTokens } = this.getSharedAiModelConfig()
    const allowContext = this.config.get('aiInsightAllowContext') as boolean
    const contextCount = (this.config.get('aiInsightContextCount') as number) || 40
    const resolvedDisplayName = await this.resolveInsightSessionDisplayName(sessionId, displayName)
    let resolvedAvatarUrl: string | undefined
    try {
      const contact = await chatService.getContactAvatar(sessionId)
      resolvedAvatarUrl = String(contact?.avatarUrl || '').trim() || undefined
    } catch {
      resolvedAvatarUrl = undefined
    }

    insightLog('INFO', `generateInsightForSession: sessionId=${sessionId}, reason=${triggerReason}, contextCount=${contextCount}, api=${apiBaseUrl ? '已配置' : '未配置'}`)

    if (!apiBaseUrl || !apiKey) {
      insightLog('WARN', 'API 地址或 Key 未配置，跳过见解生成')
      return
    }

    // ── 构建 prompt ────────────────────────────────────────────────────────────

    let contextSection = ''
    if (allowContext) {
      try {
        const msgsResult = await chatService.getLatestMessages(sessionId, contextCount)
        if (msgsResult.success && msgsResult.messages && msgsResult.messages.length > 0) {
          const messages: Message[] = msgsResult.messages
          contextSection = this.buildInsightContextSection(messages, resolvedDisplayName)
          insightLog('INFO', `已加载 ${messages.length} 条上下文消息`)
        }
      } catch (e) {
        insightLog('WARN', `拉取上下文失败: ${(e as Error).message}`)
      }
    }

    const momentsContextSection = await this.getMomentsContextSection(sessionId)
    const socialContextSection = await this.getSocialContextSection(sessionId)

    // ── 默认 system prompt（稳定内容，有利于 provider 端 prompt cache 命中）────
    const DEFAULT_SYSTEM_PROMPT = `你是用户的私人关系观察助手，名叫"见解"。你的任务是主动提供有价值的观察和建议。

要求：
1. 必须给出见解。基于聊天记录分析对方情绪、话题趋势、关系动态，或给出回复建议、聊天话题推荐。
2. 控制在 80 字以内，直接、具体、一针见血。不要废话。
3. 输出纯文本，不使用 Markdown。
4. 只有在完全没有任何可说的内容时（比如对话只有一条"嗯"），才回复"SKIP"。绝大多数情况下你应该输出见解。`

    // 优先使用用户自定义 prompt，为空则使用默认值
    const customPrompt = (this.config.get('aiInsightSystemPrompt') as string) || ''
    const systemPrompt = customPrompt.trim() || DEFAULT_SYSTEM_PROMPT

    const userPromptBase = [
      triggerReason === 'silence' && silentDays
        ? `已 ${silentDays} 天未联系「${resolvedDisplayName}」。`
        : '',
      contextSection,
      momentsContextSection,
      socialContextSection,
      '请给出你的见解（≤80字）：'
    ].filter(Boolean).join('\n\n')
    const userPrompt = appendPromptCurrentTime(userPromptBase)

    const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
    const requestMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]

    insightLog('INFO', `准备调用 API: ${endpoint}，模型: ${model}`)
    insightDebugSection(
      'INFO',
      `AI 请求 ${resolvedDisplayName} (${sessionId})`,
      [
        `接口地址：${endpoint}`,
        `模型：${model}`,
        `Max Tokens：${maxTokens}`,
        `触发类型：${triggerReason}`,
        `上下文开关：${allowContext ? '开启' : '关闭'}`,
        `上下文条数：${contextCount}`,
        '',
        '系统提示词：',
        systemPrompt,
        '',
        '用户提示词：',
        userPrompt
      ].join('\n')
    )

    try {
      const apiStartedAt = Date.now()
      const result = await callApi(
        apiBaseUrl,
        apiKey,
        model,
        requestMessages,
        API_TIMEOUT_MS,
        maxTokens
      )
      const apiDurationMs = Date.now() - apiStartedAt

      insightLog('INFO', `API 返回原文: ${result.slice(0, 150)}`)
      insightDebugSection('INFO', `AI 输出原文 ${resolvedDisplayName} (${sessionId})`, result)

      // 模型主动选择跳过
      if (result.trim().toUpperCase() === 'SKIP' || result.trim().startsWith('SKIP')) {
        insightLog('INFO', `模型选择跳过 ${resolvedDisplayName}`)
        return
      }
      if (!this.isEnabled()) return

      const insight = result.trim()
      const notifTitle = `见解 · ${resolvedDisplayName}`
      const recordLog: InsightRecordLog = {
        endpoint,
        model,
        maxTokens,
        temperature: API_TEMPERATURE,
        triggerReason,
        allowContext,
        contextCount,
        systemPrompt,
        userPrompt,
        rawOutput: result,
        finalInsight: insight,
        durationMs: apiDurationMs,
        createdAt: Date.now()
      }
      const record = insightRecordService.addRecord({
        sessionId,
        displayName: resolvedDisplayName,
        avatarUrl: resolvedAvatarUrl,
        triggerReason,
        insight,
        log: recordLog
      })

      const insightNotificationEnabled = this.config.get('aiInsightNotificationEnabled') !== false
      if (insightNotificationEnabled) {
        insightLog('INFO', `推送通知 → ${resolvedDisplayName}: ${insight}`)

        // 渠道一：应用内通知窗口。AI 见解使用独立通知开关，不受新消息通知开关和会话过滤影响。
        await showNotification({
          title: notifTitle,
          content: insight,
          avatarUrl: INSIGHT_NOTIFICATION_AVATAR_URL,
          sessionId,
          insightRecordId: record.id,
          channel: 'ai-insight'
        })
      } else {
        insightLog('INFO', `AI 见解消息通知已关闭，跳过应用通知 → ${resolvedDisplayName}: ${insight}`)
      }

      // 渠道二：Telegram Bot 推送（可选）
      const telegramEnabled = this.config.get('aiInsightTelegramEnabled') as boolean
      if (telegramEnabled) {
        const telegramToken = (this.config.get('aiInsightTelegramToken') as string) || ''
        const telegramChatIds = (this.config.get('aiInsightTelegramChatIds') as string) || ''
        if (telegramToken && telegramChatIds) {
          const chatIds = telegramChatIds.split(',').map((s) => s.trim()).filter(Boolean)
          const telegramText = `【Echo】 ${notifTitle}\n\n${insight}`
          for (const chatId of chatIds) {
            this.sendTelegram(telegramToken, chatId, telegramText).catch((e) => {
              insightLog('WARN', `Telegram 推送失败 (chatId=${chatId}): ${(e as Error).message}`)
            })
          }
        } else {
          insightLog('WARN', 'Telegram 已启用但 Token 或 Chat ID 未填写，跳过')
        }
      }

      insightLog('INFO', `已完成 ${resolvedDisplayName} 的见解处理`)
      this.recordTrigger(sessionId)
    } catch (e) {
      insightDebugSection(
        'ERROR',
        `AI 请求失败 ${resolvedDisplayName} (${sessionId})`,
        `错误信息：${(e as Error).message}\n\n堆栈：\n${(e as Error).stack || '[无堆栈]'}`
      )
      insightLog('ERROR', `API 调用失败 (${resolvedDisplayName}): ${(e as Error).message}`)
    }
  }

  /**
   * 通过 Telegram Bot API 发送消息。
   * 使用 Node 原生 https 模块，无需第三方依赖。
   */
  private sendTelegram(token: string, chatId: string, text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
      const options = {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${token}/sendMessage`,
        method: 'POST' as const,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body).toString()
        }
      }
      const req = https.request(options, (res) => {
        let data = ''
        res.on('data', (chunk) => { data += chunk })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data)
            if (parsed.ok) {
              resolve()
            } else {
              reject(new Error(parsed.description || '未知错误'))
            }
          } catch {
            reject(new Error(`响应解析失败: ${data.slice(0, 100)}`))
          }
        })
      })
      req.setTimeout(15_000, () => { req.destroy(); reject(new Error('Telegram 请求超时')) })
      req.on('error', reject)
      req.write(body)
      req.end()
    })
  }
}

export const insightService = new InsightService()


