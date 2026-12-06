/**
 * 轻量诊断记录。数据只留在页面 window.__dmmpLog 里，方便问题复现后一次性导出。
 * 不做行为改动，只记录。
 */
type DiagEntry = { t: number; event: string; data?: Record<string, any> }

const LOG_KEY = '__dmmpLog'
const MAX_ENTRIES = 300

const getLog = (): DiagEntry[] => {
  const w = window as any
  if (!Array.isArray(w[LOG_KEY])) w[LOG_KEY] = []
  return w[LOG_KEY]
}

export const describeEl = (el: Element | null | undefined) => {
  if (!el) return 'null'
  const className =
    typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).join('.')
      : ''
  return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${className}`
}

const netInfo = () => {
  const conn = (navigator as any).connection
  if (!conn) return null
  return {
    effectiveType: conn.effectiveType,
    downlink: conn.downlink,
    rtt: conn.rtt,
  }
}

export function diag(event: string, data?: Record<string, any>) {
  const log = getLog()
  log.push({ t: Date.now(), event, data })
  if (log.length > MAX_ENTRIES) log.splice(0, log.length - MAX_ENTRIES)
  console.log('[dmmp:diag]', event, data)
}

export function dumpDiag() {
  return JSON.stringify(getLog(), null, 2)
}

const observedVideos = new WeakSet<HTMLVideoElement>()

export function describeVideo(videoEl: HTMLVideoElement) {
  return {
    src: (videoEl.currentSrc || videoEl.src || '').slice(0, 120),
    crossOrigin: videoEl.crossOrigin,
    readyState: videoEl.readyState,
    networkState: videoEl.networkState,
    paused: videoEl.paused,
    connected: videoEl.isConnected,
    parent: describeEl(videoEl.parentElement),
    error: videoEl.error
      ? { code: videoEl.error.code, message: videoEl.error.message }
      : null,
    net: netInfo(),
  }
}

/** 给 video 元素挂上媒体事件记录，同一个元素只挂一次 */
export function attachVideoDiagnostics(videoEl: HTMLVideoElement) {
  if (!videoEl || observedVideos.has(videoEl)) return
  observedVideos.add(videoEl)

  diag('video:attach', describeVideo(videoEl))

  const events = [
    'error',
    'stalled',
    'waiting',
    'emptied',
    'abort',
    'loadedmetadata',
    'playing',
  ] as const
  events.forEach((type) => {
    videoEl.addEventListener(type, () => {
      // waiting/playing 会很多，只记关键状态，别把日志撑爆
      diag(`video:${type}`, describeVideo(videoEl))
    })
  })
}

export function installDiagDump() {
  ;(window as any).__dmmpDump = dumpDiag
}
