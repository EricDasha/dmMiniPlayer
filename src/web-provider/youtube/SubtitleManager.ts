import SubtitleDomCaptureManager from '@root/core/SubtitleManager/SubtitleDomCaptureManager'
import type { SubtitleItem } from '@root/core/SubtitleManager/types'
import { dq1, tryCatch } from '@root/utils'
import { suppressYoutubeMiniplayer } from '@root/utils/youtubeMiniplayer'
import { ExtractPromise } from '@root/utils/typeUtils'
import { runInAction } from 'mobx'
import {
  captionTrackLabel,
  getCaptionRows,
  getCaptionTracks,
  sleep,
} from './timedText'
import { getVideoInfo } from './utils'

const SETTINGS_BUTTON = '[data-tooltip-target-id="ytp-settings-button"]'
const SETTINGS_MENU = '.ytp-popup.ytp-settings-menu'

// 字幕菜单项多语言匹配：英文/简繁中文/日韩/欧洲主要语言。
// 按位置 nth-last-child 选菜单项太脆：菜单项数量随 HD 徽章、环境模式、
// 实验开关变化，切到画质子菜单再读回来的「字幕」就是画质选项——后续
// el.click() 会真改画质（ytp-hd-quality-badge 里的选项被破坏）
const SUBTITLE_MENU_RE =
  /subtitle|subtitl|subtitul|subtitr|subtitel|untertitel|sous[-\s]?titr|legend|字幕|字幕|자막|\bcc\b/i

function findSubtitleMenuItem(): Element | null | undefined {
  const menu = dq1(SETTINGS_MENU)
  if (!menu || menu.getClientRects().length === 0) return null
  const items = [...menu.querySelectorAll('.ytp-menuitem')]
  return (
    items.find((item) => {
      const label =
        item.querySelector('.ytp-menuitem-label')?.textContent ??
        item.getAttribute('aria-label') ??
        ''
      return SUBTITLE_MENU_RE.test(label)
    }) ?? null
  )
}

/**菜单还开着才返回设置按钮去点掉它；已关闭就返回 null 直接跳过 */
function findSettingsButtonToClose(): Element | null | undefined {
  const menu = dq1(SETTINGS_MENU)
  if (!menu || menu.getClientRects().length === 0) return null
  return dq1(SETTINGS_BUTTON)
}

/** 轨道列表 → 字幕选项；重名轨道加序号，否则选中项对不上 */
function buildSubtitleItems(
  video?: HTMLVideoElement | null,
): SubtitleItem[] {
  const seen = new Map<string, number>()
  return getCaptionTracks(video).map((track) => {
    const base = captionTrackLabel(track)
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return {
      label: count > 1 ? `${base} (${count})` : base,
      value: track.baseUrl,
    }
  })
}

export default class YoutubeSubtitleManager extends SubtitleDomCaptureManager {
  /**
   * 字幕来源：true = 轨道数据（timedtext），false = 播放器菜单 + DOM 抓取。
   * 默认走数据源——docPIP 里站点样式表没搬过去，rollup 字幕会停止改写，
   * DOM 抓取在那种场景下必然卡住一句话。
   */
  private useTimedText = false

  /** 是否已经为了拿到 pot 地址而走过一次「先开 YouTube 字幕再切回数据源」 */
  private potRetryUsed = false

  /**
   * 只有 docPIP 把 <video> 搬出播放器时才压制 YouTube miniplayer。
   * 普通 watch 页的 miniplayer 是用户自己的功能，不能因为抓字幕顺手卸掉。
   */
  private suppressMiniplayerIfDetached() {
    const pipOpen = !!window.documentPictureInPicture?.window
    const videoDetached =
      !!this.video && !this.video.closest('.html5-video-player')
    if (!pipOpen && !videoDetached) return
    suppressYoutubeMiniplayer()
  }

  override async onInit() {
    this.suppressMiniplayerIfDetached()
    try {
      const items = buildSubtitleItems(this.video)
      if (items.length) {
        this.useTimedText = true
        runInAction(() => {
          this.subtitleItems = items
        })
        return
      }
      // 拿不到轨道数据（老视频/接口变动）→ 走原来的 DOM 抓取
      this.useTimedText = false
      await super.onInit()
    } finally {
      this.suppressMiniplayerIfDetached()
    }
  }

