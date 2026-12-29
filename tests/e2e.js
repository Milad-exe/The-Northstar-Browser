/**
 * Northstar end-to-end suite (Playwright + Electron).
 *
 *   node tests/e2e.js            # full suite
 *   node tests/e2e.js --quick    # skip the big site battery
 *
 * Launches the app (plain JS, no build step) with the
 * NORTHSTAR_TEST hook and drives the real UI + real tab pipeline. Verifies the
 * Firefox-inspired behaviours: omnibox URL/search detection, tab lifecycle,
 * window.open popups vs tabs, HTTPS upgrade, tracker blocking, permission
 * block-by-default, private-session isolation — plus load timing to catch the
 * "sites slow / not loading" regression.
 */
const { _electron: electron } = require('playwright');
const path = require('path');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const QUICK = process.argv.includes('--quick');
// Isolated but PERSISTENT profile: never touches (or locks) the user's real
// Northstar profile, yet keeps its own disk cache / DNS warm between runs so
// load timings are realistic (a fresh profile is cache-cold and misleadingly
// slow). Its own dir ⇒ its own single-instance lock.
const USER_DATA = path.join(os.tmpdir(), 'northstar-e2e-profile');

// ── tiny harness ──────────────────────────────────────────────────────────────
let passed = 0, failed = 0, skipped = 0;
const fails = [];
function ok(name, extra)   { passed++; console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`); }
function bad(name, why)    { failed++; fails.push(`${name} — ${why}`); console.log(`  ✗ ${name}  <== ${why}`); }
function skip(name, why)   { skipped++; console.log(`  – ${name} (skipped: ${why})`); }
function section(t)        { console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 60 - t.length))}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// A check fails by throwing or returning false. A returned string is only the
// note printed beside the tick, so `cond ? note : problem` always passes: use must().
function must(cond, why) { if (!cond) throw new Error(why); }
async function check(name, fn) {
    try { const r = await fn(); if (r === false) bad(name, 'assertion false'); else ok(name, typeof r === 'string' ? r : ''); }
    catch (e) { bad(name, (e && e.message) || String(e)); }
}

const SITES = [
    'https://example.com', 'https://www.wikipedia.org', 'https://www.github.com',
    'https://www.google.com', 'https://www.youtube.com', 'https://www.bbc.com',
    'https://www.reddit.com', 'https://news.ycombinator.com', 'https://www.cloudflare.com',
    'https://www.mozilla.org', 'https://stackoverflow.com', 'https://www.amazon.com',
    'https://www.nytimes.com', 'https://web.whatsapp.com', 'https://www.twitch.tv',
    'https://outlook.live.com',
];

// ── main-process helpers (run via app.evaluate) ────────────────────────────────
// Each helper is a standalone fn; Playwright injects the electron module first.

function m_tabsHandle(el) {
    const t = global.__northstarTest;
    if (!t || !t.windowManager) return { error: 'no hook' };
    const windowRecord = t.windowManager.getPrimaryWindow();
    if (!windowRecord || !windowRecord.tabs) return { error: 'no window' };
    return { ok: true };
}

function m_navMeasure(el, { url, timeoutMs, fresh }) {
    const t = global.__northstarTest;
    const tabs = t.windowManager.getPrimaryWindow().tabs;
    let idx;
    if (fresh) idx = tabs.createTab(undefined, true, false);
    else idx = tabs.activeTabIndex;
    const tab = tabs.tab(idx)?.view;
    const wc = tab.webContents;
    return new Promise((resolve) => {
        const t0 = Date.now();
        let fail = null, done = false;
        const onFail = (_e, code, desc, v, isMain) => { if (isMain && code !== -3 && !fail) fail = code + ' ' + desc; };
        const finish = (status) => {
            if (done) return; done = true; clearTimeout(timer);
            try { wc.removeListener('did-fail-load', onFail); wc.removeListener('did-stop-loading', onStop); } catch {}
            let cur = ''; try { cur = wc.getURL(); } catch {}
            let vis = null; try { vis = tab.getVisible && tab.getVisible(); } catch {}
            let b = null; try { const g = tab.getBounds(); b = g.width + 'x' + g.height; } catch {}
            resolve({ status, ms: Date.now() - t0, fail, cur, vis, bounds: b, idx });
        };
        const onStop = () => finish(fail ? 'FAIL' : 'ok');
        const timer = setTimeout(() => finish('TIMEOUT'), timeoutMs);
        wc.on('did-fail-load', onFail);
        wc.on('did-stop-loading', onStop);
        try { tabs.loadUrl(idx, url); } catch (e) { fail = 'loadUrl:' + e.message; finish('FAIL'); }
    });
}

function m_state(el) {
    const { BrowserWindow } = el;
    const t = global.__northstarTest;
    const tabs = t.windowManager.getPrimaryWindow().tabs;
    return {
        windows: BrowserWindow.getAllWindows().length,
        tabCount: tabs.getTotalTabs(),
        active: tabs.activeTabIndex,
        activeUrl: (() => { try { return tabs.tab(tabs.activeTabIndex).view.webContents.getURL(); } catch { return ''; } })(),
    };
}

function m_activeUrl(el) {
    const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
    try { return tabs.tab(tabs.activeTabIndex).view.webContents.getURL(); } catch { return ''; }
}

// Arm a one-shot watcher for the next navigation START on the active tab, so a
// search URL is captured even if the target page later times out.
function m_armNavWatch(el) {
    const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
    const wc = tabs.tab(tabs.activeTabIndex).view.webContents;
    global.__navWatch = '';
    const onNav = (_e, url, _inPlace, isMainFrame) => {
        if (isMainFrame && url && url !== 'about:blank' && !global.__navWatch) global.__navWatch = url;
    };
    wc.on('did-start-navigation', onNav);
    return true;
}
function m_getNavWatch(el) { return global.__navWatch || ''; }

// Run arbitrary JS in the active tab's page, return result.
async function m_evalInActive(el, { code, gesture }) {
    const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
    const wc = tabs.tab(tabs.activeTabIndex).view.webContents;
    return await wc.executeJavaScript(code, !!gesture);
}

function m_privacyStats(el) {
    try { return global.__northstarTest.privacy.getStats(); }
    catch (e) { return { error: e.message }; }
}

// Resolve the Browser-chrome page (not an extension bg page / web-store popup).
async function getChromePage(app) {
    for (let i = 0; i < 50; i++) {
        for (const p of app.windows()) {
            let u = ''; try { u = p.url(); } catch {}
            if (u.includes('Browser/index.html')) return p;
        }
        await new Promise(r => setTimeout(r, 200));
    }
    return app.firstWindow();
}

// ── omnibox driving (renderer/page) ────────────────────────────────────────────
// Load with one retry on a transient network error (timeouts / connection
// resets are the network, not the app — don't let them redden the suite).
async function navMeasureRetry(app, url, timeoutMs) {
    let r = await app.evaluate(m_navMeasure, { url, timeoutMs, fresh: true });
    if (r.status !== 'ok' && /TIMEOUT|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT/.test(r.status + ' ' + (r.fail || ''))) {
        await new Promise(res => setTimeout(res, 800));
        r = await app.evaluate(m_navMeasure, { url, timeoutMs, fresh: true });
        r.retried = true;
    }
    return r;
}

async function omniboxNavigate(page, text) {
    await page.click('#searchBar');
    await page.fill('#searchBar', '');
    await page.type('#searchBar', text, { delay: 8 });
    await page.keyboard.press('Enter');
}

(async () => {
    console.log(`Northstar E2E  (quick=${QUICK})`);
    const app = await electron.launch({ cwd: ROOT, args: ['.', `--user-data-dir=${USER_DATA}`], env: { ...process.env, NORTHSTAR_TEST: '1' } });
    // Capture Chromium stderr so we can assert the profile is healthy (no cache /
    // service-worker lock errors — the "Access is denied (0x5)" class of failure).
    const stderr = [];
    try { app.process().stderr.on('data', (d) => stderr.push(d.toString())); } catch {}

    // ── Cold start: measure a load in the first ~1s, while adblock is parsing ──
    section('Cold start (load during adblock parse)');
    await check('test hook present', async () => {
        // The main-process evaluate context is transiently torn down in the
        // first ~300ms of startup; tolerate the throw and keep polling until the
        // test hook is live (same intent as retrying on a non-ok result).
        for (let i = 0; i < 40; i++) { try { const h = await app.evaluate(m_tabsHandle); if (h.ok) return true; } catch {} await new Promise(r => setTimeout(r, 100)); }
        return false;
    });
    const cold = await app.evaluate(m_navMeasure, { url: 'https://example.com', timeoutMs: 20000, fresh: true });
    await check('cold load example.com', async () => cold.status === 'ok' ? `${cold.ms}ms` : false);

    const page = await getChromePage(app);
    await new Promise(r => setTimeout(r, 4000)); // let startup fully settle

    // ── Site battery ──────────────────────────────────────────────────────────
    section('Site battery (real tab pipeline)');
    const battery = QUICK ? SITES.slice(0, 4) : SITES;
    const times = [];
    for (const url of battery) {
        const r = await navMeasureRetry(app, url, 25000);
        const detail = `${r.ms}ms vis:${r.vis} view:${r.bounds}` + (r.retried ? ' (retried)' : '') + (r.fail ? ` [${r.fail}]` : '');
        const netErr = /TIMEOUT|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT|ERR_NAME_NOT_RESOLVED/.test(r.status + ' ' + (r.fail || ''));
        if (r.status === 'ok' && r.vis) { times.push(r.ms); ok(url.replace('https://', ''), detail); }
        else if (netErr) skip(url.replace('https://', ''), `network — ${r.status}${r.fail ? ' ' + r.fail : ''}`);
        else bad(url.replace('https://', ''), `${r.status} ${detail}`); // real app-level failure (crash / not visible / wrong size)
    }
    if (times.length) {
        const sorted = [...times].sort((a, b) => a - b);
        console.log(`    load times  min:${sorted[0]}ms  median:${sorted[Math.floor(sorted.length / 2)]}ms  max:${sorted[sorted.length - 1]}ms`);
    }

    // ── Omnibox (Firefox URL/search detection) ────────────────────────────────
    section('Omnibox URL / search detection');
    await check('bare domain -> https navigate', async () => {
        await omniboxNavigate(page, 'github.com');
        for (let i = 0; i < 60; i++) { const u = await app.evaluate(m_activeUrl); if (/^https:\/\/(www\.)?github\.com/.test(u)) return u; await new Promise(r => setTimeout(r, 200)); }
        return false;
    });
    await check('domain+path -> navigate', async () => {
        await omniboxNavigate(page, 'example.com/foo');
        for (let i = 0; i < 40; i++) { const u = await app.evaluate(m_activeUrl); if (/^https:\/\/example\.com\/foo/.test(u)) return u; await new Promise(r => setTimeout(r, 200)); }
        return false;
    });
    await check('search terms -> search engine', async () => {
        // Capture the navigation START (formatted search URL) so a slow/blocked
        // search page doesn't mask the fact the omnibox did the right thing.
        await app.evaluate(m_armNavWatch);
        await omniboxNavigate(page, 'hello wonderful world');
        for (let i = 0; i < 40; i++) {
            const started = await app.evaluate(m_getNavWatch);
            const cur = await app.evaluate(m_activeUrl);
            if (/[?&]q=hello/.test(started)) return started.slice(0, 45);
            if (/[?&]q=hello/.test(cur)) return cur.slice(0, 45);
            await new Promise(r => setTimeout(r, 200));
        }
        return false;
    });

    await check('that search is remembered and offered again, but not in private', async () => {
        // The check above stops when the search starts; it is kept once its page is there.
        let kept = [];
        for (let i = 0; i < 40 && !kept.length; i++) {
            kept = await app.evaluate(() => global.__northstarTest.windowManager.historyFor('1').pastSearches('hello', 3));
            await sleep(100);
        }
        must(kept.includes('hello wonderful world'), 'the search was not remembered: ' + JSON.stringify(kept));
        // The rows as the dropdown draws them, for "hello w" typed on this tab.
        const rowsHere = async () => {
            await page.click('#searchBar');
            await page.fill('#searchBar', '');
            await page.type('#searchBar', 'hello w', { delay: 8 });
            await sleep(700);
            const rows = await app.evaluate(() => {
                const windowRecord = global.__northstarTest.windowManager.getPrimaryWindow();
                return windowRecord.suggestions.webContents.executeJavaScript('[...document.querySelectorAll("#list .item .primary")].map(e => e.textContent)');
            });
            await page.keyboard.press('Escape');
            return rows;
        };
        const offered = await rowsHere();
        must(offered.includes('hello wonderful world'), 'not offered: ' + JSON.stringify(offered));
        const [home, secret] = await app.evaluate(() => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; const from = t.activeTabIndex; return [from, t.createTab(undefined, true, true)]; });
        await sleep(600);
        const inPrivate = await rowsHere();
        await app.evaluate((_e, [from, tab]) => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; t.showTab(from); t.removeTab(tab); }, [home, secret]);
        await sleep(300);
        must(!inPrivate.includes('hello wonderful world'), 'offered in a private tab');
        return `${offered.length} rows`;
    });

    await check('typed text stays with its tab', async () => {
        const home = await app.evaluate(() => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; const from = t.activeTabIndex; const other = t.createTab(undefined, false, false); return { from, other }; });
        await page.click('#searchBar');
        await page.fill('#searchBar', '');
        await page.type('#searchBar', 'half typed', { delay: 8 });
        const typed = await page.inputValue('#searchBar');
        await app.evaluate((_el, i) => { global.__northstarTest.windowManager.getPrimaryWindow().tabs.showTab(i); }, home.other);
        await new Promise(r => setTimeout(r, 600));
        const after = await page.inputValue('#searchBar');
        await app.evaluate((_el, { from, other }) => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; t.showTab(from); t.removeTab(other); }, home);
        return typed === 'half typed' && after !== typed ? `now "${after}"` : false;
    });
    await check('Alt+Enter in a private tab opens a private tab', async () => {
        const from = await app.evaluate(() => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; const from = t.activeTabIndex; const i = t.createTab(undefined, true, true); return { from, i }; });
        await new Promise(r => setTimeout(r, 600));
        await page.click('#searchBar');
        await page.fill('#searchBar', '');
        await page.type('#searchBar', 'example.com', { delay: 8 });
        await page.keyboard.press('Alt+Enter');
        await new Promise(r => setTimeout(r, 800));
        return app.evaluate((_el, { from, i }) => {
            const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            const opened = t.activeTabIndex, isPrivate = opened !== i && !!t.tab(opened)?.private;
            if (opened !== i) t.removeTab(opened);
            t.removeTab(i);
            t.showTab(from);
            return isPrivate;
        }, from);
    });

    // ── Tab lifecycle ─────────────────────────────────────────────────────────
    section('Tab lifecycle');
    const before = await app.evaluate(m_state);
    await check('createTab increments count', async () => {
        const r = await app.evaluate((el) => { const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs; const n0 = tabs.getTotalTabs(); const i = tabs.createTab(undefined, true, false); return { n0, n1: tabs.getTotalTabs(), i }; });
        return r.n1 === r.n0 + 1;
    });
    await check('removeTab decrements count', async () => {
        const r = await app.evaluate((el) => { const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs; const n0 = tabs.getTotalTabs(); const idx = tabs.activeTabIndex; tabs.removeTab(idx); return { n0, n1: tabs.getTotalTabs() }; });
        return r.n1 === r.n0 - 1;
    });

    // ── Tabs on top ─────────────────────────────────────────────
    section('Tabs on top');
    {
        const chrome = await getChromePage(app);
        // Set, not assumed: this profile outlives a run (the default is pinned in persistence.test.js).
        await app.evaluate(() => global.__northstarTest.windowManager.setTabBarSide('top'));
        await sleep(800);
        await check('the page sits exactly on its card', async () => {
            const side = await chrome.evaluate(() => document.documentElement.dataset.tabbar);
            const page = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.getTabBounds());
            const card = await chrome.evaluate(() => {
                const r = document.getElementById('content-area').getBoundingClientRect();
                return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
            });
            const same = ['x', 'y', 'width', 'height'].every(k => page[k] === card[k]);
            if (side !== 'top' || !same) throw new Error(`${side}: page ${JSON.stringify(page)} vs card ${JSON.stringify(card)}`);
            return `at ${page.x},${page.y}`;
        });
        await check('the app menu opens below the toolbar, not over it', async () => {
            // On a tab of its own: a site's permission prompt takes focus, which closes the menu.
            const own = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.createTab(undefined, true, false));
            await sleep(800);
            const bar = await chrome.evaluate(() => Math.round(document.getElementById('utility-bar').getBoundingClientRect().bottom));
            await chrome.click('#menu-btn');
            await sleep(700);
            const top = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().menu?.getBounds().y ?? -1);
            await chrome.click('#menu-btn');
            await app.evaluate((_el, i) => global.__northstarTest.windowManager.getPrimaryWindow().tabs.removeTab(i), own);
            await sleep(400);
            if (top < bar) throw new Error(`menu at ${top}, toolbar ends at ${bar}`);
            return `menu ${top}, toolbar ends ${bar}`;
        });
    }
    // Everything from here to Essentials is about the sidebar.
    await app.evaluate(() => global.__northstarTest.windowManager.setTabBarSide('side'));
    await sleep(800);

    section('Sidebar order');
    {
        const chrome = await getChromePage(app);
        const drawn = () => chrome.evaluate(() => [...document.querySelectorAll('.tab-button')]
            .filter(b => b.offsetParent !== null).map(b => +b.dataset.index));
        await check('a new tab goes to the bottom, and both layouts share one order', async () => {
            const made = await app.evaluate(() => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const a = t.createTab(undefined, true, false), b = t.createTab(undefined, false, false);
                return { a, b, child: t.createTab(a, false, false) };
            });
            await sleep(700);
            const side = await drawn();
            const want = [made.a, made.child, made.b];
            if (side.slice(-3).join() !== want.join()) throw new Error(`drew ${side}, wanted it to end ${want}`);
            await app.evaluate(() => global.__northstarTest.windowManager.setTabBarSide('top'));
            await sleep(500);
            const top = await drawn();
            await app.evaluate(() => global.__northstarTest.windowManager.setTabBarSide('side'));
            await sleep(500);
            const again = await drawn();
            await app.evaluate((_e, ids) => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                for (const i of ids) t.removeTab(i);
            }, want);
            await sleep(500);
            if (top.join() !== side.join() || again.join() !== side.join()) throw new Error(JSON.stringify({ side, top, again }));
            return `${side.length} tabs`;
        });
    }

    // ── Sidebar context menus ─────────────────────────────────────────────────
    // Every menu ITEM worked; what was broken was reaching them — right-clicking
    // the rail's background opened nothing, which is where "New folder" lives.
    section('Sidebar context menus');
    {
        const chrome = await getChromePage(app);
        const ctxRows = async (selector) => {
            await chrome.evaluate((sel) => {
                const el = document.querySelector(sel);
                if (!el) throw new Error('missing ' + sel);
                const r = el.getBoundingClientRect();
                el.dispatchEvent(new MouseEvent('contextmenu', {
                    bubbles: true,
                    clientX: Math.round(r.left + r.width / 2),
                    clientY: Math.round(r.top + r.height / 2),
                }));
            }, selector);
            await sleep(700);
            const menu = app.windows().find(p => { try { return p.url().includes('CtxMenu/index.html'); } catch { return false; } });
            const rows = menu ? await menu.evaluate(() => [...document.querySelectorAll('.ctx-menu-item')].map(b => (b.querySelector('.row-title') || b).textContent.replace(/\s+/g, ' ').trim())) : [];
            if (menu) await menu.keyboard.press('Escape').catch(() => {});
            await sleep(300);
            return rows;
        };
        await check('the rail background opens the sidebar menu', async () => {
            const rows = await ctxRows('#tab-bar');
            return rows.includes('New folder') ? `${rows.length} items` : false;
        });
        await check('a tab row opens the tab menu', async () => {
            const rows = await ctxRows('.tab-button');
            // U1-2: the tab menu's close row is "Close" (its hint, Ctrl+W, sits in the trailing column).
            return rows.includes('Close') ? `${rows.length} items` : false;
        });
        await check('right-clicking a tab\'s × opens that same menu', async () => {
            const row = '.tab-button.active';
            const usual = await ctxRows(row);
            await chrome.hover(row);
            await chrome.click(row + ' .tab-close', { button: 'right' });
            await sleep(700);
            const menu = app.windows().find(p => { try { return p.url().includes('CtxMenu/index.html'); } catch { return false; } });
            const rows = await menu.evaluate(() => [...document.querySelectorAll('.ctx-menu-item')].map(b => (b.querySelector('.row-title') || b).textContent.replace(/\s+/g, ' ').trim()));
            await menu.keyboard.press('Escape').catch(() => {});
            await sleep(300);
            if (!rows.length || rows.join() !== usual.join())
                throw new Error(JSON.stringify({ usual, rows }));
            return `${rows.length} items`;
        });
        await check('a new folder on the bookmarks bar is named by typing', async () => {
            const got = await app.evaluate(async () => {
                const { windowManager } = global.__northstarTest, windowRecord = windowManager.getPrimaryWindow(), chromeWc = windowRecord.window.webContents;
                const pause = (ms) => new Promise((r) => setTimeout(r, ms));
                const store = windowManager.bookmarksFor(windowRecord.spaceId || '1');
                const shown = windowRecord.tabs.persistence.get('bookmarkBarVisible');
                if (!shown) chromeWc.send('toggle-bookmark-bar');
                await pause(300);
                windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.view.webContents.focus(); // where a menu leaves it
                chromeWc.send('bookmark-new-folder-prompt');
                await pause(700);
                const keyboard = chromeWc.isFocused();
                chromeWc.insertText('Typed name');
                await pause(150);
                for (const type of ['keyDown', 'keyUp']) chromeWc.sendInputEvent({ type, keyCode: 'Enter' });
                await pause(500);
                const made = (await store.getAll()).find((b) => b.type === 'folder' && /Typed name|New Folder/.test(b.title));
                if (made) await store.removeById(made.id);
                chromeWc.send('bookmarks-changed');
                if (!shown) chromeWc.send('toggle-bookmark-bar');
                await pause(200);
                return { keyboard, name: made?.title };
            });
            if (!got.keyboard || got.name !== 'Typed name')
                throw new Error(JSON.stringify(got));
            return got.name;
        });
        await check('the main menu shows your own keys, and a row runs its command', async () => {
            const own = (keys) => app.evaluate((_e, k) => global.__northstarTest.windowManager.getPrimaryWindow().window.webContents
                .executeJavaScript(`window.northstarSettings.set('customShortcuts', ${JSON.stringify(k)})`), keys);
            const open = async () => {
                await chrome.click('#menu-btn');
                await sleep(700);
                return app.windows().find(p => { try { return p.url().includes('renderer/Menu/index.html'); } catch { return false; } });
            };
            await own({ history: ['Alt+Shift+H'] });
            let menu = await open();
            const keys = await menu.evaluate(() => document.querySelector('[data-command="history"] .sc').textContent);
            for (let again = 0; again < 2; again++) {
                menu = menu || await open();
                await menu.click('[data-command="history"]').catch(() => {}); // the menu closes under the click
                await sleep(700);
                menu = null;
            }
            const tabs = await app.evaluate(() => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const found = [...t.records.keys()].filter(i => t.tab(i).view.pageType === 'history');
                for (const i of found) t.removeTab(i);
                return found.length;
            });
            await own({});
            await sleep(300);
            if (!/H$/.test(keys) || !/Shift|⇧/.test(keys) || tabs !== 1)
                throw new Error(JSON.stringify({ keys, tabs }));
            return keys;
        });
        // The toolbar's pill names the space, so the rail has no header for it.
        await check('the space header is hidden; the toolbar pill opens the space menu', async () => {
            const hidden = await chrome.evaluate(() => getComputedStyle(document.getElementById('space-header')).display === 'none');
            const avatar = await ctxRows('#profile-btn');
            return hidden && avatar.length > 3 ? `${avatar.length} items` : false;
        });
        // The space menu is shared by the pill and the foot avatar; its actions
        // live in renderer/lib/spaces.js and space-dialog.js, not with the menu. When
        // they drifted apart, every row that used them silently threw.
        await check('the space menu\'s rows actually do something', async () => {
            const invoke = async (label) => {
                await chrome.evaluate(() => {
                    const el = document.querySelector('#sb-workspaces .sb-ws.active') || document.querySelector('.sb-ws');
                    const r = el.getBoundingClientRect();
                    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) }));
                });
                await sleep(700);
                const menu = app.windows().find(p => { try { return p.url().includes('CtxMenu/index.html'); } catch { return false; } });
                if (!menu) return false;
                const ok = await menu.evaluate((l) => {
                    const b = [...document.querySelectorAll('.ctx-menu-item')].find(x => (x.querySelector('.row-title') || x).textContent.replace(/\s+/g, ' ').trim() === l);
                    if (!b) return false; b.click(); return true;
                }, label);
                await sleep(900);
                return ok;
            };
            // Both open the one space dialog: "Edit space" / "New space".
            const dialogTitle = () => chrome.evaluate(() => {
                const el = document.getElementById('profile-rename-modal');
                return el && !el.classList.contains('hidden') ? document.getElementById('prf-title').textContent : '';
            });
            await invoke('Edit space…');
            const modal = (await dialogTitle()) === 'Edit space';
            await chrome.keyboard.press('Escape');
            await sleep(400);
            await invoke('New space…');
            const creator = (await dialogTitle()) === 'New space';
            await chrome.keyboard.press('Escape');
            await sleep(300);
            must(modal && creator, `rename:${modal} create:${creator}`);
            return 'rename + create both open';
        });

        await check('menu copy is sentence case', async () => {
            const rows = await ctxRows('.tab-button');
            // A second capital inside a label means Title Case ("Close Tab").
            const titled = rows.filter(r => /^[A-Z][a-z]+ [A-Z][a-z]/.test(r));
            must(rows.length, 'the tab menu did not open');
            must(!titled.length, `Title Case: ${titled.join(', ')}`);
            return `${rows.length} rows`;
        });
    }

    // ── Sidebar resize clamp ──────────────────────────────────────────────────
    // The chrome draws the sidebar; main positions the page view. If their
    // clamps disagree the sidebar keeps shrinking on screen after the page has
    // stopped moving, which is what a drag past the minimum used to look like.
    section('Sidebar resize');
    {
        const chrome = await getChromePage(app);
        const widths = async () => ({
            css: await chrome.evaluate(() => Math.round(document.getElementById('tab-bar').getBoundingClientRect().width)),
            card: (await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.getTabBounds())).x,
        });
        // Mid-drag, main follows the OS cursor (ipc/tabs-sidebar.js polls it), so
        // the drag has to move one too: left to the real mouse, the result
        // depends on where it happens to be parked.
        const moveCursor = (x) => app.evaluate(({ screen }, x) => {
            const win = global.__northstarTest.windowManager.getPrimaryWindow().window;
            global.__realCursorPoint ??= screen.getCursorScreenPoint;
            screen.getCursorScreenPoint = () => {
                const b = win.getContentBounds();
                return { x: b.x + x, y: b.y + 300 };
            };
        }, x);
        const releaseCursor = () => app.evaluate(({ screen }) => {
            if (global.__realCursorPoint) screen.getCursorScreenPoint = global.__realCursorPoint;
            delete global.__realCursorPoint;
        });
        const dragTo = async (xs) => {
            await moveCursor(xs[0]);
            await chrome.evaluate(() => { window.tabsUI.startSidebarResize(); });
            let want;
            for (const x of xs) {
                await moveCursor(x);
                want = await chrome.evaluate((x) => {
                    const w = Northstar.util.clampSidebarWidth(x, window.innerWidth);
                    document.documentElement.style.setProperty('--sidebar-w', w + 'px');
                    window.tabsUI.resizeSidebar(w);
                    return w;
                }, x);
                await sleep(60);
            }
            await chrome.evaluate((w) => { window.tabsUI.commitSidebarWidth(w); }, want);
            await sleep(400);
            return { want, ...await widths() };
        };
        const together = (w) => {
            if (w.css !== w.card || w.css !== w.want)
                throw new Error(`chrome ${w.css}, page ${w.card}, expected ${w.want}`);
            return `both ${w.css}`;
        };
        try {
            const narrow = await dragTo([220, 120, 40, 4]);
            await check('dragging past the minimum stops the sidebar AND the page together', async () => together(narrow));
            const wide = await dragTo([600, 1200, 2000]);
            await check('dragging past the maximum stops them together too', async () => {
                if (wide.css <= narrow.css) throw new Error(`never widened: ${narrow.css} -> ${wide.css}`);
                return together(wide);
            });
            await dragTo([256]); // back to the default for the sections below
        } finally {
            await releaseCursor();
        }
    }

    // ── The page card's gutters ───────────────────────────────────────────────
    // The chrome paints the card's backdrop and main positions the native view
    // inside it. When they disagree the difference shows as a missing gutter —
    // compact mode had none on the left, because the rule that removes it says
    // "the sidebar provides the left gutter" and in compact mode there is no
    // sidebar.
    section('Page card gutters');
    {
        const chrome = await getChromePage(app);
        const gutters = async () => {
            const card = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.getTabBounds());
            const win = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().window.getContentBounds());
            const css = await chrome.evaluate(() => {
                const r = document.getElementById('content-area').getBoundingClientRect();
                return { l: Math.round(r.left), r: Math.round(r.right) };
            });
            return {
                nativeRight: win.width - (card.x + card.width),
                cssLeft: css.l, cssRight: win.width - css.r,
                nativeLeft: card.x, agree: css.l === card.x,
            };
        };
        await check('the toolbar is the top of the card, and New tab the foot of the rail', async () => {
            const page = await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.getTabBounds());
            const css = await chrome.evaluate(() => {
                const box = (id) => document.getElementById(id).getBoundingClientRect();
                const bar = box('utility-bar'), row = box('new-tab-btn'), list = box('tabs-container');
                // Windows: where the system's own min/max/close begin.
                const buttons = Math.round(navigator.windowControlsOverlay?.getTitlebarAreaRect().right || 0);
                return { x: Math.round(bar.x), right: Math.round(bar.right), buttons, under: row.top >= list.bottom, gap: Math.round(innerHeight - row.bottom) };
            });
            // There the toolbar stops short of them, by the frame's own gap, so
            // they rest on the window and never on a page's colour.
            const win32 = process.platform === 'win32';
            const right = win32 ? css.buttons - 6 : page.x + page.width;
            if (win32 && !(css.buttons > page.x && css.buttons < page.x + page.width))
                throw new Error(`no window buttons over the page's corner: ${JSON.stringify({ css, page })}`);
            if (css.x !== page.x || Math.abs(css.right - right) > 1 || !css.under || css.gap > 8)
                throw new Error(JSON.stringify({ css, page }));
            return `toolbar ${css.x}–${css.right}`;
        });
        await check('expanded: the chrome card sits exactly where the page does', async () => {
            const g = await gutters();
            if (!g.agree) throw new Error(`chrome ${g.cssLeft} vs page ${g.nativeLeft}`);
            return `both at ${g.nativeLeft}`;
        });
        // Through the bridge, not the button: in compact mode the toolbar
        // collapses, so the button that got us here is no longer clickable.
        await chrome.evaluate(() => window.tabsUI.toggleCompact());
        await sleep(1000);
        await check('compact: the card has the same gutter on both sides', async () => {
            const g = await gutters();
            const said = `left ${g.cssLeft}, right ${g.cssRight}, page at ${g.nativeLeft}`;
            if (g.cssLeft !== g.cssRight || !g.agree) throw new Error(said);
            return said;
        });
        await chrome.evaluate(() => window.tabsUI.toggleCompact());
        await sleep(800);
    }

    // ── Bookmark bar overflow ─────────────────────────────────────────────────
    // "» N" used to open a list drawn in the chrome document, which the page's
    // native view covers. It must be a view of its own, on top.
    section('Bookmark bar overflow');
    {
        const chrome = await getChromePage(app);
        const wasOn = await app.evaluate(() => !!global.__northstarTest.windowManager.getPrimaryWindow().tabs.persistence.get('bookmarkBarVisible'));
        const toggleBar = () => app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().window.webContents.send('toggle-bookmark-bar'));
        const added = await chrome.evaluate(async () => {
            const ids = [];
            for (let i = 0; i < 30; i++) ids.push(await window.browserBookmarks.addFolder('Overflow ' + i));
            return ids.map(x => x?.id ?? x);
        });
        if (!wasOn) await toggleBar();
        const state = () => app.evaluate(() => {
            const windowRecord = global.__northstarTest.windowManager.getPrimaryWindow(), kids = windowRecord.window.contentView.children;
            return { open: !!windowRecord.folderDropdown, top: !!windowRecord.folderDropdown && kids[kids.length - 1] === windowRecord.folderDropdown };
        });
        await check('the overflow list opens above the page, with every hidden entry', async () => {
            await chrome.waitForSelector('.bookmark-bar-more', { timeout: 5000 });
            await sleep(400);
            const n = Number(await chrome.textContent('.bookmark-bar-more'));
            await chrome.click('.bookmark-bar-more');
            await sleep(900);
            const s = await state();
            const list = app.windows().find(p => /FolderDropdown/.test(p.url()));
            const rows = list ? await list.locator('.item').count() : 0;
            if (!s.top || rows !== n) throw new Error(`open ${s.open}, on top ${s.top}, ${rows} rows of ${n}`);
            return `${rows} rows`;
        });
        await check('a second click on the button closes it', async () => {
            await chrome.click('.bookmark-bar-more');
            await sleep(500);
            return !(await state()).open;
        });
        if (!wasOn) await toggleBar();
        await chrome.evaluate(async (ids) => { for (const id of ids) await window.browserBookmarks.removeById(id); }, added);
        await sleep(400);
    }

    // ── Essentials are tabs ───────────────────────────────────────────────────
    // An Essential is not a bookmark that spawns tabs: it owns one, you can
    // browse away inside it, and only "go back to its page" returns it.
    section('Essentials');
    {
        const chrome = await getChromePage(app);
        const tabState = () => app.evaluate(() => {
            const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            return {
                tabs: t.records.size,
                active: t.activeTabIndex,
                activeUrl: String(t.tab(t.activeTabIndex)?.url || ''),
                bound: [...(t.essentialTabs || new Map()).keys()],
            };
        });
        const KEY = 'https://example.com/deep/page';
        await chrome.evaluate((u) => window.essentials.add(u, 'Example', null), KEY);
        await sleep(800);

        let before = await tabState();
        await chrome.click('.essential-tile');
        await sleep(3000);
        const opened = await tabState();
        await check('clicking an Essential opens exactly one tab, bound to it', async () => {
            must(opened.tabs === before.tabs + 1 && opened.bound.length === 1, `tabs ${before.tabs}->${opened.tabs}, bound ${opened.bound.length}`);
            return `${before.tabs} -> ${opened.tabs}`;
        });

        await app.evaluate((el) => {
            const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            t.loadUrl(t.activeTabIndex, 'https://www.wikipedia.org');
        });
        await sleep(3000);
        // From another tab: clicking the Essential you are already in is the
        // "take me back" gesture, which sends it home instead.
        await app.evaluate(() => {
            const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            t.showTab(t.tabOrder.find(i => i !== t.activeTabIndex && t.records.has(i)));
        });
        await sleep(500);
        const away = await tabState();
        await chrome.click('.essential-tile');
        await sleep(1500);
        const again = await tabState();
        await check('clicking it again returns to its tab instead of opening another', async () => {
            must(away.active !== opened.active, 'never left the Essential\'s tab');
            must(again.tabs === opened.tabs && again.active === opened.active && /wikipedia/.test(again.activeUrl),
                `tabs ${again.tabs}, tab ${again.active} (its own is ${opened.active}), url ${again.activeUrl}`);
            return `still ${again.tabs} tabs, on ${again.activeUrl}`;
        });

        await chrome.evaluate((u) => window.essentials.goHome(u, null), KEY);
        await sleep(2500);
        const home = await tabState();
        await check('"go back to its page" returns its tab home', async () => {
            must(home.activeUrl.includes('example.com/deep/page') && home.tabs === opened.tabs, `url ${home.activeUrl}, tabs ${home.tabs}`);
            return home.activeUrl;
        });

        await check('its tile stays marked, and keeps its tab, when the grid is redrawn', async () => {
            await chrome.evaluate((u) => window.essentials.rename(u, null, 'Renamed'), KEY);
            await sleep(700);
            const tile = await chrome.evaluate(() => {
                const t = document.querySelector('.essential-tile');
                return { tip: t.dataset.tip, active: t.classList.contains('is-active'), tab: t.dataset.tabIndex };
            });
            if (tile.tip !== 'Renamed' || !tile.active || !tile.tab) throw new Error(JSON.stringify(tile));
        });
        await check('a tile shows its card beside the rail, a toolbar button its name below it', async () => {
            const card = async (sel) => {
                await chrome.hover(sel);
                await sleep(1500);
                const r = await app.evaluate(() => {
                    const w = global.__northstarTest.windowManager.getPrimaryWindow();
                    return { open: !!w.hoverCardOpen, ...w.hoverCard?.getBounds() };
                });
                // With the bookmark bar out, the name fits in the chrome itself.
                const own = await chrome.evaluate(() => {
                    const l = document.querySelector('.hover-label.shown');
                    return l && { open: true, x: l.offsetLeft, y: l.offsetTop };
                });
                await chrome.mouse.move(400, 300);
                await sleep(500);
                return own || r;
            };
            const tile = await card('.essential-tile'), label = await card('#reload-btn');
            const rail = await chrome.evaluate(() => document.getElementById('tab-bar').getBoundingClientRect().right);
            const bar = await chrome.evaluate(() => document.getElementById('reload-btn').getBoundingClientRect().bottom);
            if (!tile.open || tile.x < rail || !label.open || label.y < bar) throw new Error(JSON.stringify({ tile, label, rail, bar }));
        });

        await chrome.evaluate((u) => window.essentials.setHome(u, null, 'https://example.com/'), KEY);
        await sleep(700);
        await check('the page it goes back to is editable', async () => {
            const list = await chrome.evaluate(() => window.essentials.list());
            must(list[0]?.home === 'https://example.com/', JSON.stringify(list[0]));
            return list[0].home;
        });

        await app.evaluate(() => {
            const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            t.removeTab(t.activeTabIndex);
        });
        await sleep(900);
        await check('closing its tab unbinds it', async () => (await tabState()).bound.length === 0);
        await check('the empty slot beside a lone tile adds the tab you are in, never a private one', async () => {
            const click = async (priv) => {
                await app.evaluate((el, priv) => {
                    const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                    t.loadUrl(t.createTab(undefined, true, priv), 'https://example.org/');
                }, priv);
                await sleep(2500);
                await chrome.click('.ess-slot');
                await sleep(900);
                const urls = await chrome.evaluate(async () => (await window.essentials.list()).map(e => e.url));
                const slots = await chrome.evaluate(() => document.querySelectorAll('.ess-slot').length);
                await app.evaluate(() => { const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs; t.removeTab(t.activeTabIndex); });
                await sleep(400);
                return { urls, slots };
            };
            const priv = await click(true), own = await click(false);
            for (const u of own.urls) if (u !== KEY) await chrome.evaluate((x) => window.essentials.remove(x, null), u);
            await sleep(400);
            if (priv.urls.length !== 1 || own.urls.length !== 2 || !/example\.org/.test(own.urls[1]) || own.slots) throw new Error(JSON.stringify({ priv, own }));
        });
        await chrome.evaluate((u) => window.essentials.remove(u, null), KEY);
        await sleep(500);

        // ── Home screen toggles ───────────────────────────────────────────────
        section('Home screen');
        await check('the Tabs toggle makes the field search open tabs, and nothing else', async () => {
            const [idx, home] = await app.evaluate(() => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                return [t.createLazyTab('https://toggle.example/', 'Toggle target', false), t.openNewTabPage(false)];
            });
            let page = null;
            for (let i = 0; i < 40 && !page; i++) {
                await sleep(250);
                page = app.windows().filter(w => /NewTab\/index\.html(#(?!.*(tabs|private)).*)?$/.test(w.url())).pop();
            }
            if (!page) throw new Error('no home page: ' + app.windows().map(w => w.url()).join(' '));
            await page.waitForSelector('[data-mode="tabs"]');
            await sleep(500);
            const state = () => page.evaluate(() => ({
                on: document.querySelector('[data-mode="tabs"]').getAttribute('aria-pressed'),
                rows: [...document.querySelectorAll('.ntp-sug-title')].map(e => e.textContent),
                none: !!document.querySelector('.ntp-sug-none'),
            }));
            await page.click('[data-mode="tabs"]');
            await sleep(400);
            await page.keyboard.type('toggle tar');
            await sleep(400);
            const found = await state();
            await page.fill('#q', 'example.com');
            await page.keyboard.type('zz');
            await sleep(300);
            await page.keyboard.press('Enter'); // no match: not an address to visit
            await sleep(500);
            const missed = await state();
            await page.fill('#q', 'toggle');
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(700);
            const active = await app.evaluate((_el, ids) => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const a = t.activeTabIndex;
                ids.forEach(i => t.removeTab(i));
                return a;
            }, [idx, home]);
            await sleep(400);
            if (found.rows.join() !== 'Toggle target' || found.on !== 'true' || !missed.none || active !== idx)
                throw new Error(JSON.stringify({ found, missed, active, idx }));
        });

        // ── Moving tabs between windows ───────────────────────────────────────────
        section('Moving tabs');
        await check('a torn-off tab keeps its name, pin and history; a private one gets a private window', async () => {
            const got = await app.evaluate(async ({ ipcMain }) => {
                const nap = (ms) => new Promise(r => setTimeout(r, ms));
                const { windowManager } = global.__northstarTest;
                const main = windowManager.getPrimaryWindow(), t = main.tabs;
                const tear = async (i) => {
                    const had = new Set(windowManager.getAllWindows().map(w => w.id));
                    const wc = main.window.webContents;
                    await ipcMain._invokeHandlers.get('detach-to-new-window')({ sender: wc, senderFrame: wc.mainFrame }, i, 300, 300);
                    let w = null;
                    for (let n = 0; n < 40 && !(w && w.tabs.records.size); n++) { await nap(200); w = windowManager.getAllWindows().find(x => !had.has(x.id)); }
                    await nap(400);
                    return w;
                };
                const shut = (w) => { w.tabs.allowClose = true; w.window.close(); };
                const i = t.createLazyTab('data:text/html,<title>two</title>', 'two', false);
                t.navigationHistory.restoreTab(i, [{ url: 'data:text/html,one' }, { url: 'data:text/html,<title>two</title>' }], 1);
                t.setTabLabel(i, 'Mine'); t.pinTab(i);
                const closed = t.closedTabHistory.length;
                const w = await tear(i);
                const k = w.tabs.activeTabIndex;
                const row = await w.window.webContents.executeJavaScript(`(() => { const b = document.querySelector('.tab-button[data-index="${k}"]'); return [b.classList.contains('pinned'), b.querySelector('.tab-title').textContent, document.querySelectorAll('.tab-button').length]; })()`);
                const out = { row, back: w.tabs.navigationHistory.canGoBack(k), gone: !t.records.has(i), listedClosed: t.closedTabHistory.length - closed };
                shut(w);
                const p = await tear(t.createTab(null, true, true));
                out.privateWindow = p.tabs.isPrivateWindow;
                shut(p);
                await nap(300);
                main.window.focus();
                return out;
            });
            const want = { row: [true, 'Mine', 1], back: true, gone: true, listedClosed: 0, privateWindow: true };
            if (JSON.stringify(got) !== JSON.stringify(want))
                throw new Error(JSON.stringify(got));
        });

        await check('a page keeps running when its tab goes to another window and back', async () => {
            const got = await app.evaluate(async () => {
                const nap = (ms) => new Promise(r => setTimeout(r, ms));
                const { windowManager, tabMove: move } = global.__northstarTest;
                const main = windowManager.getPrimaryWindow(), t = main.tabs;
                const i = t.createTab(null, true);
                t.loadUrl(i, 'data:text/html,<title>live</title><input id=f><body style="height:4000px"><script>window.n=0;setInterval(()=>n++,20)</script>');
                await nap(700);
                const page = t.tab(i).view.webContents;
                const run = (js) => page.executeJavaScript(js, true);
                await run('f.value="half written"; scrollTo(0, 500); window.mark = 1');
                let loads = 0;
                page.on('did-start-navigation', () => loads++);
                const w = move.tearOff(windowManager, main, i, { x: 100, y: 100, width: 900, height: 600 });
                for (let n = 0; n < 40 && !w.tabs.records.size; n++) await nap(100);
                await nap(300);
                const there = await run('[f.value, scrollY, window.mark]');
                const n1 = await run('n');
                await run('document.title = "renamed"');
                await nap(300);
                const k = w.tabs.activeTabIndex;
                const row = await w.window.webContents.executeJavaScript(`document.querySelector('.tab-button[data-index="${k}"] .tab-title').textContent`);
                move.moveTab(windowManager, w, k, main);
                await nap(600);
                const out = { there, row, back: await run('[f.value, scrollY, window.mark]'), running: await run('n') > n1, loads,
                    here: t.tab(t.activeTabIndex).view.webContents === page, emptyWindowClosed: w.window.isDestroyed() };
                t.removeTab(t.activeTabIndex);
                return out;
            });
            const kept = ['half written', 500, 1];
            const want = { there: kept, row: 'renamed', back: kept, running: true, loads: 0, here: true, emptyWindowClosed: true };
            if (JSON.stringify(got) !== JSON.stringify(want))
                throw new Error(JSON.stringify(got));
        });

        await check('an unloaded tab keeps its address and place, and loads again when shown', async () => {
            const got = await app.evaluate(async () => {
                const nap = (ms) => new Promise(r => setTimeout(r, ms));
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const srv = process.getBuiltinModule('http').createServer((_q, s) => s.end('<title>kept</title><body style="height:5000px">'));
                await new Promise(r => srv.listen(0, '127.0.0.1', r));
                const url = `http://127.0.0.1:${srv.address().port}/`;
                const i = t.createTab(null, true);
                t.loadUrl(i, url);
                await nap(500);
                await t.tab(i).view.webContents.executeJavaScript('scrollTo(0, 600)', true);
                await nap(700);
                const j = t.createTab(null, true);
                t.unloadTab(i);
                await nap(1200);
                const kept = t.tab(i).url === url;
                t.showTab(i);
                await nap(1000);
                const loaded = t.tab(i).view.webContents.getURL() === url;
                const y = await t.tab(i).view.webContents.executeJavaScript('scrollY', true);
                t.removeTab(j); t.removeTab(i);
                srv.close();
                return { kept, loaded, y };
            });
            if (!got.kept || !got.loaded || got.y !== 600)
                throw new Error(JSON.stringify(got));
        });

        await check('shortcuts work in a page expanded from a glance', async () => {
            const got = await app.evaluate(async () => {
                const nap = (ms) => new Promise(r => setTimeout(r, ms));
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const srv = process.getBuiltinModule('http').createServer((_q, s) => s.end('<title>peek</title>'));
                await new Promise(r => srv.listen(0, '127.0.0.1', r));
                const url = `http://127.0.0.1:${srv.address().port}/`;
                const i = t.createTab(null, true);
                t.loadUrl(i, url);
                await nap(400);
                t.openGlance(url + 'peek');
                await nap(900);
                t.promoteGlance();
                await nap(500);
                const page = t.tab(i).view.webContents, had = new Set(t.records.keys());
                const press = (keyCode, modifiers = []) => page.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
                press('Escape'); // closed the glance; a tab has nothing to close
                await nap(300);
                const stays = t.records.has(i) && !page.isDestroyed() && page.getURL() === url + 'peek';
                page.focus();
                press('T', ['control']);
                await nap(500);
                const opened = [...t.records.keys()].filter(k => !had.has(k));
                for (const k of [...opened, i]) t.removeTab(k);
                srv.close();
                return { stays, opened: opened.length };
            });
            if (!got.stays || got.opened !== 1)
                throw new Error(JSON.stringify(got));
        });

        // ── Tidy ──────────────────────────────────────────────────────────────────
        section('Tidy');
        await check('the sidebar heading closes duplicates and undo puts them back in place', async () => {
            const urls = ['https://tidy.example/a', 'https://other.example/', 'https://tidy.example/a'];
            const drawn = () => chrome.evaluate(() => [...document.querySelectorAll('#tabs-container .tab-button:not(.ws-hidden):not(.is-essential) .tab-title')].map(e => e.textContent).filter(t => t.startsWith('tidy ')));
            await app.evaluate((_el, us) => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                us.forEach((u, n) => t.createLazyTab(u, 'tidy ' + n, false));
            }, urls);
            await sleep(500);
            const shown = await chrome.evaluate(() => document.getElementById('tidy-btn').offsetWidth > 0);
            await chrome.click('#tidy-btn');
            await sleep(700);
            const menu = app.windows().find(w => /CtxMenu\/index\.html/.test(w.url()));
            await menu.getByText(/duplicate/).first().click({ timeout: 4000 });
            await sleep(600);
            const after = await drawn();
            await chrome.click('#notice-primary', { timeout: 4000 });
            await sleep(600);
            const undone = await drawn();
            const main = await app.evaluate((_el, us) => {
                const t = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
                const mine = t.tabOrder.filter(i => us.includes(t.tab(i)?.url));
                const got = mine.map(i => t.tab(i)?.url);
                mine.forEach(i => t.removeTab(i));
                return got;
            }, urls);
            await sleep(400);
            if (!shown || after.length !== 2 || undone.join() !== 'tidy 0,tidy 1,tidy 2' || main.join() !== urls.join())
                throw new Error(JSON.stringify({ shown, after, undone, main }));
        });
    }

    await app.evaluate(() => global.__northstarTest.windowManager.setTabBarSide('top'));
    await sleep(600);

    // ── Page context menu ─────────────────────────────────────────────────────
    // Built in main from the click's params, so it can be built and INVOKED
    // here without a real right-click.
    section('Page context menu');
    {
        const template = (params) => app.evaluate((_el, p) => {
            const windowRecord = global.__northstarTest.windowManager.getPrimaryWindow();
            let idx = windowRecord.tabs.activeTabIndex;
            for (const [i] of windowRecord.tabs.records) {
                if (/^https?:/i.test(String(windowRecord.tabs.tab(i)?.url || ''))) { idx = i; break; }
            }
            const Ctor = global.__northstarTest.tabContextMenu;
            const menu = new Ctor(windowRecord.tabs.tab(idx).view, p, windowRecord.tabs);
            global.__ctxTemplate = menu.getTemplate();
            return global.__ctxTemplate.map(r => r.label || (r.type === 'separator' ? '—' : '?'));
        }, params);
        const invoke = (label) => app.evaluate((_el, l) => {
            const row = (global.__ctxTemplate || []).find(r => (r.label || '').startsWith(l));
            if (!row || !row.click) return false;
            row.click();
            return true;
        }, label);
        const BASE = {
            editFlags: { canCopy: true, canUndo: false, canRedo: false, canCut: false, canPaste: false },
            selectionText: '', isEditable: false, mediaType: 'none',
        };

        await check('a link offers the whole link menu', async () => {
            const rows = await template({ ...BASE, linkURL: 'https://example.org/a', linkText: 'A' });
            const want = ['Open link in new tab', 'Open link in new window', 'Open link in new private window',
                'Open link beside this page', 'Copy link address', 'Copy clean link', 'Bookmark link'];
            const missing = want.filter(w => !rows.includes(w));
            must(!missing.length, `missing: ${missing.join(', ')}`);
            return `${rows.length} items`;
        });

        await check('from a private tab a link opens privately, and behind keeps the keyboard', async () => {
            const got = await app.evaluate(async () => {
                const { windowManager, tabContextMenu } = global.__northstarTest;
                const t = windowManager.getPrimaryWindow().tabs, before = t.activeTabIndex;
                const pause = (ms) => new Promise((r) => setTimeout(r, ms));
                const here = t.createTab(null, true, true);
                t.loadUrl(here, 'https://example.org/');
                await pause(1500);
                const page = t.tab(here).view.webContents;
                page.focus();
                const rows = new tabContextMenu(t.tab(here).view, { linkURL: 'https://example.org/a', editFlags: {} }, t).getTemplate();
                const had = new Set(t.records.keys());
                rows.find((r) => r.label === 'Open link in new tab').click();
                await pause(1200);
                const made = [...t.records.keys()].find((i) => !had.has(i));
                const r = { isPrivate: t.tab(made)?.private, front: t.activeTabIndex === here, keyboard: page.isFocused() };
                for (const i of [made, here]) t.removeTab(i);
                if (t.records.has(before)) t.showTab(before);
                return r;
            });
            must(got.isPrivate && got.front && got.keyboard, JSON.stringify(got));
            return 'private';
        });

        await check('each half of a split opens its menu under the pointer', async () => {
            const got = await app.evaluate(async () => {
                const windowRecord = global.__northstarTest.windowManager.getPrimaryWindow(), t = windowRecord.tabs, before = t.activeTabIndex;
                const pause = (ms) => new Promise((r) => setTimeout(r, ms));
                const pair = [t.createTab(null, true), t.createTab(null, true)];
                t.splitWithActive(pair[0]);
                await pause(600);
                const off = [];
                for (const i of pair) {
                    const { view } = t.tab(i), at = view.getBounds();
                    view.webContents.emit('context-menu', {}, { x: 50, y: 60, editFlags: {} });
                    await pause(500);
                    off.push([windowRecord.ctxMenuPending?.x - at.x, windowRecord.ctxMenuPending?.y - at.y].join());
                    windowRecord.ctxMenu?.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
                    await pause(300);
                }
                t._clearSplit();
                for (const i of pair) t.removeTab(i);
                if (t.records.has(before)) t.showTab(before);
                return off;
            });
            must(got.join(' ') === '50,60 50,60', got.join(' '));
            return got.join(' ');
        });

        await check('"Search …" names the configured engine, not always Google', async () => {
            await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.persistence.set('searchEngine', 'duckduckgo'));
            const rows = await template({ ...BASE, selectionText: 'electron' });
            const hit = rows.find(r => r.startsWith('Search '));
            await app.evaluate(() => global.__northstarTest.windowManager.getPrimaryWindow().tabs.persistence.set('searchEngine', 'google'));
            must(/DuckDuckGo/.test(hit || ''), `said: ${hit}`);
            return hit;
        });

        await check('"Open link in new window" opens OUR window, not the default browser', async () => {
            const before = await app.evaluate((el) => el.BrowserWindow.getAllWindows().length);
            await template({ ...BASE, linkURL: 'https://example.org/a', linkText: 'A' });
            await invoke('Open link in new window');
            await sleep(2500);
            const after = await app.evaluate((el) => el.BrowserWindow.getAllWindows().length);
            must(after === before + 1, `windows ${before}->${after}`);
            return `windows ${before}->${after}`;
        });

        await check('"Open link beside this page" makes a split', async () => {
            await template({ ...BASE, linkURL: 'https://example.com/split', linkText: 'S' });
            await invoke('Open link beside this page');
            await sleep(2500);
            return await app.evaluate(() => !!global.__northstarTest.windowManager.getPrimaryWindow().tabs.splitPair);
        });

        await check('"Bookmark link" stores it', async () => {
            const URL = 'https://example.net/bookmark-me';
            const store = (op) => app.evaluate((_el, [op, url]) => {
                const windowRecord = global.__northstarTest.windowManager.getPrimaryWindow();
                const space = String(windowRecord.tabs.spaceId || '1');
                return global.__northstarTest.windowManager.bookmarksFor(space)[op](url, space);
            }, [op, URL]);
            // This profile outlives a run, and a link already stored is not added twice.
            await store('remove');
            must(!await store('has'), 'could not clear the last run\'s bookmark');
            await template({ ...BASE, linkURL: URL, linkText: 'Mark' });
            must(await invoke('Bookmark link'), 'no such menu row');
            await sleep(1200);
            const stored = await store('has');
            await store('remove');
            must(stored, 'not in the space\'s bookmarks');
        });
    }

    // ── window.open: popups vs tabs (the fix) ─────────────────────────────────
    section('window.open — popups vs tabs');
    await app.evaluate(m_navMeasure, { url: 'https://example.com', timeoutMs: 20000, fresh: true });
    await check('window.open(features) -> real popup window', async () => {
        const w0 = (await app.evaluate(m_state)).windows;
        await app.evaluate(m_evalInActive, { code: `(()=>{ window.open('https://example.com/','_blank','width=500,height=520'); return 'opened'; })()`, gesture: true });
        for (let i = 0; i < 25; i++) { const w = (await app.evaluate(m_state)).windows; if (w > w0) return `windows ${w0}->${w}`; await new Promise(r => setTimeout(r, 200)); }
        return false;
    });
    await check('target=_blank link -> new tab (not window)', async () => {
        const s0 = await app.evaluate(m_state);
        await app.evaluate(m_evalInActive, { code: `(()=>{const a=document.createElement('a');a.href='https://example.com/blanktest';a.target='_blank';a.textContent='x';document.body.appendChild(a);a.click();})()`, gesture: true });
        for (let i = 0; i < 25; i++) { const s = await app.evaluate(m_state); if (s.tabCount > s0.tabCount && s.windows === s0.windows) return `tabs ${s0.tabCount}->${s.tabCount}`; await new Promise(r => setTimeout(r, 200)); }
        return false;
    });

    // ── Prefetching pages ─────────────────────────────────────────────────────
    // The spare process the engine starts beside a prefetch ended the browser once
    // an extension's worker was given it (main.js, PrefetchUseContentRefactor).
    section('Prefetching pages');
    await check('a prefetched link is fetched without a spare process', async () => {
        const asked = [];
        const server = require('http').createServer((req, res) => {
            asked.push(req.url);
            res.setHeader('content-type', 'text/html');
            res.end('<!doctype html><title>prefetch</title>');
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        try {
            const base = `http://127.0.0.1:${server.address().port}/`;
            const pages = () => app.evaluate(({ app: a }) => a.getAppMetrics().filter(m => m.type === 'Tab').map(m => m.pid));
            await app.evaluate(m_navMeasure, { url: base + 'page', timeoutMs: 8000, fresh: true });
            await sleep(600);
            const before = await pages();
            await app.evaluate(m_evalInActive, { code: `(()=>{const s=document.createElement('script');s.type='speculationrules';s.textContent=JSON.stringify({prefetch:[{urls:['${base}next'],eagerness:'immediate'}]});document.head.append(s);})()` });
            for (let i = 0; i < 25 && !asked.includes('/next'); i++) await sleep(100);
            must(asked.includes('/next'), 'the link was not prefetched, so this proves nothing');
            await sleep(700);
            const extra = (await pages()).filter(pid => !before.includes(pid));
            must(!extra.length, `${extra.length} new page process(es)`);
            return 'fetched, no new process';
        }
        finally { server.closeAllConnections?.(); server.close(); }
    });

    // ── Privacy: HTTPS upgrade + tracker blocking ─────────────────────────────
    section('Privacy protections');
    await check('http:// upgraded to https://', async () => {
        const r = await app.evaluate(m_navMeasure, { url: 'http://example.com', timeoutMs: 20000, fresh: true });
        return /^https:\/\//.test(r.cur) ? r.cur : false;
    });
    await check('tracker requests blocked (stats > 0)', async () => {
        await app.evaluate(m_navMeasure, { url: 'https://www.reddit.com', timeoutMs: 25000, fresh: true });
        await app.evaluate(m_navMeasure, { url: 'https://www.nytimes.com', timeoutMs: 25000, fresh: true });
        const state = await app.evaluate(m_privacyStats);
        if (state.error) throw new Error(state.error);
        return (state.blocked > 0) ? `blocked=${state.blocked} domains=${state.domains}` : false;
    });

    // ── Permissions: block-by-default (Firefox-style) ─────────────────────────
    // NB: the app deliberately reports permissions.query() as available for
    // undecided camera/mic/geo so the site will make the request that triggers
    // the doorhanger. So we assert on the real signals instead: notifications
    // sit at 'default' (never auto-granted) and a live geolocation request does
    // NOT auto-resolve with coordinates (it is blocked/prompted).
    section('Permissions (block-by-default)');
    await app.evaluate(m_navMeasure, { url: 'https://example.com', timeoutMs: 20000, fresh: true });
    await check('notification request is prompted, not auto-granted', async () => {
        // Firefox-style: the request must reach the doorhanger, so it does not
        // resolve to 'granted' on its own within a short window.
        const r = await app.evaluate(m_evalInActive, { code:
            `Promise.race([Notification.requestPermission(), new Promise(res=>setTimeout(()=>res('pending'),2500))])`,
            gesture: true });
        must(r === 'pending', `answered ${r} without a prompt`);
        return r;
    });
    await check('geolocation not auto-granted (prompted/blocked)', async () => {
        const r = await app.evaluate(m_evalInActive, { code:
            `new Promise(res=>{let s=false;navigator.geolocation.getCurrentPosition(()=>{s=true;res('granted')},()=>res('denied'),{timeout:2000});setTimeout(()=>res(s?'granted':'pending'),2500)})`,
            gesture: false });
        must(r === 'pending' || r === 'denied', `answered ${r}`);
        return r;
    });

    // ── Private session isolation ─────────────────────────────────────────────
    section('Private session isolation');
    await check('private tab uses a separate session partition', async () => {
        const r = await app.evaluate((el) => {
            const tabs = global.__northstarTest.windowManager.getPrimaryWindow().tabs;
            const i = tabs.createLazyTab('https://example.com', 'x', false, true, false, true);
            const tab = tabs.tab(i)?.view;
            const def = el.session.defaultSession;
            const same = tab.webContents.session === def;
            const isPriv = !!tab.privateSession;
            try { tabs.removeTab(i); } catch {}
            return { same, isPriv };
        });
        return (!r.same && r.isPriv) ? 'isolated' : false;
    });

    // ── Single-instance lock ──────────────────────────────────────────────────
    section('Single-instance lock');
    await check('second launch is rejected (exits, no rival process)', async () => {
        const { spawn } = require('child_process');
        const electronPath = require('electron'); // path to the electron binary
        const child = spawn(electronPath, ['.', `--user-data-dir=${USER_DATA}`], { cwd: ROOT, stdio: 'ignore' });
        const code = await new Promise((res) => {
            const to = setTimeout(() => { try { child.kill(); } catch {} res('HUNG'); }, 15000);
            child.on('exit', (c) => { clearTimeout(to); res(c === null ? 'signal' : c); });
            child.on('error', () => { clearTimeout(to); res('spawn-error'); });
        });
        // The rival must exit on its own (lock denied). 'HUNG' = it kept running = lock broken.
        // A crash or a failed spawn is not a rejection, so only a clean exit counts.
        must(code === 0, `ended with ${code}`);
        return `exited(${code})`;
    });

    // ── Profile health (cache / service-worker locks) ─────────────────────────
    section('Profile health');
    await check('no disk-cache / service-worker lock errors', async () => {
        const blob = stderr.join('');
        const hits = (blob.match(/Unable to (?:move|create) the cache|Unable to create cache|Gpu Cache Creation failed|Failed to delete the database|Access is denied \(0x5\)/g) || []);
        must(!hits.length, `${hits.length} error(s): ${hits.slice(0, 2).join('; ')}`);
    });

    // ── summary ───────────────────────────────────────────────────────────────
    section('Summary');
    console.log(`  passed:${passed}  failed:${failed}  skipped:${skipped}`);
    if (fails.length) { console.log('\n  FAILURES:'); fails.forEach(f => console.log('   - ' + f)); }

    await app.close();
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('suite crashed:', e && e.stack || e); process.exit(2); });
