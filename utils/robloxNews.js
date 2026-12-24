const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');

const NEWS_FILE = path.join(__dirname, '..', 'roblox_news.json');
const SEND_INTERVAL_MS = 10 * 60 * 1000; // 10 phút gửi 1 game
const POLL_INTERVAL_MS = 10 * 60 * 1000; // Quét & kiểm tra mỗi 10 phút
const MIN_PLAYERS = 1000;
const MAX_POST_PER_TICK = 1;

const ROBLOX_HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://www.roblox.com/',
    Origin: 'https://www.roblox.com'
};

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

const TYPE_SEED_UNIVERSE_IDS = {
    horror: [
        2440500124, // DOORS
        3183403065, // The Mimic
        383310974,  // Piggy
        1686885941, // Apeirophobia
        2152417643, // 3008
        2643038105, // Evade
        3582769747, // Rainbow Friends
        4620241901, // Pressure
        5277352892, // 99 Nights in the Forest
        4777817887, // Dead Rails
        142823291,  // Murder Mystery 2
        189707,     // Natural Disaster Survival
        2474168580, // Westbound
        3661784369, // Horror / survival
        2041312716, // Build A Boat For Treasure
        606849621,  // Jailbreak
        2753915549, // Blox Fruits
        4924922222, // Brookhaven RP
        2788229376, // Da Hood
        6403373529  // Slap Battles
    ],
    tower: [
        3260590327, // Tower Defense Simulator
        4991214437, // Toilet Tower Defense
        5569032993, // Anime Defenders
        1751659611, // Tower Battles
        2637614324, // All Star Tower Defense
        4651779470, // Skibidi Tower Defense
        5844593548, // Anime Vanguards
        1382256229, // Tower Heroes
        3527669024, // Doomspire Defense
        4588666644, // SpongeBob Tower Defense
        5166944236, // Five Nights TD
        3317771874, // Pet Simulator 99
        2440500124, // DOORS
        2753915549, // Blox Fruits
        4924922222, // Brookhaven RP
        2788229376, // Da Hood
        6403373529, // Slap Battles
        142823291,  // Murder Mystery 2
        189707,     // Natural Disaster Survival
        2041312716  // Build A Boat For Treasure
    ]
};

const POPULAR_TYPE_CONFIG = {
    all: {
        label: 'Tất cả thể loại (Tổng hợp)',
        keywords: ['popular', 'trending', 'simulator', 'anime', 'horror', 'obby'],
        useExplore: true
    },
    tower: {
        label: 'Tower / Tower Defense',
        keywords: ['tower', 'tower defense', 'td', 'tower of'],
        useExplore: true
    },
    horror: {
        label: 'Horror (Kinh dị)',
        keywords: ['horror', 'scary', 'backrooms', 'mimic', 'doors'],
        useExplore: true
    },
    anime: {
        label: 'Anime',
        keywords: ['anime', 'piece', 'jutsu', 'slayer', 'bizarre'],
        useExplore: true
    },
    simulator: {
        label: 'Simulator',
        keywords: ['simulator', 'sim', 'clicker', 'pet simulator'],
        useExplore: true
    },
    tycoon: {
        label: 'Tycoon',
        keywords: ['tycoon', 'factory tycoon', 'empire tycoon'],
        useExplore: true
    },
    rng: {
        label: 'RNG / Gacha',
        keywords: ['rng', 'aura', 'roll', 'gacha'],
        useExplore: true
    },
    obby: {
        label: 'Obby / Parkour',
        keywords: ['obby', 'parkour', 'difficulty chart obby', 'escape'],
        useExplore: true
    },
    pvp: {
        label: 'PvP / Battlegrounds / Fighting',
        keywords: ['battlegrounds', 'pvp', 'fighting', 'combat', 'arena'],
        useExplore: true
    },
    rpg: {
        label: 'RPG / Adventure',
        keywords: ['rpg', 'adventure', 'dungeon', 'quest', 'world'],
        useExplore: true
    },
    survival: {
        label: 'Survival (Sinh tồn)',
        keywords: ['survival', 'survive', 'zombie', 'apocalypse'],
        useExplore: true
    },
    fps: {
        label: 'FPS / Shooter',
        keywords: ['fps', 'shooter', 'gun', 'arsenal', 'sniper'],
        useExplore: true
    },
    roleplay: {
        label: 'Roleplay / Town & City',
        keywords: ['rp', 'roleplay', 'brookhaven', 'city', 'life'],
        useExplore: true
    },
    sports: {
        label: 'Sports / Racing',
        keywords: ['soccer', 'football', 'basketball', 'racing', 'drift'],
        useExplore: true
    }
};

