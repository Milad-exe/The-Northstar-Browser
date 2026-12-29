'use strict';
// position of the macOS close, minimize and zoom buttons
const Tabs = require('../tabs');

// vertically centered on the row next to them
module.exports = function trafficLights(side) {
    return side === 'side'
        ? { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.UTILITY_BAR_H / 2) - 7 }
        : { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.TAB_BAR_H / 2) - 7 };
};
