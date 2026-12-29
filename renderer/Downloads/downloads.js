"use strict";
// IIFE: compiled as a classic <script>; the wrapper keeps this page's
// top-level names out of the shared global scope.
(() => {
    (function () {
        'use strict';
        const translate = (key, fallback) => {
            try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
            catch (e) { return fallback; }
        };
        try {
            window.Northstar.i18n.init(window.northstarI18n?.getSync() || (window.northstarSettings?.getSync() || {}).i18n || {});
            window.Northstar.i18n.apply(document);
        }
        catch (e) { window.northstarLog?.debug('downloads', 'i18n: ' + e); }
        const listEl = document.getElementById('list');
        const clearBtn = document.getElementById('clear-btn');
        // A file-type icon: one Iconaut path (constant data, never user input).
        const fileIcon = (line, tint) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            + '<path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="' + tint + '"/><path d="' + line + '"/></svg>';
        // the set's own file icons, the set and stroke every
        // other icon in the browser is drawn with.
        const ICONS = {
            image: fileIcon('M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM13.51 2.7L13.51 6.33Q13.51 8.33 15.51 8.33L18.9 8.33M8.39 12.43A0.92 0.92 0 1 0 10.22 12.43A0.92 0.92 0 1 0 8.39 12.43ZM19.55 16.31L18.2 14.97Q16.85 13.62 15.5 14.97L8.77 21.7', 'M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM15.43 4.22L19.55 8.33L13.51 8.33L13.51 5.01A1.13 1.13 0 0 1 15.43 4.22ZM8.39 12.43A0.92 0.92 0 1 0 10.22 12.43A0.92 0.92 0 1 0 8.39 12.43Z'),
            video: fileIcon('M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM13.51 2.7L13.51 6.33Q13.51 8.33 15.51 8.33L18.9 8.33M10.29 14.22Q10.29 12.22 12.04 13.19L13.58 14.05Q15.33 15.02 13.58 15.99L12.04 16.85Q10.29 17.82 10.29 15.82Z', 'M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM15.43 4.22L19.55 8.33L13.51 8.33L13.51 5.01A1.13 1.13 0 0 1 15.43 4.22ZM12.49 13.44L13.06 13.76A1.44 1.44 0 0 1 13.06 16.28L10.29 17.82L10.29 14.74A1.48 1.48 0 0 1 12.49 13.44Z'),
            audio: fileIcon('M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM13.51 2.7L13.51 6.33Q13.51 8.33 15.51 8.33L18.9 8.33M12.65 17.93L12.65 12.61Q12.65 11.25 13.94 11.68L15.23 12.11M9.2 17.93A1.72 1.72 0 1 0 12.65 17.93A1.72 1.72 0 1 0 9.2 17.93Z', 'M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM15.43 4.22L19.55 8.33L13.51 8.33L13.51 5.01A1.13 1.13 0 0 1 15.43 4.22ZM9.2 17.93A1.72 1.72 0 1 0 12.65 17.93A1.72 1.72 0 1 0 9.2 17.93Z'),
            archive: fileIcon('M14 2H8C5.79086 2 4 3.79086 4 6V18C4 20.2091 5.79086 22 8 22H16C18.2091 22 20 20.2091 20 18V8L14 2ZM14 2V5C14 6.65685 15.3431 8 17 8H20M10 2L10 6M10 10L10 14M12 16C12 17.1046 11.1046 18 10 18C8.8954 18 8 17.1046 8 16C8 14.8954 8.8954 14 10 14C11.1046 14 12 14.8954 12 16Z', 'M14 1C14.2652 1 14.5195 1.1054 14.707 1.293L20.707 7.293C20.8946 7.4805 21 7.7348 21 8V18C21 20.7614 18.7614 23 16 23H8C5.2386 23 3 20.7614 3 18V6C3 3.2386 5.2386 1 8 1H14Z'),
            pdf: fileIcon('M4.45 10.81L4.45 3.3Q4.45 2.3 5.45 2.3L12.51 2.3Q13.51 2.3 14.22 3.01L18.84 7.62Q19.55 8.33 19.55 9.33L19.55 10.81M13.44 2.48L13.51 7.33Q13.51 8.33 14.51 8.33L18.9 8.33M2.45 21.7L2.45 15.67Q2.45 14.7 3.42 14.7L4.39 14.7A1.94 1.94 0 0 1 4.39 18.58L2.45 18.58M10.21 17.2L10.21 14.97Q10.21 14.7 10.48 14.7L10.75 14.7A3.5 3.5 0 0 1 10.75 21.7L10.48 21.7Q10.21 21.7 10.21 21.43L10.21 19.2Q10.21 18.2 10.21 17.2ZM21.55 14.7L19.13 14.7Q18.13 14.7 18.13 15.7L18.13 21.7M18.13 18.2L21.07 18.2', 'M4.45 4.56L4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.67 7.45Q19.55 8.33 19.55 9.57L19.55 10.81A161.7 161.7 0 0 0 4.45 10.81L4.45 8.56Q4.45 6.56 4.45 4.56ZM15.43 4.22L19.55 8.33L13.51 8.33L13.51 5.01A1.13 1.13 0 0 1 15.43 4.22Z'),
            doc: fileIcon('M4.5 4.5Q4.5 2.5 6.5 2.5L11.5 2.5Q13.5 2.5 14.91 3.91L18.09 7.09Q19.5 8.5 19.5 10.5L19.5 19.5Q19.5 21.5 17.5 21.5L6.5 21.5Q4.5 21.5 4.5 19.5ZM13.5 2.9L13.5 6.5Q13.5 8.5 15.5 8.5L19 8.5M8.38 13.6L15.62 13.6M8.38 17.82L12 17.82', 'M4.5 4.5Q4.5 2.5 6.5 2.5L11.5 2.5Q13.5 2.5 14.91 3.91L18.09 7.09Q19.5 8.5 19.5 10.5L19.5 19.5Q19.5 21.5 17.5 21.5L6.5 21.5Q4.5 21.5 4.5 19.5ZM15.41 4.41L19.5 8.5L13.5 8.5L13.5 5.2A1.12 1.12 0 0 1 15.41 4.41Z'),
            code: fileIcon('M4.44 4.28Q4.44 2.28 6.44 2.28L11.51 2.28Q13.51 2.28 14.92 3.69L18.15 6.92Q19.56 8.33 19.56 10.33L19.56 19.72Q19.56 21.72 17.56 21.72L6.44 21.72Q4.44 21.72 4.44 19.72ZM13.51 2.68L13.51 6.33Q13.51 8.33 15.51 8.33L18.91 8.33M10.42 12.6L9.38 13.65Q8.33 14.7 9.38 15.75L10.42 16.8M13.58 12.6L14.63 13.65Q15.67 14.7 14.63 15.75L13.58 16.8', 'M4.44 4.28Q4.44 2.28 6.44 2.28L11.51 2.28Q13.51 2.28 14.92 3.69L18.15 6.92Q19.56 8.33 19.56 10.33L19.56 19.72Q19.56 21.72 17.56 21.72L6.44 21.72Q4.44 21.72 4.44 19.72ZM15.44 4.21L19.56 8.33L13.51 8.33L13.51 5A1.13 1.13 0 0 1 15.44 4.21Z'),
            app: fileIcon('M2.82 10.7Q2.82 9.3 3.52 8.09L5.24 5.11Q5.94 3.9 7.34 3.9L16.66 3.9Q18.06 3.9 18.76 5.11L20.48 8.09Q21.18 9.3 21.18 10.7L21.18 19.24Q21.18 20.64 19.78 20.64L4.22 20.64Q2.82 20.64 2.82 19.24ZM2.99 9.3L21.01 9.3M12 3.9L12 9.3', 'M2.82 11.3Q2.82 9.3 4.82 9.3L19.18 9.3Q21.18 9.3 21.18 11.3L21.18 18.64Q21.18 20.64 19.18 20.64L4.82 20.64Q2.82 20.64 2.82 18.64Z'),
            file: fileIcon('M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM13.51 2.7L13.51 6.33Q13.51 8.33 15.51 8.33L18.9 8.33', 'M4.45 4.3Q4.45 2.3 6.45 2.3L11.51 2.3Q13.51 2.3 14.93 3.71L18.13 6.92Q19.55 8.33 19.55 10.33L19.55 19.7Q19.55 21.7 17.55 21.7L6.45 21.7Q4.45 21.7 4.45 19.7ZM15.43 4.22L19.55 8.33L13.51 8.33L13.51 5.01A1.13 1.13 0 0 1 15.43 4.22Z'),
        };
        const EXT_MAP = {
            // images
            png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', bmp: 'image', ico: 'image', heic: 'image', avif: 'image', tiff: 'image',
            // video
            mp4: 'video', mkv: 'video', mov: 'video', avi: 'video', webm: 'video', flv: 'video', wmv: 'video', m4v: 'video',
            // audio
            mp3: 'audio', wav: 'audio', flac: 'audio', aac: 'audio', ogg: 'audio', m4a: 'audio', wma: 'audio',
            // archives
            zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', bz2: 'archive', xz: 'archive', tgz: 'archive',
            // documents
            pdf: 'pdf',
            doc: 'doc', docx: 'doc', txt: 'doc', rtf: 'doc', odt: 'doc', md: 'doc', pages: 'doc',
            xls: 'doc', xlsx: 'doc', csv: 'doc', ppt: 'doc', pptx: 'doc',
            // code
            js: 'code', ts: 'code', jsx: 'code', tsx: 'code', json: 'code', html: 'code', css: 'code', py: 'code', java: 'code', c: 'code', cpp: 'code', h: 'code', rs: 'code', go: 'code', rb: 'code', php: 'code', sh: 'code', xml: 'code', yml: 'code', yaml: 'code',
            // executables / installers
            dmg: 'app', pkg: 'app', exe: 'app', msi: 'app', apk: 'app', deb: 'app', rpm: 'app', appimage: 'app',
        };
        function iconForFilename(name) {
            const dot = (name || '').lastIndexOf('.');
            const ext = dot > -1 ? name.slice(dot + 1).toLowerCase() : '';
            return ICONS[EXT_MAP[ext]] || ICONS.file;
        }
        const SVG_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/><path d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/></svg>';
        const SVG_CANCEL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
        const SVG_PAUSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M4.98 5.36Q4.98 3.36 6.98 3.36L7.57 3.36Q9.57 3.36 9.57 5.36L9.57 18.64Q9.57 20.64 7.57 20.64L6.98 20.64Q4.98 20.64 4.98 18.64ZM14.43 5.36Q14.43 3.36 16.43 3.36L17.02 3.36Q19.02 3.36 19.02 5.36L19.02 18.64Q19.02 20.64 17.02 20.64L16.43 20.64Q14.43 20.64 14.43 18.64Z"/><path d="M4.98 5.36Q4.98 3.36 6.98 3.36L7.57 3.36Q9.57 3.36 9.57 5.36L9.57 18.64Q9.57 20.64 7.57 20.64L6.98 20.64Q4.98 20.64 4.98 18.64ZM14.43 5.36Q14.43 3.36 16.43 3.36L17.02 3.36Q19.02 3.36 19.02 5.36L19.02 18.64Q19.02 20.64 17.02 20.64L16.43 20.64Q14.43 20.64 14.43 18.64Z"/></svg>';
        const SVG_RESUME = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M6.6 5.36Q6.6 3.36 8.26 4.47L17.9 10.89Q19.56 12 17.9 13.11L8.26 19.53Q6.6 20.64 6.6 18.64Z"/><path d="M6.6 5.36Q6.6 3.36 8.26 4.47L17.9 10.89Q19.56 12 17.9 13.11L8.26 19.53Q6.6 20.64 6.6 18.64Z"/></svg>';
        const SVG_RETRY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.18 12A9.18 9.18 0 1 1 18.91 5.95L20.93 7.65M21.18 2.93L21.18 6.9Q21.18 7.9 20.18 7.9L16.21 7.9"/></svg>';
        // Sizes follow the user's locale (1,5 MB vs 1.5 MB) — see
        // renderer/lib/i18n.js. Falls back to the plain format if the shared
        // module is not loaded on this page.
        function fmtBytes(n) {
            if (!n || n < 0)
                return '0 B';
            if (window.Northstar?.i18n)
                return window.Northstar.i18n.bytes(n);
            const units = ['B', 'KB', 'MB', 'GB', 'TB'];
            let i = 0;
            while (n >= 1024 && i < units.length - 1) {
                n /= 1024;
                i++;
            }
            return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
        }
        function statusText(item) {
            switch (item.state) {
                case 'progressing':
                    if (item.paused)
                        return `Paused — ${fmtBytes(item.receivedBytes)} of ${fmtBytes(item.totalBytes)}`;
                    return item.totalBytes > 0
                        ? `${fmtBytes(item.receivedBytes)} of ${fmtBytes(item.totalBytes)}`
                        : `${fmtBytes(item.receivedBytes)}`;
                case 'completed': return fmtBytes(item.totalBytes || item.receivedBytes);
                case 'cancelled': return 'Cancelled';
                case 'interrupted': return 'Failed';
                default: return '';
            }
        }
        function makeBtn(title, svg, onClick) {
            const b = document.createElement('button');
            b.className = 'surface-icon-btn dl-btn';
            b.title = title;
            b.innerHTML = svg;
            b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
            return b;
        }
        function render(items) {
            listEl.innerHTML = '';
            // Clear removes finished rows only: with none, it does nothing,
            // so it says so (and leaves the Tab order).
            clearBtn.disabled = !items.some(i => i.state !== 'progressing');
            if (!items.length) {
                const empty = document.createElement('div');
                empty.className = 'surface-empty';
                const t = document.createElement('div');
                t.className = 'empty-title';
                t.textContent = translate('downloads.empty', 'No downloads yet');
                const h = document.createElement('div');
                h.className = 'empty-hint';
                h.textContent = translate('downloads.emptyHint', 'Files you download appear here.');
                empty.append(t, h);
                listEl.appendChild(empty);
                return;
            }
            items.forEach((item) => {
                const row = document.createElement('div');
                row.className = 'surface-row dl-item' + (item.state === 'completed' ? ' completed' : '');
                row.setAttribute('role', 'listitem');
                // (No OS tooltip with the source URL — UI rule 5.) A finished
                // file can be dragged out, into a folder or another app, as in
                // Chrome; main starts the OS drag with the file itself.
                if (item.state === 'completed' && !item.dangerous) {
                    row.draggable = true;
                    row.addEventListener('dragstart', (e) => {
                        e.preventDefault();
                        window.overlayDownloads.dragOut?.(item.id);
                    });
                }
                const icon = document.createElement('span');
                icon.className = 'dl-icon';
                icon.innerHTML = iconForFilename(item.filename);
                row.appendChild(icon);
                const info = document.createElement('div');
                info.className = 'dl-info';
                const name = document.createElement('span');
                name.className = 'dl-name';
                name.textContent = item.filename;
                info.appendChild(name);
                if (item.state === 'progressing' && item.totalBytes > 0) {
                    const bar = document.createElement('div');
                    bar.className = 'dl-progress';
                    const fill = document.createElement('div');
                    fill.className = 'dl-progress-fill';
                    fill.style.width = `${Math.min(100, (item.receivedBytes / item.totalBytes) * 100)}%`;
                    bar.appendChild(fill);
                    info.appendChild(bar);
                }
                const status = document.createElement('span');
                status.className = 'dl-status' + (item.state === 'interrupted' ? ' error' : '');
                status.textContent = statusText(item);
                info.appendChild(status);
                row.appendChild(info);
                const actions = document.createElement('div');
                actions.className = 'dl-actions';
                if (item.state === 'progressing') {
                    actions.appendChild(item.paused
                        ? makeBtn(translate('downloads.resume', 'Resume'), SVG_RESUME, () => window.overlayDownloads.action('resume', item.id))
                        : makeBtn(translate('downloads.pause', 'Pause'), SVG_PAUSE, () => window.overlayDownloads.action('pause', item.id)));
                    actions.appendChild(makeBtn(translate('downloads.cancel', 'Cancel'), SVG_CANCEL, () => window.overlayDownloads.action('cancel', item.id)));
                }
                else {
                    actions.appendChild(makeBtn(translate('downloads.showInFolder', 'Show in folder'), SVG_FOLDER, () => window.overlayDownloads.action('show-in-folder', item.id)));
                    actions.appendChild(makeBtn(translate('downloads.removeFromList', 'Remove from list'), SVG_CANCEL, () => window.overlayDownloads.action('remove', item.id)));
                }
                row.appendChild(actions);
                if (item.state === 'completed') {
                    if (item.dangerous) {
                        // Executable/script (P1-5): a warning row that takes two
                        // deliberate clicks. The first arms "Keep and open?"; only
                        // the second sends the confirmed open. Opening is refused
                        // in main without that flag, so this is belt-and-braces.
                        row.classList.add('dangerous');
                        row.title = translate('downloads.dangerousHint', 'This type of file can harm your device. Only open it if you trust the source.');
                        row.addEventListener('click', () => {
                            if (row.dataset.armed === '1') {
                                window.overlayDownloads.action('open-file', item.id, true);
                            }
                            else {
                                row.dataset.armed = '1';
                                status.textContent = translate('downloads.keepAndOpen', 'Keep and open?');
                                status.classList.add('warn');
                            }
                        });
                    }
                    else {
                        row.addEventListener('click', () => window.overlayDownloads.action('open-file', item.id));
                    }
                }
                listEl.appendChild(row);
            });
        }
        clearBtn.addEventListener('click', () => window.overlayDownloads.action('clear-finished'));
        document.getElementById('show-all')
            ?.addEventListener('click', () => window.overlayDownloads.action('show-all'));
        window.Northstar?.keys?.rows(document, { selector: '.dl-item, #show-all', typeahead: false });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape')
                window.overlayDownloads.close();
        });
        window.overlayDownloads.onData(render);
        window.overlayDownloads.getAll().then(render).catch(() => { });
    })();
})();
// Overlay enter/exit motion (P1-6): fade the card in on show, play the close
// fade on hide then let main hide the view. No-ops cleanly if the bits are
// missing (card stays visible), and collapses under reduced motion.
(function () {
    try {
        var card = document.getElementById('panel');
        var surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
        if (card && surfaceAnim && window.overlayAnim) {
            window.overlayAnim.onEnter(function () { surfaceAnim.enterCard(card); });
            window.overlayAnim.onLeave(function () { surfaceAnim.exitCard(card, function () { window.overlayAnim.leaveDone(); }); });
        }
    }
    catch (e) { /* animation is non-essential */ }
})();
