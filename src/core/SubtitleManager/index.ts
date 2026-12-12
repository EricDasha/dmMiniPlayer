import {
  addEventListener,
  enumArray,
  readTextFromFile,
  tryCatch,
} from '@root/utils'
import Events2 from '@root/utils/Events2'
import { autorun, makeObservable, observable, runInAction } from 'mobx'
import { ERROR_MSG } from '@root/shared/errorMsg'
import toast from 'react-hot-toast'
import { getNowLang, t } from '@root/utils/i18n'
import { diag } from '@root/utils/diag'
import { bingTranslate, googleTranslate } from '@root/utils/translate'
import { PlayerComponent } from '../types'
import assParser from './subtitleParser/ass'
import srtParser from './subtitleParser/srt'
import type { SubtitleItem, SubtitleManagerEvents, SubtitleRow } from './types'

export const TranslateMode = enumArray(['none', 'single', 'double'] as const)
export const TranslateService = enumArray([
  'Google',
  'Bing',
  /*  'AI' */
] as const)

class SubtitleManager extends Events2<SubtitleManagerEvents> {
  initd = false
  subtitleItems: SubtitleItem[] = []

  video?: HTMLVideoElement
  private subtitleCache = new Map<string, { rows: SubtitleRow[] }>()
  /**正在使用的字幕rows */
  rows: SubtitleRow[] = []
  rowIndex = 0
  activeRows = new Set<SubtitleRow>()
  activeSubtitleLabel: string = ''
  showSubtitle = false
  translateMode: keyof typeof TranslateMode = TranslateMode.none
  translateService: keyof typeof TranslateService = TranslateService.Google

  nowSubtitleItemsLabel: string = ''

  protected onUnloadFn: (() => void)[] = []
  protected addOnUnloadFn(fn: () => void) {
    this.onUnloadFn.push(fn)
  }

  /**停止监听所有video事件 */
  private videoUnListen = () => {}

  /** 存活的实例数：每多一个就多一套定时器和监听，仅用于诊断排查 */
  static liveCount = 0
  private unloaded = false

  constructor() {
    super()
    SubtitleManager.liveCount++
    // makover(this, { video: false, activeRows: false })
    makeObservable(this, {
      subtitleItems: observable,
      rowIndex: observable,
      // activeRows: observable,
      activeSubtitleLabel: observable,
      showSubtitle: true,
      translateMode: true,
      nowSubtitleItemsLabel: true,
      translateService: true,
    })

    this.addOnUnloadFn(
      autorun(() => {
        this.autoloadSubtitle()
      }),
    )
  }

  /**抓取链进行中：此时调 init() 会被直接丢弃，调用方需自行决定重试 */
  initing = false
  async init(video: HTMLVideoElement) {
    if (this.initing) return
    // console.trace('init subtitleManager')
    this.reset()
    this.video = video

    this.initing = true
    const [err] = await tryCatch(async () => this.onInit())
    this.initing = false
    if (err) {
      toast.error(t('error.subtitleLoad'))
    }
    this.initd = true
  }
  onInit() {}
  /**抓取链未跑完/失败后的补抓：复用当前 video，返回是否拿到了字幕列表 */
  async reinit(): Promise<boolean> {
    if (this.initing || !this.video) return false
    await this.init(this.video)
    return this.subtitleItems.length > 0
  }
  unload() {
    if (!this.unloaded) {
      this.unloaded = true
      SubtitleManager.liveCount--
    }
    this.reset()
    this.onUnload()
    this.onUnloadFn.forEach((fn) => fn())
    this.offAll()
  }
  onUnload() {}

  // addSubtitle(label: string, rows: SubtitleRow[]) {
  //   this.subtitleItems.push({ label, value: label })
  //   this.subtitleCache.set(label, { rows })
  // }

  async addFileSubtitle(file: File) {
    const label = file.name
    const cacheKey = `custom-${label}`

    // 如果已緩存，直接重新掛載
    if (this.subtitleCache.has(cacheKey)) {
      if (!this.subtitleItems.find((item) => item.label === label)) {
        this.subtitleItems.push({ label, value: label })
      }
      this.useSubtitle(label)
      return
    }

    const fileType = (label.split('.').pop() ?? '').toLowerCase()
    let rows: SubtitleRow[] = []
    switch (fileType) {
      case 'srt': {
        const text = await readTextFromFile(file)
        rows = srtParser(text)
        break
      }
      case 'ass': {
        const text = await readTextFromFile(file)
        rows = assParser(text)
        break
      }
      default: {
        toast.error('Unsupported subtitle file. Only support .srt .ass')
        return
      }
    }
    console.log('解析后的rows', rows)

    this.subtitleItems.push({ label, value: label })
    this.subtitleCache.set(cacheKey, { rows })
    this.useSubtitle(label)
  }

