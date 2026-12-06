import API_bilibili from '@root/api/bilibili'
import { PlayerEvent } from '@root/core/event'
import { WebProvider } from '@root/core/WebProvider'
import isDev from '@root/shared/isDev'
import isTop from '@root/shared/isTop'
import PostMessageEvent, {
  BaseVideoState,
  PostMessageProtocolMap,
} from '@root/shared/postMessageEvent'
import WebextEvent from '@root/shared/webextEvent'
import configStore from '@root/store/config'
import playerConfig from '@root/store/playerConfig'
import { DocPIPRenderType } from '@root/types/config'
import {
  createElement,
  dq,
  dq1,
  dq1Adv,
  getIframeElFromSource,
  getWindowFromObj,
  tryCatch,
  wait,
} from '@root/utils'
import { diag, installDiagDump } from '@root/utils/diag'
import { clearRenderRisk, markRenderRisk } from '@root/utils/renderFallback'
import { t } from '@root/utils/i18n'
import { notifyVideoLost } from '@root/utils/pageToast'
import { getMediaStreamInGetter } from '@root/utils/webRTC'
import {
  onPostMessage,
  postMessageToChild,
  postMessageToTop,
} from '@root/utils/windowMessages'
import { autorun } from 'mobx'
import { onMessage as onBgMessage } from 'webext-bridge/content-script'
import _getWebProvider from '../web-provider/getWebProvider'
import './floatButton'

// iframe里就不用运行了
if (isTop) {
  console.log('run content')
  main()
} else {
  // only top
  // 处理top发来的请求检测video标签
  onPostMessage(PostMessageEvent.detectVideo_req, () => {
    postMessageToTop(
      PostMessageEvent.detectVideo_resp,
      dq('video').map((v, i) => {
        return {
          id: v.getAttribute('data-dm-vid') || '',
          w: v.clientWidth,
          h: v.clientHeight,
          isMute: v.muted,
          isPlaying: !v.paused,
        }
      }),
    )
  })

  let videoObserver: MutationObserver
  function setCrossOriginOnVideo(video: HTMLVideoElement) {
    if (video.src.startsWith('blob:')) return
    if (video.crossOrigin) return
    diag('page:set-cross-origin', {
      src: (video.currentSrc || video.src).slice(0, 120),
      readyState: video.readyState,
    })
    video.crossOrigin = 'anonymous'
  }

  autorun(() => {
    videoObserver?.disconnect?.()
    videoObserver = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return
          if ((node as HTMLElement).tagName === 'VIDEO') {
            setCrossOriginOnVideo(node as HTMLVideoElement)
          }
        })
      })
    })
    if (!configStore.setCrossOriginOnAllIframeVideo) return
    // only all frames
    // Set crossOrigin on all video elements to enable captureStream()
    dq('video').forEach((v) => {
      setCrossOriginOnVideo(v)
    })
    dq('*').forEach((node) => {
      if (!node.shadowRoot) return
      dq('video', node.shadowRoot).forEach((v) => {
        setCrossOriginOnVideo(v)
      })
    })
    videoObserver.observe(document.body, { childList: true, subtree: true })
  })
}

