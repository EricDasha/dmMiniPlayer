import playerConfig from '@root/store/playerConfig'
import { DocPIPRenderType } from '@root/types/config'
import { diag } from './diag'
import { getBrowserLocalStorage, setBrowserLocalStorage } from './storage'

/**
 * 站点级渲染模式降级（断路器）。
 *
 * 背景：replaceVideoEl 会把网页里的 video 元素搬进小窗，画质与开销都最好，
 * 但站点一旦在网络抖动时重建播放器，页面手里就只剩一个死节点，只能刷新。
 * 这里记录“搬元素把页面弄坏过”的站点，下次打开该站点直接走 capture 模式。
 *
 * 记录 7 天后自动失效，避免一次偶发故障造成永久降级。
 */
const STORAGE_KEY = 'renderFallbackByHost'
const TTL = 7 * 24 * 60 * 60 * 1000
/** 降级后使用的模式：双视频模式（canvas + captureStream），页面元素保持不动 */
const FALLBACK_RENDER_TYPE = DocPIPRenderType.capture_captureStreamWithCanvas

type HostRecord = { count: number; lastAt: number; reason: string }
type HostMap = Record<string, HostRecord>

let hostMap: HostMap = {}
let loadPromise: Promise<void> | null = null

const load = () => {
  if (!loadPromise) {
    loadPromise = getBrowserLocalStorage(STORAGE_KEY)
      .then((val) => {
        hostMap = (val as HostMap) || {}
        diag('renderFallback:loaded', { hosts: Object.keys(hostMap) })
      })
      .catch((error) => {
        diag('renderFallback:load-failed', { message: String(error) })
      })
  }
  return loadPromise
}
void load()

const currentHost = () => location.hostname

const isActive = (record: HostRecord | undefined) =>
  !!record && Date.now() - record.lastAt < TTL

export const isRenderFallbackHost = () => isActive(hostMap[currentHost()])

/** 记录一次“搬元素把页面弄坏”的事故，下次打开该站点改走 capture */
export function markRenderRisk(reason: string) {
  const host = currentHost()
  const prev = hostMap[host]
  const record: HostRecord = {
    count: (prev?.count || 0) + 1,
    lastAt: Date.now(),
    reason,
  }
  hostMap = { ...hostMap, [host]: record }
  diag('renderFallback:mark', { host, reason, count: record.count })
  void setBrowserLocalStorage(STORAGE_KEY, hostMap)
  if (record.count === 1) void notifyOnce()
}

const notifyOnce = async () => {
  try {
    const { notifyRenderFallback } = await import('./pageToast')
    notifyRenderFallback()
  } catch (error) {
    diag('renderFallback:notify-failed', { message: String(error) })
  }
}

export function clearRenderRisk(host = currentHost()) {
  if (!hostMap[host]) return
  const next = { ...hostMap }
  delete next[host]
  hostMap = next
  void setBrowserLocalStorage(STORAGE_KEY, hostMap)
  diag('renderFallback:clear', { host })
}

/**
 * 只有在“本来要搬元素”时才降级；用户自己选了别的模式、或站点因为 iframe
 * 等原因被强制指定了模式，都保持原样。
 */
export function applyRenderFallback(type: DocPIPRenderType): DocPIPRenderType {
  if (type !== DocPIPRenderType.replaceVideoEl) return type
  if (!isRenderFallbackHost()) return type

  diag('renderFallback:apply', {
    host: currentHost(),
    from: type,
    to: FALLBACK_RENDER_TYPE,
    record: hostMap[currentHost()],
  })
  // 同步写回，让下游所有读 forceDocPIPRenderType 的地方口径一致
  playerConfig.forceDocPIPRenderType = FALLBACK_RENDER_TYPE
  return FALLBACK_RENDER_TYPE
}