  /**
   * 数据源模式（timedtext/接口/本地文件）真正挂时间轴扫描的入口。
   * 站点 DOM 抓取模式下 listenVideoEvents 被覆写成空实现，那条路走的是
   * MutationObserver，不需要 rows 扫描；两套模式共用的地方调这个。
   */
  protected listenRowsByVideo(video = this.video) {
    if (!video) throw Error(ERROR_MSG.unInitVideoEl)

    // 先清理旧监听，防重复绑定
    this.videoUnListen()
    diag('subtitle:subscribe', {
      live: SubtitleManager.liveCount,
      rows: this.rows.length,
      connected: video.isConnected,
    })

    const activeRowEndTimes = new Map<SubtitleRow, number>()

    /**
     * 当前时间点该显示哪一行：二分找最后一个 startTime <= time 的行，
     * 再从它往回看几行，取仍然覆盖 time 的那一行。
     *
     * 这里不再用「行号游标」逐行推进——游标是单向的，一旦某次 tick 晚到或
     * 重复触发，被越过的行就永远补不回来，屏幕上表现为整句消失。
     * 每次按当前时间重新算，重复调用是幂等的，也不怕重叠行。
     */
    const findRowAt = (time: number) => {
      const rows = this.rows
      let lo = 0
      let hi = rows.length - 1
      let idx = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (rows[mid].startTime <= time) {
          idx = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      for (let i = idx; i >= 0 && i > idx - 8; i--) {
        const row = rows[i]
        if (row.startTime <= time && row.endTime > time) {
          return row
        }
      }
      return undefined
    }

    let lastTickTime: number | undefined

    const handleTimeUpdate = () => {
      const cTime = video.currentTime

      // 自查：两次 tick 之间整行被跨过，说明采样晚了（日志里能直接看到漏了几行）
      if (lastTickTime !== undefined && cTime - lastTickTime > 0.4) {
        let skipped = 0
        for (const row of this.rows) {
          if (row.startTime >= lastTickTime && row.endTime <= cTime) skipped++
        }
        if (skipped > 0) {
          console.log(
            `[dm] 字幕跳句 ${skipped} 行 @ ${lastTickTime.toFixed(2)} → ${cTime.toFixed(2)}`,
          )
          diag('subtitle:skip', {
            skipped,
            from: +lastTickTime.toFixed(2),
            to: +cTime.toFixed(2),
          })
        }
        if (cTime - lastTickTime > 1) {
          diag('subtitle:tick-gap', { gap: +(cTime - lastTickTime).toFixed(2) })
        }
      }
      lastTickTime = cTime

      const current = findRowAt(cTime)

      // 只留下当前这一行，其余收掉
      for (const [row] of activeRowEndTimes) {
        if (row === current) continue
        this.emit('row-leave', row)
        this.activeRows.delete(row)
        activeRowEndTimes.delete(row)
      }

      if (current && !activeRowEndTimes.has(current)) {
        const drift = cTime - current.startTime
        if (drift > 0.8) {
          diag('subtitle:late', {
            drift: +drift.toFixed(2),
            start: +current.startTime.toFixed(2),
            t: +cTime.toFixed(2),
          })
        }
        this.emit('row-enter', current)
        this.activeRows.add(current)
        activeRowEndTimes.set(current, current.endTime)
      }
    }

    const clearActiveRows = () => {
      for (const [row] of activeRowEndTimes) {
        this.emit('row-leave', row)
        this.activeRows.delete(row)
      }
      activeRowEndTimes.clear()
    }

    /**
     * 只用 timeupdate 驱动会有两个问题：一是它只有 4Hz 左右，二是页面忙、
     * 卡顿或播放器刚被搬进 docPIP 时可能长时间不派发，导致时间跨过好几行，
     * 中间那些句子一行都没显示就跳过去了。有 requestVideoFrameCallback 就
     * 跟着视频帧走（约 60Hz，且与页面可见性无关），没有则退回 timeupdate。
     */
    const rvfcVideo = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number
      cancelVideoFrameCallback?: (id: number) => void
    }
    const hasRvfc = typeof rvfcVideo.requestVideoFrameCallback === 'function'
    let frameId: number | undefined

    const stopFrameLoop = () => {
      if (frameId === undefined) return
      rvfcVideo.cancelVideoFrameCallback?.(frameId)
      frameId = undefined
    }

    const startFrameLoop = () => {
      if (!hasRvfc || frameId !== undefined) return
      const tick = () => {
        handleTimeUpdate()
        frameId = rvfcVideo.requestVideoFrameCallback?.(tick)
      }
      frameId = rvfcVideo.requestVideoFrameCallback?.(tick)
    }

    /**
     * 兜底节拍：rVFC 只在真正出帧时回调，缓冲、掉帧、解码卡住时会停，
     * 那几秒字幕就不跟着走。100ms 定时器补这种空档（播放中才跑，很便宜）。
     */
    let pollId: ReturnType<typeof setInterval> | undefined
    const startPoll = () => {
      if (pollId) return
      pollId = setInterval(() => {
        if (!video.paused) handleTimeUpdate()
      }, 100)
    }
    const stopPoll = () => {
      if (!pollId) return
      clearInterval(pollId)
      pollId = undefined
    }

    const mainUnListen = addEventListener(video, (video) => {
      video.addEventListener('timeupdate', handleTimeUpdate)
      startPoll()
      if (hasRvfc) {
        video.addEventListener('play', startFrameLoop)
        video.addEventListener('playing', startFrameLoop)
        video.addEventListener('pause', stopFrameLoop)
        video.addEventListener('ended', stopFrameLoop)
        video.addEventListener('emptied', stopFrameLoop)
        if (!video.paused) startFrameLoop()
      }

      // 跳進度條就重置所有字幕
      video.addEventListener('seeked', () => {
        clearActiveRows()
        this.rowIndex = 0
        lastTickTime = undefined // 拖进度条不算跳句
        handleTimeUpdate()
      })
    })

    this.videoUnListen = () => {
      mainUnListen()
      stopFrameLoop()
      stopPoll()
      clearActiveRows()
    }
  }

