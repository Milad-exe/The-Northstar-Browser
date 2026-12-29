// import and export of bookmarks (Netscape html), passwords (csv) and history (csv, export only)
// real files don't agree on attribute order, quotes or column names, so be tolerant
// an exported password file is plain text, the caller has to warn about that
'use strict';
const fs = require('fs');
const log = require('./log');

const escapeHtml = (s) => String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const unescapeHtml = (s) => String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

// items: [{ type: 'bookmark' | 'folder', title, url, children }]
function bookmarksToHtml(items) {
    const lines = [
        '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
        '<!-- This is an automatically generated file. It will be read and overwritten. -->',
        '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
        '<TITLE>Bookmarks</TITLE>',
        '<H1>Bookmarks</H1>',
        '<DL><p>',
    ];
    const walk = (list, depth) => {
        const pad = '    '.repeat(depth);
        for (const item of list || []) {
            if (item.type === 'folder') {
                lines.push(`${pad}<DT><H3>${escapeHtml(item.title || 'Folder')}</H3>`);
                lines.push(`${pad}<DL><p>`);
                walk(item.children, depth + 1);
                lines.push(`${pad}</DL><p>`);
            }
            else if (item.url) {
                const added = item.addedAt ? ` ADD_DATE="${Math.floor(item.addedAt / 1000)}"` : '';
                lines.push(`${pad}<DT><A HREF="${escapeHtml(item.url)}"${added}>${escapeHtml(item.title || item.url)}</A>`);
            }
        }
    };
    walk(items, 1);
    lines.push('</DL><p>');
    return lines.join('\n') + '\n';
}

// returns a flat list of { title, url, folder }, nested folders end up in the closest named one
function parseBookmarksHtml(html) {
    const out = [];
    const stack = []; // folder titles, outermost first
    // the files are flat and written by programs, so a regex is enough
    const token = /<\s*(\/?)\s*(DL|H3|A)\b([^>]*)>([^<]*)/gi;
    let m;
    while ((m = token.exec(html)) !== null) {
        const closing = m[1] === '/';
        const tag = m[2].toUpperCase();
        const attrs = m[3] || '';
        const text = unescapeHtml((m[4] || '').trim());
        if (tag === 'H3' && !closing) {
            stack.push(text || 'Imported');
            continue;
        }
        if (tag === 'DL' && closing) {
            stack.pop();
            continue;
        }
        if (tag === 'A' && !closing) {
            const href = /href\s*=\s*"([^"]*)"/i.exec(attrs) || /href\s*=\s*'([^']*)'/i.exec(attrs);
            const url = href ? unescapeHtml(href[1]) : '';
            if (!/^https?:|^ftp:|^file:/i.test(url))
                continue; // skips bookmarklets and place: entries
            const added = /add_date\s*=\s*"(\d+)"/i.exec(attrs);
            out.push({
                title: text || url,
                url,
                folder: stack.length ? stack[stack.length - 1] : null,
                addedAt: added ? Number(added[1]) * 1000 : null,
            });
        }
    }
    return out;
}

// handles quoted fields, doubled quotes, CRLF and LF
function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    const src = String(text || '').replace(/^﻿/, ''); // Excel adds a BOM
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (quoted) {
            if (c === '"') {
                if (src[i + 1] === '"') { field += '"'; i++; }
                else quoted = false;
            }
            else field += c;
            continue;
        }
        if (c === '"') { quoted = true; continue; }
        if (c === ',') { row.push(field); field = ''; continue; }
        if (c === '\r') continue;
        if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
        field += c;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(cell => cell !== ''));
}

function toCsv(header, rows) {
    const cell = (v) => {
        const s = v == null ? '' : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [header.map(cell).join(','), ...rows.map(r => r.map(cell).join(','))].join('\n') + '\n';
}

// goes by column name, every exporter uses a different order
function parsePasswordCsv(text) {
    const rows = parseCsv(text);
    if (rows.length < 2)
        return [];
    const header = rows[0].map(h => h.trim().toLowerCase().replace(/^"|"$/g, ''));
    const findCol = (...names) => {
        for (const n of names) {
            const i = header.indexOf(n);
            if (i !== -1)
                return i;
        }
        return -1;
    };
    const urlCol = findCol('url', 'origin', 'website', 'login_uri', 'web site', 'hostname');
    const userCol = findCol('username', 'user', 'login', 'login_username', 'email', 'account');
    const passCol = findCol('password', 'login_password', 'pass');
    if (urlCol === -1 || passCol === -1)
        return [];
    const out = [];
    for (const row of rows.slice(1)) {
        const url = (row[urlCol] || '').trim();
        const password = row[passCol] || '';
        if (!url || !password)
            continue;
        let origin = url;
        try { origin = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).origin; }
        catch { continue; }
        out.push({ origin, username: (row[userCol] || '').trim(), password });
    }
    return out;
}

const passwordsToCsv = (records) => toCsv(
    ['url', 'username', 'password'],
    (records || []).map(r => [r.origin, r.username, r.password]),
);

const historyToCsv = (entries) => toCsv(
    ['url', 'title', 'visited_at'],
    (entries || []).map(e => [e.url, e.title || '', e.timestamp ? new Date(e.timestamp).toISOString() : '']),
);

function readText(file) {
    return fs.readFileSync(file, 'utf-8');
}

function writeText(file, text) {
    fs.writeFileSync(file, text, 'utf-8');
    log.info('user-data', `wrote ${file.split('/').pop()}`);
}

module.exports = {
    bookmarksToHtml, parseBookmarksHtml,
    parseCsv, toCsv, parsePasswordCsv, passwordsToCsv, historyToCsv,
    readText, writeText,
};
