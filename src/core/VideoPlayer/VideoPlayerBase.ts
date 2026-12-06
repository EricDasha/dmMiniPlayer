import { observeVideoEl } from '@root/utils/observeVideoEl'
import { makeObservable, runInAction } from 'mobx'
import configStore from '@root/store/config'
import playerConfig from '@root/store/playerConfig'
import { DocPIPRenderType } from '@root/types/config'
import { attachVideoDiagnostics, describeEl, diag } from '@root/utils/diag'
import { applyRenderFallback } from '@root/utils/renderFallback'
import { SideSwitcher } from '../SideSwitcher'
import SubtitleManager from '../SubtitleManager'
import { DanmakuEngine } from '../danmaku/DanmakuEngine'
import DanmakuSender from '../danmaku/DanmakuSender'
import { EventBus, PlayerEvent } from '../event'
import VideoPreviewManager from '../VideoPreviewManager'

export type ExtendComponent = {
  subtitleManager?: SubtitleManager
  danmakuEngine?: DanmakuEngine
  danmakuSender?: DanmakuSender
  sideSwitcher?: SideSwitcher
  videoPreviewManager?: VideoPreviewManager
  isLive?: boolean
}
export type BaseComponent = {
  /**网站的video dom */
  webVideoEl: HTMLVideoElement
}

/**
 * 还原网页 video 元素的结果：
 * - restored: 已放回原容器
 * - occupied: 原容器里已经有站点自己的 video，不插入，避免出现两个视频
 * - detached: 原容器已脱离文档（站点重建过播放器），页面大概率需要刷新
 */
export type RestoreVideoElResult = 'restored' | 'occupied' | 'detached'

export const supportOnVideoChangeTypes = [
  DocPIPRenderType.replaceVideoEl,
  DocPIPRenderType.capture_captureStreamWithCanvas,
  DocPIPRenderType.capture_captureStream,
  DocPIPRenderType.replaceWebVideoDom,
]

export type MiniPlayerProps = ExtendComponent & BaseComponent

