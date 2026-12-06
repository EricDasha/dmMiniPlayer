import WebextEvent from '@root/shared/webextEvent'
import { sendMessage } from 'webext-bridge/content-script'
import { t } from './i18n'

type PageToastOptions = {
  /** 同一 id 的 toast 只会存在一个，重复调用会替换旧的 */
  id?: string
  /** 多少毫秒后自动消失，<=0 表示不自动消失 */
  duration?: number
  actionText?: string
  onAction?: () => void
  /** 多个操作按钮，优先于 actionText/onAction */
  actions?: { text: string; onClick: () => void }[]
}

const CONTAINER_ID = 'dmmp-page-toast-root'
const activeToasts = new Map<
  string,
  { el: HTMLElement; timer: ReturnType<typeof setTimeout> | 0 }
>()

function getContainer() {
  let container = document.getElementById(CONTAINER_ID)
  if (!container) {
    container = document.createElement('div')
    container.id = CONTAINER_ID
    Object.assign(container.style, {
      position: 'fixed',
      left: '50%',
      bottom: '48px',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '8px',
      pointerEvents: 'none',
    })
    document.body.appendChild(container)
  }
  return container
}

/**
 * 页面级提示。不依赖 react 和小窗，小窗关闭后依然可以显示。
 */
export default function pageToast(
  message: string,
  options: PageToastOptions = {},
) {
  const { actionText, onAction, duration = 6000 } = options
  const id = options.id ?? message
  const existing = activeToasts.get(id)
  if (existing) {
    if (existing.timer) clearTimeout(existing.timer)
    existing.el.remove()
    activeToasts.delete(id)
  }

  const el = document.createElement('div')
  Object.assign(el.style, {
    pointerEvents: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    background: 'rgba(32, 32, 32, 0.95)',
    color: '#fff',
    padding: '10px 14px',
    borderRadius: '8px',
    fontSize: '13px',
    lineHeight: '1.5',
    fontFamily: 'system-ui, -apple-system, sans-serif',
    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)',
    maxWidth: '80vw',
  })

  const textEl = document.createElement('span')
  textEl.textContent = message
  el.appendChild(textEl)

  const buttonList = options.actions?.length
    ? options.actions
    : actionText && onAction
      ? [{ text: actionText, onClick: onAction }]
      : []

  buttonList.forEach(({ text, onClick }) => {
    const btn = document.createElement('button')
    btn.textContent = text
    Object.assign(btn.style, {
      pointerEvents: 'auto',
      cursor: 'pointer',
      border: 'none',
      borderRadius: '5px',
      padding: '4px 10px',
      fontSize: '13px',
      color: '#111',
      background: '#fff',
      flex: 'none',
    })
    btn.addEventListener('click', () => {
      try {
        onClick()
      } finally {
        dismiss()
      }
    })
    el.appendChild(btn)
  })

  function dismiss() {
    const current = activeToasts.get(id)
    if (current?.el === el) activeToasts.delete(id)
    if (timer) clearTimeout(timer)
    el.remove()
    if (!getContainer().children.length) {
      document.getElementById(CONTAINER_ID)?.remove()
    }
  }

  const timer =
    duration > 0
      ? setTimeout(() => {
          dismiss()
        }, duration)
      : 0

  getContainer().appendChild(el)
  activeToasts.set(id, { el, timer })
  return dismiss
}

/**
 * 网页自身的 video 元素没能放回页面时使用：页面大概率已经播不了了，提示刷新。
 */
export function notifyPageReloadNeeded(reason?: string) {
  console.warn(
    '[dmmp:webVideoElState] 网页视频元素未能还原，建议刷新页面',
    reason,
  )
  pageToast(t('pageToastVideoElLost'), {
    id: 'dmmp-web-video-el-lost',
    duration: 20000,
    actionText: t('pageToastReloadPage'),
    onAction: () => location.reload(),
  })
}

/** 提示：本站点以前被搬元素弄坏过，本次自动改用双视频模式 */
export function notifyRenderFallback() {
  pageToast(t('pageToastRenderFallback'), {
    id: 'dmmp-render-fallback',
    duration: 8000,
  })
}

/** 视频元素丢了：给两个按钮，一个导出日志，一个刷新页面 */
export function notifyVideoLost() {
  pageToast(t('pageToastVideoElLost'), {
    id: 'dmmp-video-lost',
    duration: 0,
    actions: [
      {
        text: t('pageToastExportLog'),
        onClick: () => {
          void exportDiagLog()
        },
      },
      {
        text: t('pageToastReloadPage'),
        onClick: () => location.reload(),
      },
    ],
  })
}

/** 让后台把已落盘的诊断日志导出成文件 */
export const exportDiagLog = async () => {
  try {
    await sendMessage(WebextEvent.exportDiagLog, null)
  } catch (error) {
    console.warn('导出诊断日志失败', error)
  }
}
