// Last Episode: the episode opened last is kept on this device (IndexedDB), so reloading
// the page opens it again straight away instead of downloading it again. Only one is kept.
const DB_NAME = 'podcast-episode-store';
const STORE = 'last';
const KEY = 'episode';

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function withStore(mode, action) {
    const db = await openDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(STORE, mode);
            const request = action(transaction.objectStore(STORE));
            transaction.oncomplete = () => resolve(request?.result);
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

// The file's name and date are stored beside it, because they decide which saved
// subtitles belong to it
export function saveLastEpisode(episode) {
    const { file } = episode;
    const record = {
        blob: file.slice(0, file.size, file.type),
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
        title: episode.title,
        show: episode.show || ''
    };
    return withStore('readwrite', store => store.put(record, KEY));
}

export async function loadLastEpisode() {
    const record = await withStore('readonly', store => store.get(KEY));
    if (!record?.blob) return null;
    const file = new File([record.blob], record.name, { type: record.type, lastModified: record.lastModified });
    return { file, title: record.title, show: record.show };
}