export default class VideoPlayerBase
  extends EventBus
  implements BaseComponent, ExtendComponent
{
  webVideoEl: HTMLVideoElement
  subtitleManager?: SubtitleManager
  danmakuEngine?: DanmakuEngine
  danmakuSender?: DanmakuSender
  sideSwitcher?: SideSwitcher
  videoPreviewManager?: VideoPreviewManager
  isLive?: boolean

  canSendDanmaku = false
  canShowDanmaku = false
  showDanmaku = true

  constructor(props: MiniPlayerProps) {
    super()
    this.webVideoEl = props.webVideoEl
    this.subtitleManager = props.subtitleManager
    this.danmakuEngine = props.danmakuEngine
    this.danmakuSender = props.danmakuSender
    this.sideSwitcher = props.sideSwitcher
    this.videoPreviewManager = props.videoPreviewManager
    this.isLive = props.isLive

    makeObservable(this, {
      canSendDanmaku: true,
      canShowDanmaku: true,
      showDanmaku: true,
    })
  }

  reset() {
    runInAction(() => {
      this.canSendDanmaku = false
      this.canShowDanmaku = false
      this.showDanmaku = true
    })
  }

  private unobserveVideoElChange = () => {}
  private unlistenOnClose = () => {}
  protected onUnload() {}

  private src = ''
  async init() {
    this.unlistenOnClose = this.on2(PlayerEvent.close, () => {
      console.log('PlayerEvent.close')
      this.unload()
      this.danmakuEngine?.unload()
      this.unobserveVideoElChange()
      this.reset()
    })
    this.emit(PlayerEvent.videoPlayerBeforeInit)

    await this.onInit()

    const renderMode = applyRenderFallback(
      playerConfig.forceDocPIPRenderType || configStore.docPIP_renderType,
    )
    const supportOnVideoChange = supportOnVideoChangeTypes.includes(renderMode)

    if (supportOnVideoChange) {
      this.unobserveVideoElChange = observeVideoEl(
        this.webVideoEl,
        (newVideoEl) => {
          this.emit(PlayerEvent.webVideoChanged, newVideoEl as any)
        },
      )
    }

    this.src = this.webVideoEl.src

    this.webVideoEl.addEventListener('loadedmetadata', () => {
      if (this.src !== this.webVideoEl.src) {
        this.src = this.webVideoEl.src
        this.emit(PlayerEvent.videoSrcChanged)
      }
    })

    runInAction(() => {
      if (this.danmakuSender) {
        this.canSendDanmaku = true
      }

      if (this.danmakuEngine) {
        this.canShowDanmaku = true
      }
    })

    this.emit(PlayerEvent.videoPlayerInitd)
  }
  async unload() {
    this.emit(PlayerEvent.videoPlayerBeforeUnload)
    this.unlistenOnClose()
    await this.onUnload()
    this.emit(PlayerEvent.videoPlayerUnloaded)
  }

  protected onInit() {}

  /** 兜底还原：开窗失败等异常路径不会触发 PlayerEvent.close，这里留一手 */
  private pendingRestoreVideoEl: (() => RestoreVideoElResult) | null = null

  protected setPendingRestoreVideoEl(fn: (() => RestoreVideoElResult) | null) {
    this.pendingRestoreVideoEl = fn
  }

  /** 把被搬走的 video 元素还回页面；幂等，重复调用无副作用 */
  restoreWebVideoEl(): RestoreVideoElResult | undefined {
    const fn = this.pendingRestoreVideoEl
    if (!fn) return
    this.pendingRestoreVideoEl = null
    return fn()
  }

  /**return的函数运行是还原videoEl位置和状态 */
  protected initWebVideoPlayerElState(videoEl: HTMLVideoElement) {
    const originParent = videoEl.parentElement
    if (!originParent) {
      console.error('不正常的video标签，没有父元素', videoEl)
      throw Error('不正常的video标签')
    }

    const originInParentIndex = [...originParent.children].findIndex(
        (child) => child == videoEl,
      ),
      /** 记录下一个兄弟元素，比索引更稳，站点插入节点也不会错位 */
      nextElementSibling = videoEl.nextElementSibling,
      hasController = videoEl.controls,
      originStyle = videoEl.getAttribute('style')
    videoEl.controls = false

    attachVideoDiagnostics(videoEl)
    diag('webVideoElState:save', {
      video: describeEl(videoEl),
      parent: describeEl(originParent),
      index: originInParentIndex,
      next: describeEl(nextElementSibling),
    })

    return (): RestoreVideoElResult => {
      videoEl.controls = hasController

      // 站点重建了播放器容器，原位置已经不存在，插进去也是死节点
      if (!originParent.isConnected) {
        diag('webVideoElState:restore-detached', {
          video: describeEl(videoEl),
          parent: describeEl(originParent),
        })
        return 'detached'
      }

      // 容器里已经有站点自己的 video，插回去会变成两个视频
      const occupiedVideo = [...originParent.querySelectorAll('video')].find(
        (el) => el !== videoEl,
      )
      if (occupiedVideo) {
        diag('webVideoElState:restore-occupied', {
          video: describeEl(videoEl),
          occupied: describeEl(occupiedVideo),
          parent: describeEl(originParent),
        })
        return 'occupied'
      }

      let inserted = false
      if (nextElementSibling?.parentElement === originParent) {
        originParent.insertBefore(videoEl, nextElementSibling)
        inserted = true
      }
      if (!inserted) {
        const refNode = originParent.children[originInParentIndex]
        if (refNode && refNode !== videoEl) {
          originParent.insertBefore(videoEl, refNode)
          inserted = true
        }
      }
      if (!inserted) originParent.appendChild(videoEl)

      diag('webVideoElState:restore-ok', {
        video: describeEl(videoEl),
        parent: describeEl(originParent),
        connected: videoEl.isConnected,
      })
      return 'restored'
    }
  }
}
