// The action placeholder below accepts only Rust-validated JSON, never game code.
(() => {
  try {
    const game = window.cadreGame;
    if (!game || game.version !== 1 || typeof game.input !== 'function') return JSON.stringify({supported: false});
    // eslint-disable-next-line no-undef -- Replaced with Rust-validated JSON before fixed-script evaluation.
    const actions = __CADRE_ACTIONS__;
    for (const action of actions) game.input(action);
    return JSON.stringify({supported: true, delivered: actions.length, trusted: false});
  } catch (_) { return JSON.stringify({error: 'GAME_INPUT_FAILED'}); }
})()
