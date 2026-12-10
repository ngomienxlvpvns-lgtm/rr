const fs = require('fs');
const path = require('path');
const { AttachmentBuilder } = require('discord.js');

const OWNER_ID = '1483831013175070740';
const SNIPE_TTL_MS = 10 * 60 * 60 * 1000; // Lưu trữ tối đa 10 tiếng trước khi tự clear
const MAX_INLINE_BASE64_BYTES = 18 * 1024 * 1024; // Nhúng thẳng base64 vào HTML nếu <= 18MB
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

const BASE_DATA_DIR = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(__dirname, '..', 'data');
const SNIPE_HTML_DIR = path.join(BASE_DATA_DIR, 'snipe_exports');
const SNIPE_MEDIA_DIR = path.join(BASE_DATA_DIR, 'snipe_media');
const PROMOTES_FILE = path.join(BASE_DATA_DIR, 'promoted_clearmess.json');
const SNIPES_FILE = path.join(BASE_DATA_DIR, 'snipe_archives.json');

const promotedByGuild = new Map(); // guildId -> Set(userId)
const latestSnipeByGuild = new Map(); // guildId -> archive object
const preCachedMediaByUrl = new Map(); // url -> { localPath, mimeType, sizeBytes, cachedAt }

let mongoClientPromise = null;
let initialized = false;
let listenersAttached = false;
let expiryTimerStarted = false;

function ensureDirs() {
    fs.mkdirSync(BASE_DATA_DIR, { recursive: true });
    fs.mkdirSync(SNIPE_HTML_DIR, { recursive: true });
    fs.mkdirSync(SNIPE_MEDIA_DIR, { recursive: true });
}

function getMongoUri() {
    return (
        process.env.MONGODB_URI ||
        process.env.MONGO_URL ||
        process.env.DATABASE_URL ||
        ''
    ).trim();
}

async function getMongoCollection(collectionName) {
    const uri = getMongoUri();
    if (!uri) return null;

    let MongoClient;
    try {
        ({ MongoClient } = require('mongodb'));
    } catch {
        return null;
    }

    if (!mongoClientPromise) {
        mongoClientPromise = (async () => {
            const client = new MongoClient(uri);
            await client.connect();
            return client;
        })().catch(err => {
            console.error('[ClearSnipe][MongoDB] Lỗi kết nối:', err.message || err);
            mongoClientPromise = null;
            return null;
        });
    }

    const client = await mongoClientPromise;
    if (!client) return null;
    const dbName = process.env.MONGODB_DB_NAME || 'discord_bot_clear_snipe';
    return client.db(dbName).collection(collectionName);
}

