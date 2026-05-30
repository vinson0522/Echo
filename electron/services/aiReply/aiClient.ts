/**
 * OpenAI 兼容 API 客户端（非流式），返回内容 + token 用量。
 * 用 Node 原生 https/http，无第三方 SDK。usage 含 DeepSeek 缓存命中统计。
 */
import https from 'https'
import http from 'http'
import { URL } from 'url'

export interface ApiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface AiCallOptions {
  apiBaseUrl: string
  apiKey: string
  model: string
  messages: AiChatMessage[]
  timeoutMs?: number
  maxTokens?: number
  temperature?: number
}

const DEFAULT_TIMEOUT = 60_000
const DEFAULT_MAX_TOKENS = 1024
const MAX_TOKENS_MAX = 2_000_000

function buildApiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${base}${suffix}`
}

function normalizeMaxTokens(value: number | undefined): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_MAX_TOKENS
  return Math.min(MAX_TOKENS_MAX, Math.max(1, Math.floor(n)))
}

export function callAi(opts: AiCallOptions): Promise<{ content: string; usage: ApiUsage }> {
  const { apiBaseUrl, apiKey, model, messages } = opts
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT
  const temperature = opts.temperature ?? 0.7
  return new Promise((resolve, reject) => {
    const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
    let urlObj: URL
    try {
      urlObj = new URL(endpoint)
    } catch {
      reject(new Error(`无效的 API URL: ${endpoint}`))
      return
    }

    const body = JSON.stringify({
      model,
      messages,
      max_tokens: normalizeMaxTokens(opts.maxTokens),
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

    const requestFn = urlObj.protocol === 'https:' ? https.request : http.request
    const req = requestFn(options, (res) => {
      let data = ''
      res.on('data', (chunk) => {
        data += chunk
      })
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
        } catch {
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
