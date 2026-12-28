// Fictional dialogue, shared by the rehearsal UI and the optional local narrator.
// No captions, prompts or viewer data cross the renderer boundary.
export const cues = /** @type {const} */ ([
  { user: '云朵邮差', text: '喂喂，能听到吗？', reply: '一二三，收到！我是应声雀。', emotion: 'neutral' },
  { user: '橘子汽水', text: '你的饼干长腿跑啦！', reply: '什么？饼干也会自己逃跑吗？', emotion: 'surprised' },
  { user: '月亮船', text: '盘子里连渣都没剩下…', reply: '那是我留到最后的巧克力味。', emotion: 'sad' },
  { user: '栗子烧', text: '抓到了，是隔壁的猫！', reply: '小猫，快把我的饼干还回来！', emotion: 'angry' },
  { user: '莓莓酱', text: '可你嘴边还沾着巧克力呀', reply: '才没有！那是我的小雀斑。', emotion: 'pout' },
  { user: '云朵邮差', text: '再寄你一盒，记得签收！', reply: '好耶！这次我们一人一半！', emotion: 'happy' },
])

export const voicePreviewText = '欢迎回来！刚才是谁说的，最后一局就下播？'
export const tsukuyomiPages = {
  corpusPage: 'https://tyc.rei-yumesaki.net/material/corpus/',
  samplePage: 'https://tyc.rei-yumesaki.net/material/voice/sample-voice/',
}

/** @param {unknown} value */
export function isVoiceChoice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { device, mode, ...extra } = /** @type {Record<string, unknown>} */ (value)
  return Object.keys(extra).length === 0 && (mode === 'original' || mode === 'mandarin') &&
    (device === null || (typeof device === 'number' && Number.isSafeInteger(device) && device >= 0))
}

/** @param {string} raw */
export function voiceTranscript(raw) {
  const text = raw.trim().replace(/\s+/gu, ' ')
  return Array.from(text).length <= 300 && !/[\x00-\x1f<]|[|]>/u.test(text) ? text : ''
}
