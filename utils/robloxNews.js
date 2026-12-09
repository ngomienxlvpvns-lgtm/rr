const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');

const NEWS_FILE = path.join(__dirname, '..', 'roblox_news.json');
const POLL_INTERVAL_MS = 15 * 60 * 1000; // Quét & search thêm game mỗi 15 phút
const MIN_PLAYERS = 1000; // Mốc >= 1.000 người chơi

let pollTimer = null;
let isPolling = false;

function createDefaultStore() {
    return {
        guildChannels: {},   // { [guildId]: channelId }
        notifiedByGuild: {}, // { [guildId]: number[] } - universeId đã báo riêng cho từng server
        discoveredGames: {}  // { [universeId]: { universeId, name, creatorName, playing, visits, rootPlaceId, created, iconUrl, isNewHit, discoveredAt, lastSeenAt } }
    };
}

function loadNewsData() {
    if (!fs.existsSync(NEWS_FILE)) {
        const init = createDefaultStore();
        saveNewsData(init);
        return init;
    }
    try {
        const raw = fs.readFileSync(NEWS_FILE, 'utf8').trim();
        if (!raw) return createDefaultStore();
        const parsed = JSON.parse(raw);
        return {
            guildChannels:
                parsed && typeof parsed.guildChannels === 'object' && parsed.guildChannels !== null
                    ? parsed.guildChannels
                    : {},
            notifiedByGuild:
                parsed && typeof parsed.notifiedByGuild === 'object' && parsed.notifiedByGuild !== null
                    ? parsed.notifiedByGuild
                    : {},
            discoveredGames:
                parsed && typeof parsed.discoveredGames === 'object' && parsed.discoveredGames !== null
                    ? parsed.discoveredGames
                    : {}
        };
    } catch {
        return createDefaultStore();
    }
}

function saveNewsData(data) {
    const rawGames =
        data && typeof data.discoveredGames === 'object' && data.discoveredGames !== null
            ? Object.values(data.discoveredGames)
            : [];

    rawGames.sort((a, b) => (b.discoveredAt || 0) - (a.discoveredAt || 0));
    const trimmedGames = {};
    for (const item of rawGames.slice(0, 500)) {
        if (item && item.universeId) {
            trimmedGames[String(item.universeId)] = item;
        }
    }

    const validIds = new Set(Object.keys(trimmedGames).map(Number));
    const cleanedNotified = {};
    const rawNotified =
        data && typeof data.notifiedByGuild === 'object' && data.notifiedByGuild !== null
            ? data.notifiedByGuild
            : {};

    for (const [guildId, ids] of Object.entries(rawNotified)) {
        if (Array.isArray(ids)) {
            cleanedNotified[guildId] = ids
                .map(Number)
                .filter(id => Number.isFinite(id) && validIds.has(id))
                .slice(-500);
        }
    }

    const normalized = {
        guildChannels:
            data && typeof data.guildChannels === 'object' && data.guildChannels !== null
                ? data.guildChannels
                : {},
        notifiedByGuild: cleanedNotified,
        discoveredGames: trimmedGames
    };

    const tmp = `${NEWS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
    fs.renameSync(tmp, NEWS_FILE);
}

function setNewsChannel(guildId, channelId) {
    const store = loadNewsData();
    store.guildChannels[guildId] = channelId;
    if (!Array.isArray(store.notifiedByGuild[guildId])) {
        store.notifiedByGuild[guildId] = [];
    }
    saveNewsData(store);
}

function getNewsChannel(guildId) {
    const store = loadNewsData();
    return store.guildChannels[guildId] || null;
}

function getStoredGames() {
    const store = loadNewsData();
    return Object.values(store.discoveredGames).sort(
        (a, b) => (b.discoveredAt || 0) - (a.discoveredAt || 0)
    );
}

function extractUniverseIdsFromPayload(payload, collector = new Set()) {
    if (!payload || typeof payload !== 'object') return collector;

    if (Array.isArray(payload)) {
        for (const item of payload) {
            extractUniverseIdsFromPayload(item, collector);
        }
        return collector;
    }

    if (typeof payload.universeId === 'number' && payload.universeId > 0) {
        collector.add(payload.universeId);
    }

    for (const val of Object.values(payload)) {
        if (val && typeof val === 'object') {
            extractUniverseIdsFromPayload(val, collector);
        }
    }

    return collector;
}

// Search thêm danh sách game nổi / mới từ Explore API
async function fetchTrendingAndNewUniverseIds() {
    const ids = new Set();
    const sessionId = crypto.randomUUID();

    try {
        const sortsUrl =
            `https://apis.roblox.com/explore-api/v1/get-sorts` +
            `?sessionId=${encodeURIComponent(sessionId)}&device=computer&country=all`;
        const sortsRes = await fetch(sortsUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });

        if (sortsRes.ok) {
            const sortsJson = await sortsRes.json();
            extractUniverseIdsFromPayload(sortsJson, ids);

            const sortsList = Array.isArray(sortsJson?.sorts)
                ? sortsJson.sorts
                : Array.isArray(sortsJson?.data)
                    ? sortsJson.data
                    : [];

            for (const sort of sortsList.slice(0, 10)) {
                const sortId = sort?.sortId || sort?.id;
                if (!sortId) continue;

                const contentUrl =
                    `https://apis.roblox.com/explore-api/v1/get-sort-content` +
                    `?sessionId=${encodeURIComponent(sessionId)}&sortId=${encodeURIComponent(sortId)}`;
                const cRes = await fetch(contentUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                }).catch(() => null);

                if (cRes && cRes.ok) {
                    const cJson = await cRes.json().catch(() => null);
                    extractUniverseIdsFromPayload(cJson, ids);
                }
            }
        }
    } catch (err) {
        console.error('[RobloxNews] Lỗi search thêm game mới/nổi:', err.message || err);
    }

    return Array.from(ids).slice(0, 60);
}

