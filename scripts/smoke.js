// npm run smoke: starts the app and checks over the DevTools protocol that it came up fine
// needs Node 22 for the global WebSocket
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 9444;
const uncaught = [];
const extensionErrors = [];

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.on('data', (c) => body += c);
            res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
        }).on('error', reject);
    });
}

function evalIn(target, expression) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        const id = Math.floor(Math.random() * 1e6);
        const timer = setTimeout(() => { ws.close(); reject(new Error('eval timeout')); }, 10000);
        ws.onopen = () => ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
        ws.onmessage = (m) => {
            const msg = JSON.parse(m.data);
            if (msg.id === id) {
                clearTimeout(timer);
                ws.close();
                resolve(msg.result?.result?.value);
            }
        };
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
    });
}

async function main() {
    const app = spawn('npx', ['electron', '.', `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', '--enable-logging'],
        { cwd: ROOT, shell: process.platform === 'win32' });
    // extension errors are logged over several lines, so remember when we're inside one
    let inExtensionBlock = false;
    app.stderr.on('data', (d) => {
        for (const raw of d.toString().split('\n')) {
            const line = raw.trim();
            if (!line)
                continue;
            if (/^\[\d+:\d+\//.test(line)) // new log entry
                inExtensionBlock = /extensions[\\/]browser[\\/]extensions_browser_client/.test(line);
            if (!/Uncaught/i.test(line))
                continue;
            // a broken extension isn't our bug, so only report it
            const fromExtension = inExtensionBlock || /chrome-extension:\/\//.test(line);
            (fromExtension ? extensionErrors : uncaught).push(line);
        }
    });

    stopApp = () => killTree(app);
    const fail = (msg) => { console.error(`✗ ${msg}`); stopApp(); process.exit(1); };
    const pass = (msg) => console.log(`✓ ${msg}`);

    let targets = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
        try {
            targets = await getJson(`http://127.0.0.1:${PORT}/json/list`);
            if (targets.some(t => t.url.includes('Browser/index.html'))) break;
        } catch {}
        await new Promise(r => setTimeout(r, 200));
    }
    const chrome = targets.find(t => t.url.includes('Browser/index.html'));
    if (!chrome) fail('chrome window never appeared');
    pass(`chrome window up in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    // time to finish init and restore the tabs
    await new Promise(r => setTimeout(r, 4000));

    const ui = await evalIn(chrome, `({
        omnibox: !!document.getElementById('searchBar') || !!document.querySelector('.omnibox input'),
        tabstrip: !!document.getElementById('tabs-container'),
        tabs: document.querySelectorAll('.tab-button').length,
        extBtn: !!document.getElementById('extensions-btn'),
        actionList: !!document.querySelector('browser-action-list')?.shadowRoot,
    })`);
    if (!ui || !ui.omnibox || !ui.tabstrip) fail(`chrome UI incomplete: ${JSON.stringify(ui)}`);
    pass(`chrome UI intact (${ui.tabs} tab button(s))`);
    if (!ui.extBtn || !ui.actionList) fail('extensions toolbar element missing');
    pass('extensions toolbar registered');

    targets = await getJson(`http://127.0.0.1:${PORT}/json/list`);
    const pages = targets.filter(t => t.type === 'page');
    if (pages.length < 2) fail('no tab page loaded');
    pass(`${pages.length} page target(s) alive`);

    if (uncaught.length) fail(`uncaught renderer errors:\n  ${uncaught.slice(0, 5).join('\n  ')}`);
    pass('no uncaught renderer errors');
    if (extensionErrors.length)
        console.log(`  – ${extensionErrors.length} error(s) thrown inside installed extensions (not ours):\n    ${extensionErrors.slice(0, 3).join('\n    ')}`);

    console.log('\nSMOKE OK');
    stopApp();
    process.exit(0);
}

// on Windows app.kill() only ends the npx shell and Electron keeps running
function killTree(child) {
    if (!child || child.exitCode !== null)
        return;
    if (process.platform === 'win32') {
        try { require('child_process').spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); }
        catch (e) { console.error('could not stop the app:', e.message); }
    }
    else child.kill();
}
let stopApp = () => {};

main().catch((e) => { console.error('smoke failed:', e); stopApp(); process.exit(1); });