function readJsonSafe(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJsonSafe(filePath, data) {
    ensureDirs();
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function persistPromotesToDisk() {
    const obj = {};
    for (const [guildId, set] of promotedByGuild.entries()) {
        obj[guildId] = Array.from(set);
    }
    writeJsonSafe(PROMOTES_FILE, obj);
}

function persistSnipesToDisk() {
    const obj = {};
    for (const [guildId, archive] of latestSnipeByGuild.entries()) {
        if (!archive) continue;
        const { htmlContent, ...safeArchive } = archive;
        const safeMessages = (safeArchive.messages || []).map(m => ({
            ...m,
            attachments: (m.attachments || []).map(a => {
                const { dataUrl, ...rest } = a;
                return rest;
            })
        }));
        obj[guildId] = {
            ...safeArchive,
            messages: safeMessages
        };
    }
    writeJsonSafe(SNIPES_FILE, obj);
}

async function deleteGuildSnipeData(guildId, reason = 'cleared') {
    const gId = String(guildId);
    const archive = latestSnipeByGuild.get(gId);

    if (archive) {
        if (archive.htmlPath && fs.existsSync(archive.htmlPath)) {
            try { fs.unlinkSync(archive.htmlPath); } catch {}
        }
        for (const msg of archive.messages || []) {
            for (const att of msg.attachments || []) {
                if (att.localPath && fs.existsSync(att.localPath)) {
                    try { fs.unlinkSync(att.localPath); } catch {}
                }
                if (att.url && preCachedMediaByUrl.has(att.url)) {
                    preCachedMediaByUrl.delete(att.url);
                }
            }
        }
    }

    latestSnipeByGuild.delete(gId);
    persistSnipesToDisk();

    try {
        const snipeCol = await getMongoCollection('clearmess_snipes');
        if (snipeCol) {
            await snipeCol.deleteOne({ _id: gId });
        }
    } catch {}

    if (archive && reason === 'expired_10h') {
        console.log(`[ClearSnipe] Đã tự động clear data snipemess sau 10 tiếng cho guild ${gId}.`);
    }
}

async function cleanupExpiredSnipes() {
    await initClearSnipeStore();
    const now = Date.now();

    for (const [guildId, archive] of Array.from(latestSnipeByGuild.entries())) {
        const expiresAt = Number(archive?.expiresAt || 0);
        if (expiresAt > 0 && now >= expiresAt) {
            await deleteGuildSnipeData(guildId, 'expired_10h');
        }
    }

    // Dọn cache media tạm quá 10 tiếng
    for (const [url, item] of Array.from(preCachedMediaByUrl.entries())) {
        if (!item?.cachedAt || now - item.cachedAt >= SNIPE_TTL_MS) {
            if (item?.localPath && fs.existsSync(item.localPath)) {
                try { fs.unlinkSync(item.localPath); } catch {}
            }
            preCachedMediaByUrl.delete(url);
        }
    }
}

function startExpiryWatcher() {
    if (expiryTimerStarted) return;
    expiryTimerStarted = true;
    const timer = setInterval(() => {
        cleanupExpiredSnipes().catch(() => {});
    }, 60 * 1000);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
}

async function initClearSnipeStore() {
    if (initialized) return;
    initialized = true;
    ensureDirs();
    startExpiryWatcher();

    const diskPromotes = readJsonSafe(PROMOTES_FILE, {});
    for (const [guildId, users] of Object.entries(diskPromotes)) {
        if (Array.isArray(users)) {
            promotedByGuild.set(guildId, new Set(users.map(String)));
        }
    }

    const diskSnipes = readJsonSafe(SNIPES_FILE, {});
    for (const [guildId, archive] of Object.entries(diskSnipes)) {
        if (archive && typeof archive === 'object') {
            latestSnipeByGuild.set(guildId, archive);
        }
    }

    try {
        const promoCol = await getMongoCollection('clearmess_promotes');
        if (promoCol) {
            const docs = await promoCol.find({}).toArray();
            for (const doc of docs) {
                if (doc?._id && Array.isArray(doc.users)) {
                    promotedByGuild.set(String(doc._id), new Set(doc.users.map(String)));
                }
            }
            persistPromotesToDisk();
        }

        const snipeCol = await getMongoCollection('clearmess_snipes');
        if (snipeCol) {
            const docs = await snipeCol.find({}).toArray();
            for (const doc of docs) {
                if (doc?._id && doc.archive) {
                    const arc = doc.archive;
                    latestSnipeByGuild.set(String(doc._id), arc);
                    if (arc.htmlContent && arc.htmlPath) {
                        fs.mkdirSync(path.dirname(arc.htmlPath), { recursive: true });
                        fs.writeFileSync(arc.htmlPath, arc.htmlContent, 'utf8');
                    }
                }
            }
            persistSnipesToDisk();
        }
    } catch (err) {
        console.error('[ClearSnipe][Init] Lỗi đồng bộ MongoDB:', err.message || err);
    }

    await cleanupExpiredSnipes().catch(() => {});
}

function isBotOwner(userId) {
    return String(userId) === OWNER_ID;
}

function isPromotedInGuild(guildId, userId) {
    if (!guildId || !userId) return false;
    if (isBotOwner(userId)) return true;
    const set = promotedByGuild.get(String(guildId));
    return Boolean(set && set.has(String(userId)));
}

async function promoteUserInGuild(guildId, userId) {
    await initClearSnipeStore();
    const gId = String(guildId);
    const uId = String(userId);

    let set = promotedByGuild.get(gId);
    if (!set) {
        set = new Set();
        promotedByGuild.set(gId, set);
    }
    const already = set.has(uId);
    set.add(uId);

    persistPromotesToDisk();

    try {
        const promoCol = await getMongoCollection('clearmess_promotes');
        if (promoCol) {
            await promoCol.updateOne(
                { _id: gId },
                { $set: { _id: gId, users: Array.from(set), updatedAt: new Date().toISOString() } },
                { upsert: true }
            );
        }
    } catch (err) {
        console.error('[ClearSnipe][MongoDB] Lỗi lưu promote:', err.message || err);
    }

    return { already, users: Array.from(set) };
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function classifyAttachment(att) {
    const contentType = String(att?.contentType || '').toLowerCase();
    const name = String(att?.name || '').toLowerCase();
    const url = String(att?.url || '').toLowerCase();

    if (
        contentType.startsWith('image/') ||
        /\.(png|jpe?g|gif|webp|bmp|avif)(\?|$)/i.test(name) ||
        /\.(png|jpe?g|gif|webp|bmp|avif)(\?|$)/i.test(url)
    ) {
        return 'image';
    }

    if (
        contentType.startsWith('video/') ||
        /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i.test(name) ||
        /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i.test(url)
    ) {
        return 'video';
    }

    return 'file';
}

function guessExtensionAndMime(kind, originalName, url, headerMime = '') {
    const cleanHeader = String(headerMime || '').split(';')[0].trim().toLowerCase();
    const nameExt = path.extname(String(originalName || '')).split('?')[0].toLowerCase();
    const urlExtMatch = String(url || '').match(/\.(mp4|mov|webm|mkv|avi|m4v|png|jpe?g|gif|webp|avif)(?:\?|$)/i);

    const ext =
        (nameExt && nameExt.length <= 6 ? nameExt : null) ||
        (urlExtMatch ? `.${urlExtMatch[1].toLowerCase()}` : null) ||
        (kind === 'video' ? '.mp4' : kind === 'image' ? '.png' : '.bin');

    const mimeMap = {
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska',
        '.avi': 'video/x-msvideo',
        '.m4v': 'video/mp4',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.avif': 'image/avif'
    };

    const mimeType =
        (cleanHeader && (cleanHeader.startsWith('video/') || cleanHeader.startsWith('image/'))
            ? cleanHeader
            : null) ||
        mimeMap[ext] ||
        (kind === 'video' ? 'video/mp4' : 'application/octet-stream');

    return { ext, mimeType };
}

/**
 * Tải thật file video/ảnh về đĩa và lưu vào cache theo URL
 */
async function downloadMediaToGuildFolder(guildId, att, index) {
    if (!att?.url) return null;

    const cached = preCachedMediaByUrl.get(att.url);
    if (cached && cached.localPath && fs.existsSync(cached.localPath)) {
        return {
            downloaded: true,
            localPath: cached.localPath,
            fileName: path.basename(cached.localPath),
            mimeType: cached.mimeType,
            sizeBytes: cached.sizeBytes
        };
    }

    const guildMediaDir = path.join(SNIPE_MEDIA_DIR, String(guildId || 'global'));
    fs.mkdirSync(guildMediaDir, { recursive: true });

    const { ext, mimeType } = guessExtensionAndMime(att.kind, att.name, att.url);
    const safeBase = String(att.name || `media_${index}`)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 40);
    const fileName = `${Date.now()}_${index}_${safeBase}${safeBase.toLowerCase().endsWith(ext) ? '' : ext}`;
    const localPath = path.join(guildMediaDir, fileName);

    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 35_000);
        const res = await fetch(att.url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        clearTimeout(timer);

        if (!res.ok) return null;
        const resolvedMime = guessExtensionAndMime(
            att.kind,
            att.name,
            att.url,
            res.headers.get('content-type') || ''
        ).mimeType;

        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0 || buf.length > MAX_DOWNLOAD_BYTES) {
            return { downloaded: false, sizeBytes: buf.length, mimeType: resolvedMime };
        }

        fs.writeFileSync(localPath, buf);
        preCachedMediaByUrl.set(att.url, {
            localPath,
            mimeType: resolvedMime,
            sizeBytes: buf.length,
            cachedAt: Date.now()
        });

        return {
            downloaded: true,
            localPath,
            fileName,
            mimeType: resolvedMime,
            sizeBytes: buf.length
        };
    } catch {
        return null;
    }
}

