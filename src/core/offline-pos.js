'use strict';

(function initOfflinePos(root) {
  const DB_NAME = 'retailflow-offline-pos';
  const MAX_CACHE_AGE_MS = 24 * 3600000;

  function scopeKey(userId, scope) {
    return JSON.stringify([userId, scope.branchId, scope.registerId]);
  }

  function deviceRegisterKey(scope) {
    return JSON.stringify([scope.branchId, scope.registerId]);
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function transactionResult(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Không thể lưu dữ liệu POS offline.'));
      transaction.onerror = () => reject(transaction.error);
    });
  }

  function createStore(indexedDB) {
    let connection;
    function open() {
      if (!connection) {
        const request = indexedDB.open(DB_NAME, 2);
        request.onupgradeneeded = (event) => {
          const db = request.result;
          if (event.oldVersion === 0) {
            db.createObjectStore('catalog');
            db.createObjectStore('sessions');
            db.createObjectStore('sequences');
            db.createObjectStore('pending_orders', { keyPath: 'key' }).createIndex('scope', 'scopeKey');
            db.createObjectStore('receipts', { keyPath: 'key' });
          }
          db.createObjectStore('exceptions', { keyPath: 'key' }).createIndex('scope', 'scopeKey');
        };
        connection = requestResult(request).catch((error) => { connection = null; throw error; });
      }
      return connection;
    }

    async function read(store, key) {
      const db = await open();
      return requestResult(db.transaction(store).objectStore(store).get(key));
    }

    async function put(store, value, key) {
      const db = await open();
      const tx = db.transaction(store, 'readwrite');
      const finished = transactionResult(tx);
      const target = tx.objectStore(store);
      if (key === undefined) target.put(value);
      else target.put(value, key);
      await finished;
    }

    async function listOrders(tx, key) {
      const rows = await requestResult(tx.objectStore('pending_orders').index('scope').getAll(key));
      const receipts = tx.objectStore('receipts');
      return Promise.all(rows.sort((a, b) => a.seq - b.seq).map(async (row) =>
        ({ ...row, result: await requestResult(receipts.get(row.key)) })));
    }

    async function catalogCheckpoint(tx, key) {
      const [catalog, orders] = await Promise.all([
        requestResult(tx.objectStore('catalog').get(key)), listOrders(tx, key),
      ]);
      if (orders.some((row) => row.result?.status !== 'SYNCED')) return null;
      return { key, savedAt: catalog?.savedAt, settledThrough: orders.at(-1)?.seq ?? 0 };
    }

    const catalogStores = ['catalog', 'pending_orders', 'receipts'];
    const isFresh = (catalog) => catalog && Date.now() - catalog.savedAt <= MAX_CACHE_AGE_MS;

    return {
      saveSession: (user, settings, scope) => put('sessions', { user, settings, scope }, scopeKey(user.id, scope)),
      async loadSession(userId, scope) { return read('sessions', scopeKey(userId, scope)); },
      async catalogCheckpoint(userId, scope) {
        const db = await open();
        return catalogCheckpoint(db.transaction(catalogStores), scopeKey(userId, scope));
      },
      async saveCatalog(userId, scope, catalog, checkpoint) {
        const key = scopeKey(userId, scope);
        if (!checkpoint || checkpoint.key !== key) return;
        const db = await open();
        const tx = db.transaction(catalogStores, 'readwrite');
        const finished = transactionResult(tx);
        const current = await catalogCheckpoint(tx, key);
        // The server snapshot must follow all settled orders and precede any new outbox entry.
        if (current && current.settledThrough === checkpoint.settledThrough && current.savedAt === checkpoint.savedAt) {
          tx.objectStore('catalog').put({
            ...catalog, settledThrough: current.settledThrough,
            savedAt: Math.max(Date.now(), (current.savedAt ?? 0) + 1),
          }, key);
        }
        await finished;
      },
      async loadCatalog(userId, scope) {
        const catalog = await read('catalog', scopeKey(userId, scope));
        return isFresh(catalog) ? catalog : null;
      },
      async loadCatalogState(userId, scope) {
        const db = await open();
        const tx = db.transaction(catalogStores);
        const key = scopeKey(userId, scope);
        const [catalog, orders] = await Promise.all([
          requestResult(tx.objectStore('catalog').get(key)), listOrders(tx, key),
        ]);
        return { catalog: isFresh(catalog) ? catalog : null, orders };
      },
      async enqueue({ userId, scope, key, body, receipt }) {
        const db = await open();
        const tx = db.transaction(['sequences', 'pending_orders'], 'readwrite');
        const finished = transactionResult(tx);
        const sequences = tx.objectStore('sequences');
        const outbox = tx.objectStore('pending_orders');
        const registerKey = deviceRegisterKey(scope);
        let row;
        const existing = outbox.get(key);
        existing.onsuccess = () => {
          if (existing.result) {
            row = existing.result;
            if (row.scopeKey !== scopeKey(userId, scope)) tx.abort();
            return;
          }
          const sequence = sequences.get(registerKey);
          sequence.onsuccess = () => {
            const previous = sequence.result;
            const seq = (typeof previous === 'number' ? previous : previous?.seq ?? 0) + 1;
            const deviceId = previous?.deviceId ?? Array.from(root.crypto.getRandomValues(new Uint8Array(16)),
              (byte) => byte.toString(16).padStart(2, '0')).join('');
            const receiptId = `${scope.branchCode}-${scope.registerCode}-${deviceId}-${String(seq).padStart(6, '0')}`;
            const createdAt = new Date().toISOString();
            row = { userId, scope, key, scopeKey: scopeKey(userId, scope), seq, createdAt,
              body: { ...body, offlineReceiptId: receiptId, offlineSoldAt: createdAt }, receipt };
            sequences.put({ deviceId, seq }, registerKey);
            outbox.add(row);
          };
        };
        await finished;
        return row;
      },
      async list(userId, scope) {
        const db = await open();
        return listOrders(db.transaction(['pending_orders', 'receipts']), scopeKey(userId, scope));
      },
      async saveResult(result) {
        const db = await open();
        const tx = db.transaction('receipts', 'readwrite');
        const finished = transactionResult(tx);
        const receipts = tx.objectStore('receipts');
        const previous = await requestResult(receipts.get(result.key));
        if (previous?.status !== 'SYNCED') receipts.put(result);
        await finished;
      },
      saveException: (userId, scope, body) => put('exceptions', { key: body.eventKey, scopeKey: scopeKey(userId, scope), body }),
      async listExceptions(userId, scope) {
        const db = await open();
        return requestResult(db.transaction('exceptions').objectStore('exceptions').index('scope').getAll(scopeKey(userId, scope)));
      },
      async removeException(key) {
        const db = await open();
        const tx = db.transaction('exceptions', 'readwrite');
        const finished = transactionResult(tx);
        tx.objectStore('exceptions').delete(key);
        await finished;
      },
    };
  }

  async function replayOrders(rows, submit, saveResult, onBusy) {
    let synced = 0;
    for (const row of rows) {
      if (row.result?.status === 'SYNCED') continue;
      let order;
      try {
        order = await submit(row);
      } catch (error) {
        // A busy checkout must not overwrite a previous reconciliation decision.
        const busy = error.status === 503 && error.code === 'DB_BUSY_RETRYABLE' && error.retryable === true;
        if (busy && !row.result && !error.offline) onBusy?.();
        if (error.offline || error.status === 401 || busy) throw error;
        await saveResult({ key: row.key, status: 'CONFLICT', code: error.code || 'REPLAY_REJECTED',
          message: error.message, updatedAt: new Date().toISOString() });
        return { synced, conflict: row.key };
      }
      await saveResult({ key: row.key, status: 'SYNCED', orderId: order.id, updatedAt: new Date().toISOString() });
      synced += 1;
    }
    return { synced, conflict: null };
  }

  const exports = { createStore, replayOrders, scopeKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  else root.RetailOfflinePos = exports;
})(globalThis);
