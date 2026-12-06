import WebextEvent from '@root/shared/webextEvent'
import { t } from '@root/utils/i18n'
import {
  getBrowserLocalStorage,
  setBrowserLocalStorage,
} from '@root/utils/storage'
import { onMessage } from 'webext-bridge/background'
import Browser from 'webextension-polyfill'

/**
 * 诊断日志落盘。
 *
 * 内容脚本里的 window.__dmmpLog 会随页面刷新一起消失，而“页面被弄坏”这件事
 * 往往正好导致刷新，现场就没了。所以内容脚本把日志上报到这里，写进
 * storage.local，刷新、重启浏览器都还在，最后一次导出交给用户。
 */
const STORAGE_KEY = 'dmmpDiagLog'
const MAX_ENTRIES = 3000
const MENU_ID = 'dmmp-export-diag'

type Entry = Record<string, any>

const readLog = async (): Promise<Entry[]> =>
  ((await getBrowserLocalStorage(STORAGE_KEY)) as Entry[]) || []

const appendLog = async (url: string, entries: Entry[]) => {
  const current = await readLog()
  const next = current.concat(entries.map((entry) => ({ ...entry, url })))
  await setBrowserLocalStorage(
    STORAGE_KEY,
    next.length > MAX_ENTRIES ? next.slice(-MAX_ENTRIES) : next,
  )
}

/** data: URL 有长度上限，太大时只导出最近的一段 */
const MAX_EXPORT_CHARS = 1_200_000

const downloadLog = async () => {
  const all = await readLog()
  let entries = all
  let truncated = false
  const payload = {
    exportedAt: new Date().toISOString(),
    version: Browser.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    count: entries.length,
    entries,
  }
  let json = JSON.stringify(payload, null, 2)
  if (json.length > MAX_EXPORT_CHARS) {
    truncated = true
    entries = all.slice(-300)
    json = JSON.stringify(
      { ...payload, count: entries.length, entries, truncated },
      null,
      2,
    )
  }
  const filename = `dmMiniPlayer-diag-${new Date()
    .toISOString()
    .replace(/[:.]/g, '-')}.json`
  await Browser.downloads.download({
    url: 'data:application/json;charset=utf-8,' + encodeURIComponent(json),
    filename,
    saveAs: true,
  })
  return { ok: true, count: entries.length, filename }
}

export const exportDiagLog = () => downloadLog()

onMessage(WebextEvent.diagLog, async ({ data }) => {
  const { url, entries } = (data || {}) as { url?: string; entries?: Entry[] }
  if (!entries?.length) return
  await appendLog(url || '', entries)
})

onMessage(WebextEvent.exportDiagLog, () => downloadLog())

try {
  void Browser.contextMenus.removeAll().then(() => {
    Browser.contextMenus.create({
      id: MENU_ID,
      title: t('contextMenuExportDiag'),
      contexts: ['all'],
    })
  })
  Browser.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === MENU_ID) void downloadLog()
  })
} catch (error) {
  console.warn('contextMenus 注册失败', error)
}
