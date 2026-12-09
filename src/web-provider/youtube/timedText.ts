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
  const rows: SubtitleRow[] = []

  for (const event of json?.events ?? []) {
    const text = (event.segs ?? [])
      .map((seg) => seg.utf8 ?? '')
      .join('')
      .replace(/\s*\n\s*/g, ' ')
      .trim()
    if (!text) continue

    const startTime = (event.tStartMs ?? 0) / 1000
    const duration = (event.dDurationMs ?? 0) / 1000
    rows.push({
      id: rows.length + '',
      startTime,
      endTime: duration > 0 ? startTime + duration : startTime + 2,
      text,
      htmlText: text,
    })
  }

  // 长句会把上一条盖住：收口到下一条起点，保证同屏只显示一行
  for (let i = 0; i < rows.length - 1; i++) {
    if (rows[i].endTime > rows[i + 1].startTime) {
      rows[i].endTime = rows[i + 1].startTime
    }
  }

  return rows
}