let pollTimer = null;
let isPolling = false;

function createDefaultStore() {
    return {
        guildChannels: {},     // { [guildId]: channelId } (giữ tương thích ngược)
        guildConfigs: {},      // { [guildId]: { channelId, enabled, updatedAt, lastStatus, lastGameName } }
        runtimeState: {
            isSearching: false,
            lastSearchStartedAt: 0,
            lastSearchFinishedAt: 0,
            lastKeywordOffset: 0,
            lastError: null
        },
        notifiedByGuild: {},   // { [guildId]: number[] }
        lastSentAtByGuild: {}, // { [guildId]: number (ms timestamp) }
        discoveredGames: {}    // { [universeId]: gameObj }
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

        const guildChannels =
            parsed && typeof parsed.guildChannels === 'object' && parsed.guildChannels !== null
                ? { ...parsed.guildChannels }
                : {};

        const guildConfigs =
            parsed && typeof parsed.guildConfigs === 'object' && parsed.guildConfigs !== null
                ? { ...parsed.guildConfigs }
                : {};

        // Đồng bộ ngược nếu file JSON cũ chỉ có guildChannels mà chưa có guildConfigs
        for (const [gid, chId] of Object.entries(guildChannels)) {
            if (!chId) continue;
            if (!guildConfigs[gid]) {
                guildConfigs[gid] = {
                    channelId: chId,
                    enabled: true,
                    updatedAt: Date.now(),
                    lastStatus: 'searching',
                    lastGameName: null
                };
            }
        }

        // Đồng bộ xuôi nếu guildConfigs có mà guildChannels thiếu
        for (const [gid, cfg] of Object.entries(guildConfigs)) {
            if (cfg?.enabled && cfg?.channelId) {
                guildChannels[gid] = cfg.channelId;
            }
        }

        const rs = parsed?.runtimeState || {};

        return {
            guildChannels,
            guildConfigs,
            runtimeState: {
                isSearching: Boolean(rs.isSearching),
                lastSearchStartedAt: Number(rs.lastSearchStartedAt) || 0,
                lastSearchFinishedAt: Number(rs.lastSearchFinishedAt) || 0,
                lastKeywordOffset: Number(rs.lastKeywordOffset) || 0,
                lastError: rs.lastError ? String(rs.lastError) : null
            },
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
    for (const g of rawGames.slice(0, 600)) {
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
            ).slice(-600);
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
        guildConfigs:
            store && typeof store.guildConfigs === 'object' && store.guildConfigs !== null
                ? store.guildConfigs
                : {},
        runtimeState: store?.runtimeState || {
            isSearching: false,
            lastSearchStartedAt: 0,
            lastSearchFinishedAt: 0,
            lastKeywordOffset: 0,
            lastError: null
        },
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
    store.guildConfigs[guildId] = {
        channelId,
        enabled: true,
        updatedAt: Date.now(),
        lastStatus: 'searching',
        lastGameName: store.guildConfigs[guildId]?.lastGameName || null
    };
    if (!Array.isArray(store.notifiedByGuild[guildId])) {
        store.notifiedByGuild[guildId] = [];
    }
    delete store.lastSentAtByGuild[guildId];
    saveNewsData(store);
}

function getNewsChannel(guildId) {
    const store = loadNewsData();
    return store.guildConfigs[guildId]?.channelId || store.guildChannels[guildId] || null;
}

function getGuildNewsConfig(guildId) {
    const store = loadNewsData();
    return store.guildConfigs[guildId] || null;
}

function getNewsRuntimeState() {
    const store = loadNewsData();
    return store.runtimeState;
}

function extractUniverseIds(payload, set = new Set()) {
    if (!payload || typeof payload !== 'object') return set;
    if (Array.isArray(payload)) {
        for (const item of payload) extractUniverseIds(item, set);
        return set;
    }

    if (payload.universeId !== undefined && payload.universeId !== null) {
        const uid = Number(payload.universeId);
        if (Number.isFinite(uid) && uid > 0) {
            set.add(uid);
        }
    }

    if (
        (payload.rootPlaceId !== undefined || payload.placeId !== undefined || payload.playerCount !== undefined) &&
        payload.id !== undefined &&
        payload.id !== null
    ) {
        const uid = Number(payload.id);
        if (Number.isFinite(uid) && uid > 0) {
            set.add(uid);
        }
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
        const sortsRes = await fetch(sortsUrl, { headers: ROBLOX_HEADERS });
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
            const cRes = await fetch(contentUrl, { headers: ROBLOX_HEADERS }).catch(() => null);

            if (cRes && cRes.ok) {
                const cJson = await cRes.json().catch(() => null);
                extractUniverseIds(cJson, idsSet);
            }
        }
    } catch (err) {
        console.error('[RobloxNews] Explore API lỗi:', err.message || err);
    }
}

async function searchRobloxIdsByKeywords(keywords, idsSet) {
    for (const kw of keywords) {
        try {
            const url =
                `https://apis.roblox.com/search-api/omni-search` +
                `?searchQuery=${encodeURIComponent(kw)}&pageToken=&sessionId=${encodeURIComponent(crypto.randomUUID())}&pageType=all`;
            const res = await fetch(url, { headers: ROBLOX_HEADERS });
            if (!res.ok) continue;
            const json = await res.json().catch(() => null);
            extractUniverseIds(json, idsSet);
        } catch {}
    }
}

async function fetchFromOmniSearch(idsSet, offsetOverride = null) {
    const offset =
        typeof offsetOverride === 'number'
            ? offsetOverride % SEARCH_KEYWORDS.length
            : Math.floor(Date.now() / POLL_INTERVAL_MS) % SEARCH_KEYWORDS.length;
    const picked = [
        SEARCH_KEYWORDS[offset % SEARCH_KEYWORDS.length],
        SEARCH_KEYWORDS[(offset + 1) % SEARCH_KEYWORDS.length],
        SEARCH_KEYWORDS[(offset + 2) % SEARCH_KEYWORDS.length]
    ];

    await searchRobloxIdsByKeywords(picked, idsSet);
    return (offset + 3) % SEARCH_KEYWORDS.length;
}

async function fetchGamesMetadata(universeIds) {
    if (!universeIds.length) return [];

    const allDetails = [];
    for (let i = 0; i < universeIds.length; i += 40) {
        const chunk = universeIds.slice(i, i + 40);
        const gamesUrl = `https://games.roblox.com/v1/games?universeIds=${chunk.join(',')}`;
        const thumbsUrl = `https://thumbnails.roblox.com/v1/games/icons?universeIds=${chunk.join(',')}&size=512x512&format=Png&isCircular=false`;

        const [gamesRes, thumbsRes] = await Promise.all([
            fetch(gamesUrl, { headers: ROBLOX_HEADERS }).catch(() => null),
            fetch(thumbsUrl, { headers: ROBLOX_HEADERS }).catch(() => null)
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

async function getPopularRobloxGamesByType(typeKey = 'all', limit = 20) {
    const normalizedKey = String(typeKey || 'all').toLowerCase();
    const cfg = POPULAR_TYPE_CONFIG[normalizedKey] || POPULAR_TYPE_CONFIG.all;

    const candidateSet = new Set();
    if (cfg.useExplore) {
        await fetchFromExploreApi(candidateSet);
    }
    await searchRobloxIdsByKeywords(cfg.keywords, candidateSet);

    if (candidateSet.size < limit && normalizedKey !== 'all') {
        await searchRobloxIdsByKeywords([normalizedKey], candidateSet);
    }

    const store = loadNewsData();
    const kwLower = cfg.keywords.map(k => k.toLowerCase());
    for (const g of Object.values(store.discoveredGames || {})) {
        if (!g?.universeId) continue;
        if (normalizedKey === 'all') {
            candidateSet.add(Number(g.universeId));
        } else {
            const nameLower = String(g?.name || '').toLowerCase();
            if (kwLower.some(k => nameLower.includes(k))) {
                candidateSet.add(Number(g.universeId));
            }
        }
    }

    const seedList = TYPE_SEED_UNIVERSE_IDS[normalizedKey] || TYPE_SEED_UNIVERSE_IDS.horror;
    for (const uid of seedList) {
        candidateSet.add(Number(uid));
    }

    const candidateIds = Array.from(candidateSet).slice(0, 120);
    const metadataList = await fetchGamesMetadata(candidateIds);

    const uniqueMap = new Map();
    for (const g of metadataList) {
        if (!g?.universeId) continue;
        uniqueMap.set(Number(g.universeId), g);
    }

    const sortedGames = Array.from(uniqueMap.values())
        .sort((a, b) => (b.playing || 0) - (a.playing || 0))
        .slice(0, limit);

    return {
        typeKey: normalizedKey,
        label: cfg.label,
        games: sortedGames
    };
}

async function checkAndPostRobloxNews(client, { initialSilentSeed = false } = {}) {
    if (isPolling) return;
    isPolling = true;

    const store = loadNewsData();
    try {
        const activeGuilds = Object.entries(store.guildConfigs)
            .filter(([, cfg]) => cfg?.enabled && cfg?.channelId)
            .map(([guildId, cfg]) => [guildId, cfg.channelId]);

        if (!activeGuilds.length) return;

        // Lưu ngay trạng thái "đang tìm kiếm" xuống JSON để nếu bị kill giữa chừng vẫn giữ nguyên trạng thái
        store.runtimeState.isSearching = true;
        store.runtimeState.lastSearchStartedAt = Date.now();
        store.runtimeState.lastError = null;
        for (const [guildId] of activeGuilds) {
            store.guildConfigs[guildId].lastStatus = 'searching';
        }
        saveNewsData(store);

        const candidateSet = new Set();
        await fetchFromExploreApi(candidateSet);
        const nextOffset = await fetchFromOmniSearch(candidateSet, store.runtimeState.lastKeywordOffset);
        store.runtimeState.lastKeywordOffset = nextOffset;

        const candidateIds = Array.from(candidateSet).slice(0, 80);
        if (!candidateIds.length) {
            console.log('[RobloxNews] Không lấy được danh sách game ứng viên nào.');
            store.runtimeState.lastError = 'EMPTY_CANDIDATES';
            return;
        }

        const details = await fetchGamesMetadata(candidateIds);
        const qualifiedGames = [];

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
        }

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

        // Nếu chỉ seed cho guild mới hoàn toàn (chưa có lịch sử gửi)
        if (initialSilentSeed) {
            for (const [guildId] of activeGuilds) {
                const hasHistory =
                    Array.isArray(store.notifiedByGuild[guildId]) && store.notifiedByGuild[guildId].length > 0;
                if (!hasHistory) {
                    store.notifiedByGuild[guildId] = orderedCandidates
                        .slice(0, 3)
                        .map(g => Number(g.universeId));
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
            let sentSet = new Set(store.notifiedByGuild[guildId].map(Number));
            let nextOne = orderedCandidates
                .filter(g => !sentSet.has(Number(g.universeId)))
                .slice(0, MAX_POST_PER_TICK);

            if (!nextOne.length && orderedCandidates.length > 0) {
                sentSet = new Set();
                nextOne = orderedCandidates.slice(0, MAX_POST_PER_TICK);
            }

            if (!nextOne.length) continue;

            try {
                const ch = await client.channels.fetch(channelId).catch(() => null);
                if (!ch || !ch.isTextBased()) continue;

                const game = nextOne[0];
                await ch.send({ embeds: [buildGameNewsEmbed(game)] });
                sentSet.add(Number(game.universeId));
                store.notifiedByGuild[guildId] = Array.from(sentSet).slice(-600);
                store.lastSentAtByGuild[guildId] = now;
                store.guildConfigs[guildId].lastStatus = 'sent';
                store.guildConfigs[guildId].lastGameName = game.name;
                store.guildConfigs[guildId].updatedAt = now;

                console.log(`[RobloxNews] Đã gửi 1 game (${game.name}) cho guild ${guildId} (chu kỳ 10 phút).`);
            } catch (err) {
                console.error(`[RobloxNews] Lỗi gửi tin tới guild ${guildId}:`, err.message || err);
            }
        }
    } catch (err) {
        store.runtimeState.lastError = String(err?.message || err);
        console.error('[RobloxNews] Lỗi vòng quét:', err?.message || err);
    } finally {
        store.runtimeState.isSearching = false;
        store.runtimeState.lastSearchFinishedAt = Date.now();
        saveNewsData(store);
        isPolling = false;
    }
}

async function postOneNow(client, guildId) {
    const store = loadNewsData();
    const channelId = store.guildConfigs[guildId]?.channelId || store.guildChannels[guildId];
    if (!channelId) return '❌ Chưa đặt kênh Roblox News cho server này.';

    const candidateSet = new Set();
    await fetchFromExploreApi(candidateSet);
    await fetchFromOmniSearch(candidateSet);
    const ids = Array.from(candidateSet).slice(0, 80);
    const details = await fetchGamesMetadata(ids);
    const picked = details.find(g => g.playing >= MIN_PLAYERS) || details[0];
    if (!picked) return '⚠️ Không lấy được game nào từ API Roblox.';

    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return '❌ Không tìm thấy kênh hoặc bot thiếu quyền gửi tin.';

    await ch.send({ embeds: [buildGameNewsEmbed(picked)] });
    return `✅ Đã gửi test game **${picked.name}** vào <#${channelId}>.`;
}

function startRobloxNews(client) {
    if (pollTimer) clearInterval(pollTimer);

    const store = loadNewsData();
    const resumedCount = Object.values(store.guildConfigs).filter(c => c?.enabled && c?.channelId).length;
    if (resumedCount > 0) {
        console.log(`[RobloxNews] Đã khôi phục ${resumedCount} Guild server từ config (lastStatus: searching/active).`);
    }

    // Nếu trước khi bị kill đang quét dở (isSearching === true) thì chạy tiếp ngay sau 6s không silent seed
    const resumeImmediately = Boolean(store.runtimeState?.isSearching);
    setTimeout(
        () => checkAndPostRobloxNews(client, { initialSilentSeed: !resumeImmediately }),
        6000
    );

    pollTimer = setInterval(
        () => checkAndPostRobloxNews(client, { initialSilentSeed: false }),
        POLL_INTERVAL_MS
    );

    console.log(`Đã bật tự động tìm & báo game Roblox mới/nổi (1 game / 10 phút, >= ${MIN_PLAYERS} người chơi)!`);
}

module.exports = {
    POPULAR_TYPE_CONFIG,
    setNewsChannel,
    getNewsChannel,
    getGuildNewsConfig,
    getNewsRuntimeState,
    checkAndPostRobloxNews,
    postOneNow,
    getPopularRobloxGamesByType,
    startRobloxNews
};