/**
 * Tải trước video/ảnh ngay khi có tin nhắn gửi vào kênh để đảm bảo clip đã nằm sẵn trên đĩa nếu bị xóa
 */
async function preCacheMessageMedia(message) {
    if (!message || message.author?.id === message.client?.user?.id) return;
    const guildId = message.guildId || 'global';
    const items = [];

    if (message.attachments && typeof message.attachments.values === 'function') {
        for (const att of message.attachments.values()) {
            const kind = classifyAttachment(att);
            if (kind === 'video' || kind === 'image') {
                items.push({
                    name: att.name || 'media',
                    url: att.url || att.proxyURL || '',
                    kind
                });
            }
        }
    }

    for (let i = 0; i < items.length; i++) {
        await downloadMediaToGuildFolder(guildId, items[i], i).catch(() => null);
    }
}

function buildInlineDataUrl(att) {
    if (att.dataUrl) return att.dataUrl;
    if (!att.localPath || !fs.existsSync(att.localPath)) return null;

    try {
        const stat = fs.statSync(att.localPath);
        if (stat.size <= 0 || stat.size > MAX_INLINE_BASE64_BYTES) return null;
        const buf = fs.readFileSync(att.localPath);
        const mime = att.mimeType || (att.kind === 'video' ? 'video/mp4' : 'image/png');
        return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
        return null;
    }
}

