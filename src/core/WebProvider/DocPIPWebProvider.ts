import { PIP_WINDOW_CONFIG } from '@root/shared/storeKey'
import WebextEvent from '@root/shared/webextEvent'
import configStore, {
  saveConfig,
  updateConfig,
  videoBorderType,
} from '@root/store/config'
import type { NativeWindowOpacityTarget } from '@root/shared/nativeWindowOpacity'
import { NATIVE_WINDOW_TITLE_MARKER } from '@root/shared/nativeWindowOpacity'
import {
  calculateNewDimensions,
  createElement,
  tryCatch,
  wait,
} from '@root/utils'
import onRouteChange from '@root/inject/csUtils/onRouteChange'
import { getDocPIPBorderSize } from '@root/utils/docPIP'
import {
  restoreYoutubeMiniplayer as restoreYoutubeMiniplayerModule,
  startYoutubeMiniplayerGuard,
  suppressYoutubeMiniplayer,
} from '@root/utils/youtubeMiniplayer'
import {
  getBrowserSyncStorage,
  setBrowserSyncStorage,
} from '@root/utils/storage'
import { sendMessage } from 'webext-bridge/content-script'
import { MovePIPAfterOpenType, Position } from '@root/types/config'
import { autorun } from 'mobx'
import { showNativeHostMissingNotice } from '@root/components/NativeHostSettings'
import { HtmlVideoPlayer } from '../VideoPlayer/HtmlVideoPlayer'
import { PlayerEvent } from '../event'
import { attachPIPWindowControls } from './docPIPWindowControls'
import { WebProvider } from '.'

export default class DocPIPWebProvider extends WebProvider {
  declare miniPlayer: HtmlVideoPlayer
  protected override MiniPlayer = HtmlVideoPlayer

  pipWindow?: Window
  private nativeWindowOpacityTargetTitle = ''
  /**开窗瞬间源页标题（Chrome 把它快照给 docPIP 的 OS 窗口标题） */
  private sourcePageTitleSnapshot = ''
  private nativeWindowOpacitySyncTimer:
    ReturnType<typeof setTimeout> | undefined
  private nativeWindowOpacitySyncInFlight = false
  private nativeWindowOpacitySyncPending = false
  private nativeWindowOpacityPendingWindow?: Window

  private youtubeMiniplayerDisabled = false
  private stopYoutubeMiniplayerGuard?: () => void
  /**
   * YouTube 把 <video> 搬出播放器（docPIP replaceVideoEl）后会激活自家 miniplayer：
   * ytp-miniplayer-scrim 盖住原播放器，后续设置菜单点不开 → 字幕抓取链断裂。
   * docPIP 存续期间持续压制；每次现查播放器元素（SPA 切视频可能重建播放器）。
   * 非 YouTube 页面没有该元素，直接 no-op。
   */
  private disableYoutubeMiniplayer() {
    if (suppressYoutubeMiniplayer()) this.youtubeMiniplayerDisabled = true
  }

  /** SPA 切视频会重建播放器，observer 的根节点也要跟着换 */
  private restartYoutubeMiniplayerGuard() {
    this.stopYoutubeMiniplayerGuard?.()
    this.stopYoutubeMiniplayerGuard = startYoutubeMiniplayerGuard()
  }

  private stopMiniplayerGuard() {
    this.stopYoutubeMiniplayerGuard?.()
    this.stopYoutubeMiniplayerGuard = undefined
  }

  private restoreYoutubeMiniplayer() {
    this.stopMiniplayerGuard()
    if (!this.youtubeMiniplayerDisabled) return
    this.youtubeMiniplayerDisabled = false
    restoreYoutubeMiniplayerModule()
  }

