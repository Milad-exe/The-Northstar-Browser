// the Halo theme: modes, accents, glow and tint
// the base tokens are in ui.css and themes.css, css() makes one rule that goes on top of them
// migrate() turns a theme from an older version into the closest match

// the # is optional, null if it isn't a hex colour
function hexRgb(hex) {
    if (typeof hex !== 'string')
        return null;
    let h = hex.trim().replace(/^#+/, '');
    if (h.length === 3)
        h = h.split('').map(c => c + c).join('');
    if (h.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(h))
        return null;
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
}

function srgbToLinear(c) {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

// like %, but never negative
function remEuclid(a, b) {
    const r = a % b;
    return r < 0 ? r + Math.abs(b) : r;
}

const TO_DEG = 180 / Math.PI;
const TO_RAD = Math.PI / 180;

// null if it isn't a hex colour
function chromaHue(hex) {
    const rgb = hexRgb(hex);
    if (!rgb)
        return null;
    const [r, g, b] = rgb.map(srgbToLinear);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
    return [Math.sqrt(A * A + B * B), remEuclid(Math.atan2(B, A) * TO_DEG, 360)];
}

function encode(c) {
    return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

const cube = x => x * x * x;

// null = not in sRGB
function lchRgb(L, C, h) {
    const a = C * Math.cos(h * TO_RAD), b = C * Math.sin(h * TO_RAD);
    const l_ = cube(L + 0.3963377774 * a + 0.2158037573 * b);
    const m_ = cube(L - 0.1055613458 * a - 0.0638541728 * b);
    const s_ = cube(L - 0.0894841775 * a - 1.2914855480 * b);
    const rgb = [
        4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
        -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
        -0.0041960863 * l_ - 0.7034186147 * m_ + 1.7076147010 * s_,
    ];
    if (!rgb.every(v => v >= -1e-4 && v <= 1 + 1e-4))
        return null;
    return rgb.map(v => encode(Math.min(1, Math.max(0, v))));
}

// lowers the chroma until it fits sRGB
function lchHex(L, C, h) {
    let rgb = lchRgb(L, C, h);
    if (!rgb) {
        let lo = 0, hi = C;
        for (let i = 0; i < 24; i++) {
            const mid = (lo + hi) / 2;
            if (lchRgb(L, mid, h))
                lo = mid;
            else
                hi = mid;
        }
        rgb = lchRgb(L, lo, h) || [L, L, L];
    }
    const toHexByte = v => Math.min(255, Math.max(0, Math.round(v * 255)));
    return '#' + rgb.map(v => toHexByte(v).toString(16).padStart(2, '0')).join('');
}

const parseMode = s => (s === 'light' ? 'light' : 'dark');
const themeId = mode => (mode === 'light' ? 'halo-light' : 'halo');
// anything unknown is dark
const parseModePref = s => (s === 'light' || s === 'system' ? s : 'dark');
function resolveMode(pref, systemLight) {
    if (pref === 'light')
        return 'light';
    if (pref === 'system')
        return systemLight ? 'light' : 'dark';
    return 'dark';
}

const accentTone = (accent, accent2, on) => ({ accent, accent2, on });

// in the order the picker shows them
// dark ones sit around chroma 0.13 at L 0.74, brighter looks neon. blue is darker, it washed out
// light ones have at least 4.5:1 with white text
const ACCENTS = Object.freeze([
    { id: 'magenta', name: 'Magenta', dark: accentTone('#ed86a4', '#ff9bb8', '#250e15'), light: accentTone('#d81b6a', '#b8155a', '#ffffff') },
    { id: 'coral', name: 'Coral', dark: accentTone('#f18b73', '#ffa28c', '#250f09'), light: accentTone('#ae3f2b', '#963523', '#ffffff') },
    { id: 'amber', name: 'Amber', dark: accentTone('#da9e3f', '#eeb154', '#201301'), light: accentTone('#965800', '#7d4a00', '#ffffff') },
    { id: 'green', name: 'Green', dark: accentTone('#4cc493', '#61d8a6', '#021c11'), light: accentTone('#11865a', '#0d6f4a', '#ffffff') },
    { id: 'teal', name: 'Teal', dark: accentTone('#15c5b1', '#3cd9c4', '#001b17'), light: accentTone('#007a6f', '#00665d', '#ffffff') },
    { id: 'blue', name: 'Blue', dark: accentTone('#4c8df6', '#6ea5ff', '#06122a'), light: accentTone('#1f68e0', '#1857c0', '#ffffff') },
    { id: 'violet', name: 'Violet', dark: accentTone('#af9af5', '#c1b0ff', '#171226'), light: accentTone('#6d4ae0', '#5b3bc4', '#ffffff') },
    { id: 'graphite', name: 'Graphite', dark: accentTone('#e4e4e7', '#ffffff', '#111113'), light: accentTone('#3f3f46', '#27272a', '#ffffff') },
]);
const DEFAULT_ACCENT = 'blue';

const accentById = id => ACCENTS.find(a => a.id === id) || null;
const defaultAccent = () => accentById(DEFAULT_ACCENT) || ACCENTS[0];

const choiceOf = a => ({ id: a.id, name: a.name, dark: { ...a.dark }, light: { ...a.light } });
const isCustomChoice = c => String(c?.id || '').startsWith('#');

// keeps the hue, sets the lightness per mode like the ones above
function customAccent(hex) {
    const rgb = hexRgb(hex);
    if (!rgb)
        return null;
    const id = '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
    const ch = chromaHue(id);
    if (!ch)
        return null;
    const c = Math.min(ch[0], 0.24), h = ch[1];
    const tone = (l, l2, on) => ({ accent: lchHex(l, c, h), accent2: lchHex(l2, c, h), on });
    return {
        id,
        name: 'Custom',
        dark: tone(0.74, 0.80, lchHex(0.2, Math.min(c, 0.04), h)),
        light: tone(0.53, 0.47, '#ffffff'),
    };
}

// an id from ACCENTS or a #rrggbb
function accentFromStored(v) {
    const s = typeof v === 'string' ? v.trim() : '';
    const a = accentById(s);
    return a ? choiceOf(a) : customAccent(s);
}

const accentColors = c => ({ id: c.id, name: c.name, dark: c.dark.accent, light: c.light.accent, custom: isCustomChoice(c) });

const parseGlow = s => (s === 'subtle' || s === 'full' ? s : 'off');
// alphas for the glow and its wash
function glowAlphas(glow, mode) {
    const [g, w] = mode === 'light' ? [0.45, 0.07] : [0.6, 0.11];
    if (glow === 'off')
        return [0, 0];
    if (glow === 'full')
        return [Math.min(g * 1.4, 0.9), w * 1.9];
    return [g, w];
}

const ground = (shell, page, bg, surface, surface2, plate, track) => ({ shell, page, bg, surface, surface2, plate, track });

// only slightly warmer or cooler, never a real colour
const TINTS = Object.freeze([
    {
        id: 'neutral', name: 'Neutral',
        dark: ground('#0e0e10', '#151517', '#09090a', '#1b1b1e', '#222226', ['#2a2a2f', '#212125'], '#0b0b0c'),
        light: ground('#ececee', '#ffffff', '#e3e3e7', '#ffffff', '#f5f5f7', ['#ffffff', '#fafafb'], '#e6e6ea'),
    },
    {
        id: 'warm', name: 'Warm',
        dark: ground('#100f0d', '#171513', '#0a0908', '#1d1b18', '#24211e', ['#2d2a26', '#23211d'], '#0c0b09'),
        light: ground('#eeebe6', '#fffdf9', '#e5e1da', '#fffdf9', '#f7f4ef', ['#fffdf9', '#faf7f2'], '#e7e3dc'),
    },
    {
        id: 'cool', name: 'Cool',
        dark: ground('#0c0e11', '#13161a', '#08090b', '#191c21', '#1f2329', ['#282c33', '#1f2329'], '#090b0d'),
        light: ground('#e9ecf0', '#ffffff', '#dfe3e9', '#ffffff', '#f3f5f8', ['#ffffff', '#f8f9fb'], '#e2e6eb'),
    },
]);
const DEFAULT_TINT = 'neutral';
const tintById = id => TINTS.find(t => t.id === id) || null;

// missing or unknown values get the default
function appearanceFromJson(v) {
    const s = k => (v && typeof v === 'object' && typeof v[k] === 'string' ? v[k] : '');
    return {
        mode: parseModePref(s('mode')),
        accent: accentFromStored(s('accent')) || choiceOf(defaultAccent()),
        glow: parseGlow(s('glow')),
        tint: tintById(s('tint')) || TINTS[0],
    };
}
const appearanceToJson = a => ({ mode: a.mode, accent: a.accent.id, glow: a.glow, tint: a.tint.id });
const defaultAppearance = () => appearanceFromJson({});

function rgba(hex, a) {
    const [r, g, b] = hexRgb(hex) || [0, 0, 0];
    const x = Math.round(a * 1000) / 1000;
    return `rgba(${r},${g},${b},${x})`;
}

// white, unless the accent is so pale you couldn't see it
function toggleKnobColor(i) {
    const [r, g, b] = (hexRgb(i.accent) || [0, 0, 0]).map(srgbToLinear);
    const contrast = 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
    return contrast < 1.6 ? i.on : '#ffffff';
}

// has to beat the Halo blocks in the stylesheet, but not a private window's background
const SELECTOR = 'html[data-theme][data-theme^="halo"]:not([data-private-window="true"]):not([data-private-tab="true"])';

// [name, value] pairs, the order matters
function tokens(mode, accent, glow, tint) {
    const light = mode === 'light';
    const i = light ? accent.light : accent.dark;
    const g = light ? tint.light : tint.dark;
    const [glowAlpha, washAlpha] = glowAlphas(glow, mode);
    const wash = light ? 0.12 : 0.18;
    return [
        ['--shell', g.shell],
        ['--page', g.page],
        ['--bg', g.bg],
        ['--surface', g.surface],
        ['--surface-2', g.surface2],
        ['--plate', `linear-gradient(180deg, ${g.plate[0]} 0%, ${g.plate[1]} 100%)`],
        ['--track', g.track],
        ['--accent', i.accent],
        ['--accent-2', i.accent2],
        ['--accent-ink', i.on],
        ['--accent-knob', toggleKnobColor(i)],
        ['--accent-wash', rgba(i.accent, wash)],
        ['--glow', rgba(i.accent, glowAlpha)],
        ['--glow-wash', rgba(i.accent, washAlpha)],
    ];
}

function css(mode, accent, glow, tint) {
    return `${SELECTOR}{${tokens(mode, accent, glow, tint).map(([k, v]) => `${k}:${v};`).join('')}}`;
}

const hueDist = (a, b) => {
    const d = remEuclid(a - b, 360);
    return Math.min(d, 360 - d);
};

// almost grey = Graphite
function nearestAccent(hex) {
    const graphite = accentById('graphite') || ACCENTS[0];
    const ch = chromaHue(hex);
    if (!ch)
        return defaultAccent();
    if (ch[0] < 0.04)
        return graphite;
    const hueOf = a => (chromaHue(a.dark.accent) || [0, 0])[1];
    let best = null, bestD = Infinity;
    for (const a of ACCENTS) {
        if (a.id === 'graphite')
            continue;
        const d = hueDist(hueOf(a), ch[1]);
        if (d < bestD) { best = a; bestD = d; }   // first one wins a tie
    }
    return best || defaultAccent();
}

const BUILTIN_MIGRATION = {
    halo: ['dark', DEFAULT_ACCENT],
    'halo-light': ['light', DEFAULT_ACCENT],
    fog: ['light', 'blue'], clay: ['light', 'blue'],
    harbour: ['dark', 'blue'], dusk: ['dark', 'blue'],
    blocks: ['dark', 'amber'],
    aurora: ['dark', 'teal'],
    sunset: ['dark', 'magenta'],
    ember: ['dark', 'coral'],
    meadow: ['light', 'green'],
    orchid: ['light', 'violet'],
    bare: ['dark', 'coral'], gauge: ['dark', 'coral'],
    'bare-paper': ['light', 'coral'], 'gauge-light': ['light', 'coral'],
};

// returns [mode, accent id], null if the id is unknown or was the old default
// `customs` is the stored customThemes list
function migrate(id, customs) {
    const s = typeof id === 'string' ? id : '';
    if (s === '' || s === 'default')
        return null;
    if (Object.prototype.hasOwnProperty.call(BUILTIN_MIGRATION, s))
        return BUILTIN_MIGRATION[s].slice();
    if (!s.startsWith('custom:') || !Array.isArray(customs))
        return null;
    const t = customs.find(x => x && typeof x === 'object' && x.id === s);
    const seed = t?.seed;
    if (!seed || typeof seed !== 'object')
        return null;
    const mode = parseMode(typeof seed.mode === 'string' ? seed.mode : '');
    const chroma = h => (chromaHue(h) || [0])[0];
    // wheel themes have no accent, their most colourful dot was used as one
    let pick = typeof seed.accent === 'string' ? seed.accent : null;
    if (pick === null && Array.isArray(seed.colors)) {
        for (const c of seed.colors.filter(x => typeof x === 'string')) {
            if (pick === null || chroma(c) >= chroma(pick))   // last one wins a tie
                pick = c;
        }
    }
    return [mode, pick !== null ? nearestAccent(pick).id : DEFAULT_ACCENT];
}

module.exports = {
    hexRgb, chromaHue, lchHex,
    parseMode, parseModePref, resolveMode, themeId,
    ACCENTS, DEFAULT_ACCENT, accentById, accentFromStored, custom: customAccent, accentColors, isCustomChoice,
    parseGlow, glowAlphas,
    TINTS, DEFAULT_TINT, tintById,
    appearanceFromJson, appearanceToJson, defaultAppearance,
    SELECTOR, tokens, css, rgba,
    nearestAccent, migrate,
};