  /**模块级订阅 video 事件（seeked/timeupdate）的入口，可被站点覆写 */
  protected listenVideoEvents(video = this.video) {
    this.listenRowsByVideo(video)
  }

  updateVideo(video: HTMLVideoElement) {
    this.videoUnListen()
    this.video = video
    this.listenRowsByVideo(video)
  }

  async useSubtitle(subtitleItemsLabel: string) {
    runInAction(() => {
      this.nowSubtitleItemsLabel = subtitleItemsLabel
    })
  }

  protected async autoloadSubtitle() {
    await this.loadAndMountSubtitle()
  }

  /**
   * 数据源模式的标准装配流程：按当前选项取 rows → 翻译 → 挂时间轴扫描。
   * 返回是否真的拿到了字幕行（空字幕时上层可据此回退到站点 DOM 抓取）。
   */
  protected async loadAndMountSubtitle(): Promise<boolean> {
    const subtitleItemsLabel = this.nowSubtitleItemsLabel
    const translateService = this.translateService
    const translateMode = this.translateMode
    if (!subtitleItemsLabel) return false
    this.resetSubtitleState()
    this.activeSubtitleLabel = subtitleItemsLabel
    // 命中缓存就秒挂：播放器每次被搬进搬出、换集都会重新 init，
    // 不缓存的话每次都要重新拉一遍字幕，头一两句就总是慢半拍
    let subtitleData =
      (this.subtitleCache.get(`${subtitleItemsLabel}-${translateMode}`) as
        | { rows: SubtitleRow[] }
        | undefined) ?? null
    const subtitleItemsValue = this.subtitleItems.find(
      (item) => item.label === subtitleItemsLabel,
    )?.value

    await (async () => {
      if (!subtitleData && subtitleItemsValue) {
        const [err, subtitleRows] = await tryCatch(() => {
          const cache = this.subtitleCache.get(`custom-${subtitleItemsValue}`)
          if (cache) return cache.rows
          return this.loadSubtitle(subtitleItemsValue)
        })

        if (err || !subtitleRows || !subtitleRows.length) {
          toast.error(t('error.subtitleLoad'))
          return
        }

        if (this.translateMode !== TranslateMode.none) {
          const loadingId = toast.loading(t('subtitleTranslate.translating'))
          const [err, translatedTexts] = await tryCatch(() => {
            switch (translateService) {
              case TranslateService.Google:
                return googleTranslate(
                  subtitleRows.map((row) => row.text),
                  getNowLang(),
                )
              case TranslateService.Bing:
                return bingTranslate(
                  subtitleRows.map((row) => row.text),
                  getNowLang(),
                )
              // case TranslateService.AI: {
              //   // TODO
              //   return []
              // }
              default: {
                return []
              }
            }
          })
          toast.dismiss(loadingId)
          if (!err) {
            switch (this.translateMode) {
              case 'single':
                subtitleData = {
                  rows: subtitleRows.map((d, i) => {
                    return {
                      ...d,
                      translatedText: translatedTexts[i],
                    }
                  }),
                }
                return
              case 'double':
                subtitleData = {
                  rows: subtitleRows.map((d, i) => {
                    return {
                      ...d,
                      translatedText: translatedTexts[i],
                    }
                  }),
                }
                return
            }
          } else {
            toast.error(t('error.translateFail'))
            this.emit('error', {
              type: 'translate',
              text: '',
            })
          }
        }

        subtitleData = { rows: subtitleRows }
      }
    })()

    if (subtitleData) {
      this.rows = [...subtitleData.rows]

      this.subtitleCache.set(
        `${subtitleItemsLabel}-${translateMode}`,
        subtitleData,
      )
    }

    this.listenRowsByVideo()
    this.showSubtitle = true
    return this.rows.length > 0
  }

  async loadSubtitle(value: string): Promise<SubtitleRow[]> {
    return []
  }

  reset() {
    this.subtitleItems.length = 0
    this.subtitleCache.clear()
    this.resetSubtitleState()
    this.emit('reset')
  }

  resetSubtitleState() {
    // this.unListenRows()
    this.videoUnListen()
    this.rows.length = 0
    this.rowIndex = 0
    this.activeRows.clear()
    this.activeSubtitleLabel = ''
    this.showSubtitle = false
  }
}

export class CommonSubtitleManager extends SubtitleManager {
  constructor() {
    super()
  }
  override async loadSubtitle(value: string): Promise<SubtitleRow[]> {
    return []
  }
}

export default SubtitleManager
