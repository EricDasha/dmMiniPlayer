import type { SubtitleRow } from '@root/core/SubtitleManager/types'

/**
 * YouTube 字幕轨道数据源。
 *
 * 为什么不读播放器渲染出来的字幕元素：自动生成（rollup）字幕在全站只有
 * 一个 .caption-window，就地改写文本；一旦播放器被搬进 docPIP，站点样式表
 * 没跟过去，rollup 渲染器停止改写，DOM 里的文本就永远停在一句话上
 * （实测 24 秒不动，MutationObserver 照常触发但 textContent 不变）。
 * 接口数据没有这个问题：字幕是按时间轴给的，跟渲染状态无关。
 *
 * 拉 json3 需要带 pot 的 URL：轨道自带的 baseUrl 直接请求返回 200 空体
 * （YouTube 的 poToken 门禁）。播放器自己请求的地址是带 pot 的，用
 * performance 资源计时把它捞出来复用即可，不必自己算 token。
 */

export type YtCaptionTrack = {
  baseUrl: string
  languageCode: string
  kind?: string
  vssId?: string
  isTranslatable?: boolean
  name?: { simpleText?: string; runs?: { text?: string }[] }
  is_servable?: boolean
}

type YtPlayer = HTMLElement & {
  getPlayerResponse?: () => {
    captions?: {
      playerCaptionsTracklistRenderer?: { captionTracks?: YtCaptionTrack[] }
    }
  }
  getOption?: (module: string, option: string) => any
  setOption?: (module: string, option: string, value: any) => void
}

/** json3 字幕事件：tStartMs/dDurationMs + segs 文本片段 */
type TimedTextEvent = {
  tStartMs?: number
  dDurationMs?: number
  /** ASR 的自增事件：本条的 segs 是接着上一条继续往下写的 */
  aAppend?: number
  segs?: { utf8?: string }[]
}

const TIMEDTEXT_PATH = '/api/timedtext'
/** 等播放器发出字幕请求的上限 */
const CAPTURE_TIMEOUT = 4000
const CAPTURE_INTERVAL = 200

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function getYtPlayer(video?: HTMLVideoElement | null): YtPlayer | null {
  return (video?.closest('#movie_player') ??
    document.querySelector('#movie_player')) as YtPlayer | null
}

/** 播放器当前视频 id：优先问播放器，其次退回 URL（换集时 URL 会滞后） */
function readVideoId(video?: HTMLVideoElement | null) {
  const player = getYtPlayer(video) as (YtPlayer & {
    getVideoData?: () => { video_id?: string }
  }) | null
  return (
    player?.getVideoData?.()?.video_id ||
    new URLSearchParams(location.search).get('v') ||
    ''
  )
}

/** 播放器当前这支视频的字幕轨道列表（含自动生成轨道，kind === 'asr'） */
export function getCaptionTracks(
  video?: HTMLVideoElement | null,
): YtCaptionTrack[] {
  const tracks = getYtPlayer(video)?.getPlayerResponse?.()?.captions
    ?.playerCaptionsTracklistRenderer?.captionTracks
  return Array.isArray(tracks) ? tracks : []
}

export function captionTrackLabel(track: YtCaptionTrack) {
  return (
    track.name?.simpleText?.trim() ||
    track.name?.runs?.[0]?.text?.trim() ||
    track.languageCode
  )
}

/** 按轨道数据取整条字幕；baseUrl 即 SubtitleItem.value */
export async function getCaptionRows(
  baseUrl: string,
  video?: HTMLVideoElement | null,
): Promise<SubtitleRow[]> {
  const player = getYtPlayer(video)
  const videoId = readVideoId(video)
  const track =
    getCaptionTracks(video).find((t) => t.baseUrl === baseUrl) ??
    getCaptionTracks(video).find(
      (t) => t.languageCode === readParam(baseUrl, 'lang'),
    )

  const url =
    findTimedTextUrl(videoId, track?.languageCode) ??
    (await triggerTimedTextRequest(track, player, videoId)) ??
    baseUrl

  return parseTimedTextEvents(await fetchTimedTextJson(url))
}

function readParam(url: string, key: string) {
  try {
    return new URL(url, location.href).searchParams.get(key) ?? undefined
  } catch {
    return undefined
  }
}

/** 播放器自己请求过字幕时，资源计时里留着带 pot 可直接复用的地址 */
function findTimedTextUrl(videoId: string, lang?: string) {
  if (typeof performance?.getEntriesByType !== 'function') return undefined
  const list = performance.getEntriesByType(
    'resource',
  ) as PerformanceResourceTiming[]
  for (let i = list.length - 1; i >= 0; i--) {
    const name = list[i].name
    if (!name.includes(TIMEDTEXT_PATH)) continue
    if (videoId && readParam(name, 'v') !== videoId) continue
    if (lang && readParam(name, 'lang') !== lang) continue
    return name
  }
  return undefined
}

