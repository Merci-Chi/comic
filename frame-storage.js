/* The frame project lives exclusively in the password-protected cloud vault.
   Photo bytes are uploaded to private Storage; only layouts and image references
   are saved in the database. No local or session storage, IndexedDB, or cache. */
(() => {
  'use strict';
  const API = 'https://wfxuxrvygyzonkflpwoq.supabase.co/functions/v1/comic-vault';
  const PUBLIC_KEY = 'sb_publishable_e2h4t8AvCobzftt36UrDbw_NJGq8qlJ';
  const TAG = 'comic-frame-asset-v1', CHUNK = 4 * 1024 * 1024;
  const isImageSource = (value, key) => key === 'src' && typeof value === 'string' && /^(data:|blob:)/i.test(value);
  const uid = () => globalThis.crypto.randomUUID();
  const makeError = (message, status = 0) => Object.assign(new Error(message), { status });
  function mapTree(value, visit, key = '') {
    const replacement = visit(value, key);
    if (replacement !== value) return replacement;
    if (Array.isArray(value)) return value.map(item => mapTree(item, visit));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, mapTree(child, visit, name)]));
    return value;
  }
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
  }
  function readDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(makeError('Unable to decode a saved image.'));
      reader.readAsDataURL(blob);
    });
  }
  class CloudProject {
    constructor() {
      this.token = null;
      this.revision = null;
      this.initialized = false;
      this.plans = new Map();
      this.loads = new Map();
      this.active = 0;
      this.waiting = [];
      this.conflict = false;
    }
    async slot(work) {
      if (this.active >= 3) await new Promise(resolve => this.waiting.push(resolve));
      this.active++;
      try { return await work(); }
      finally { this.active--; this.waiting.shift()?.(); }
    }
    async api(action, { method = 'GET', body, path, binary = false, token = this.token, keepalive = false } = {}) {
      const url = new URL(API); url.searchParams.set('action', action);
      if (path) url.searchParams.set('path', path);
      const headers = { apikey: PUBLIC_KEY };
      if (token) headers['x-comic-access'] = token;
      if (body !== undefined) headers['Content-Type'] = body instanceof Blob ? 'application/octet-stream' : 'application/json';
      const control = new AbortController(), timeout = setTimeout(() => control.abort(), 90000);
      let response;
      try {
        response = await fetch(url, { method, headers, body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body), cache: 'no-store', credentials: 'omit', keepalive, signal: control.signal });
        if (!response.ok) {
          let message = 'Cloud request failed (' + response.status + ').';
          try { message = (await response.json()).error || message; } catch {}
          if (action !== 'unlock' && (response.status === 401 || response.status === 403) && token && token === this.token) this.token = null;
          throw makeError(message, response.status);
        }
        return binary ? await response.blob() : await response.json();
      } finally { clearTimeout(timeout); }
    }
    async unlock(password) {
      const auth = await this.api('unlock', { method: 'POST', body: { password }, token: null });
      if (auth?.role !== 'editor' || typeof auth.token !== 'string') {
        if (auth?.token) void this.api('lock', { method: 'POST', token: auth.token }).catch(() => {});
        throw makeError('Use your comic vault editor password.', 403);
      }
      const prior = this.token;
      this.token = auth.token;
      if (prior && prior !== auth.token) void this.api('lock', { method: 'POST', token: prior }).catch(() => {});
    }
    closeSession() {
      const token = this.token;
      this.token = null;
      if (token) void this.api('lock', { method: 'POST', token, keepalive: true }).catch(() => {});
    }
    planFor(source) {
      let plan = this.plans.get(source);
      if (!plan) { plan = { id: uid(), record: null, uploaded: new Set(), promise: null }; this.plans.set(source, plan); }
      return plan;
    }
    signature(snapshot) {
      return JSON.stringify(mapTree(snapshot, (value, key) => isImageSource(value, key) ? { __imageId: this.planFor(value).id } : value));
    }
    async upload(source) {
      const plan = this.planFor(source);
      if (plan.record) return plan.record;
      if (plan.promise) return plan.promise;
      plan.promise = (async () => {
        const response = await fetch(source, { cache: 'no-store' });
        if (!response.ok) throw makeError('Unable to read imported photo.');
        const image = await response.blob();
        if (!image.size) throw makeError('The imported photo is empty.');
        const count = Math.ceil(image.size / CHUNK), paths = Array.from({ length: count }, (_, index) => 'frame/' + plan.id + '/' + index);
        // Retry only the image chunks that did not complete successfully.
        for (let i = 0; i < count; i++) {
          if (plan.uploaded.has(i)) continue;
          const part = image.slice(i * CHUNK, (i + 1) * CHUNK, 'application/octet-stream');
          await this.slot(() => this.api('frame-upload', { method: 'POST', path: paths[i], body: part }));
          plan.uploaded.add(i);
        }
        plan.record = { __frameCloud: TAG, type: image.type || 'application/octet-stream', size: image.size, paths };
        return plan.record;
      })();
      try { return await plan.promise; } finally { plan.promise = null; }
    }
    async loadAsset(record) {
      if (!Array.isArray(record.paths) || !record.paths.length || !Number.isSafeInteger(record.size) || record.size <= 0 ||
          record.paths.length !== Math.ceil(record.size / CHUNK) || record.paths.some(p => !/^frame\/[a-f0-9-]{36}\/[0-9]{1,6}$/.test(p))) throw makeError('Invalid saved image reference.');
      const key = record.paths[0];
      if (this.loads.has(key)) return this.loads.get(key);
      const promise = (async () => {
        const chunks = await Promise.all(record.paths.map(path => this.slot(() => this.api('frame-file', { path, binary: true }))));
        const blob = new Blob(chunks, { type: record.type || 'application/octet-stream' });
        if (blob.size !== record.size) throw makeError('A saved image is incomplete.');
        const source = await readDataURL(blob);
        this.plans.set(source, { id: key.split('/')[1], record, uploaded: new Set(), promise: null });
        return source;
      })();
      this.loads.set(key, promise);
      try { return await promise; } catch (err) { this.loads.delete(key); throw err; }
    }
    async encode(value, key = '') {
      if (isImageSource(value, key)) return this.upload(value);
      if (Array.isArray(value)) return Promise.all(value.map(item => this.encode(item)));
      if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([name, child]) => [name, await this.encode(child, name)])));
      return value;
    }
    async decode(value) {
      if (value && value.__frameCloud === TAG) return this.loadAsset(value);
      if (Array.isArray(value)) return Promise.all(value.map(item => this.decode(item)));
      if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([name, child]) => [name, await this.decode(child)])));
      return value;
    }
    async load() {
      const row = await this.api('frame-state');
      if (!Number.isSafeInteger(row?.revision) || row.revision < 0) throw makeError('Cloud project response was invalid.');
      let snapshot = null;
      if (row.snapshot !== null) {
        if (row.snapshot?.v !== 1 || !Array.isArray(row.snapshot.pages) || !row.snapshot.pages.length) throw makeError('Cloud project could not be loaded safely.');
        snapshot = await this.decode(row.snapshot);
      }
      this.revision = row.revision; this.initialized = true; this.conflict = false;
      return snapshot;
    }
    async save(snapshot) {
      if (!this.initialized) throw makeError('The cloud project must load before it can be saved.');
      if (!this.token) throw makeError('Sign in again before saving.', 401);
      if (this.conflict) throw makeError('Another editor saved newer work. Reload to avoid overwriting it.', 409);
      const encoded = await this.encode(snapshot), revision = this.revision;
      try {
        const saved = await this.api('frame-save', { method: 'PUT', body: { revision, snapshot: encoded } });
        if (saved?.revision !== revision + 1) throw makeError('Cloud save was not confirmed.');
        this.revision = saved.revision;
        return saved;
      } catch (err) {
        if (err.status !== 409) throw err;
        const current = await this.api('frame-state');
        // If the prior request succeeded but its response was lost, recognize
        // the exact same snapshot as an already-confirmed cloud save.
        if (Number.isSafeInteger(current?.revision) && JSON.stringify(canonical(current.snapshot)) === JSON.stringify(canonical(encoded))) {
          this.revision = current.revision;
          return { revision: this.revision };
        }
        this.conflict = true;
        throw makeError('Another editor saved newer work. Reload to avoid overwriting it.', 409);
      }
    }
  }
  window.FrameProjectStorage = { create: () => new CloudProject() };
})();
