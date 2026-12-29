// the list of saved passwords
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initPasswordSettings = function initPasswordSettings() {
        const pwList = document.getElementById('pw-list');
        const pwEmpty = document.getElementById('pw-empty');
        async function refreshPasswords() {
            let items = [];
            try {
                items = await window.northstarPasswords.list();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshPasswords: ' + e); }
            pwList.innerHTML = '';
            if (pwEmpty)
                pwEmpty.style.display = items.length ? 'none' : 'block';
            for (const entry of items) {
                const row = document.createElement('div');
                row.className = 'pw-row';
                const info = document.createElement('div');
                info.className = 'pw-info';
                let host = entry.origin;
                try {
                    host = new URL(entry.origin).host;
                }
                catch (e) { window.northstarLog?.debug('settings', 'refreshPasswords: ' + e); }
                const site = document.createElement('div');
                site.className = 'pw-site';
                site.textContent = host;
                const user = document.createElement('div');
                user.className = 'pw-user';
                user.textContent = entry.username || '(no username)';
                info.appendChild(site);
                info.appendChild(user);
                const secret = document.createElement('input');
                secret.type = 'password';
                secret.value = '••••••••';
                secret.readOnly = true;
                secret.className = 'pw-secret';
                const reveal = document.createElement('button');
                reveal.className = 'btn btn-sm';
                reveal.textContent = 'Show';
                let shown = false;
                reveal.addEventListener('click', async () => {
                    shown = !shown;
                    if (shown) {
                        const pw = await window.northstarPasswords.reveal(entry.id);
                        secret.type = 'text';
                        secret.value = pw || '';
                        reveal.textContent = 'Hide';
                    }
                    else {
                        secret.type = 'password';
                        secret.value = '••••••••';
                        reveal.textContent = 'Show';
                    }
                });
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'btn btn-danger btn-sm';
                deleteBtn.textContent = 'Remove';
                deleteBtn.addEventListener('click', async () => {
                    if (!confirm(`Remove the saved password for ${host}?`))
                        return;
                    await window.northstarPasswords.remove(entry.id);
                });
                const controls = document.createElement('div');
                controls.className = 'pw-controls';
                controls.appendChild(secret);
                controls.appendChild(reveal);
                controls.appendChild(deleteBtn);
                row.appendChild(info);
                row.appendChild(controls);
                pwList.appendChild(row);
            }
        }
        window.northstarPasswords?.onChanged(() => refreshPasswords());
        refreshPasswords();
    };
})(window);
