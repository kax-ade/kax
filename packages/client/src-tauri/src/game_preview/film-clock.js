// Fixed read of the existing G18 cooperative descriptor; every value is untrusted.
(() => {
  const unavailable = () => JSON.stringify({status: 'unavailable'});
  try {
    const game = window.cadreGame, controls = game?.controls;
    if (game?.version !== 1 || controls?.version !== 1 || typeof controls.describe !== 'function') return unavailable();
    const read = (object, field) => {
      if (!object || typeof object !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(object))) throw new Error('INVALID_CLOCK');
      const descriptor = Object.getOwnPropertyDescriptor(object, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('INVALID_CLOCK');
      return descriptor.value;
    };
    const descriptor = controls.describe();
    if (descriptor && typeof descriptor.then === 'function') { Promise.resolve(descriptor).catch(() => {}); return unavailable(); }
    const simulation = read(descriptor, 'simulation');
    const timeMs = read(simulation, 'timeMs'), tick = read(simulation, 'tick'), seed = read(simulation, 'seed');
    const startId = read(simulation, 'startId'), paused = read(simulation, 'paused'), faulted = read(simulation, 'faulted');
    if (typeof paused !== 'boolean' || typeof faulted !== 'boolean' || faulted || !Number.isFinite(timeMs) || timeMs < 0 || timeMs > Number.MAX_SAFE_INTEGER
      || !Number.isSafeInteger(tick) || tick < 0 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff
      || startId !== null && (typeof startId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(startId))) return unavailable();
    return JSON.stringify({status: paused ? 'paused' : 'available', value: {source: 'game-reported', timeMs, tick, seed, startId}});
  } catch (_) { return unavailable(); }
})()