function buildSnipeHtml({ guildName, channelName, clearedByTag, filterMode, messages, createdAt, expiresAt }) {
    const itemsHtml = messages
        .slice()
        .reverse()
        .map(msg => {
            const authorName = escapeHtml(msg.authorTag || msg.authorId || 'Unknown');
            const msgTime = escapeHtml(msg.createdAt || '');
            const contentHtml = msg.content
                ? `<div class="msg-text">${escapeHtml(msg.content).replace(/\n/g, '<br>')}</div>`
                : `<div class="msg-text empty">[Không có nội dung văn bản]</div>`;

            const mediaHtml = (Array.isArray(msg.attachments) ? msg.attachments : [])
                .map(att => {
                    const safeUrl = escapeHtml(att.url || '');
                    const safeName = escapeHtml(att.name || 'attachment');
                    const inlineSrc = att.kind === 'video' || att.kind === 'image' ? buildInlineDataUrl(att) : null;
                    const srcAttr = inlineSrc ? escapeHtml(inlineSrc) : safeUrl;
                    const statusLabel = inlineSrc
                        ? 'Đã tải & nhúng sẵn vào file'
                        : att.localPath
                            ? 'Đã tải về máy'
                            : 'Link gốc';

                    if (att.kind === 'image' && srcAttr) {
                        return `
                            <div class="media-card">
                                <img src="${srcAttr}" alt="${safeName}" loading="lazy" />
                                <div class="media-caption">
                                    🖼️ Ảnh (${statusLabel}):
                                    ${safeUrl ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeName}</a>` : safeName}
                                </div>
                            </div>
                        `;
                    }

                    if (att.kind === 'video' && srcAttr) {
                        return `
                            <div class="media-card">
                                <video controls preload="metadata" playsinline src="${srcAttr}"></video>
                                <div class="media-caption">
                                    🎬 Video (${statusLabel}):
                                    ${safeUrl ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeName}</a>` : safeName}
                                </div>
                            </div>
                        `;
                    }

                    if (safeUrl) {
                        return `
                            <div class="media-card">
                                <div class="media-caption">📎 Tệp đính kèm: <a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeName}</a></div>
                            </div>
                        `;
                    }

                    return '';
                })
                .filter(Boolean)
                .join('\n');

            return `
                <article class="msg-card">
                    <div class="msg-header">
                        <span class="author">${authorName}</span>
                        <span class="user-id">ID: ${escapeHtml(msg.authorId || '')}</span>
                        <span class="time">${msgTime}</span>
                    </div>
                    ${contentHtml}
                    ${mediaHtml ? `<div class="media-list">${mediaHtml}</div>` : ''}
                </article>
            `;
        })
        .join('\n');

    return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Snipe Log - ${escapeHtml(guildName)} - #${escapeHtml(channelName)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #1e1f22;
      color: #f2f3f5;
    }
    .container { max-width: 900px; margin: 0 auto; }
    .header {
      background: #2b2d31;
      border: 1px solid #3f4147;
      border-radius: 10px;
      padding: 18px 20px;
      margin-bottom: 20px;
    }
    .header h1 { margin: 0 0 8px 0; font-size: 20px; color: #ffffff; }
    .meta { font-size: 13px; color: #b5bac1; line-height: 1.6; }
    .msg-card {
      background: #2b2d31;
      border: 1px solid #383a40;
      border-radius: 8px;
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    .msg-header { display: flex; flex-wrap: wrap; gap: 10px; align-items: baseline; margin-bottom: 8px; }
    .author { font-weight: 700; color: #5865f2; }
    .user-id, .time { font-size: 12px; color: #949ba4; }
    .msg-text { font-size: 14px; line-height: 1.5; word-break: break-word; }
    .msg-text.empty { color: #80848e; font-style: italic; }
    .media-list { margin-top: 12px; display: grid; gap: 12px; }
    .media-card {
      background: #1e1f22;
      border: 1px solid #3f4147;
      border-radius: 8px;
      padding: 10px;
    }
    .media-card img, .media-card video {
      max-width: 100%;
      max-height: 480px;
      border-radius: 6px;
      display: block;
    }
    .media-caption { margin-top: 8px; font-size: 12px; color: #b5bac1; word-break: break-all; }
    a { color: #00a8fc; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>🗑️ Lưu trữ tin nhắn đã xóa — ${escapeHtml(guildName)} (#${escapeHtml(channelName)})</h1>
      <div class="meta">
        <div><strong>Nguồn xóa:</strong> ${escapeHtml(clearedByTag)} • <strong>Chế độ:</strong> ${escapeHtml(filterMode)}</div>
        <div><strong>Tổng số tin nhắn đã lưu:</strong> ${messages.length} • <strong>Tự xóa sau 10 tiếng:</strong> ${escapeHtml(new Date(expiresAt).toISOString())}</div>
        <div><strong>Thời điểm tạo:</strong> ${escapeHtml(createdAt)}</div>
      </div>
    </div>
    ${itemsHtml || '<div class="msg-card"><div class="msg-text empty">Không có tin nhắn nào được ghi nhận.</div></div>'}
  </div>
</body>
</html>`;
}

async function serializeMessageWithDownloads(guildId, msg) {
    const rawAttachments = [];

    if (msg.attachments && typeof msg.attachments.values === 'function') {
        for (const att of msg.attachments.values()) {
            rawAttachments.push({
                name: att.name || 'file',
                url: att.url || att.proxyURL || '',
                kind: classifyAttachment(att)
            });
        }
    }

    if (msg.content) {
        const matches = msg.content.match(/https?:\/\/[^\s<>()]+/gi) || [];
        for (const u of matches) {
            if (rawAttachments.some(a => a.url === u)) continue;
            if (/\.(png|jpe?g|gif|webp|avif)(\?|$)/i.test(u)) {
                rawAttachments.push({ name: 'image_link', url: u, kind: 'image' });
            } else if (/\.(mp4|mov|webm|mkv|m4v)(\?|$)/i.test(u)) {
                rawAttachments.push({ name: 'video_link', url: u, kind: 'video' });
            }
        }
    }

    const enrichedAttachments = [];
    for (let i = 0; i < rawAttachments.length; i++) {
        const item = rawAttachments[i];
        let downloadedInfo = null;
        if (item.url && (item.kind === 'video' || item.kind === 'image')) {
            downloadedInfo = await downloadMediaToGuildFolder(guildId, item, i);
        }

        const localPath = downloadedInfo?.downloaded ? downloadedInfo.localPath : null;
        const mimeType = downloadedInfo?.mimeType || null;
        const attObj = {
            ...item,
            localPath,
            localFileName: downloadedInfo?.downloaded ? downloadedInfo.fileName : null,
            mimeType,
            sizeBytes: downloadedInfo?.sizeBytes || 0
        };

        if (localPath) {
            attObj.dataUrl = buildInlineDataUrl(attObj);
        }

        enrichedAttachments.push(attObj);
    }

    return {
        id: msg.id,
        authorId: msg.author?.id || '',
        authorTag: msg.author?.tag || msg.author?.username || 'Unknown',
        isBot: Boolean(msg.author?.bot),
        content: msg.content || '',
        createdAt: msg.createdAt ? new Date(msg.createdAt).toISOString() : new Date().toISOString(),
        attachments: enrichedAttachments
    };
}

async function saveDeletedMessagesSnipe({
    guildId,
    guildName,
    channelId,
    channelName,
    clearedById,
    clearedByTag,
    filterMode,
    deletedMessages
}) {
    await initClearSnipeStore();
    ensureDirs();

    const gId = String(guildId);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = nowMs + SNIPE_TTL_MS;

    const serializedBatch = [];
    for (const msg of deletedMessages) {
        serializedBatch.push(await serializeMessageWithDownloads(gId, msg));
    }

    const existing = latestSnipeByGuild.get(gId);
    const combinedMessages = [
        ...serializedBatch,
        ...(Array.isArray(existing?.messages) ? existing.messages : [])
    ].slice(0, 200);

    const fileName = existing?.fileName || `snipe_${gId}_${nowMs}.html`;
    const htmlPath = path.join(SNIPE_HTML_DIR, fileName);

    const htmlContent = buildSnipeHtml({
        guildName: guildName || gId,
        channelName: channelName || channelId,
        clearedByTag: clearedByTag || clearedById,
        filterMode: filterMode || existing?.filterMode || 'AUTO',
        messages: combinedMessages,
        createdAt,
        expiresAt
    });

    fs.writeFileSync(htmlPath, htmlContent, 'utf8');

    const downloadedVideoCount = combinedMessages.reduce(
        (acc, m) =>
            acc +
            (m.attachments || []).filter(a => a.kind === 'video' && (a.localPath || a.dataUrl)).length,
        0
    );

    const archive = {
        guildId: gId,
        channelId: String(channelId),
        channelName: channelName || String(channelId),
        clearedById: String(clearedById),
        clearedByTag: clearedByTag || String(clearedById),
        filterMode: filterMode || 'AUTO',
        count: combinedMessages.length,
        downloadedVideoCount,
        createdAt,
        expiresAt,
        fileName,
        htmlPath,
        htmlContent,
        messages: combinedMessages
    };

    latestSnipeByGuild.set(gId, archive);
    persistSnipesToDisk();

    try {
        const snipeCol = await getMongoCollection('clearmess_snipes');
        if (snipeCol) {
            await snipeCol.updateOne(
                { _id: gId },
                { $set: { _id: gId, archive, updatedAt: createdAt } },
                { upsert: true }
            );
        }
    } catch (err) {
        console.error('[ClearSnipe][MongoDB] Lỗi lưu snipe:', err.message || err);
    }

    return archive;
}

/**
 * Chỉ người được promote (hoặc chủ bot) mới được snipemess; gửi qua DM và xóa sạch dữ liệu sau khi gửi
 */
async function consumeLatestSnipeToDm(interaction) {
    await initClearSnipeStore();
    await cleanupExpiredSnipes();

    if (!isPromotedInGuild(interaction.guildId, interaction.user.id)) {
        return {
            ok: false,
            message: '⛔ Bạn chưa được `promote` để dùng `/snipemess` trong server này.'
        };
    }

    const gId = String(interaction.guildId);
    const archive = latestSnipeByGuild.get(gId) || null;

    if (!archive) {
        return {
            ok: false,
            message: 'ℹ️ Hiện chưa có tin nhắn bị xóa nào đang lưu trong server này (hoặc bản lưu đã hết hạn 10 tiếng và tự clear).'
        };
    }

    if (!archive.htmlPath && archive.htmlContent) {
        fs.mkdirSync(SNIPE_HTML_DIR, { recursive: true });
        archive.htmlPath = path.join(SNIPE_HTML_DIR, archive.fileName || `snipe_${gId}.html`);
        fs.writeFileSync(archive.htmlPath, archive.htmlContent, 'utf8');
    }

    const filesToSend = [];
    let totalBytes = 0;
    const maxTotalBytes = 24 * 1024 * 1024;

    if (archive.htmlPath && fs.existsSync(archive.htmlPath)) {
        const htmlStat = fs.statSync(archive.htmlPath);
        totalBytes += htmlStat.size;
        filesToSend.push(
            new AttachmentBuilder(archive.htmlPath, {
                name: archive.fileName || `snipe_${gId}.html`
            })
        );
    }

    for (const msg of archive.messages || []) {
        for (const att of msg.attachments || []) {
            if (!att.localPath || !fs.existsSync(att.localPath)) continue;
            const st = fs.statSync(att.localPath);
            if (totalBytes + st.size <= maxTotalBytes) {
                totalBytes += st.size;
                filesToSend.push(
                    new AttachmentBuilder(att.localPath, {
                        name: att.localFileName || path.basename(att.localPath)
                    })
                );
            }
        }
    }

    try {
        await interaction.user.send({
            content:
                `📩 **Snipe Log từ server ${interaction.guild.name}** (<#${archive.channelId}>)\n` +
                `• Số tin nhắn: **${archive.count}** • Video đã tải: **${archive.downloadedVideoCount || 0}**\n` +
                `• Dữ liệu đã được xóa ngay sau khi gửi để nhường chỗ trống.`,
            files: filesToSend
        });
    } catch {
        return {
            ok: false,
            message: '❌ Không gửi được DM cho bạn (hãy bật **Allow direct messages from server members** trong cài đặt riêng tư).'
        };
    }

    await deleteGuildSnipeData(gId, 'consumed_to_dm');

    return {
        ok: true,
        message: '✅ Đã gửi file HTML + video/ảnh đã tải qua **DM** cho bạn và xóa sạch dữ liệu snipe để nhường chỗ trống!'
    };
}

function attachDeletedMessageSnipeListener(client) {
    if (listenersAttached || !client) return;
    listenersAttached = true;
    startExpiryWatcher();

    // Tải trước video/ảnh ngay khi tin nhắn được gửi để clip đã có sẵn nếu người dùng xóa sau đó
    client.on('messageCreate', async message => {
        try {
            await preCacheMessageMedia(message);
        } catch {}
    });

    client.on('messageDelete', async message => {
        try {
            if (!message?.guildId) return;
            if (message.author?.id === client.user?.id) return;

            const deletedByTag = message.author?.tag || message.author?.username || 'Người dùng/Khác';
            await saveDeletedMessagesSnipe({
                guildId: message.guildId,
                guildName: message.guild?.name || message.guildId,
                channelId: message.channelId,
                channelName: message.channel?.name || message.channelId,
                clearedById: message.author?.id || client.user?.id,
                clearedByTag: `Xóa lẻ (${deletedByTag})`,
                filterMode: 'EXTERNAL_DELETE',
                deletedMessages: [message]
            });
        } catch (err) {
            console.error('[ClearSnipe][messageDelete] Lỗi lưu tin nhắn bị xóa:', err.message || err);
        }
    });

    client.on('messageDeleteBulk', async messages => {
        try {
            const first = messages.first();
            if (!first?.guildId) return;

            const list = Array.from(messages.values()).filter(m => m.author?.id !== client.user?.id);
            if (list.length === 0) return;

            await saveDeletedMessagesSnipe({
                guildId: first.guildId,
                guildName: first.guild?.name || first.guildId,
                channelId: first.channelId,
                channelName: first.channel?.name || first.channelId,
                clearedById: client.user?.id,
                clearedByTag: 'Xóa hàng loạt (Bulk)',
                filterMode: 'BULK_DELETE',
                deletedMessages: list
            });
        } catch (err) {
            console.error('[ClearSnipe][messageDeleteBulk] Lỗi lưu bulk delete:', err.message || err);
        }
    });
}

module.exports = {
    OWNER_ID,
    SNIPE_TTL_MS,
    initClearSnipeStore,
    cleanupExpiredSnipes,
    isBotOwner,
    isPromotedInGuild,
    promoteUserInGuild,
    saveDeletedMessagesSnipe,
    consumeLatestSnipeToDm,
    attachDeletedMessageSnipeListener
};
