enum WebextEvent {
  /**用bg fetch数据，可以携带对应url域下的cookie */
  bgFetch = 'bgFetch',
  /**开始获取弹幕，然后监听getDanmaku里返回弹幕 */
  setGetDanmaku = 'setGetDanmaku',
  getDanmaku = 'getDanmaku',
  stopGetDanmaku = 'stopGetDanmaku',
  needClickWebToOpenPIP = 'needClickWebToOpenPIP',
  startTabCapture = 'startTabCapture',
  /**让bg起来 */
  getup = 'getup',
  getTabCapturePermission = 'getTabCapturePermission',
  requestVideoPIP = 'requestVideoPIP',
  hello = 'hello',
  openSetting = 'openSetting',

  moveDocPIPPos = 'moveDocPIPPos',
  resizeDocPIP = 'resizeDocPIP',
  updateDocPIPRect = 'updateDocPIPRect',
  /**minimize the docPIP window to the OS taskbar */
  minimizeToggleDocPIP = 'minimizeToggleDocPIP',
  probeNativeWindowOpacity = 'probeNativeWindowOpacity',
  setNativeWindowOpacity = 'setNativeWindowOpacity',
  resetNativeWindowOpacity = 'resetNativeWindowOpacity',
  setNativeMousePassthrough = 'setNativeMousePassthrough',
  getNativeCursorPosition = 'getNativeCursorPosition',
  setNativeWindowPosition = 'setNativeWindowPosition',
  uninstallNativeWindowHost = 'uninstallNativeWindowHost',

  beforeStartPIP = 'beforeStartPIP',
  afterStartPIP = 'afterStartPIP',
  closePIP = 'closePIP',

  reloadPage = 'reloadPage',

  keepAlive = 'keepAlive',

  /**内容脚本上报诊断日志，由后台落盘 */
  diagLog = 'diagLog',
  /**导出已落盘的诊断日志 */
  exportDiagLog = 'exportDiagLog',
}

export default WebextEvent
