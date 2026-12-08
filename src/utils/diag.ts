/**
 * 轻量诊断记录。数据只留在页面 window.__dmmpLog 里，方便问题复现后一次性导出。
 * 不做行为改动，只记录。
 */
import WebextEvent from '@root/shared/webextEvent'
import { sendMessage } from 'webext-bridge/content-script'

type DiagEntry = { t: number; event: string; data?: Record<string, any> }

/** 攒够一小批再发给后台，避免媒体事件把消息通道刷爆 */
let pendingToBg: DiagEntry[] = []
let sendTimer: ReturnType<typeof setTimeout> | null = null
const scheduleSend = (entry: DiagEntry) => {
  pendingToBg.push(entry)
  if (sendTimer) return
  sendTimer = setTimeout(() => {
    sendTimer = null
    const entries = pendingToBg
    pendingToBg = []
    try {
      void sendMessage(WebextEvent.diagLog, {
        url: location.href,
        entries,
      }).catch(() => undefined)
    } catch (error) {
      // 某些上下文（playground 等）没有扩展运行时，忽略即可
    }
  }, 500)
}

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

/**
 * 内容脚本跑在隔离世界，页面的 DevTools 控制台看不到 window 上的东西。
 * 所以把日志镜像到 <html data-dmmp-log>，页面里用 dataset 就能读到。
 */
const flushToDom = () => {
  try {
    document.documentElement.setAttribute(
      'data-dmmp-log',
      JSON.stringify(getLog()),
    )
  } catch (error) {
    console.warn('[dmmp:diag] flush failed', error)
  }
}

let flushTimer: ReturnType<typeof setTimeout> | null = null
const scheduleFlush = () => {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushToDom()
  }, 800)
}

export function diag(event: string, data?: Record<string, any>) {
  const log = getLog()
  log.push({ t: Date.now(), event, data })
  if (log.length > MAX_ENTRIES) log.splice(0, log.length - MAX_ENTRIES)
  console.log('[dmmp:diag]', event, data)
  scheduleSend({ t: Date.now(), event, data })
  // 出错类事件立刻落盘，别等防抖
  if (event.includes('error')) flushToDom()
  else scheduleFlush()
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
  // 内容脚本在 document_start 就跑，这里绝不能抛错，否则整个 main() 会中断，
  // 后面的消息注册（包括「打开设置」）就全没了
  try {
    document.documentElement?.setAttribute('data-dmmp-diag', 'diag-2')
    flushToDom()
  } catch (error) {
    console.warn('[dmmp:diag] install failed', error)
  }
}