async function fetchGamesMetadata(universeIds) {
    if (!universeIds.length) return [];

    const chunk = universeIds.slice(0, 40);
    const gamesUrl = `https://games.roblox.com/v1/games?universeIds=${chunk.join(',')}`;
    const thumbsUrl = `https://thumbnails.roblox.com/v1/games/icons?universeIds=${chunk.join(',')}&size=512x512&format=Png&isCircular=false`;

    const [gamesRes, thumbsRes] = await Promise.all([
        fetch(gamesUrl).catch(() => null),
        fetch(thumbsUrl).catch(() => null)
    ]);

    const gamesMap = new Map();
    if (gamesRes && gamesRes.ok) {
        const gJson = await gamesRes.json().catch(() => null);
        for (const item of gJson?.data || []) {
            if (item?.id) gamesMap.set(Number(item.id), item);
        }
    }

    const iconsMap = new Map();
    if (thumbsRes && thumbsRes.ok) {
        const tJson = await thumbsRes.json().catch(() => null);
        for (const item of tJson?.data || []) {
            if (item?.targetId && item?.imageUrl) {
                iconsMap.set(Number(item.targetId), item.imageUrl);
            }
        }
    }

    return chunk.map(uid => {
        const info = gamesMap.get(uid);
        if (!info) return null;
        return {
            universeId: uid,
            name: info.name,
            creatorName: info.creator?.name || 'Roblox Creator',
            playing: typeof info.playing === 'number' ? info.playing : 0,
            visits: typeof info.visits === 'number' ? info.visits : 0,
            rootPlaceId: info.rootPlaceId || null,
            created: info.created || null,
            iconUrl: iconsMap.get(uid) || null
        };
    }).filter(Boolean);
}

function isRecentlyCreated(isoDateString, days = 45) {
    if (!isoDateString) return false;
    const createdAt = new Date(isoDateString).getTime();
    if (Number.isNaN(createdAt)) return false;
    return Date.now() - createdAt <= days * 24 * 60 * 60 * 1000;
}

function buildGameNewsEmbed(game) {
    const tag = game.isNewHit ? '🆕 GAME MỚI NỔI' : '🔥 GAME ĐANG HOT';
    const gameUrl = game.rootPlaceId ? `https://www.roblox.com/games/${game.rootPlaceId}` : null;

    const embed = new EmbedBuilder()
        .setColor(game.isNewHit ? 0x00B06F : 0xFF9F1C)
        .setTitle(`${tag}: ${game.name}`)
        .addFields(
            { name: 'Tác giả / Group', value: game.creatorName, inline: true },
            { name: 'Đang chơi', value: `${Number(game.playing || 0).toLocaleString('vi-VN')} người`, inline: true },
            { name: 'Lượt truy cập', value: `${Number(game.visits || 0).toLocaleString('vi-VN')}`, inline: true }
        )
        .setTimestamp();

    if (gameUrl) embed.setURL(gameUrl);
    if (game.iconUrl) embed.setThumbnail(game.iconUrl);

    return embed;
}

async function dispatchToGuilds(client, store, gamesToSend) {
    if (!gamesToSend.length) return false;

    const activeChannels = Object.entries(store.guildChannels).filter(([, chId]) => Boolean(chId));
    if (!activeChannels.length) return false;

    let changed = false;

    for (const [guildId, channelId] of activeChannels) {
        if (!Array.isArray(store.notifiedByGuild[guildId])) {
            store.notifiedByGuild[guildId] = [];
        }
        const notifiedSet = new Set(store.notifiedByGuild[guildId].map(Number));
        const pendingForGuild = gamesToSend
            .filter(g => !notifiedSet.has(Number(g.universeId)))
            .slice(0, 5);

        if (!pendingForGuild.length) continue;

        try {
            const ch = await client.channels.fetch(channelId).catch(() => null);
            if (!ch || !ch.isTextBased()) continue;

            for (const game of pendingForGuild) {
                await ch.send({ embeds: [buildGameNewsEmbed(game)] });
                notifiedSet.add(Number(game.universeId));
                changed = true;
            }

            store.notifiedByGuild[guildId] = Array.from(notifiedSet).slice(-500);
        } catch (err) {
            console.error(`[RobloxNews] Lỗi gửi tin tới guild ${guildId} (kênh ${channelId}):`, err.message || err);
        }
    }

    return changed;
}

