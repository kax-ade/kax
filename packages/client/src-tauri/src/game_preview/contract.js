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
        return value.map(item => copy(item, depth + 1));
      }
      const result = Object.create(null);
      for (const key of keys.sort()) {
        if (key.length > 256) throw new Error('GAME_STATE_LIMIT');
        result[key] = copy(value[key], depth + 1);
      }
      return result;
    };
    const game = window.cadreGame;
    const result = {
      schemaVersion: 1,
      navigation: document.readyState,
      hasCanvas: [...document.querySelectorAll('canvas')].slice(0, 32).some(canvas => canvas.width > 0 && canvas.height > 0),
      hasContent: !!document.body && document.body.getBoundingClientRect().width > 0 && document.body.getBoundingClientRect().height > 0 && !!document.body.textContent?.trim(),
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