  override async loadSubtitle(value: string) {
    try {
      const rows = await getCaptionRows(value, this.video)
      console.log(`[dm] youtube 字幕轨道：${rows.length} 行`)
      return rows
    } catch (err) {
      console.warn('[dm] youtube 字幕轨道读取失败', err)
      throw err
    }
  }

  /** 轨道表晚到（弱网 / 播放器刚初始化）时补一次：拿到了就切回数据源 */
  private trySwitchToTimedText() {
    const items = buildSubtitleItems(this.video)
    if (!items.length) return
    this.useTimedText = true
    runInAction(() => {
      this.subtitleItems = items
      // 之前从 DOM 菜单里挑的 label 未必还在，挑一个能用的顶上
      if (!items.find((item) => item.label === this.nowSubtitleItemsLabel)) {
        this.nowSubtitleItemsLabel = items[0].label
      }
    })
  }

  /**
   * 数据源拿不到时先走一遍 DOM 链：点开 YouTube 自己的字幕，它才会发出
   * 带 pot 的 timedtext 请求；等它发完再切回数据源。只补一次，避免来回切。
   */
  private async wakeCaptionsThenRetry() {
    if (this.potRetryUsed) return
    this.potRetryUsed = true
    await sleep(1500)
    const items = buildSubtitleItems(this.video)
    if (!items.length) return
    const target =
      items.find((item) => item.label === this.nowSubtitleItemsLabel) ?? items[0]
    runInAction(() => {
      this.useTimedText = true
      this.subtitleItems = items
      this.nowSubtitleItemsLabel = target.label
    })
    if (!(await this.loadAndMountSubtitle())) {
      // 还是不行就老实待在 DOM 模式
      this.useTimedText = false
    }
  }

  override async autoloadSubtitle() {
    // 选中字幕后会再点一次菜单项让 YouTube 渲染字幕，同样可能唤醒 miniplayer
    this.suppressMiniplayerIfDetached()
    try {
      if (!this.useTimedText) this.trySwitchToTimedText()

      if (this.useTimedText) {
        if (await this.loadAndMountSubtitle()) return

        // 弱网下第一次拿不到很常见：等一拍重试，仍失败才退回 DOM 抓取
        await sleep(1200)
        if (await this.loadAndMountSubtitle()) return

        // 数据源彻底没拿到：退回 DOM 抓取，
        // 换 label 会触发一次 autorun 重跑，由那次走 DOM 路径完成挂载
        this.useTimedText = false
        await super.onInit()
        const first = this.subtitleItems[0]
        if (!first) return
        runInAction(() => {
          this.nowSubtitleItemsLabel = first.label
        })
        // DOM 链已经让 YouTube 去请求字幕了，等它发完再试一次数据源
        void this.wakeCaptionsThenRetry()
        return
      }
      await super.autoloadSubtitle()
    } finally {
      this.suppressMiniplayerIfDetached()
    }
  }

  override async getConfig(): ExtractPromise<
    ReturnType<SubtitleDomCaptureManager['getConfig']>
  > {
    const [error, hasSubtitle] = await tryCatch(
      async () =>
        !!(await getVideoInfo(this.video)).captions
          .playerCaptionsTracklistRenderer.captionTracks,
    )

    if (!hasSubtitle || error) return []

    return [
      {
        type: 'event',
        event: new MouseEvent('mousemove', { bubbles: true }),
        targetEl: '.html5-video-player',
      },
      {
        type: 'event',
        event: new MouseEvent('click', { bubbles: true }),
        targetEl: SETTINGS_BUTTON,
        wait: 300,
        required: true,
      },
      {
        type: 'event',
        event: new MouseEvent('click', { bubbles: true }),
        targetEl: findSubtitleMenuItem,
        wait: 400,
        required: true,
      },
      {
        type: 'subtitleElList',
        container: '.ytp-panel-menu',
        isActive: '[aria-checked="false"]',
        filter(list) {
          const [l1, ...rlist] = list
          return rlist
        },
      },
      {
        type: 'subtitleDom',
        targetEls: [
          {
            container: '.ytp-caption-window-container',
            el: '.caption-window.ytp-caption-window-bottom',
          },
        ],
      },
      // 收尾：只关还开着的菜单。不再对 document.body 派发 (0,0) 点击——
      // 旧写法坐标固定 (0,0)，正好是 masthead/logo 区，误触 ytd-logo 回主页
      {
        type: 'event',
        event: new MouseEvent('click', { bubbles: true }),
        targetEl: findSettingsButtonToClose,
        timeout: 0,
        alwaysRun: true,
      },
    ]
  }
}