  private getNativeWindowOpacityTarget(
    pipWindow: Window,
  ): NativeWindowOpacityTarget {
    // 实测（Edge/Chrome 146+）：pipWindow.document.title 不会传播到 OS 原生窗口；
    // Chrome 快照的是「开窗时刻源页 document.title」——onOpenPlayer 在源页标题
    // 尾部追加 ' - PIP'，所以 docPIP 的 HWND 标题以 ' - PIP' 结尾。
    // host 同时认 marker（老路径）与该后缀快照（+ 类名/最大化/面积护栏）。
    const marker =
      this.nativeWindowOpacityTargetTitle || NATIVE_WINDOW_TITLE_MARKER
    const titles = [marker, this.sourcePageTitleSnapshot].filter(Boolean)
    return {
      title: marker,
      titles,
      bounds: {
        left: pipWindow.screenLeft,
        top: pipWindow.screenTop,
        width: pipWindow.outerWidth,
        height: pipWindow.outerHeight,
      },
    }
  }

  private async flushNativeWindowOpacity() {
    const pipWindow = this.nativeWindowOpacityPendingWindow
    if (!pipWindow) return
    if (this.nativeWindowOpacitySyncInFlight) {
      this.nativeWindowOpacitySyncPending = true
      return
    }

    this.nativeWindowOpacitySyncInFlight = true
    if (!configStore.nativeWindowOpacityEnabled) {
      this.nativeWindowOpacitySyncInFlight = false
      return
    }

    if (!window.__dmmpNativeWindowOpacityAvailable) {
      window.__dmmpNativeWindowOpacityAvailable = await sendMessage(
        WebextEvent.probeNativeWindowOpacity,
        null,
      ).catch(() => false)
      if (!window.__dmmpNativeWindowOpacityAvailable) {
        this.nativeWindowOpacitySyncInFlight = false
        return
      }
    }

    await sendMessage(WebextEvent.setNativeWindowOpacity, {
      ...this.getNativeWindowOpacityTarget(pipWindow),
      opacity: Math.max(5, Math.min(100, configStore.viewportOpacity ?? 100)),
      smoothMs: 120,
    })
      .then((ok) => {
        if (!ok) {
          console.warn(
            '[dmMiniPlayer] native window opacity target not found',
            this.getNativeWindowOpacityTarget(pipWindow),
          )
        }
      })
      .catch(() => undefined)

    this.nativeWindowOpacitySyncInFlight = false
    if (this.nativeWindowOpacitySyncPending) {
      this.nativeWindowOpacitySyncPending = false
      this.syncNativeWindowOpacity(pipWindow)
    }
  }

  private async syncNativeWindowOpacity(pipWindow: Window) {
    this.nativeWindowOpacityPendingWindow = pipWindow
    clearTimeout(this.nativeWindowOpacitySyncTimer)
    this.nativeWindowOpacitySyncTimer = setTimeout(() => {
      this.flushNativeWindowOpacity()
    }, 45)
  }

  private async resetNativeWindowOpacity(pipWindow: Window) {
    if (
      !configStore.nativeWindowOpacityEnabled ||
      !window.__dmmpNativeWindowOpacityAvailable
    ) {
      return
    }

    clearTimeout(this.nativeWindowOpacitySyncTimer)
    await sendMessage(
      WebextEvent.resetNativeWindowOpacity,
      this.getNativeWindowOpacityTarget(pipWindow),
    ).catch(() => undefined)
  }

  private async setNativeMousePassthrough(
    pipWindow: Window,
    enabled = configStore.mousePassthrough,
  ) {
    if (!window.__dmmpNativeWindowOpacityAvailable) {
      window.__dmmpNativeWindowOpacityAvailable = await sendMessage(
        WebextEvent.probeNativeWindowOpacity,
        null,
      ).catch(() => false)
      if (!window.__dmmpNativeWindowOpacityAvailable) return
    }

    await sendMessage(WebextEvent.setNativeMousePassthrough, {
      ...this.getNativeWindowOpacityTarget(pipWindow),
      enabled,
    }).catch(() => undefined)
  }

