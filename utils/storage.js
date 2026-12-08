const fs = require('fs');

const DATA_FILE = './data.json';
const SENT_VIDEOS_FILE = './sent_videos.json';
const TINHTOAN_FILE = './tinhtoan.json';
const MAX_GLOBAL_VIDEOS = 500;
const MAX_PER_USER_VIDEOS = 80;

const DEFAULT_TINHTOAN = {
    gia_tri1: null,
    gia_tri2: null,
    gia_tri3: null,
    gia_tri4: null,
    gia_tri5: null
};

function loadData() {
    if (!fs.existsSync(DATA_FILE)) {
        fs.writeFileSync(DATA_FILE, JSON.stringify({}, null, 2));
        return {};
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8').trim();
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function saveData(data) {
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
    fs.renameSync(tmpFile, DATA_FILE);
}

function loadSentVideos() {
    const fallback = { global: [], users: {} };
    if (!fs.existsSync(SENT_VIDEOS_FILE)) {
        saveSentVideos(fallback);
        return fallback;
    }

    const raw = fs.readFileSync(SENT_VIDEOS_FILE, 'utf8').trim();
    if (!raw) {
        saveSentVideos(fallback);
        return fallback;
    }

    try {
        const parsed = JSON.parse(raw);
        return {
            global: Array.isArray(parsed.global) ? parsed.global : [],
            users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {}
        };
    } catch {
        saveSentVideos(fallback);
        return fallback;
    }
}

function saveSentVideos(store) {
    if (!store || typeof store !== 'object') return;
    if (!Array.isArray(store.global)) store.global = [];
    if (!store.users || typeof store.users !== 'object') store.users = {};

    if (store.global.length > MAX_GLOBAL_VIDEOS) {
        store.global = store.global.slice(-MAX_GLOBAL_VIDEOS);
    }

    for (const uid of Object.keys(store.users)) {
        if (!Array.isArray(store.users[uid])) {
            delete store.users[uid];
            continue;
        }
        if (store.users[uid].length > MAX_PER_USER_VIDEOS) {
            store.users[uid] = store.users[uid].slice(-MAX_PER_USER_VIDEOS);
        }
        if (store.users[uid].length === 0) {
            delete store.users[uid];
        }
    }

    const tmpFile = `${SENT_VIDEOS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store));
    fs.renameSync(tmpFile, SENT_VIDEOS_FILE);
}

function recordSentVideo(store, userId, vid, query) {
    if (!store || typeof store !== 'object') return;
    if (!Array.isArray(store.global)) store.global = [];
    if (!store.users || typeof store.users !== 'object') store.users = {};
    if (!Array.isArray(store.users[userId])) store.users[userId] = [];

    const entry = {
        i: String(vid.id),
        u: vid.file_url,
        q: query || '',
        t: Date.now()
    };

    store.global = store.global.filter(x => x && x.u !== entry.u && x.i !== entry.i);
    store.global.push(entry);

    store.users[userId] = store.users[userId].filter(x => x && x.u !== entry.u && x.i !== entry.i);
    store.users[userId].push(entry);
}

function loadTinhtoanData() {
    if (!fs.existsSync(TINHTOAN_FILE)) {
        saveTinhtoanData(DEFAULT_TINHTOAN);
        return { ...DEFAULT_TINHTOAN };
    }
    const raw = fs.readFileSync(TINHTOAN_FILE, 'utf8').trim();
    if (!raw) return { ...DEFAULT_TINHTOAN };
    try {
        const parsed = JSON.parse(raw);
        return {
            ...DEFAULT_TINHTOAN,
            ...(parsed && typeof parsed === 'object' ? parsed : {})
        };
    } catch {
        return { ...DEFAULT_TINHTOAN };
    }
}

function saveTinhtoanData(values) {
    const normalized = {
        ...DEFAULT_TINHTOAN,
        ...(values && typeof values === 'object' ? values : {})
    };
    const tmpFile = `${TINHTOAN_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2));
    fs.renameSync(tmpFile, TINHTOAN_FILE);
}

function formatVnd(amount) {
    return `${Number(amount || 0).toLocaleString('vi-VN')} VNĐ`;
}

module.exports = {
    loadData,
    saveData,
    loadSentVideos,
    saveSentVideos,
    recordSentVideo,
    loadTinhtoanData,
    saveTinhtoanData,
    formatVnd
};