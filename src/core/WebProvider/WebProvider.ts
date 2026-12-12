import { onMessage, sendMessage } from 'webext-bridge/content-script'
import configStore from '@root/store/config'
import {
  createElement,
  dispatchClick,
  dq,
  dqShadowAll,
  getDeepPrototype,
  tryCatch,
  wait,
} from '@root/utils'
import { diag } from '@root/utils/diag'
import EventSwitcher from '@root/utils/EventSwitcher'
import playerConfig from '@root/store/playerConfig'
import { checkIsLive } from '@root/utils/video'
import { SettingDanmakuEngine } from '@root/store/config/danmaku'
import WebextEvent from '@root/shared/webextEvent'
import { DocPIPRenderType, Position } from '@root/types/config'
import {
  CanvasDanmakuEngine,
  DanmakuEngine,
  HtmlDanmakuEngine,
} from '../danmaku/DanmakuEngine'
import SubtitleManager from '../SubtitleManager'
import VideoPlayerBase, {
  ExtendComponent,
} from '../VideoPlayer/VideoPlayerBase'
import DanmakuSender from '../danmaku/DanmakuSender'
import { EventBus, PlayerEvent } from '../event'
import { SideSwitcher } from '../SideSwitcher'
import IronKinokoEngine from '../danmaku/DanmakuEngine/IronKinoko/IronKinokoEngine'
import VideoPreviewManager from '../VideoPreviewManager'
import { CanvasPIPWebProvider, DocPIPWebProvider, ReplacerWebProvider } from '.'

// ? 不知道为什么不能集中一起放这里，而且放这里是3个empty😅
// const FEAT_PROVIDER_LIST = [
//   DocPIPWebProvider,
//   CanvasPIPWebProvider,
//   ReplacerWebProvider,
// ]

