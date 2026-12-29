'use strict';
const path = require('path');
const { add, onTabs } = require(path.join(__dirname, '../../features/tabs/tab-record'));

/**
 * A stand-in Tabs holding real tab records. `rows` is { index: details },
 * where details are record fields (`view` among them); `more` is whatever
 * else the code under test reads off Tabs.
 */
module.exports = (rows = {}, more = {}) => {
    const tabs = { records: new Map(), ...onTabs };
    for (const [index, { view = {}, ...details }] of Object.entries(rows))
        add(tabs, Number(index), view, details);
    return Object.assign(tabs, more);
};