function main() {
  installDiagDump()
  // 调试用：清除本站的渲染降级记忆
  ;(window as any).__dmmpClearRenderFallback = () => {
    clearRenderRisk()
    return 'cleared'
  }
  let provider: WebProvider | undefined
  let getProvider = () => {
    provider = _getWebProvider()
    window.provider = provider
    return provider
  }

  /**
   * 页面没有用户激活时，铺一层可见的提示遮罩，点一下页面即可拿到激活再继续。
   * 旧实现是全屏透明遮罩 + 无超时无清理，点不中或用户切走就会把页面永久挡住。
   */
  const PAGE_ACTIVE_TIMEOUT = 30 * 1000
  let pendingPageActive: Promise<boolean> | null = null
  const waitingPageActive = (): Promise<boolean> => {
    if (navigator.userActivation.isActive) return Promise.resolve(true)
    if (pendingPageActive) return pendingPageActive

    pendingPageActive = new Promise<boolean>((resolve) => {
      const coverEl = createElement('div', {
        style:
          'position:fixed;inset:0;z-index:9999999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);cursor:pointer;',
        children: [
          createElement('div', {
            style:
              'padding:12px 18px;border-radius:8px;background:rgba(0,0,0,.78);color:#fff;font-size:14px;line-height:1.5;font-family:system-ui,-apple-system,sans-serif;pointer-events:none;',
            textContent: t('popup.tips'),
          }),
        ],
      })
      coverEl.id = 'dmmp-page-active-cover'
      document.body.appendChild(coverEl)

      let done = false
      const finish = (ok: boolean) => {
        if (done) return
        done = true
        clearTimeout(timerId)
        document.removeEventListener('keydown', onKeydown, true)
        window.removeEventListener('pagehide', onPageHide)
        coverEl.remove()
        pendingPageActive = null
        resolve(ok)
      }
      const onKeydown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') finish(false)
      }
      const onPageHide = () => finish(false)
      const timerId = setTimeout(() => finish(false), PAGE_ACTIVE_TIMEOUT)

      coverEl.addEventListener('click', (e) => {
        if (!e.isTrusted) return
        if (!navigator.userActivation.isActive) return
        finish(true)
      })
      document.addEventListener('keydown', onKeydown, true)
      window.addEventListener('pagehide', onPageHide)
    })

    return pendingPageActive
  }

  let isWaiting = false

  const openPlayer = async (
    props?: Parameters<WebProvider['openPlayer']>[0],
  ) => {
    // 避免多次open
    if (isWaiting) return
    isWaiting = true
    try {
      await getProvider()?.openPlayer(props)
    } finally {
      // 失败也必须解锁，否则后续所有打开请求都被吞掉
      isWaiting = false
    }
  }

  const requestVideoPIP = async (strict = false) => {
    let videoEl = dq1('video')
    let hasVideo = !!videoEl
    let isIframeMode = false

    if (!hasVideo) {
      const deepVideo = dq1Adv('video')
      hasVideo = !!deepVideo
      if (hasVideo && getWindowFromObj(deepVideo) !== window) {
        playerConfig.forceDocPIPRenderType =
          configStore.sameOriginIframeCaptureModePriority
      }
    }

    // 没找到再启用非同源iframe查找
    if (!hasVideo) {
      const postedWindows = postMessageToChild(PostMessageEvent.detectVideo_req)

      let respCount = 0
      let stopListenMessage = () => {}
      const videoList: (PostMessageProtocolMap[PostMessageEvent.detectVideo_resp][number] & {
        source: Window
      })[] = []
      await Promise.race([
        new Promise<void>((res) => {
          stopListenMessage = onPostMessage(
            PostMessageEvent.detectVideo_resp,
            (data, source) => {
              respCount++

              videoList.push(...data.map((item) => ({ ...item, source })))
              if (respCount === postedWindows.length) {
                res()
              }
            },
          )
        }),
        new Promise<void>((res) => {
          setTimeout(() => {
            res()
          }, 2000)
        }),
      ])
      stopListenMessage()

      hasVideo = isIframeMode = videoList.length > 0

      if (isIframeMode) {
        // 找到最大的视频
        const targetVideo = videoList.reduce((a, b) => {
          if (a.w * a.h > b.w * b.h) return a
          return b
        })

        postMessageToChild(
          PostMessageEvent.requestVideoPIP,
          {
            id: targetVideo.id,
          },
          targetVideo.source,
        )
        return { state: 'ok' }
      }
    }

    if (!hasVideo) {
      return { state: 'error', errType: 'no-video' }
    }

    // 开窗需要“用户激活”，而工具栏图标的点击不算数。
    // 没有激活就绝不去搬元素：搬了再失败，站点会重建播放器，页面就废了。
    const isActivationError = (error: unknown) =>
      /user gesture|user activation|NotAllowedError|not allowed/i.test(
        String((error as Error)?.message ?? error),
      )

    // 让用户点一下页面拿到激活，再打开一次。
    // 必须带上已知的元素——搬动/还回会让站点重建播放器，这一刻页面上可能
    // 暂时一个 video 都没有，重新查找会直接失败。
    const openAfterUserClick = () => {
      void waitingPageActive().then(async (granted) => {
        if (!granted || !navigator.userActivation.isActive) return
        try {
          if (!videoEl || !videoEl.isConnected) {
            await wait(300)
            videoEl = dq1('video') ?? videoEl
          }
          if (!videoEl) {
            diag('requestVideoPIP:retry-no-video')
            return
          }
          await openPlayer({ videoEl })
        } catch (error) {
          diag('requestVideoPIP:retry-failed', {
            message: String((error as Error)?.message ?? error),
          })
          // 拿到激活仍然打不开：这个站点的搬元素路径不可靠，下次直接走 capture
          markRenderRisk('pip-retry-failed')
          notifyVideoLost()
        }
      })
    }

    if (!navigator.userActivation.isActive) {
      diag('requestVideoPIP:need-activation', {
        hasBeenActive: navigator.userActivation.hasBeenActive,
        hasVideo: !!videoEl,
      })
      if (strict) return { state: 'error', errType: 'user-activation' }
      openAfterUserClick()
      return { state: 'ok' }
    }

    try {
      await openPlayer(videoEl ? { videoEl } : undefined)
      return { state: 'ok' }
    } catch (error) {
      diag('requestVideoPIP:open-failed', {
        message: String((error as Error)?.message ?? error),
        strict,
      })
      if (!isActivationError(error) || strict) {
        return { state: 'error', errType: 'user-activation' }
      }
    }

    openAfterUserClick()
    return { state: 'ok' }
  }

  // 从popup点击的请求PIP，这种是粗略查找最大视频
  onBgMessage(WebextEvent.requestVideoPIP, () => requestVideoPIP(false))
  // 从popup点击的弹出设置
  onBgMessage(WebextEvent.openSetting, () => {
    window.openSettingPanel()
  })
  onBgMessage(WebextEvent.hello, () => 'hi')

  onBgMessage(WebextEvent.reloadPage, () => {
    location.reload()
  })

  const getTime = () => new Date().getTime()

  const getSimulateVideoEl = (data: BaseVideoState, captureSource: Window) => {
    const id = data.id
    type UpdateData = Omit<
      PostMessageProtocolMap[PostMessageEvent.updateVideoState],
      'id'
    >
    const updateCaptureSourceVideoState = (data: UpdateData) => {
      if (!captureSource) return
      postMessageToChild(
        PostMessageEvent.updateVideoState,
        { ...data, id },
        captureSource,
      )
    }

    const videoEl = createElement('video')

    let isPause = data.isPause,
      currentTime = data.currentTime

    Object.defineProperties(videoEl, {
      duration: {
        get: () => data.duration,
      },
      currentTime: {
        get: () => currentTime,
        set: (val) => {
          updateCaptureSourceVideoState({ currentTime: val })
          currentTime = val
        },
      },
      paused: {
        get: () => isPause,
      },
      buffered: {
        get: () => {
          return {
            start: () => 0,
            end: () => data.duration,
            length: 1,
          } satisfies TimeRanges
        },
      },
      pause: {
        get: () => () => {
          updateCaptureSourceVideoState({ isPause: true })
          isPause = true
          videoEl.dispatchEvent(new CustomEvent('pause'))
        },
      },
      play: {
        get: () => async () => {
          updateCaptureSourceVideoState({ isPlay: true })
          isPause = false
          videoEl.dispatchEvent(new CustomEvent('play'))
        },
      },
    })

    let now = getTime()
    const timer = setInterval(() => {
      if (isPause) {
        now = getTime()
        return
      }
      const nowTime = getTime()
      currentTime += (nowTime - now) / 1000
      now = nowTime
      videoEl.dispatchEvent(new CustomEvent('timeupdate'))
    }, 1000)

    return {
      videoEl,
      unMount: () => {
        clearInterval(timer)
      },
    }
  }

  // 从floatButton发起的启动PIP
  onPostMessage(
    PostMessageEvent.startPIPFromFloatButton,
    async (data, source) => {
      if (
        data.from === 'HTMLVideoElement.prototype.requestPictureInPicture' &&
        !configStore.injectPIPFn
      ) {
        postMessageToTop(PostMessageEvent.startPIPFromFloatButton_resp, {
          isOk: false,
        })

        return
      }

      const fn = () => {
        if (data.cropTarget) {
          playerConfig.cropTarget = data.cropTarget
        }
        if (data.restrictionTarget) {
          playerConfig.restrictionTarget = data.restrictionTarget
        }
        if (data.renderType) {
          playerConfig.forceDocPIPRenderType = data.renderType
        }

        playerConfig.posData = data.posData

        const id = data.videoState.id

        const isWebRTCMode =
          data.renderType === DocPIPRenderType.capture_captureStreamWithWebRTC

        switch (data.renderType) {
          case DocPIPRenderType.capture_captureStreamWithWebRTC:
          case DocPIPRenderType.capture_displayMediaWithCropTarget:
          case DocPIPRenderType.capture_displayMediaWithRestrictionTarget: {
            // 判断captureSource是iframe里还是top发起的
            const isIframe = source !== window

            if (isIframe) {
              const targetIframeEl = getIframeElFromSource(source)
              if (!targetIframeEl) {
                console.error('captureSource', source)
                throw Error('找不到captureSource iframe')
              }
              const targetIframeRect = targetIframeEl.getBoundingClientRect()
              playerConfig.posData.x += targetIframeRect.x
              playerConfig.posData.y += targetIframeRect.y
            }

            const { videoEl, unMount } = getSimulateVideoEl(
              data.videoState,
              source,
            )

            // webRTC模式
            if (isWebRTCMode) {
              const { mediaStream, unMount: unMountMediaStream } =
                getMediaStreamInGetter({ target: source })
              playerConfig.webRTCMediaStream = mediaStream

              openPlayer({ videoEl })
              provider?.on(PlayerEvent.close, () => {
                unMountMediaStream()
                unMount()
                postMessageToChild(
                  PostMessageEvent.webRTC_close,
                  undefined,
                  source,
                )
              })
            } else {
              openPlayer({ videoEl })
              provider?.on(PlayerEvent.close, () => {
                unMount()
              })
            }
            return
          }
          default: {
            return openPlayer({ videoEl: dq1Adv(`video[data-dm-vid="${id}"]`) })
          }
        }
      }

      const [err] = await tryCatch(fn)
      postMessageToTop(PostMessageEvent.startPIPFromFloatButton_resp, {
        isOk: !err,
        errMsg:
          ((err as any)?.toString && (err as any).toString()) ||
          err?.message ||
          err,
      })
    },
  )
  // 从floatButton发起的启动设置面板
  onPostMessage(PostMessageEvent.openSettingPanel, () => {
    window.openSettingPanel()
  })

  onPostMessage(PostMessageEvent.closeDocPIP, () => {
    if (!provider) return
    provider.doNotUsePauseInCloseConfig = true
    provider.close()
  })

  // iframe里发起的fullInWeb，把该iframe也撑满全屏
  onPostMessage(PostMessageEvent.fullInWeb_request, (_, source) => {
    const iframe = getIframeElFromSource(source)
    if (!iframe) {
      console.error('fullInWeb_request找不到iframe元素')
      return
    }

    const bodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const originStyle = iframe.getAttribute('style') || ''
    iframe.setAttribute(
      'style',
      'position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999;',
    )

    // 转发top的按键输入事件到tar iframe里
    const stopPropagationKeyEventAndSendProxyEventToIframe = (e: any) => {
      e.stopPropagation()
      postMessageToChild(
        PostMessageEvent.fullInWeb_eventProxy,
        {
          code: e.code,
          target: {
            contentEditable: e.target.contentEditable,
            tagName: e.target.tagName,
          },
          type: e.type,
        },
        source,
      )
    }
    const events: (keyof WindowEventMap)[] = ['keydown', 'keyup', 'keypress']
    events.forEach((event) => {
      // 发现只需要在body上阻止冒泡就可以让window上挂载的keydown事件监听不生效了
      document.body.addEventListener(
        event,
        stopPropagationKeyEventAndSendProxyEventToIframe,
      )
    })

    const unListen = onPostMessage(PostMessageEvent.fullInWeb_close, () => {
      unListen()
      document.body.style.overflow = bodyOverflow
      events.forEach((event) => {
        document.body.removeEventListener(
          event,
          stopPropagationKeyEventAndSendProxyEventToIframe,
        )
      })
      iframe.setAttribute('style', originStyle)
    })
  })

  // chrome右上角媒体控制的启动画中画按钮
  try {
    let isAutoPIP = false
    autorun(() => {
      isAutoPIP = configStore.autoPIP_inPageHide
    })
    navigator.mediaSession.setActionHandler('enterpictureinpicture', (e) => {
      const action = e.enterPictureInPictureReason
      switch (action) {
        case 'useraction': {
          if (!configStore.mediaSession_useraction) {
            const video = dq1Adv('video')
            if (video) {
              return video.requestPictureInPicture()
            }
            return
          }
          return requestVideoPIP()
        }
        case 'contentoccluded': {
          if (!isAutoPIP) return
          return requestVideoPIP()
        }
      }
    })
  } catch (error) {
    console.log('🟡 No support mediaSession action enterpictureinpicture')
  }

  window.getWebProvider = _getWebProvider
}

if (isDev) {
  window.API_bilibili = API_bilibili
}