async function checkAndPostRobloxNews(client, { initialSilentSeed = false } = {}) {
    if (isPolling) return;
    isPolling = true;

    try {
        const store = loadNewsData();
        const activeChannels = Object.entries(store.guildChannels).filter(([, chId]) => Boolean(chId));
        if (activeChannels.length === 0) return;

        const candidateIds = await fetchTrendingAndNewUniverseIds();
        if (!candidateIds.length) {
            console.log('[RobloxNews] Không search thêm được danh sách game mới từ Explore API.');
            return;
        }

        const games = await fetchGamesMetadata(candidateIds);
        const newlyAddedToStore = [];
        let storeDirty = false;

        for (const g of games) {
            const isNewHit = isRecentlyCreated(g.created, 45) && g.playing >= MIN_PLAYERS;
            const isPopular = g.playing >= MIN_PLAYERS;
            if (!isNewHit && !isPopular) continue;

            const key = String(g.universeId);
            const alreadyInStore = Boolean(store.discoveredGames[key]);

            store.discoveredGames[key] = {
                ...g,
                isNewHit,
                discoveredAt: alreadyInStore ? store.discoveredGames[key].discoveredAt : Date.now(),
                lastSeenAt: Date.now()
            };
            storeDirty = true;

            if (!alreadyInStore) {
                newlyAddedToStore.push(store.discoveredGames[key]);
            }
        }

        console.log(
            `[RobloxNews] Search ${games.length} game, kho chung hiện có ${Object.keys(store.discoveredGames).length} game (mới thêm: ${newlyAddedToStore.length}).`
        );

        if (initialSilentSeed) {
            for (const [guildId] of activeChannels) {
                if (!Array.isArray(store.notifiedByGuild[guildId])) {
                    store.notifiedByGuild[guildId] = [];
                }
                const set = new Set(store.notifiedByGuild[guildId].map(Number));
                for (const uid of Object.keys(store.discoveredGames).map(Number)) {
                    set.add(uid);
                }
                store.notifiedByGuild[guildId] = Array.from(set).slice(-500);
            }
            saveNewsData(store);
            return;
        }

        // Server nào mới setup channel mà chưa có lịch sử thì lấy sẵn 5 game mới nhất từ kho chung
        for (const [guildId, channelId] of activeChannels) {
            const guildHistory = Array.isArray(store.notifiedByGuild[guildId]) ? store.notifiedByGuild[guildId] : [];
            if (guildHistory.length === 0 && Object.keys(store.discoveredGames).length > 0) {
                const latestFromStore = getStoredGames().slice(0, 5);
                try {
                    const ch = await client.channels.fetch(channelId).catch(() => null);
                    if (ch && ch.isTextBased()) {
                        const set = new Set();
                        for (const game of latestFromStore) {
                            await ch.send({ embeds: [buildGameNewsEmbed(game)] });
                            set.add(Number(game.universeId));
                            storeDirty = true;
                        }
                        store.notifiedByGuild[guildId] = Array.from(set).slice(-500);
                    }
                } catch (err) {
                    console.error(`[RobloxNews] Lỗi gửi kho lưu trữ cho guild ${guildId}:`, err.message || err);
                }
            }
        }

        if (newlyAddedToStore.length > 0) {
            const dispatched = await dispatchToGuilds(client, store, newlyAddedToStore);
            if (dispatched) storeDirty = true;
        }

        if (storeDirty) {
            saveNewsData(store);
        }
    } finally {
        isPolling = false;
    }
}

function startRobloxNews(client) {
    if (pollTimer) clearInterval(pollTimer);
    setTimeout(() => checkAndPostRobloxNews(client, { initialSilentSeed: true }), 6000);
    pollTimer = setInterval(() => checkAndPostRobloxNews(client, { initialSilentSeed: false }), POLL_INTERVAL_MS);
    console.log(`Đã bật tự động search & lưu trữ tin tức game Roblox mới/nổi (mốc >= ${MIN_PLAYERS} người chơi)!`);
}

module.exports = {
    setNewsChannel,
    getNewsChannel,
    getStoredGames,
    checkAndPostRobloxNews,
    startRobloxNews
};