export default abstract class WebProvider
  extends EventBus
  implements ExtendComponent
{
  // videoChanger: VideoChanger
  subtitleManager!: SubtitleManager
  danmakuEngine?: DanmakuEngine
  danmakuSender?: DanmakuSender
  sideSwitcher?: SideSwitcher
  videoPreviewManager?: VideoPreviewManager
  isLive?: boolean
  active = false
  isQuickHiding = false
  doNotUsePauseInCloseConfig = false

  private _webVideo?: HTMLVideoElement
  get webVideo() {
    if (!this._webVideo)
      throw new Error('webVideo还没初始化，请用openPlayer()后再调用')
    return this._webVideo
  }
  set webVideo(v: HTMLVideoElement) {
    this._webVideo = v
  }

  miniPlayer!: VideoPlayerBase
  protected MiniPlayer!: typeof VideoPlayerBase

  constructor() {
    super()
    if (
      [DocPIPWebProvider, CanvasPIPWebProvider, ReplacerWebProvider].includes(
        Object.getPrototypeOf(this).constructor,
      )
    )
      return this

    const provider = (() => {
      if (
        (playerConfig.forceDocPIPRenderType ||
          configStore.docPIP_renderType) === DocPIPRenderType.replaceWebVideoDom
      )
        return new ReplacerWebProvider()
      if (configStore.useDocPIP) return new DocPIPWebProvider()
      return new CanvasPIPWebProvider()
    })()

    const rootPrototype =
      getDeepPrototype(this, DocPIPWebProvider) ||
      getDeepPrototype(this, CanvasPIPWebProvider) ||
      getDeepPrototype(this, ReplacerWebProvider) ||
      getDeepPrototype(this, WebProvider)
    Object.setPrototypeOf(rootPrototype, provider)
    return this
  }

  init() {
    this.danmakuEngine = (() => {
      if (configStore.useHtmlDanmaku && configStore.useDocPIP) {
        if (configStore.htmlDanmakuEngine === SettingDanmakuEngine.IronKinoko)
          return new IronKinokoEngine()
        return new HtmlDanmakuEngine()
      }
      return new CanvasDanmakuEngine()
    })()

    // 换新实例前先卸掉旧的：每开一次播放器 init() 都会走到这里，
    // 旧的不过期就会带着自己的定时器和 video 监听一直跑下去
    this.subtitleManager?.unload()
    this.subtitleManager = new SubtitleManager()

    this.onInit()
    this.active = true
  }
  onInit(): void {}

  /**播放器初始化完毕后触发 */
  onPlayerInitd(): void {}

  protected onUnloadFn: (() => void)[] = []
  protected addOnUnloadFn(fn: () => void) {
    this.onUnloadFn.push(fn)
  }
  unload() {
    console.log('WebProvider unload')
    this.subtitleManager?.unload()
    this.onUnload()
    this.onUnloadFn.forEach((fn) => fn())
    this.onUnloadFn.length = 0
    setTimeout(() => {
      this.active = false
    }, 0)
  }
  onUnload() {
    this.isQuickHiding = false
  }

  /**打开播放器 */
  async openPlayer(props?: { videoEl?: HTMLVideoElement }) {
    this.init()
    this.webVideo = props?.videoEl ?? this.getVideoEl()
    this.injectVideoEventsListener(this.webVideo)
    this.bindCommandsEvent()
    this.isLive ??= checkIsLive(this.webVideo)

    const MiniPlayer = (Object.getPrototypeOf(this) as WebProvider).MiniPlayer
    this.miniPlayer = new MiniPlayer({
      webVideoEl: this.webVideo,
      danmakuEngine: this.danmakuEngine,
      subtitleManager: this.subtitleManager,
      danmakuSender: this.danmakuSender,
      sideSwitcher: this.sideSwitcher,
      videoPreviewManager: this.videoPreviewManager,
      isLive: !!this.isLive,
    })

    const unListenVideoChanged = this.on2(
      PlayerEvent.webVideoChanged,
      (newVideoEl) => {
        this.webVideo = newVideoEl
      },
    )

    try {
      await this.onOpenPlayer()
      await this.onPlayerInitd()
    } catch (error) {
      // 开窗失败时 video 元素已经被搬进播放器容器，不还回去页面就只剩音频没有画面
      const restoreResult = this.miniPlayer.restoreWebVideoEl()
      diag('openPlayer:failed', {
        message: String((error as Error)?.message ?? error),
        restoreResult,
      })
      throw error
    }

    // 记录开窗后「页面里还有没有自己的 video」——用来判断站点是否偷偷重建了播放器
    const snapshot = (tag: string) => {
      const pipDoc = window.documentPictureInPicture?.window?.document
      const pageVideos = [...document.querySelectorAll('video')]
      const pipVideos = pipDoc ? [...pipDoc.querySelectorAll('video')] : []
      diag(`video:snapshot:${tag}`, {
        pageCount: pageVideos.length,
        pipCount: pipVideos.length,
        pagePlaying: pageVideos.filter((v) => !v.paused).length,
        pipPlaying: pipVideos.filter((v) => !v.paused).length,
        heldInPage: pageVideos.includes(this.webVideo),
      })
    }
    snapshot('open')
    setTimeout(() => snapshot('open+2s'), 2000)

    diag('player:open-ok', { url: location.href })
    sendMessage('PIP-active', { name: 'PIP-active' })

    this.miniPlayer.on(PlayerEvent.close, () => {
      this.unload()
      if (
        configStore.pauseInClose_video &&
        !this.doNotUsePauseInCloseConfig &&
        document.visibilityState === 'hidden'
      ) {
        const video = this.webVideo
        if (!this.isLive) {
          video.pause()
        }
      }

      this.offAll()

      unListenVideoChanged()
      playerConfig.clear()
    })
  }

  eventSwitcher?: EventSwitcher<HTMLVideoElement>
  // 注入video事件监听器
  injectVideoEventsListener(videoEl: HTMLVideoElement) {
    const eventSwitcher = new EventSwitcher(videoEl)
    this.eventSwitcher = eventSwitcher

    this.onUnloadFn.push(
      ...[
        this.on2(PlayerEvent.longTabPlaybackRate, () => {
          eventSwitcher.disable('seeking')
          eventSwitcher.disable('seeked')
        }),
        this.on2(PlayerEvent.longTabPlaybackRateEnd, () => {
          setTimeout(() => {
            eventSwitcher.enable('seeking')
            eventSwitcher.enable('seeked')
          }, 0)
        }),
        eventSwitcher.unload,
      ],
    )
  }

  /**获取视频 */
  getVideoEl(document = window.document): HTMLVideoElement {
    const videos = [
      ...dq('video', document),
      ...dqShadowAll('video', document),
      ...dq('iframe', document)
        .map((iframe) => {
          try {
            return Array.from(
              iframe.contentWindow?.document.querySelectorAll('video') ?? [],
            )
          } catch (error) {
            return null
          }
        })
        .filter((v) => !!v)
        .flat(),
    ]

    if (!videos.length)
      throw Error('页面中不存在video，或者video在不支持的非同源iframe中')
    const targetVideo = videos.reduce((tar, now) => {
      if (tar.clientHeight < now.clientHeight) return now
      return tar
    }, videos[0])

    return targetVideo
  }

  onOpenPlayer(): Promise<void> | void {}

  bindCommandsEvent() {
    let lastX = 0,
      lastY = 0,
      lastW = 0,
      lastH = 0,
      lastIsPause = false,
      coverDom = createElement('div', {
        style: {
          position: 'fixed',
          left: 0,
          top: 0,
          width: '100%',
          height: '100%',
          zIndex: 9999999999,
          backgroundColor: 'black',
        },
      })

    this.addOnUnloadFn(
      onMessage('PIP-action', async (req) => {
        console.log('PIP-action', req)
        if (!this.miniPlayer || !this.webVideo) return
        const videoEl = this.webVideo
        switch ((req?.data as any)?.body) {
          case 'back': {
            videoEl.currentTime -= 5
            break
          }
          case 'forward': {
            videoEl.currentTime += 5
            break
          }
          case 'pause/play': {
            videoEl.paused ? videoEl.play() : videoEl.pause()
            break
          }
          case 'hide': {
            // 禁止裸 body.click()：合成 click 默认坐标 (0,0)，正好落在
            // masthead/ytd-logo 区，极易误触回主页。用视口中心坐标派发
            dispatchClick(document.body)
            if (document.pictureInPictureElement)
              document.exitPictureInPicture()
            if (window.documentPictureInPicture?.window) {
              window.documentPictureInPicture.window.close()
            }
            // TODO 显示的提示
            // document.pictureInPictureElement
            //   ? document.exitPictureInPicture()
            //   : this.startPIPPlay({
            //       onNeedUserClick: () => {
            //         sendToBackground({ name: 'PIP-need-click-notifications' })
            //       },
            //     })
            break
          }
          case 'playbackRate': {
            videoEl.playbackRate == 1
              ? (videoEl.playbackRate = configStore.playbackRate)
              : (videoEl.playbackRate = 1)
            break
          }
          case 'quickHideToggle': {
            if (!window.documentPictureInPicture?.window) return
            sendMessage(WebextEvent.minimizeToggleDocPIP, {
              docPIPWidth: window.documentPictureInPicture.window.innerWidth,
            })
            // !不能完全隐藏，只能通过其他方式隐藏 Error: Invalid value for bounds. Bounds must be at least 50% within visible screen space.
            // const docWin = window.documentPictureInPicture.window
            // if (this.isQuickHiding) {
            //   docWin.document.body.removeChild(coverDom)
            //   docWin.resizeTo(lastW, lastH)
            //   if (!lastIsPause) {
            //     videoEl.play()
            //   }

            //   await wait(10)
            //   await sendMessage(WebextEvent.moveDocPIPPos, {
            //     x: lastX,
            //     y: lastY,
            //     docPIPWidth: docWin.innerWidth,
            //   })
            //   this.isQuickHiding = false
            // } else {
            //   lastX = docWin.screenLeft
            //   lastY = docWin.screenTop
            //   lastW = docWin.outerWidth
            //   lastH = docWin.outerHeight
            //   lastIsPause = videoEl.paused

            //   this.webVideo.pause()
            //   docWin.document.body.appendChild(coverDom)
            //   const screen = docWin.screen

            //   const minWidth = 240,
            //     minHeight = 52
            //   const [left, top] = (() => {
            //     switch (configStore.quickHide_pos) {
            //       case Position.topLeft:
            //         return [0, 0]
            //       case Position.topRight:
            //         return [screen.width - minWidth, 0]
            //       case Position.bottomLeft:
            //         return [0, screen.height - minHeight]
            //       case Position.bottomRight:
            //         return [screen.width - minWidth, screen.height - minHeight]
            //     }
            //   })()

            //   await sendMessage(WebextEvent.updateDocPIPRect, {
            //     left,
            //     top,
            //     width: minWidth,
            //     height: minHeight,
            //     docPIPWidth: docWin.innerWidth,
            //   })
            //   this.isQuickHiding = true
            // }
            break
          }
        }
      }),
    )
  }

  close() {}
}
