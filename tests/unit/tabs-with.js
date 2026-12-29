'use strict';
const path = require('path');
const { add, onTabs } = require(path.join(__dirname, '../../features/tabs/tab-record'));

// Tabs stub with real tab records, rows is { index: fields }
// `more` is anything else the code reads from Tabs
module.exports = (rows = {}, more = {}) => {
    const tabs = { records: new Map(), ...onTabs };
    for (const [index, { view = {}, ...details }] of Object.entries(rows))
        add(tabs, Number(index), view, details);
    return Object.assign(tabs, more);
};
