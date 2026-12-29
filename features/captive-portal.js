'use strict';
// spots hotel/airport wifi that wants a sign-in first
// fetches a page with a known body over plain HTTP, portals can't intercept HTTPS
// uses Mozilla's detectportal rather than Google's generate_204, w/o cookies or cache
// after a hit it polls until we're online, so the next network can trigger it again
const { net } = require('electron');

const PROBE_URL = 'http://detectportal.firefox.com/success.txt';
const EXPECT = 'success';
const FALLBACK_LOGIN = 'http://neverssl.com/'; // plain HTTP, so portals can intercept it

let checking = false;
let signInOpen = false; // a sign-in tab is already open
let monitorTimer = null;

// split out so it can be tested w/o a network
// 3xx = redirected to the portal's login, 200 + right body = online, 200 + anything else = the
// portal's own page
function classify(status, body, location) {
    if (status >= 300 && status < 400) {
        const loc = Array.isArray(location) ? location[0] : location;
        return { online: false, portal: true, portalUrl: loc || null };
    }
    if (status === 200 && String(body || '').trim() === EXPECT)
        return { online: true, portal: false, portalUrl: null };
    return { online: false, portal: true, portalUrl: null };
}

// never rejects
function probe() {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        try {
            const req = net.request({ url: PROBE_URL, useSessionCookies: false, cache: 'no-cache', redirect: 'manual' });
            req.on('response', (res) => {
                const status = res.statusCode || 0;
                const loc = res.headers.location || res.headers.Location;
                let body = '';
                res.on('data', (c) => { if (body.length < 4096) body += c.toString(); });
                res.on('end', () => finish(classify(status, body, loc)));
            });
            req.on('error', () => finish({ online: false, portal: false, portalUrl: null })); // no network, so not a portal
            setTimeout(() => finish({ online: false, portal: false, portalUrl: null }), 6000);
            req.end();
        }
        catch {
            finish({ online: false, portal: false, portalUrl: null });
        }
    });
}

function startMonitor() {
    if (monitorTimer)
        return;
    monitorTimer = setInterval(async () => {
        const r = await probe();
        if (r.online) {
            signInOpen = false;
            clearInterval(monitorTimer);
            monitorTimer = null;
        }
    }, 5000);
}

// safe to call over and over, only opens one sign-in tab per portal
async function check(onPortal) {
    if (checking)
        return;
    checking = true;
    try {
        const r = await probe();
        if (r.portal) {
            if (!signInOpen && typeof onPortal === 'function') {
                signInOpen = true;
                onPortal(r.portalUrl || FALLBACK_LOGIN);
                startMonitor();
            }
        }
        else if (r.online) {
            signInOpen = false;
        }
        return r;
    }
    finally {
        checking = false;
    }
}

module.exports = { probe, check, classify };
