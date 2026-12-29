'use strict';
// Locked spaces (features/space-lock.js): space 1 never locks, a locked space
// stays shut until unlocked, windows never open into one, and relocking moves
// any window showing one back to space 1.
module.exports = ({ test, assert, root, path }) => {
    const lock = require(path.join(root, 'features/space-lock'));
    const stub = (locked) => ({ getSpace: (id) => ({ id, name: 'S' + id, locked: locked.includes(String(id)) }), update() { } });

    test('space lock: locked spaces stay shut; space 1 never locks', () => {
        lock._reset({ spacesStub: stub(['1', '3']) });
        assert.strictEqual(lock.isLockedSpace('1'), false, 'space 1 is the way out');
        assert.strictEqual(lock.isLockedSpace('2'), false);
        assert.strictEqual(lock.isLockedSpace('3'), true);
        assert.strictEqual(lock.isOpen('3'), false);
        assert.strictEqual(lock.safeSpace('3'), '1');
        assert.strictEqual(lock.safeSpace('2'), '2');
        lock._unlocked.add('3');
        assert.strictEqual(lock.isOpen('3'), true);
        assert.strictEqual(lock.safeSpace('3'), '3');
    });

    test('space lock: a broken profile store fails closed', () => {
        lock._reset({ spacesStub: { getSpace() { throw new Error('disk'); } } });
        assert.strictEqual(lock.isLockedSpace('4'), true);
        assert.strictEqual(lock.isOpen('4'), false);
    });

    test('space lock: relocking moves windows in a locked space to space 1', () => {
        lock._reset({ spacesStub: stub(['3']) });
        const switched = [];
        const wins = [{ spaceId: '3' }, { spaceId: '2' }];
        lock.bind({ getAllWindows: () => wins, switchSpace: (windowRecord, id) => switched.push([windowRecord.spaceId, id]) });
        lock._unlocked.add('3');
        lock.relockAll('test');
        assert.deepStrictEqual(switched, [['3', '1']]);
        assert.strictEqual(lock.isOpen('3'), false);
    });

    test('space lock: space 1 can never be set locked', async () => {
        lock._reset({ spacesStub: stub([]) });
        assert.strictEqual(await lock.setLocked('1', true), false);
    });
};
