import { dq, dq1, throttle } from '@root/utils'
import { HtmlDanmakuProvider } from '@root/core/WebProvider'
import { PlayerEvent } from '@root/core/event'
import { SideSwitcher } from '@root/core/SideSwitcher'
import { t } from '@root/utils/i18n'
import { VideoItem } from '@root/components/VideoPlayer/Side'
import configStore from '@root/store/config'
import YoutubePreviewManager from './PreviewManager'
import YoutubeSubtitleManager from './SubtitleManager'

const getIframe = () => dq1<HTMLIFrameElement>('.ytd-live-chat-frame')
const getLiveClass = () => dq1<HTMLDivElement>('.ytp-live')
const isLive = () =>
  configStore.useIframeToDetectIsLiveOnYoutube
    ? !!getIframe()
    : !!getLiveClass()
export default class YoutubeProvider extends HtmlDanmakuProvider {
  /** 上次抓过字幕的 watchId（?v=）：SPA 切视频常复用同一个 <video> 元素 */
  private lastSubtitleVideoId: string | null | undefined
  private subtitleUpdateRetryTimer?: ReturnType<typeof setTimeout>
  private subtitleUpdateRetries = 0
  private sideListEl?: Element
  private sideListObserver?: MutationObserver

  override onInit() {
    super.onInit()
    this.isLive = isLive()

    // 基类 init() 刚塞了一个默认实例，这里换成 YouTube 专用实现，
    // 旧的必须先卸，否则每次开播放器都多留一份监听和定时器
    this.subtitleManager?.unload()
    this.subtitleManager = new YoutubeSubtitleManager()
    this.sideSwitcher = new SideSwitcher()
    if (!this.isLive) {
      this.videoPreviewManager = new YoutubePreviewManager()
    }
  }

  override async onPlayerInitd() {
    this.initSideSwitcherData()
    this.update()
    this.watchSideList()

    this.addOnUnloadFn(
      this.on2(PlayerEvent.videoSrcChanged, () => {
        this.update()
        this.initSideSwitcherData()
        this.watchSideList()
      }),
    )
    this.addOnUnloadFn(() => {
      this.sideListObserver?.disconnect()
      clearTimeout(this.subtitleUpdateRetryTimer)
    })
  }

  /** Side list DOM can show up after the video src changes. Not a history listener. */
  private watchSideList() {
    const listDom = dq1('ytd-watch-next-secondary-results-renderer')
    if (!listDom || listDom === this.sideListEl) return
    this.sideListObserver?.disconnect()
    this.sideListEl = listDom
    const initSideSwitcherData = throttle(() => {
      this.initSideSwitcherData()
    }, 500)
    const ob = new MutationObserver(() => {
      initSideSwitcherData()
    })
    ob.observe(listDom, { attributes: true })
    this.sideListObserver = ob
  }

  update() {
    // 同一 <video> 元素在切视频时会被复用：不能只看 initd，必须区分视频。
    // watchId 变了（?v= 参数）或 video 元素换了 → 重抓；否则 sidebar 之类
    // 的抖动进来也是 no-op。
    // subtitleItems 为空说明上次抓取没产出（链条中断/菜单没点开）：即使 watchId
    // 没变也要重抓，否则切视频一次失败就永久无字幕，只能重启扩展恢复。
    const id = new URLSearchParams(location.search).get('v')
    const sameVideo =
      this.subtitleManager.initd &&
      this.subtitleManager.video === this.webVideo &&
      this.lastSubtitleVideoId !== undefined &&
      this.lastSubtitleVideoId === id &&
      this.subtitleManager.subtitleItems.length > 0
    if (sameVideo) return
    // 上一轮抓取链还在跑：此时 init() 会被静默丢弃。绝不能先消费
    // lastSubtitleVideoId（否则丢弃后守卫永久放行失败），稍后重试。
    if (this.subtitleManager.initing) {
      if (this.subtitleUpdateRetries++ < 5) {
        clearTimeout(this.subtitleUpdateRetryTimer)
        this.subtitleUpdateRetryTimer = setTimeout(() => this.update(), 1200)
      }
      return
    }
    this.subtitleUpdateRetries = 0
    this.lastSubtitleVideoId = id
    this.subtitleManager.init(this.webVideo)
    if (this.videoPreviewManager) {
      this.videoPreviewManager.init(this.webVideo)
    }
  }

  getObserveHtmlDanmakuConfig() {
    return {
      container: dq1<HTMLElement>(
        '#items.yt-live-chat-item-list-renderer',
        getIframe()?.contentDocument,
      )!,
      child: 'yt-live-chat-text-message-renderer',
      text: '#message',
    }
  }
  getDanmakuSenderConfig() {
    const dqTar = getIframe()?.contentDocument
    return {
      webTextInput: dq1<HTMLInputElement>(
        '#input.yt-live-chat-text-input-field-renderer',
        dqTar,
      ),
      webSendButton: dq1(
        '.yt-live-chat-message-input-renderer .yt-spec-button-shape-next',
        dqTar,
      ),
    }
  }

  async initSideSwitcherData() {
    if (!this.sideSwitcher) {
      console.error('已经被unload了', this)
      throw Error('已经被unload了')
    }

    const playListItems: VideoItem[] = dq(
      'ytd-playlist-panel-video-renderer',
    ).map((el) => {
      const title = (dq1('#video-title', el)?.textContent ?? '').trim()
      return {
        el,
        link: '',
        linkEl: dq1('a', el)!,
        title,
        isActive: el.hasAttribute('selected'),
        cover: dq1<HTMLImageElement>('.ytd-thumbnail img', el)?.src,
        duration:
          dq1('.ytd-thumbnail-overlay-time-status-renderer', el)?.textContent ??
          '',
      }
    })

    const recommendedListItems: VideoItem[] = dq(
      'ytd-compact-video-renderer',
    ).map((el) => {
      const title = (dq1('#video-title', el)?.textContent ?? '').trim()
      return {
        el,
        link: '',
        linkEl: dq1('a', el)!,
        title,
        cover: dq1<HTMLImageElement>('.ytd-thumbnail img', el)?.src,
        user: dq1('.ytd-channel-name', el)?.textContent?.trim() ?? '',
        duration:
          dq1('.ytd-thumbnail-overlay-time-status-renderer', el)?.textContent ??
          '',
      }
    })

    // console.log('data', playListItems, recommendedListItems)
    this.sideSwitcher.init([
      {
        category: t('vp.playList'),
        items: playListItems,
        mainList: true,
      },
      {
        category: t('vp.recommendedList'),
        items: recommendedListItems,
      },
    ])
  }
}
