const os = require('os');
// the default user agent minus the Electron and app tokens
// pretending to be another engine breaks Cloudflare, Google sign-in and YouTube,
// they compare it with what the JS engine and TLS look like
const CHROME_MAJOR = (process.versions.chrome || '140.0.0.0').split('.')[0];
const CHROME_VERSION = `${CHROME_MAJOR}.0.0.0`; // the real one also has zeros here
class UserAgent {
    static generate() {
        return `Mozilla/5.0 (${platformString()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`;
    }
    static chromeMajor() { return CHROME_MAJOR; }
    // headers are done per session in setupSession()
    static setupTab(tab) {
        tab.webContents.setUserAgent(this.generate());
    }
    // the client hint headers have to match the user agent, w/o them Cloudflare thinks you're a bot
    // lists the engine and our own name, claiming to be another product would be a lie
    static brands() {
        return [
            { brand: 'Chromium', version: CHROME_MAJOR },
            { brand: 'Northstar', version: CHROME_MAJOR },
            { brand: 'Not=A?Brand', version: '24' },
        ];
    }
    static applyClientHintHeaders(headers) {
        for (const key of Object.keys(headers)) {
            const k = key.toLowerCase();
            if (k === 'sec-ch-ua') {
                headers[key] = UserAgent.brands().map(b => `"${b.brand}";v="${b.version}"`).join(', ');
            }
            else if (k === 'sec-ch-ua-platform') {
                headers[key] = secChUaPlatform();
            }
            else if (k === 'sec-ch-ua-mobile') {
                headers[key] = '?0';
            }
        }
    }
    // call once in whenReady, before any window exists
    static setupSession(session) {
        session.setUserAgent(this.generate());
        session.webRequest.onBeforeSendHeaders((details, callback) => {
            const headers = { ...details.requestHeaders };
            UserAgent.applyClientHintHeaders(headers);
            // no DNT here, it's not sent by default and makes you stand out
            if (details.resourceType === 'mainFrame') {
                headers['Accept-Language'] = 'en-US,en;q=0.9';
            }
            callback({ requestHeaders: headers });
        });
    }
    static getPlatformInfo() {
        return { platform: os.platform(), arch: os.arch(), release: os.release(), type: os.type() };
    }
}
function platformString() {
    switch (os.platform()) {
        // frozen at this version in real user agents too
        case 'darwin': return 'Macintosh; Intel Mac OS X 10_15_7';
        case 'win32': return 'Windows NT 10.0; Win64; x64';
        case 'linux': return os.arch() === 'arm64' ? 'X11; Linux aarch64' : 'X11; Linux x86_64';
        default: return 'X11; Linux x86_64';
    }
}
function secChUaPlatform() {
    switch (os.platform()) {
        case 'darwin': return '"macOS"';
        case 'win32': return '"Windows"';
        default: return '"Linux"';
    }
}

module.exports = UserAgent;