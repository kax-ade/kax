// Fixed host-owned observer. Every value is untrusted game output.
(() => {
  try {
    let nodes = 0;
    const seen = new WeakSet();
    const copy = (value, depth = 0) => {
      if (++nodes > 1024 || depth > 8) throw new Error('GAME_STATE_LIMIT');
      if (value === null || typeof value === 'boolean') return value;
      if (typeof value === 'string' && value.length <= 4096) return value;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value !== 'object' || (!Array.isArray(value) && Object.prototype.toString.call(value) !== '[object Object]') || seen.has(value)) throw new Error('GAME_STATE_INVALID');
      seen.add(value);
      const keys = Object.keys(value);
      if (keys.length > 128) throw new Error('GAME_STATE_LIMIT');
      if (Array.isArray(value)) {
        if (keys.length !== value.length || value.length > 128) throw new Error('GAME_STATE_INVALID');
        const result = [];
        for (let index = 0; index < value.length; index++) result.push(copy(value[index], depth + 1));
        return result;
      }
      const result = Object.create(null);
      for (const key of keys.sort()) {
        if (key.length > 256) throw new Error('GAME_STATE_LIMIT');
        result[key] = copy(value[key], depth + 1);
      }
      return result;
    };
    let hasCanvas = false, hasText = false, canvases = 0, textBudget = 4096;
    if (document.body) {
      if (typeof document.createTreeWalker === 'function') {
        const walker = document.createTreeWalker(document.body, 5);
        for (let count = 0; count < 1024; count++) {
          const node = walker.nextNode();
          if (!node) break;
          if (node.nodeType === 1 && node.nodeName === 'CANVAS' && canvases++ < 32)
            hasCanvas ||= node.width > 0 && node.height > 0;
          if (node.nodeType === 3 && textBudget > 0) {
            const text = (node.nodeValue ?? '').slice(0, textBudget);
            textBudget -= text.length;
            hasText ||= !!text.trim();
          }
        }
      } else {
        for (const canvas of document.querySelectorAll?.('canvas') ?? []) {
          if (canvases++ >= 32) break;
          hasCanvas ||= canvas.width > 0 && canvas.height > 0;
        }
        hasText = !!(document.body.textContent ?? '').slice(0, textBudget).trim();
      }
    }
    const bounds = hasText
      ? typeof document.body.getBoundingClientRect === 'function'
        ? document.body.getBoundingClientRect()
        : {width: 1, height: 1}
      : undefined;
    const game = window.cadreGame;
    const result = {
      schemaVersion: 1,
      navigation: document.readyState,
      hasCanvas,
      hasContent: !!bounds && bounds.width > 0 && bounds.height > 0,
      contract: game && game.version === 1 ? 'available' : 'unavailable',
      gameReady: null,
      state: null,
    };
    if (result.contract === 'available') {
      if (typeof game.ready !== 'boolean' || typeof game.state !== 'function') throw new Error('GAME_CONTRACT_INVALID');
      result.gameReady = game.ready;
      result.state = copy(game.state());
    }
    const json = JSON.stringify(result);
    return json.length <= 61440 ? json : JSON.stringify({error: 'GAME_STATE_LIMIT'});
  } catch (_) { return JSON.stringify({error: 'GAME_CONTRACT_INVALID_OR_LIMIT'}); }
})()
