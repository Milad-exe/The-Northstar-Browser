'use strict';
// Proves the per-subject test files load and run (tests/unit.js picks up
// every tests/unit/*.test.js and hands it the shared harness).
module.exports = ({ test, assert }) => {
    test('per-subject test files are loaded', () => assert.ok(true));
};
