'use strict';
// Startup timing (features/startup-trace.js): the first mark of a name wins,
// and the summary lists milestones in the order they happened.
module.exports = ({ test, assert, root, path }) => {
    const trace = require(path.join(root, 'features/startup-trace'));
    test('startup trace keeps the first time of each milestone, in order', () => {
        trace._marks.clear();
        trace.mark('main');
        const first = trace._marks.get('main');
        trace.mark('ready');
        trace.mark('main');
        assert.strictEqual(trace._marks.get('main'), first, 'first mark wins');
        assert.match(trace.summary(), /^main \d+ms · ready \d+ms$/);
    });
};