  override async onOpenPlayer() {
    if (configStore.mousePassthrough || configStore.autoDockPIP) {
      updateConfig({ mousePassthrough: false, autoDockPIP: false })
      saveConfig()
    }

    // 页面标题加 ' - PIP'：Chrome 会把「开窗时刻的源页标题」快照给 docPIP 的
    // OS 窗口标题（实测 pipWindow.document.title 不传播），这个后缀就是 host
    // 识别 docPIP 的依据之一；同时也便于人眼区分标签。
    const title = document.title
    document.title = title + ' - PIP'
    this.sourcePageTitleSnapshot = document.title
    this.nativeWindowOpacityTargetTitle = NATIVE_WINDOW_TITLE_MARKER

    // 获取应该有的docPIP宽高
    const pipWindowConfig = await getBrowserSyncStorage(PIP_WINDOW_CONFIG)
    let width = pipWindowConfig?.width ?? this.webVideo.clientWidth,
      height = pipWindowConfig?.height ?? this.webVideo.clientHeight

    console.log('[docPIP_WH] pipWindowConfig', pipWindowConfig)
    // cw / ch = vw / vh
    const vw = this.webVideo.videoWidth,
      vh = this.webVideo.videoHeight

    switch (configStore.videoNoBorder) {
      // cw = vw / vh * ch
      case videoBorderType.height: {
        width = (vw / vh) * height
        break
      }
      // ch = vh / vw * cw
      case videoBorderType.width: {
        height = (vh / vw) * width
        break
      }
    }

    await sendMessage(WebextEvent.beforeStartPIP, null)
    window.__dmmpNativeWindowOpacityAvailable = await sendMessage(
      WebextEvent.probeNativeWindowOpacity,
      { force: true },
    ).catch(() => false)
    // 先申请画中画窗口，再初始化播放器。
    // 反过来（先搬元素、再申请窗口）在缺少用户激活时会把元素搬到一半就失败，
    // 站点趁这个空档重建播放器，页面就废了。better-picture / PicNPic 都是先开窗后搬。
    console.log('[docPIP_WH] real width height', { width, height })
    let pipWindow: Window
    try {
      pipWindow = await window.documentPictureInPicture.requestWindow({
        width,
        height,
      })
    } catch (error) {
      // 开窗失败：什么都还没动过，恢复标题即可
      document.title = title
      throw error
    }
    this.pipWindow = pipWindow

    this.disableYoutubeMiniplayer()
    const abortOpen: (error: unknown) => never = (error) => {
      this.restoreYoutubeMiniplayer()
      tryCatch(() => pipWindow.close())
      document.title = title
      throw error
    }
    try {
      await this.miniPlayer.init()
    } catch (error) {
      abortOpen(error)
    }
    const playerEl = this.miniPlayer.playerRootEl
    if (!playerEl) {
      console.error('不正常的miniPlayer.init()，没有 playerEl', this.miniPlayer)
      abortOpen(Error('不正常的miniPlayer.init()'))
    }
    // SPA 切视频会重建播放器、miniplayer 模块可能回归：窗开着就持续压制；
    // 注册点放在开窗成功之后，之前失败抛错不留监听
    this.addOnUnloadFn(
      onRouteChange(() => {
        this.disableYoutubeMiniplayer()
        this.restartYoutubeMiniplayerGuard()
      }),
    )
    this.addOnUnloadFn(() => this.stopMiniplayerGuard())
    // pipWindow.document.title 在 Edge/Chrome 146+ 不会传播到 OS 原生窗口标题
    //（Chrome 用开窗时刻源页标题快照），这里设置仅影响 PiP 内部文档；
    // host 侧 marker 精确匹配作为兼容老版本的前缀路径保留。
    pipWindow.document.title = NATIVE_WINDOW_TITLE_MARKER
    this.nativeWindowOpacityTargetTitle = NATIVE_WINDOW_TITLE_MARKER
    await this.syncNativeWindowOpacity(pipWindow)
    const pipWindowControls = attachPIPWindowControls(pipWindow, () => {
      this.syncNativeWindowOpacity(pipWindow)
    })
    const restoreWindowInteractionOnFocus = () => {
      const cancelMousePassthrough = configStore.mousePassthrough
      const cancelAutoDock =
        configStore.autoDockPIP && !pipWindowControls.isPointerInside()
      if (!cancelMousePassthrough && !cancelAutoDock) return

      updateConfig({
        ...(cancelMousePassthrough ? { mousePassthrough: false } : {}),
        ...(cancelAutoDock ? { autoDockPIP: false } : {}),
      })
      saveConfig()
    }
    pipWindow.addEventListener('focus', restoreWindowInteractionOnFocus)

    // 这里await会莫名其妙使webVideo被暂停
    sendMessage(WebextEvent.afterStartPIP, {
      width: pipWindow.innerWidth,
    }).then(async () => {
      await wait(50)
      switch (configStore.movePIPInOpen) {
        case MovePIPAfterOpenType.lastPos: {
          const [borX, borY] = getDocPIPBorderSize(pipWindow)
          console.log('borX, borY', borX, borY)

          let [realWidth, realHeight] = [width + borX, height + borY]

          // 低DPR屏幕到高DPR屏幕需要缩小wh，高到低就不需要😓
          if (
            pipWindowConfig?.pipDPR &&
            pipWindowConfig?.pipDPR > window.devicePixelRatio
          ) {
            realWidth = ~~(realWidth / pipWindowConfig?.pipDPR)
            realHeight = ~~(realHeight / pipWindowConfig?.pipDPR)
          }

          // ! 已经确定是chrome的bug，网页里第二次打开不会按照width和height来设置窗口大小，需要自己调整
          const positionData = {
            width: realWidth,
            height: realHeight,
            docPIPWidth: pipWindow.innerWidth,
            left: pipWindowConfig?.left,
            top: pipWindowConfig?.top,
          }
          console.log('[docPIP_WH] updateDocPIPRect positionData', positionData)
          sendMessage(WebextEvent.updateDocPIPRect, positionData)
          break
        }
        case MovePIPAfterOpenType.custom: {
          const [borX, borY] = getDocPIPBorderSize(pipWindow)
          // ! 已经确定是chrome的bug，第二次打开不会按照width和height来设置窗口大小
          sendMessage(WebextEvent.resizeDocPIP, {
            width: width + borX,
            height: height + borY,
            docPIPWidth: pipWindow.innerWidth,
          })

          this.addOnUnloadFn(
            autorun(() => {
              const [x, y] = (() => {
                switch (configStore.movePIPInOpen_basePos) {
                  case Position['topLeft']:
                    return [0, 0]
                  case Position['topRight']:
                    return [screen.width - width, 0]
                  case Position['bottomLeft']:
                    return [0, screen.height - height]
                  case Position['bottomRight']:
                    return [screen.width - width, screen.height - height]
                }
              })()

              sendMessage(WebextEvent.moveDocPIPPos, {
                docPIPWidth: width,
                x: x + configStore.movePIPInOpen_offsetX,
                y: y + configStore.movePIPInOpen_offsetY,
              })
            }),
          )
          break
        }
      }
    })

    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      // 不透明度滑杆等控件自己处理 ctrl+滚轮（一次 10%），不参与窗口缩放
      const wheelTarget = e.target as Element | null
      if (wheelTarget?.closest?.('.dmmp-opacity-control')) return
      e.preventDefault()
      e.stopPropagation()
      const isUp = e.deltaY < 0

      const {
        outerHeight: height,
        outerWidth: width,
        screenLeft: left,
        screenTop: top,
      } = pipWindow
      const scale = isUp ? 1.03 : 0.97

      // 以 pip 所在屏幕的中心为锚点判定，避免多屏/副屏上锚点算错导致窗口“跳”
      const pipScreen = pipWindow.screen ?? screen
      const screenLeft =
        (pipScreen as Screen & { availLeft?: number }).availLeft ?? 0
      const screenTop =
        (pipScreen as Screen & { availTop?: number }).availTop ?? 0
      const pipCenterX = left + width / 2
      const pipCenterY = top + height / 2
      const x =
        pipCenterX < screenLeft + pipScreen.availWidth / 2 ? 'left' : 'right'
      const y =
        pipCenterY < screenTop + pipScreen.availHeight / 2 ? 'top' : 'bottom'

      const [newWidth, newHeight] = calculateNewDimensions(width, height, scale)

      const docPIPWidth = pipWindow.innerWidth

      switch (`${x}${y}`) {
        case 'lefttop':
          sendMessage(WebextEvent.resizeDocPIP, {
            docPIPWidth,
            height: newHeight,
            width: newWidth,
          })
          break
        case 'righttop': {
          const newLeft = left - (newWidth - width)
          sendMessage(WebextEvent.updateDocPIPRect, {
            docPIPWidth,
            height: newHeight,
            width: newWidth,
            left: newLeft,
          })
          break
        }
        case 'leftbottom': {
          const newTop = top - (newHeight - height)
          sendMessage(WebextEvent.updateDocPIPRect, {
            docPIPWidth,
            height: newHeight,
            width: newWidth,
            top: newTop,
          })
          break
        }
        case 'rightbottom': {
          const newLeft = left - (newWidth - width)
          const newTop = top - (newHeight - height)
          sendMessage(WebextEvent.updateDocPIPRect, {
            docPIPWidth,
            height: newHeight,
            width: newWidth,
            left: newLeft,
            top: newTop,
          })
        }
      }
    }
    pipWindow.addEventListener('wheel', handleWheel, {
      passive: false,
      capture: true,
    })

