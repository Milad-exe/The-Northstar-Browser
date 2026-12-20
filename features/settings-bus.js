'use strict';
/**
 * Settings bus — a setting's live effect, registered next to its owner.
 *
 * `settings-set` (ipc/settings.js) persists the value, then emit()s it. Code
 * that reacts to a setting registers with onSetting(key, fn) instead of adding
 * a branch to that handler. Adding a live setting is therefore: DEFAULTS
 * (features/persistence.js) + the Settings UI + locales + one onSetting.
 *
 * Handlers for a key run in registration order. A handler that throws stops
 * the ones after it and fails the settings-set call, exactly as a throwing
 * branch of the old if-chain did; nothing is swallowed here.
 */

/** key → handlers, in registration order */
const handlers = new Map();

/**
 * React to a setting being changed.
 * @param {string | string[]} keys  one key, or several sharing a handler
 * @param {(value: any, ctx: { key: string, sender?: any }) => void} fn
 * @returns {() => void} removes the registration
 */
function onSetting(keys, fn) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
        if (!handlers.has(key))
            handlers.set(key, []);
        handlers.get(key).push(fn);
    }
    return () => {
        for (const key of list) {
            const fns = handlers.get(key);
            const at = fns ? fns.indexOf(fn) : -1;
            if (at !== -1)
                fns.splice(at, 1);
        }
    };
}

/** Run every handler registered for `key`, in order. */
function emit(key, value, ctx = {}) {
    for (const fn of [...(handlers.get(key) || [])])
        fn(value, { ...ctx, key });
}

module.exports = { onSetting, emit };
