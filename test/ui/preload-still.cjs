// The fake microphones of preload.cjs, and a page that can be held still (test/ui/pictures.ts): while window.__still is
// true, nothing that moves by itself reaches the page: no timer's tick (the recording's clock) and no chunk of a mic's
// audio (the meters, the calibration's counts). What the test does itself still shows at once.
if (window.isSecureContext) {
  const every = window.setInterval;
  window.setInterval = (fn, ms, ...rest) => every.call(window, (...args) => window.__still || fn(...args), ms, ...rest);
  const { set, get } = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    get,
    set(fn) {
      set.call(this, fn && ((e) => window.__still || fn.call(this, e)));
    },
  });
}
require('./preload.cjs');