    // 挂载事件
    pipWindow.addEventListener('pagehide', () => {
      // 保存画中画的大小
      if (!this.isQuickHiding) {
        const [width, height] = [
          pipWindow.innerWidth + configStore.saveWidthOnDocPIPCloseOffset,
          pipWindow.innerHeight + configStore.saveHeightOnDocPIPCloseOffset,
        ]
        const savedPosition = pipWindowControls.getSavedPosition()
        const positionData = {
          height,
          width,
          left: savedPosition.left,
          top: savedPosition.top,
          mainDPR: window.devicePixelRatio,
          pipDPR: pipWindow.devicePixelRatio,
        }
        console.log('[docPIP_WH] save position data', positionData)
        setBrowserSyncStorage(PIP_WINDOW_CONFIG, positionData)
      }
      this.setNativeMousePassthrough(pipWindow, false)
      if (configStore.mousePassthrough || configStore.autoDockPIP) {
        updateConfig({ mousePassthrough: false, autoDockPIP: false })
        saveConfig()
      }
      this.resetNativeWindowOpacity(pipWindow)
      this.emit(PlayerEvent.close)
      pipWindow.removeEventListener('wheel', handleWheel, { capture: true })
      pipWindow.removeEventListener('focus', restoreWindowInteractionOnFocus)
      pipWindowControls.dispose()
      sendMessage(WebextEvent.closePIP, null)
      this.restoreYoutubeMiniplayer()

      // 恢复原始标题
      document.title = title
    })
    pipWindow.addEventListener('resize', () => {
      this.emit(PlayerEvent.resize)
      this.syncNativeWindowOpacity(pipWindow)
      if (configStore.mousePassthrough) {
        this.setNativeMousePassthrough(pipWindow, true)
      }
    })

