'use strict';
// lets a module react to a setting next to its own code
// ipc/settings.js saves the value and calls emit()
// if a handler throws, the ones after it don't run and settings-set fails

const handlers = new Map();

// `keys` is one key or an array, returns a function that unsubscribes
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

function emit(key, value, ctx = {}) {
    for (const fn of [...(handlers.get(key) || [])])
        fn(value, { ...ctx, key });
}

module.exports = { onSetting, emit };
