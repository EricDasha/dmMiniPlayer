import { diag } from './diag'
import { getBrowserLocalStorage, setBrowserLocalStorage } from './storage'

/**
 * 站点级渲染模式降级（断路器）。
 *
 * 背景：replaceVideoEl 会把网页里的 video 元素搬进小窗，画质与开销都最好，
 * 但站点一旦在网络抖动时重建播放器，页面手里就只剩一个死节点，只能刷新。
 * 这里只记录“搬元素把页面弄坏过”的站点，供日志与提示使用——
 * 绝不自动改变用户选择的渲染模式（曾经这么干过，导致用户以为页面被保留了）。
 *
 * 记录 7 天后自动失效，避免一次偶发故障造成永久降级。
 */
const STORAGE_KEY = 'renderFallbackByHost'
const TTL = 7 * 24 * 60 * 60 * 1000

type HostRecord = { count: number; lastAt: number; reason: string }
type HostMap = Record<string, HostRecord>

let hostMap: HostMap = {}
let loadPromise: Promise<void> | null = null
let loadedLogged = false

const load = () => {
  if (!loadPromise) {
    loadPromise = getBrowserLocalStorage(STORAGE_KEY)
      .then((val) => {
        hostMap = (val as HostMap) || {}
        if (!loadedLogged) {
          loadedLogged = true
          diag('renderFallback:loaded', { hosts: Object.keys(hostMap) })
        }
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
