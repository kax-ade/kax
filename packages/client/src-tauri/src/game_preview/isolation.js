// Installed in every frame before game scripts. Host headers also forbid child
// frames and off-origin fetches. WebRTC is a separate network path from fetch.
(() => {
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebTransport', 'open']) {
    Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
  }
  const unavailable = () => Promise.reject(new DOMException('Unavailable in Game Preview', 'NotAllowedError'));
  for (const [target, key] of [
    [navigator, 'serviceWorker'], [navigator, 'credentials'], [navigator, 'clipboard'],
    [navigator, 'usb'], [navigator, 'serial'], [navigator, 'bluetooth'],
  ]) Object.defineProperty(target, key, { value: undefined, writable: false, configurable: false });
  if (navigator.mediaDevices) {
    for (const key of ['getUserMedia', 'getDisplayMedia'])
      Object.defineProperty(navigator.mediaDevices, key, { value: unavailable, writable: false, configurable: false });
  }
  Object.defineProperty(window, '__cadrePreviewIsolation', {value: true, writable: false, configurable: false});
})();
