// The chrome's extension toolbar: <browser-action-list> and
// <button is="browser-action">, the shell's own version of
// electron-chrome-extensions' browser-action module. Same elements,
// attributes and IPC (`crx-msg-remote`), so renderer/renderer.js drives them
// unchanged; icons arrive in the state as data URLs (there is no crx://
// scheme here). bridge.js hands it out for that module's require path.
function __nsInjectBrowserAction(ipcRenderer) {
  'use strict';
  if (customElements.get('browser-action-list')) return;
  const actionMap = new Map();
  const observers = new Map();
  const listeners = new Set();
  const invoke = (name, partition, ...args) => ipcRenderer.invoke('crx-msg-remote', partition, name, ...args);
  const browserAction = {
    getAction: (id) => actionMap.get(id),
    async getState(partition) {
      const state = await invoke('browserAction.getState', partition);
      for (const a of state.actions) actionMap.set(a.id, a);
      queueMicrotask(() => { for (const fn of listeners) fn(state); });
      return state;
    },
    activate: (partition, details) => invoke('browserAction.activate', partition, details),
    addObserver(partition) {
      observers.set(partition, (observers.get(partition) || 0) + 1);
    },
    removeObserver(partition) {
      const n = Math.max((observers.get(partition) || 0) - 1, 0);
      if (n) observers.set(partition, n); else observers.delete(partition);
    },
  };
  const report = (e) => console.error('[browser-action] ' + e);
  ipcRenderer.on('browserAction.update', () => {
    for (const partition of observers.keys()) browserAction.getState(partition).catch(report);
  });
  window.browserAction = browserAction;
  const DEFAULT_PARTITION = '_self';

  class BrowserActionElement extends HTMLButtonElement {
    get tab() { const t = parseInt(this.getAttribute('tab') || '', 10); return isNaN(t) ? -1 : t; }
    set tab(t) { this.setAttribute('tab', `${t}`); }
    get partition() { return this.getAttribute('partition'); }
    set partition(p) { if (p) this.setAttribute('partition', p); else this.removeAttribute('partition'); }
    get alignment() { return this.getAttribute('alignment') || ''; }
    set alignment(a) { this.setAttribute('alignment', a); }
    static get observedAttributes() { return ['id', 'tab', 'partition', 'alignment']; }
    constructor() {
      super();
      this.addEventListener('click', (e) => this.activate(e));
      this.addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); e.preventDefault(); this.activate(e); });
    }
    connectedCallback() { if (this.isConnected) this.update(); }
    attributeChangedCallback() { if (this.isConnected) this.update(); }
    activate(event) {
      const r = this.getBoundingClientRect();
      browserAction.activate(this.partition || DEFAULT_PARTITION, {
        eventType: event.type, extensionId: this.id, tabId: this.tab, alignment: this.alignment,
        anchorRect: { x: r.left, y: r.top, width: r.width, height: r.height },
      }).catch(report);
    }
    update() {
      const a = browserAction.getAction(this.id);
      if (!a) return;
      const info = Object.assign({}, a, (a.tabs || {})[this.tab] || {});
      this.title = typeof info.title === 'string' ? info.title : '';
      if (info.icon) {
        this.classList.remove('no-icon');
        this.style.backgroundImage = `url("${info.icon}")`;
      } else {
        this.classList.add('no-icon');
        this.style.backgroundImage = '';
        this.dataset.letter = (this.title || '?').charAt(0);
      }
      let badge = this.querySelector('.badge');
      if (info.text) {
        if (!badge) { badge = document.createElement('div'); badge.className = 'badge'; badge.part = 'badge'; this.appendChild(badge); }
        badge.textContent = info.text;
        badge.style.color = '#fff';
        badge.style.backgroundColor = info.color || '#666';
      } else if (badge) badge.remove();
    }
  }

  class BrowserActionListElement extends HTMLElement {
    constructor() {
      super();
      this.observing = false;
      this.update = (state) => {
        const tab = this.tab != null && this.tab >= 0 ? this.tab : (state.activeTabId ?? -1);
        for (const a of state.actions) {
          let node = this.shadowRoot.querySelector(`[id="${CSS.escape(a.id)}"]`);
          if (!node) {
            node = document.createElement('button', { is: 'browser-action' });
            node.id = a.id;
            node.className = 'action';
            node.part = 'action';
            this.shadowRoot.appendChild(node);
          }
          if (this.partition) node.partition = this.partition;
          if (this.alignment) node.alignment = this.alignment;
          node.tab = tab;
          node.update();
        }
        for (const node of this.shadowRoot.querySelectorAll('.action')) {
          if (!state.actions.some((a) => a.id === node.id)) node.remove();
        }
      };
      const root = this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = ':host{display:flex;flex-direction:row;gap:5px}'
        + '.action{width:28px;height:28px;background-color:transparent;background-position:center;background-repeat:no-repeat;background-size:70%;border:none;border-radius:4px;padding:0;position:relative;outline:none}'
        + '.action:hover{background-color:var(--browser-action-hover-bg,rgba(255,255,255,.3))}'
        + '.action.no-icon::after{content:attr(data-letter);text-transform:uppercase;font-size:.7rem;background-color:#757575;color:#fff;border-radius:4px;position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:80%;height:80%;display:flex;align-items:center;justify-content:center}'
        + '.badge{box-shadow:0 0 1px 1px var(--browser-action-badge-outline,#444);box-sizing:border-box;max-width:100%;height:12px;padding:0 2px;border-radius:2px;position:absolute;bottom:1px;right:0;pointer-events:none;line-height:1.5;font-size:9px;overflow:hidden;white-space:nowrap}';
      root.appendChild(style);
    }
    get tab() { const t = parseInt(this.getAttribute('tab') || '', 10); return isNaN(t) ? null : t; }
    get partition() { return this.getAttribute('partition'); }
    get alignment() { return this.getAttribute('alignment') || ''; }
    static get observedAttributes() { return ['tab', 'partition', 'alignment']; }
    connectedCallback() {
      if (!this.observing) {
        listeners.add(this.update);
        browserAction.addObserver(this.partition || DEFAULT_PARTITION);
        this.observing = true;
      }
      this.fetch();
    }
    disconnectedCallback() {
      if (!this.observing) return;
      listeners.delete(this.update);
      browserAction.removeObserver(this.partition || DEFAULT_PARTITION);
      this.observing = false;
    }
    attributeChangedCallback(_n, a, b) { if (a !== b && this.isConnected) this.fetch(); }
    fetch() { browserAction.getState(this.partition || DEFAULT_PARTITION).catch(report); }
  }

  customElements.define('browser-action', BrowserActionElement, { extends: 'button' });
  customElements.define('browser-action-list', BrowserActionListElement);
}