/**
 * 打开字幕让它去请求一次，再从资源计时里捞出带 pot 的 URL，随后关掉——
 * YouTube 自己的渲染不要了，字幕由插件覆盖层负责，否则 docPIP 里会看到
 * 一行卡死的原生字幕叠在上面。
 */
async function triggerTimedTextRequest(
  track: YtCaptionTrack | undefined,
  player: YtPlayer | null,
  videoId: string,
) {
  if (!track || !player?.setOption) return undefined

  try {
    performance.setResourceTimingBufferSize?.(2000)
  } catch {}

  try {
    player.setOption('captions', 'track', track)
  } catch {
    return undefined
  }

  let url: string | undefined
  for (
    let waited = 0;
    waited < CAPTURE_TIMEOUT && !url;
    waited += CAPTURE_INTERVAL
  ) {
    await sleep(CAPTURE_INTERVAL)
    url = findTimedTextUrl(videoId, track.languageCode)
  }

  try {
    player.setOption('captions', 'track', {})
  } catch {}

  return url
}

async function fetchTimedTextJson(url: string) {
  const withJson3 = (() => {
    try {
      const u = new URL(url, location.href)
      u.searchParams.set('fmt', 'json3')
      // 复用播放器地址时要原始语言，去掉可能存在的翻译参数
      u.searchParams.delete('tlang')
      return u.toString()
    } catch {
      return `${url}&fmt=json3`
    }
  })()
  const res = await fetch(withJson3, { credentials: 'include' })
  if (!res.ok) throw Error(`timedtext ${res.status}`)
  const text = await res.text()
  if (!text.trim()) throw Error('timedtext empty')
  return JSON.parse(text)
}

export function parseTimedTextEvents(json: {
  events?: TimedTextEvent[]
}): SubtitleRow[] {
  // 事件理论上按时间递增，但 ASR 的 aAppend 片段偶尔会乱序，先排稳再合并
  const events = [...(json?.events ?? [])]
    .map((event, index) => ({ event, index }))
    .sort(
      (a, b) =>
        (a.event.tStartMs ?? 0) - (b.event.tStartMs ?? 0) || a.index - b.index,
    )
    .map((d) => d.event)

  type Draft = { startTime: number; endTime: number; text: string }
  const drafts: Draft[] = []

  for (const event of events) {
    const text = (event.segs ?? [])
      .map((seg) => seg.utf8 ?? '')
      .join('')
      .replace(/\s*\n\s*/g, ' ')
      .trim()
    if (!text) continue

    const startTime = (event.tStartMs ?? 0) / 1000
    const duration = (event.dDurationMs ?? 0) / 1000
    const endTime = duration > 0 ? startTime + duration : startTime + 2
    const last = drafts[drafts.length - 1]

    // ASR 的自增片段：并进上一句，否则每句会被切成好几个半句
    if (event.aAppend && last) {
      last.text = `${last.text} ${text}`.trim()
      last.endTime = Math.max(last.endTime, endTime)
      continue
    }

    // 同一时间点上的多条碎片合成一行：否则前一条会被后一条挤成零长度，
    // 而零长度的行在扫描时会被直接跳过 —— 表现的正是「这一句没显示」
    if (last && Math.abs(last.startTime - startTime) < 0.001) {
      last.text = `${last.text} ${text}`.trim()
      last.endTime = Math.max(last.endTime, endTime)
      continue
    }

    drafts.push({ startTime, endTime, text })
  }

  const rows: SubtitleRow[] = []

  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i]
    const next = drafts[i + 1]
    let endTime = draft.endTime

    // 长句会盖住下一句：收口到下一条起点，但至少留 0.3 秒，
    // 否则紧挨着的两行会被收成零长度，后面那条永远轮不到显示
    if (next && next.startTime < endTime) {
      endTime = Math.max(next.startTime, draft.startTime + 0.3)
    }

    const text = draft.text.replace(/\s+/g, ' ').trim()
    if (!text) continue

    const prev = rows[rows.length - 1]
    if (prev && prev.text === text) {
      prev.endTime = Math.max(prev.endTime, endTime)
      continue
    }

    rows.push({
      id: rows.length + '',
      startTime: draft.startTime,
      endTime,
      text,
      htmlText: text,
    })
  }

  return rows
}
