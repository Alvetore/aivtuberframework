const bindings = { pause: 'Ctrl+Alt+F8', interrupt: 'Ctrl+Alt+F9', mute: 'Ctrl+Alt+F10' };

function createShortcuts(shortcuts, dispatch) {
  const active = new Set();
  function clear() {
    for (const key of active) shortcuts.unregister(key);
    active.clear();
  }
  function enable(enabled) {
    clear();
    if (enabled) for (const [action, key] of Object.entries(bindings)) {
      let last = 0;
      try {
        if (shortcuts.register(key, () => {
          const now = Date.now();
          const repeat = now - last < 650;
          last = now;
          if (!repeat) dispatch(action);
        })) {
          active.add(key);
          continue;
        }
      } catch { /* Treat unavailable accelerators as conflicts. */ }
      clear();
      return { enabled: false, conflict: key, bindings };
    }
    return { enabled, bindings };
  }
  return { enable, clear };
}
module.exports = { createShortcuts };
