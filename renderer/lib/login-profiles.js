// the logins a space or tab can use, for the menus
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createLoginProfiles = function createLoginProfiles() {
        let _containersCache = [];
        // default one first
        let _loginProfiles = [{ id: 'default', name: 'Default', builtin: true, spaces: [] }];
        const refreshContainers = () => {
            window.containers?.listNamed().then((c) => { _containersCache = c || []; }).catch(() => { });
            window.containers?.profiles?.().then((p) => { if (Array.isArray(p) && p.length) _loginProfiles = p; }).catch(() => { });
        };
        function profilePickerRows(currentId, onPick) {
            return [
                ..._loginProfiles.map(p => [p.name, () => onPick(p.id, p.name), '', { glyph: 'profile', checked: String(p.id) === String(currentId || 'default') }]),
                ['sep'],
                ['New profile…', () => window.Northstar.promptForText('Name the new profile', '', async (name) => {
                    const trimmed = (name || '').trim();
                    if (!trimmed) return;
                    const c = await window.containers.createNamed(trimmed);
                    refreshContainers();
                    if (c?.id) onPick(c.id, c.name);
                }), '', { glyph: 'plus' }],
                ['Manage profiles…', () => window.electronAPI.openSettingsTab('profiles'), '', { glyph: 'settings' }],
            ];
        }
        function init() {
            try {
                refreshContainers();
                setTimeout(refreshContainers, 800);
                window.containers?.onChanged?.(refreshContainers);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'refreshContainers: ' + e); }
        }
        return {
            init,
            refresh: refreshContainers,
            pickerRows: profilePickerRows,
            containers: () => _containersCache,
            list: () => _loginProfiles,
            setList: (list) => { _loginProfiles = list; },
        };
    };
})(window);
