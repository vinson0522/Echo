/**
 * AI 推荐回复 —— 提示词集中管理。
 *
 * 设计要点：
 * - 固定部分做成模块级常量 → DeepSeek 缓存稳定前缀。
 * - 采用「<analysis> 草稿 + JSON 成品」两段式（借鉴 Claude Code compact）：
 *   模型先在 analysis 里链式推理局势，再产出候选；程序事后剥离 analysis。
 * - 严格的"活人感 / 撩而不油"规则 + 负面清单去 AI 味。
 */

import { MEMORY_SECTIONS } from './memoryCard'
import { getScenario, type ScenarioDef } from './scenarios'

/** 生成推荐回复的 system prompt（按场景）。默认 dating。 */
export function buildReplySystemPrompt(scenario?: ScenarioDef): string {
  return (scenario || getScenario('dating')).replySystemPrompt
}

/** 记忆卡抽取 system prompt（按场景）。 */
export function buildMemoryExtractSystemPrompt(scenario?: ScenarioDef): string {
  const sc = scenario || getScenario('dating')
  return `${sc.memoryExtractIntro}

要求：
- 尽量把每个章节都填上有价值的内容。只要聊天里有线索能合理推断，就写出来；实在毫无线索的章节才留空字符串。
- 写"提炼后的结论"，而不是逐句复述聊天。
- 涉及时间一律转成绝对日期（如"周四"→具体日期），便于日后判断时效。
- 在已有记忆卡基础上**更新合并**，保留仍重要的旧信息，删除已了结或过时的。
- 每个章节有字数预算，精炼但不要为了精炼而留空。

严格只输出一个 JSON 对象（不要任何解释、不要 Markdown、不要代码块标记）。各章节含义：
${buildMemorySectionGuide(sc)}

输出格式（value 处填你提炼的内容，无内容才填空字符串）：
${buildMemoryJsonShape(sc)}`
}

/** 生成推荐回复的固定 system prompt（向后兼容，等于 dating 场景） */
export const REPLY_SYSTEM_PROMPT = buildReplySystemPrompt()

/** 记忆卡抽取的固定 system prompt（向后兼容，等于 dating 场景） */
export const MEMORY_EXTRACT_SYSTEM_PROMPT = buildMemoryExtractSystemPrompt()

function buildMemoryJsonShape(scenario?: ScenarioDef): string {
  const sc = scenario || getScenario('dating')
  const fields = MEMORY_SECTIONS.map((s) => `    "${s.key}": ""`)
  return `{\n  "sections": {\n${fields.join(',\n')}\n  },\n  "relationshipStage": "从[${sc.stages.join(',')}]中选一个"\n}`
}

/** 章节预算/指引提示（按场景的标题与指引） */
export function buildMemorySectionGuide(scenario?: ScenarioDef): string {
  const sc = scenario || getScenario('dating')
  return MEMORY_SECTIONS.map((s) => `- ${s.key}（${sc.sectionTitles[s.key]}）：${sc.sectionGuides[s.key]} 上限约 ${s.budget} 字。`).join('\n')
}

/** critic 自评精修的固定 system prompt */
export const CRITIC_SYSTEM_PROMPT = `你是挑剔的微信聊天回复审稿人。我会给你几条"我"准备发给对方的候选消息，以及当时的聊天背景。
请站在"真实的人会怎么收到这条消息"的角度，对每条从 4 个维度打分（各 0-5 分，可小数）：
- natural：是否自然、像真人随手发的（越不像 AI 越高）
- tone：分寸是否得当（不油腻、不舔狗、不冒犯、贴合关系阶段）
- like_me：是否贴合"我"的说话风格
- effect：推进对话/达成目标的可能性

然后给出综合判断：挑出你认为整体最好的一条（best 为其下标，从 0 开始），并可对最好的一条做轻微润色（polished，若无需润色则原样返回）。

严格只输出一个 JSON 对象（不要解释、不要 Markdown）：
{"scores":[{"natural":4.5,"tone":4,"like_me":4,"effect":3.5}, ...],"best":0,"polished":"润色后的最佳回复正文"}`

/** 一键风格微调的 system prompt（就地改写选中的那条，不重新生成多候选） */
export const REFINE_SYSTEM_PROMPT = `你是「我」的私聊文案改写助手。我会给你一条我准备发给对方的消息、当时的聊天背景、以及一个改写要求。
请按要求改写这条消息，**只动这一条**，保持是"我"会说的口吻，自然像真人随手发的，不要油腻、不要书面腔、不要堆表情或感叹号。
只输出改写后的消息正文本身，不要任何解释、不要引号、不要 Markdown、不要多条。`
