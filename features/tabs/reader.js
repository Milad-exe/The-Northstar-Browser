'use strict';
// reader mode and picture-in-picture
 // mixed into Tabs, `this` is the Tabs instance
const log = require('../log');
const { resolveAppFile } = require('../../app-paths');
const { READERABLE_JS, EXTRACT_JS, PIP_JS } = require('../reader');

module.exports = {
    detectReaderable(index, tab) {
        if (this.tab(index)?.reading)
            return; // already the reader page
        const url = (tab.webContents.getURL && tab.webContents.getURL()) || '';
        if (!/^https?:/.test(url)) {
            if (index === this.activeTabIndex) {
                try {
                    this.mainWindow.webContents.send('reader-state', { index, active: false, available: false });
                }
                catch (e) { log.debug('tabs', 'url', e); }
            }
            return;
        }
        tab.webContents.executeJavaScript(READERABLE_JS, true)
            .then((ok) => {
            tab._readerable = !!ok; // the page menu uses this
            try {
                this.mainWindow.webContents.send('reader-state', { index, active: false, available: !!ok });
            }
            catch (e) { log.debug('tabs', 'url', e); }
        })
            .catch((e) => log.warn('tabs', 'reader availability check', e));
    },
    async toggleReader(index) {
        const tab = this.tab(index)?.view;
        if (!tab)
            return;
        if (this.tab(index)?.reading) {
            // back to the original page
            const orig = this.tab(index)?.articleUrl;
            this.updateTab(index, { reading: false, article: null });
            tab.setNavigatingProgrammatically(true);
            if (orig) {
                this.updateTab(index, { url: orig });
                tab.webContents.loadURL(orig);
            }
            else
                tab.webContents.reload();
            return;
        }
        let article = null;
        try {
            article = await tab.webContents.executeJavaScript(EXTRACT_JS, true);
        }
        catch (e) { log.debug('tabs', 'toggleReader', e); }
        if (!article || !article.ok) {
            try {
                this.mainWindow.webContents.send('reader-failed', { index });
            }
            catch (e) { log.debug('tabs', 'toggleReader', e); }
            return;
        }
        this.updateTab(index, { reading: true, article, articleUrl: tab.webContents.getURL() });
        tab.setNavigatingProgrammatically(true);
        tab.webContents.loadFile(resolveAppFile('renderer/Reader/index.html'));
    },
    getReaderArticle(index) {
        return this.tab(index)?.article || null;
    },
    togglePictureInPicture(index) {
        const tab = this.tab(index)?.view;
        if (!tab || !tab.webContents || tab.webContents.isDestroyed())
            return;
        // true = counts as a user gesture, picture-in-picture needs one
        tab.webContents.executeJavaScript(PIP_JS, true).catch((e) => log.warn('tabs', 'picture-in-picture', e));
    },
};
