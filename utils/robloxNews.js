const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');

const NEWS_FILE = path.join(__dirname, '..', 'roblox_news.json');
const SEND_INTERVAL_MS = 10 * 60 * 1000; // 10 phút gửi 1 game
const POLL_INTERVAL_MS = 10 * 60 * 1000; // Quét & kiểm tra mỗi 10 phút
const MIN_PLAYERS = 1000;
const MAX_POST_PER_TICK = 1;

const SEARCH_KEYWORDS = [
    'new',
    'update',
    'simulator',
    'tycoon',
    'rng',
    'anime',
    'horror',
    'obby',
    'tower defense',
    'combat'
];

let pollTimer = null;
let isPolling = false;

function createDefaultStore() {
    return {
        guildChannels: {},    // { [guildId]: channelId }
        notifiedByGuild: {},  // { [guildId]: number[] }
        lastSentAtByGuild: {},// { [guildId]: number (ms timestamp) }
        discoveredGames: {}   // { [universeId]: gameObj }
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
            lastSentAtByGuild:
                parsed && typeof parsed.lastSentAtByGuild === 'object' && parsed.lastSentAtByGuild !== null
                    ? parsed.lastSentAtByGuild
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

function saveNewsData(store) {
    const rawGames =
        store && typeof store.discoveredGames === 'object' && store.discoveredGames !== null
            ? Object.values(store.discoveredGames)
            : [];

    rawGames.sort((a, b) => (b.lastSeenAt || b.discoveredAt || 0) - (a.lastSeenAt || a.discoveredAt || 0));
    const trimmedGames = {};
    for (const g of rawGames.slice(0, 800)) {
        if (g && g.universeId) {
            trimmedGames[String(g.universeId)] = g;
        }
    }

    const cleanedNotified = {};
    const rawNotified =
        store && typeof store.notifiedByGuild === 'object' && store.notifiedByGuild !== null
            ? store.notifiedByGuild
            : {};

    for (const [guildId, ids] of Object.entries(rawNotified)) {
        if (Array.isArray(ids)) {
            cleanedNotified[guildId] = Array.from(
                new Set(ids.map(Number).filter(n => Number.isFinite(n) && n > 0))
            ).slice(-800);
        }
    }

    const cleanedLastSent = {};
    const rawLastSent =
        store && typeof store.lastSentAtByGuild === 'object' && store.lastSentAtByGuild !== null
            ? store.lastSentAtByGuild
            : {};

    for (const [guildId, ts] of Object.entries(rawLastSent)) {
        const num = Number(ts);
        if (Number.isFinite(num) && num > 0) {
            cleanedLastSent[guildId] = num;
        }
    }

    const normalized = {
        guildChannels:
            store && typeof store.guildChannels === 'object' && store.guildChannels !== null
                ? store.guildChannels
                : {},
        notifiedByGuild: cleanedNotified,
        lastSentAtByGuild: cleanedLastSent,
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

function extractUniverseIds(payload, set = new Set()) {
    if (!payload || typeof payload !== 'object') return set;
    if (Array.isArray(payload)) {
        for (const item of payload) extractUniverseIds(item, set);
        return set;
    }
    if (typeof payload.universeId === 'number' && payload.universeId > 0) {
        set.add(Number(payload.universeId));
    }
    for (const val of Object.values(payload)) {
        if (val && typeof val === 'object') extractUniverseIds(val, set);
    }
    return set;
}

async function fetchFromExploreApi(idsSet) {
    const sessionId = crypto.randomUUID();
    try {
        const sortsUrl =
            `https://apis.roblox.com/explore-api/v1/get-sorts` +
            `?sessionId=${encodeURIComponent(sessionId)}&device=computer&country=all`;
        const sortsRes = await fetch(sortsUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!sortsRes.ok) return;

        const sortsJson = await sortsRes.json().catch(() => null);
        extractUniverseIds(sortsJson, idsSet);

        const sortsList = Array.isArray(sortsJson?.sorts)
            ? sortsJson.sorts
            : Array.isArray(sortsJson?.data)
                ? sortsJson.data
                : [];

        for (const sort of sortsList.slice(0, 12)) {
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
                extractUniverseIds(cJson, idsSet);
            }
        }
    } catch (err) {
        console.error('[RobloxNews] Explore API lỗi:', err.message || err);
    }
}

async function fetchFromOmniSearch(idsSet) {
    const offset = Math.floor(Date.now() / POLL_INTERVAL_MS) % SEARCH_KEYWORDS.length;
    const picked = [
        SEARCH_KEYWORDS[offset % SEARCH_KEYWORDS.length],
        SEARCH_KEYWORDS[(offset + 1) % SEARCH_KEYWORDS.length],
        SEARCH_KEYWORDS[(offset + 2) % SEARCH_KEYWORDS.length]
    ];

    for (const kw of picked) {
        try {
            const url =
                `https://apis.roblox.com/search-api/omni-search` +
                `?searchQuery=${encodeURIComponent(kw)}&pageToken=&sessionId=${encodeURIComponent(crypto.randomUUID())}&pageType=all`;
            const res = await fetch(url, {
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (!res.ok) continue;
            const json = await res.json().catch(() => null);
            extractUniverseIds(json, idsSet);
        } catch {}
    }
}

async function fetchGamesMetadata(universeIds) {
    if (!universeIds.length) return [];

    const allDetails = [];
    for (let i = 0; i < universeIds.length; i += 40) {
        const chunk = universeIds.slice(i, i + 40);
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

        for (const uid of chunk) {
            const info = gamesMap.get(uid);
            if (!info) continue;
            allDetails.push({
                universeId: uid,
                name: info.name,
                creatorName: info.creator?.name || 'Roblox Creator',
                playing: typeof info.playing === 'number' ? info.playing : 0,
                visits: typeof info.visits === 'number' ? info.visits : 0,
                rootPlaceId: info.rootPlaceId || null,
                created: info.created || null,
                iconUrl: iconsMap.get(uid) || null
            });
        }
    }

    return allDetails;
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

async function checkAndPostRobloxNews(client, { initialSilentSeed = false } = {}) {
    if (isPolling) return;
    isPolling = true;

    try {
        const store = loadNewsData();
        const activeGuilds = Object.entries(store.guildChannels).filter(([, chId]) => Boolean(chId));
        if (!activeGuilds.length) return;

        const candidateSet = new Set();
        await fetchFromExploreApi(candidateSet);
        await fetchFromOmniSearch(candidateSet);

        const candidateIds = Array.from(candidateSet).slice(0, 120);
        if (!candidateIds.length) {
            console.log('[RobloxNews] Không lấy được danh sách game ứng viên nào.');
            return;
        }

        const details = await fetchGamesMetadata(candidateIds);
        const qualifiedGames = [];
        let storeDirty = false;

        for (const g of details) {
            const isNewHit = isRecentlyCreated(g.created, 45) && g.playing >= MIN_PLAYERS;
            const isPopular = g.playing >= MIN_PLAYERS;
            if (!isNewHit && !isPopular) continue;

            const key = String(g.universeId);
            const prev = store.discoveredGames[key];
            const entry = {
                ...g,
                isNewHit,
                discoveredAt: prev?.discoveredAt || Date.now(),
                lastSeenAt: Date.now()
            };
            store.discoveredGames[key] = entry;
            qualifiedGames.push(entry);
            storeDirty = true;
        }

        // Gộp thêm các game đã lưu trước đó trong discoveredGames nếu vẫn >= MIN_PLAYERS để có hàng chờ đều đặn
        const qualifiedMap = new Map();
        for (const g of qualifiedGames) {
            qualifiedMap.set(Number(g.universeId), g);
        }
        for (const cached of Object.values(store.discoveredGames)) {
            if (cached && cached.universeId && (cached.playing || 0) >= MIN_PLAYERS) {
                const uid = Number(cached.universeId);
                if (!qualifiedMap.has(uid)) {
                    qualifiedMap.set(uid, cached);
                }
            }
        }

        const orderedCandidates = Array.from(qualifiedMap.values()).sort((a, b) => {
            if (Boolean(a.isNewHit) !== Boolean(b.isNewHit)) return a.isNewHit ? -1 : 1;
            return (b.playing || 0) - (a.playing || 0);
        });

        console.log(
            `[RobloxNews] Tìm thấy ${candidateIds.length} ID, ${orderedCandidates.length} game đạt >= ${MIN_PLAYERS} người chơi.`
        );

        if (initialSilentSeed) {
            for (const [guildId] of activeGuilds) {
                if (!Array.isArray(store.notifiedByGuild[guildId])) {
                    store.notifiedByGuild[guildId] = [];
                }
                const sentSet = new Set(store.notifiedByGuild[guildId].map(Number));
                for (const g of orderedCandidates) {
                    sentSet.add(Number(g.universeId));
                }
                store.notifiedByGuild[guildId] = Array.from(sentSet).slice(-800);
                if (!store.lastSentAtByGuild[guildId]) {
                    store.lastSentAtByGuild[guildId] = Date.now();
                }
            }
            saveNewsData(store);
            return;
        }

        const now = Date.now();

        for (const [guildId, channelId] of activeGuilds) {
            const lastSentAt = Number(store.lastSentAtByGuild[guildId] || 0);
            if (lastSentAt > 0 && now - lastSentAt < SEND_INTERVAL_MS) {
                continue;
            }

            if (!Array.isArray(store.notifiedByGuild[guildId])) {
                store.notifiedByGuild[guildId] = [];
            }
            const sentSet = new Set(store.notifiedByGuild[guildId].map(Number));
            const nextOne = orderedCandidates
                .filter(g => !sentSet.has(Number(g.universeId)))
                .slice(0, MAX_POST_PER_TICK);

            if (!nextOne.length) continue;

            try {
                const ch = await client.channels.fetch(channelId).catch(() => null);
                if (!ch || !ch.isTextBased()) continue;

                const game = nextOne[0];
                await ch.send({ embeds: [buildGameNewsEmbed(game)] });
                sentSet.add(Number(game.universeId));
                store.notifiedByGuild[guildId] = Array.from(sentSet).slice(-800);
                store.lastSentAtByGuild[guildId] = now;
                storeDirty = true;

                console.log(`[RobloxNews] Đã gửi 1 game (${game.name}) cho guild ${guildId} (chu kỳ 10 phút).`);
            } catch (err) {
                console.error(`[RobloxNews] Lỗi gửi tin tới guild ${guildId}:`, err.message || err);
            }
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
    console.log(`Đã bật tự động tìm & báo game Roblox mới/nổi (1 game / 10 phút, >= ${MIN_PLAYERS} người chơi)!`);
}

module.exports = {
    setNewsChannel,
    getNewsChannel,
    checkAndPostRobloxNews,
    startRobloxNews
};
