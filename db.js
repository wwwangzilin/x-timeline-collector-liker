// db.js - IndexedDB 封装（纯数据库模块）
// v3.2.0：在 v3.1 基础上增加按时间删除旧数据、按 ID 批量删除、全量获取

const DB_NAME = 'xcollector';
const DB_VERSION = 1;
const STORE_TWEETS = 'tweets';
const STORE_META = 'meta';

let db = null;

export function openDB() {
  return new Promise((resolve, reject) => {
    if (db) {
      resolve(db);
      return;
    }

    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const database = event.target.result;

      if (!database.objectStoreNames.contains(STORE_TWEETS)) {
        const store = database.createObjectStore(STORE_TWEETS, { keyPath: 'id' });
        store.createIndex('author', 'author', { unique: false });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('collectedAt', 'collectedAt', { unique: false });
      }

      if (!database.objectStoreNames.contains(STORE_META)) {
        database.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    req.onsuccess = () => {
      db = req.result;
      resolve(db);
    };

    req.onerror = () => {
      reject(req.error);
    };
  });
}

function getStore(storeName, mode) {
  if (!db) throw new Error('Database not initialized');
  const tx = db.transaction(storeName, mode);
  return tx.objectStore(storeName);
}

export async function dbAddTweet(tweet) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    const req = store.put(tweet);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function dbAddTweets(tweets) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    for (const tweet of tweets) {
      store.put(tweet);
    }
    const tx = store.transaction;
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function dbGetAllTweets(limit = 500, offset = 0) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const index = store.index('collectedAt');
    const req = index.openCursor(null, 'prev');
    const results = [];
    let skipped = 0;

    req.onsuccess = (event) => {
      const cursor = event.target.result;
      if (!cursor) {
        resolve(results);
        return;
      }
      if (skipped < offset) {
        skipped++;
        cursor.continue();
        return;
      }
      results.push(cursor.value);
      if (results.length >= limit) {
        resolve(results);
        return;
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function dbCountTweets() {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const req = store.count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function dbSearchTweets(query, limit = 200) {
  const all = await dbGetAllTweets(10000, 0);
  const q = (query || '').toLowerCase();
  return all.filter((t) => {
    const author = (t.author || '').toLowerCase();
    const text = (t.text || '').toLowerCase();
    const tags = (t.tags || []).join(' ').toLowerCase();
    return author.includes(q) || text.includes(q) || tags.includes(q);
  }).slice(0, limit);
}

export async function dbGetByAuthor(author, limit = 200) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const index = store.index('author');
    const req = index.getAll(IDBKeyRange.only(author), limit);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function dbGetByTag(tag, limit = 200) {
  const all = await dbGetAllTweets(10000, 0);
  return all.filter((t) => (t.tags || []).includes(tag)).slice(0, limit);
}

export async function dbMarkExported(ids) {
  await openDB();
  return new Promise((resolve) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    let pending = ids.length;
    if (pending === 0) {
      resolve();
      return;
    }
    for (const id of ids) {
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const tweet = getReq.result;
        if (tweet) {
          tweet.exported = true;
          store.put(tweet);
        }
        pending--;
        if (pending === 0) resolve();
      };
      getReq.onerror = () => {
        pending--;
        if (pending === 0) resolve();
      };
    }
  });
}

export async function dbMarkAllExported() {
  const all = await dbGetAllTweets(100000, 0);
  await dbMarkExported(all.map((t) => t.id));
}

export async function dbClearAll() {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function dbDeleteByIds(ids) {
  await openDB();
  return new Promise((resolve) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    let pending = ids.length;
    if (pending === 0) {
      resolve();
      return;
    }
    for (const id of ids) {
      const delReq = store.delete(id);
      delReq.onsuccess = () => {
        pending--;
        if (pending === 0) resolve();
      };
      delReq.onerror = () => {
        pending--;
        if (pending === 0) resolve();
      };
    }
  });
}

export async function dbGetMeta(key, defaultValue) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_META, 'readonly');
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : defaultValue);
    req.onerror = () => reject(req.error);
  });
}

export async function dbSetMeta(key, value) {
  await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_META, 'readwrite');
    const req = store.put({ key, value });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
