/* Durable, transactional storage for the standalone comic frame editor.
   Large imported images are stored once in IndexedDB, separately from page metadata. */
(() => {
  'use strict';
  const DB_NAME = 'gpaComicProjectV2';
  const PROJECTS = 'projects', IMAGES = 'images';
  const CURRENT = 'current', BACKUP = 'previous';
  const marker = '$frameImage';
  const uuid = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
  const error = (message, code) => Object.assign(new Error(message), { code });
  function openDB() {
    return new Promise((resolve, reject) => {
      let request;
      try { request = indexedDB.open(DB_NAME, 1); }
      catch (e) { reject(e); return; }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PROJECTS)) db.createObjectStore(PROJECTS);
        if (!db.objectStoreNames.contains(IMAGES)) db.createObjectStore(IMAGES);
      };
      request.onerror = () => reject(request.error || error('Project storage could not open', 'storage'));
      request.onblocked = () => reject(error('Project storage is blocked by another tab', 'storage'));
      request.onsuccess = () => resolve(request.result);
    });
  }
  function readRecords(db) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(PROJECTS, 'readonly'), store = tx.objectStore(PROJECTS);
      const current = store.get(CURRENT), backup = store.get(BACKUP);
      tx.oncomplete = () => resolve({ current: current.result, backup: backup.result });
      tx.onabort = tx.onerror = () => reject(tx.error || error('Could not read saved project', 'storage'));
    });
  }
  function mapTree(value, visit, key = '') {
    const replacement = visit(value, key);
    if (replacement !== value) return replacement;
    if (Array.isArray(value)) return value.map(x => mapTree(x, visit));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [name, child] of Object.entries(value)) out[name] = mapTree(child, visit, name);
      return out;
    }
    return value;
  }
  function collectRefs(snapshot) {
    const refs = new Set();
    mapTree(snapshot, value => { if (value && typeof value === 'object' && typeof value[marker] === 'string') refs.add(value[marker]); return value; });
    return refs;
  }
  function getImages(db, refs) {
    return new Promise((resolve, reject) => {
      const values = new Map(), tx = db.transaction(IMAGES, 'readonly'), store = tx.objectStore(IMAGES);
      for (const id of refs) {
        const req = store.get(id);
        req.onsuccess = () => { if (typeof req.result === 'string') values.set(id, req.result); };
      }
      tx.oncomplete = () => {
        if (values.size !== refs.size) reject(error('A saved image is missing', 'corrupt'));
        else resolve(values);
      };
      tx.onerror = tx.onabort = () => reject(tx.error || error('Could not load saved images', 'storage'));
    });
  }
  class ProjectStorage {
    constructor() {
      this.connection = null;
      this.head = null;
      this.initialized = false;
      this.recovered = false;
      this.blocked = null;
      this.ids = new Map();
      this.saved = new Set();
    }
    async db() {
      if (!this.connection) {
        this.connection = openDB().then(db => {
          db.onversionchange = () => { db.close(); this.connection = null; };
          return db;
        }).catch(e => { this.connection = null; throw e; });
      }
      return this.connection;
    }
    assetId(src) {
      let id = this.ids.get(src);
      if (!id) { id = uuid(); this.ids.set(src, id); }
      return id;
    }
    prepare(snapshot) {
      const images = new Map();
      const metadata = mapTree(snapshot, (value, key) => {
        if (key === 'src' && typeof value === 'string' && /^data:/i.test(value)) {
          const id = this.assetId(value);
          if (!this.saved.has(id)) images.set(id, value);
          return { [marker]: id };
        }
        return value;
      });
      return { metadata, images };
    }
    // Avoid serializing megabytes of repeated data URLs to compare undo states.
    signature(snapshot) {
      return JSON.stringify(mapTree(snapshot, (value, key) =>
        key === 'src' && typeof value === 'string' && /^data:/i.test(value) ? { [marker]: this.assetId(value) } : value
      ));
    }
    async hydrate(db, record) {
      if (!record || record.version !== 2 || record.snapshot?.v !== 1 || !Array.isArray(record.snapshot.pages)) throw error('Saved project record is invalid', 'corrupt');
      const assets = await getImages(db, collectRefs(record.snapshot));
      for (const [id, src] of assets) { this.ids.set(src, id); this.saved.add(id); }
      return mapTree(record.snapshot, value => value && typeof value === 'object' && typeof value[marker] === 'string' ? assets.get(value[marker]) : value);
    }
    async load() {
      const db = await this.db(), { current, backup } = await readRecords(db);
      this.head = current?.revision ?? null;
      this.recovered = false;
      if (!current && !backup) { this.initialized = true; return null; }
      if (current) {
        try {
          const snapshot = await this.hydrate(db, current);
          this.initialized = true;
          return { snapshot, recovered: false };
        } catch (e) { if (e.code !== 'corrupt') throw e; }
      }
      if (backup) {
        const snapshot = await this.hydrate(db, backup);
        this.recovered = true; this.initialized = true;
        return { snapshot, recovered: true };
      }
      // Never silently create a new blank project over unreadable saved data.
      throw error('Saved project could not be recovered; its original data was kept', 'corrupt');
    }
    async authorizeRestore() {
      // Called only after the editor explicitly confirms replacing an unreadable
      // project with a known backup. Keep the previous checkpoint intact.
      const db = await this.db(), { current } = await readRecords(db);
      this.head = current?.revision ?? null;
      this.initialized = true;
      this.recovered = true;
      this.blocked = null;
    }
    async readBackup() {
      const db = await this.db(), { backup } = await readRecords(db);
      return backup ? await this.hydrate(db, backup) : null;
    }
    async save(snapshot) {
      if (this.blocked) throw this.blocked;
      const prepared = this.prepare(snapshot);
      if (!this.initialized) {
        const existing = await this.load();
        if (existing) { this.blocked = error('A saved project already exists. Reload to restore it before editing.', 'conflict'); throw this.blocked; }
      }
      const db = await this.db(), revision = uuid(), expected = this.head, recovered = this.recovered;
      const record = { version: 2, revision, snapshot: prepared.metadata, savedAt: snapshot.savedAt };
      return new Promise((resolve, reject) => {
        let tx, problem;
        try {
          // The stricter durability mode is supported where available.
          try { tx = db.transaction([PROJECTS, IMAGES], 'readwrite', { durability: 'strict' }); }
          catch { tx = db.transaction([PROJECTS, IMAGES], 'readwrite'); }
          const projects = tx.objectStore(PROJECTS), images = tx.objectStore(IMAGES), request = projects.get(CURRENT);
          request.onsuccess = () => {
            try {
              const previous = request.result;
              if ((previous?.revision ?? null) !== expected) {
                problem = error('Another tab has saved a newer project. Your open tab was not overwritten.', 'conflict'); this.blocked = problem;
                tx.abort(); return;
              }
              for (const [id, src] of prepared.images) images.put(src, id);
              if (previous && !recovered) projects.put(previous, BACKUP);
              projects.put(record, CURRENT);
            } catch (e) { problem = e; try { tx.abort(); } catch {} }
          };
          tx.oncomplete = () => {
            this.head = revision; this.recovered = false;
            for (const id of prepared.images.keys()) this.saved.add(id);
            resolve({ revision, savedAt: record.savedAt });
          };
          tx.onabort = tx.onerror = () => reject(problem || tx.error || error('Project autosave failed', 'storage'));
        } catch (e) { reject(e); }
      });
    }
  }
  window.FrameProjectStorage = { create: () => new ProjectStorage(), DB_NAME, PROJECTS, IMAGES };
})();
