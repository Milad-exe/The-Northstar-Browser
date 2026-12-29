'use strict';
// IIFE so the early return works
(() => {
    // skip our own renderer pages
    if (location.protocol === 'file:')
        return;
    // a preload runs in an isolated world, a <script> tag is how the patches reach the page
    const PATCH = `(function () {
    if (window.__inkPrivH) return;
    window.__inkPrivH = true;

    // ── Canvas fingerprint noise ──────────────────────────────────────────────
    var _gi = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (sx, sy, sw, sh) {
        var d = _gi.call(this, sx, sy, sw, sh);
        var a = d.data;
        for (var i = 0; i < a.length; i += 4) {
            a[i]   = Math.max(0, Math.min(255, a[i]   + ((Math.random() * 2 - 1) | 0)));
            a[i+1] = Math.max(0, Math.min(255, a[i+1] + ((Math.random() * 2 - 1) | 0)));
            a[i+2] = Math.max(0, Math.min(255, a[i+2] + ((Math.random() * 2 - 1) | 0)));
        }
        return d;
    };

    // ── Navigator normalization ───────────────────────────────────────────────
    try {
        Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: function () { return 4; }, configurable: true });
        Object.defineProperty(Navigator.prototype, 'deviceMemory',        { get: function () { return 8; }, configurable: true });
        Object.defineProperty(Navigator.prototype, 'languages',           { get: function () { return Object.freeze(['en-US', 'en']); }, configurable: true });
        Object.defineProperty(Navigator.prototype, 'connection',          { get: function () { return undefined; }, configurable: true });
        Object.defineProperty(Navigator.prototype, 'mozConnection',       { get: function () { return undefined; }, configurable: true });
        Object.defineProperty(Navigator.prototype, 'webkitConnection',    { get: function () { return undefined; }, configurable: true });
    } catch (e) {}

    // ── Block media device enumeration ────────────────────────────────────────
    // enumerateDevices() reveals number/types of cameras and microphones — a
    // stable fingerprinting signal.
    try {
        if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
            Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
                value: function () { return Promise.resolve([]); },
                configurable: true, writable: true
            });
        }
    } catch (e) {}

    // ── WebRTC IP leak — JS-level defence-in-depth ────────────────────────────
    // Session-level setWebRTCIPHandlingPolicy is the primary block; this clears
    // STUN/TURN servers as a secondary layer.
    try {
        var _RTC = window.RTCPeerConnection;
        if (_RTC) {
            var PatchedRTC = function (cfg, constraints) {
                if (cfg && cfg.iceServers) cfg = Object.assign({}, cfg, { iceServers: [] });
                return new _RTC(cfg, constraints);
            };
            PatchedRTC.prototype = _RTC.prototype;
            window.RTCPeerConnection = PatchedRTC;
        }
    } catch (e) {}
})();`;
    function injectNow() {
        const root = document.documentElement || document.head || document.body;
        if (!root)
            return false;
        const s = document.createElement('script');
        s.textContent = PATCH;
        root.appendChild(s);
        s.remove();
        return true;
    }
    // there may be no root element yet, and by DOMContentLoaded the page's scripts have already run
    if (!injectNow()) {
        try {
            new MutationObserver((_m, obs) => { if (injectNow())
                obs.disconnect(); })
                .observe(document, { childList: true });
        }
        catch { }
    }
})();