    this.addOnUnloadFn(
      autorun(() => {
        configStore.viewportOpacity
        configStore.nativeWindowOpacityEnabled
        this.syncNativeWindowOpacity(pipWindow)
      }),
    )
    this.addOnUnloadFn(
      autorun(() => {
        this.setNativeMousePassthrough(pipWindow, configStore.mousePassthrough)
      }),
    )
    this.on(PlayerEvent.close, () => {
      try {
        pipWindow.close()
      } catch (error) {}
    })

    pipWindow.document.body.appendChild(playerEl)
    this.disableYoutubeMiniplayer()
    this.restartYoutubeMiniplayerGuard()
    if (!window.__dmmpNativeWindowOpacityAvailable) {
      showNativeHostMissingNotice(pipWindow)
    }

    // docPIP有自带的样式，需要覆盖掉。根节点保持透明，窗口白化由播放器伪透明底图兜底。
    const docPIPRootStyle = createElement('style', {
      innerHTML: `html,
body{
  margin: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent !important;
  color-scheme: dark;
}
video{
  width: 100%;
  height: 100%;
}
canvas{
  position: fixed;
  top: 0;
  left: 0;
  z-index: 10;
  width: 100%;
  pointer-events: none;
}`,
    })
    playerEl.appendChild(docPIPRootStyle)

    const keepAlive = setInterval(() => {
      sendMessage(WebextEvent.keepAlive, null)
    }, 1000)
    this.addOnUnloadFn(() => {
      clearInterval(keepAlive)
    })
  }

  override close(): void {
    this.pipWindow?.close?.()
  }
}
