// Installed in every frame before project code. Never inspect objects/getters or forward
// arbitrary values into WebKit's console. A page gets at most 256 bounded native entries.
(() => {
  const define = Object.defineProperty;
  const protect = Object.preventExtensions;
  const preventDefault = Function.prototype.call.bind(Event.prototype.preventDefault);
  const listen = window.addEventListener.bind(window);
  const originalConsole = console;
  const protectedConsole = Object.create(null);
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const now = performance.now.bind(performance);
  const names = new Set([...Object.getOwnPropertyNames(originalConsole), 'log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'dirxml', 'table', 'assert', 'count', 'countReset', 'time', 'timeLog', 'timeEnd', 'group', 'groupCollapsed', 'groupEnd', 'clear', 'profile', 'profileEnd', 'timeStamp']);
  let topLevel = false;
  try { topLevel = window === window.top; } catch {}
  const collect = kind => {
    calls = increment(calls);
    if ((kind === 2 || kind === 3)) errors = increment(errors);
    const time = now();
    if (time - windowStart >= 1000) { windowStart = time; windowCount = 0; }
    if ((kind === 0 || kind === 3) || forwarded >= 256 || windowCount >= 20) { dropped = increment(dropped); return false; }
    windowCount++; forwarded++;
    return true;
  };
  const max = 0x7fffffff;
  let calls = 0, dropped = 0, errors = 0, forwarded = 0, windowStart = now(), windowCount = 0, armed = true;
  const describe = value => {
    switch (typeof value) {
      case 'string': return slice(value, 0, 1024);
      case 'undefined': return 'undefined';
      case 'boolean': return value ? 'true' : 'false';
      case 'number': return '' + value;
      case 'bigint': return '[bigint]';
      case 'symbol': return '[symbol]';
      case 'function': return '[function]';
      default: return value === null ? 'null' : '[object]';
    }
  };
  const increment = value => value < max ? value + 1 : value;
  // Same-origin child calls share the top document's counters and output budget. CSP blocks
  // frame navigation; a transient about:blank child must not create another native budget.
  let record = collect;
  if (!topLevel) {
    record = () => false;
    try {
      const aggregate = window.top.__cadrePreviewConsoleCall;
      if (typeof aggregate === 'function') record = aggregate;
    } catch {}
  }
  define(window, '__cadrePreviewConsoleCall', { value: record, writable: false, configurable: false });
  // Browser-generated exception/rejection entries do not call console.error. Cancel their
  // native output before project handlers, without touching the thrown value or promise reason.
  for (const event of ['error', 'unhandledrejection']) listen(event, value => {
    record(3);
    preventDefault(value);
  }, true);
  // document.open(), and write/writeln's implicit open, erase Window event listeners while
  // retaining this global guard. Protect the prototypes so direct prototype calls and newly
  // created same-realm documents cannot recover those destructive native methods.
  const documents = [];
  if (typeof Document === 'function') documents.push(Document.prototype);
  else armed = false;
  if (typeof HTMLDocument === 'function') documents.push(HTMLDocument.prototype);
  if (typeof XMLDocument === 'function') documents.push(XMLDocument.prototype);
  for (const prototype of documents) for (const method of ['open', 'write', 'writeln']) {
    try {
      define(prototype, method, { value: function () { record(3); return method === 'open' ? this : undefined; }, writable: false, configurable: false });
    } catch { armed = false; }
  }
  for (const name of names) {
    if (typeof originalConsole[name] !== 'function') continue;
    const raw = originalConsole[name].bind(originalConsole);
    // Decide at initialization: project mutation of Set/Array prototypes cannot re-enable
    // methods such as trace, whose native stack output is not bounded by our argument string.
    const kind = name === 'error' ? 2 :
      (name === 'log' || name === 'info' || name === 'warn' || name === 'debug') ? 1 : 0;
    const wrapper = (...args) => {
      if (name === 'assert' && args[0]) return;
      if (!record(name === 'assert' ? 3 : kind)) return;
      let text = '';
      for (let i = 0; i < args.length && i < 12 && text.length < 1024; i++) {
        text += (i ? ' ' : '') + describe(args[i]);
      }
      raw(slice(text, 0, 1024));
    };
    try { define(protectedConsole, name, { value: wrapper, writable: false, configurable: false }); }
    catch { armed = false; }
  }
  protect(protectedConsole);
  try { define(window, 'console', { value: protectedConsole, writable: false, configurable: false }); }
  catch { armed = false; }
  // Return a primitive string: page-modified JSON/prototypes cannot grow the native reply or
  // invoke project getters. Counters never reset when the page asks for them.
  define(window, '__cadrePreviewGuard', { value: () => '{"armed":' + armed + ',"calls":' + calls + ',"dropped":' + dropped + ',"errors":' + errors + ',"forwarded":' + forwarded + '}', writable: false, configurable: false });
})();
