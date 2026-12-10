const fs = require('fs');
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { getVnDateKey, getVnNowParts } = require('./vnTime');
const OSU_DATA_FILE = path.join(__dirname, '..', 'osu_daily.json');
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 5; // Mỗi lần daily gửi 5 bài
const MIN_STARS = 5.0; // Chỉ lấy beatmap > 5 sao

let tokenCache = {
    accessToken: null,
    expiresAt: 0
};
let loopTimer = null;

function createDefaultStore() {
    return {
        guildChannels: {},  // { [guildId]: channelId }
        lastSentAt: {},     // { [guildId]: timestampMs }
        sentByGuild: {},    // { [guildId]: number[] } - beatmapsetId đã gửi cho guild này
        pool: []            // Kho beatmap > 5 sao dùng chung cho mọi guild
    };
}

function loadOsuStore() {
    if (!fs.existsSync(OSU_DATA_FILE)) {
        const init = createDefaultStore();
        saveOsuStore(init);
        return init;
    }
    try {
        const raw = fs.readFileSync(OSU_DATA_FILE, 'utf8').trim();
        if (!raw) return createDefaultStore();
        const parsed = JSON.parse(raw);
        return {
            guildChannels:
                parsed && typeof parsed.guildChannels === 'object' && parsed.guildChannels !== null
                    ? parsed.guildChannels
                    : {},
            lastSentAt:
                parsed && typeof parsed.lastSentAt === 'object' && parsed.lastSentAt !== null
                    ? parsed.lastSentAt
                    : {},
            sentByGuild:
                parsed && typeof parsed.sentByGuild === 'object' && parsed.sentByGuild !== null
                    ? parsed.sentByGuild
                    : {},
            pool: Array.isArray(parsed?.pool) ? parsed.pool : []
        };
    } catch {
        return createDefaultStore();
    }
}

function saveOsuStore(store) {
    const normalized = {
        guildChannels:
            store && typeof store.guildChannels === 'object' && store.guildChannels !== null
                ? store.guildChannels
                : {},
        lastSentAt:
            store && typeof store.lastSentAt === 'object' && store.lastSentAt !== null
                ? store.lastSentAt
                : {},
        sentByGuild:
            store && typeof store.sentByGuild === 'object' && store.sentByGuild !== null
                ? store.sentByGuild
                : {},
        pool: Array.isArray(store?.pool) ? store.pool.slice(0, 300) : []
    };

    const tmp = `${OSU_DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
    fs.renameSync(tmp, OSU_DATA_FILE);
}

function setOsuDailyChannel(guildId, channelId) {
    const store = loadOsuStore();
    store.guildChannels[guildId] = channelId;
    if (!Array.isArray(store.sentByGuild[guildId])) {
        store.sentByGuild[guildId] = [];
    }
    saveOsuStore(store);
}

function getOsuDailyChannel(guildId) {
    const store = loadOsuStore();
    return store.guildChannels[guildId] || null;
}

function formatRelativeAge(isoString) {
    if (!isoString) return null;
    const ts = new Date(isoString).getTime();
    if (Number.isNaN(ts)) return null;

    const diffMs = Math.max(0, Date.now() - ts);
    const days = Math.floor(diffMs / (24 * 60 * 60 * 1000));

    if (days < 1) return 'hôm nay';
    if (days < 30) return `${days} ngày trước`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months} tháng trước`;
    const years = Math.floor(days / 365);
    return `${years} năm trước`;
}

function formatReleaseInfo(item) {
    const chosenIso = item.rankedDate || item.submittedDate || item.lastUpdated || null;
    const labelPrefix = item.rankedDate
        ? 'Ranked'
        : item.submittedDate
            ? 'Ra mắt'
            : 'Cập nhật';

    if (!chosenIso) return 'Không rõ thời gian';
    const d = new Date(chosenIso);
    if (Number.isNaN(d.getTime())) return 'Không rõ thời gian';

    const dateStr = d.toLocaleDateString('vi-VN', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
    const rel = formatRelativeAge(chosenIso);
    return rel ? `${labelPrefix}: **${dateStr}** (${rel})` : `${labelPrefix}: **${dateStr}**`;
}

async function searchBeatmapsetsCustom({ title = '', artist = '', creator = '', stars = null } = {}) {
    const token = await getOsuAccessToken();

    const queryParts = [];
    if (title && title.trim()) {
        queryParts.push(`"${title.trim().replace(/"/g, '')}"`);
    }
    if (artist && artist.trim()) {
        queryParts.push(`artist="${artist.trim().replace(/"/g, '')}"`);
    }
    if (creator && creator.trim()) {
        queryParts.push(`creator="${creator.trim().replace(/"/g, '')}"`);
    }
    if (typeof stars === 'number' && !Number.isNaN(stars) && stars > 0) {
        const minS = Math.max(0, Number((stars - 0.49).toFixed(2)));
        const maxS = Number((stars + 0.49).toFixed(2));
        queryParts.push(`stars>=${minS}`);
        queryParts.push(`stars<=${maxS}`);
    }

    const params = new URLSearchParams({
        m: '0',
        s: 'any',
        sort: 'relevance_desc'
    });
    if (queryParts.length > 0) {
        params.set('q', queryParts.join(' '));
    }

    const res = await fetch(`https://osu.ppy.sh/api/v2/beatmapsets/search?${params.toString()}`, {
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json'
        }
    });

    if (!res.ok) {
        throw new Error(`OSU_SEARCH_HTTP_${res.status}`);
    }

    const json = await res.json();
    const sets = Array.isArray(json?.beatmapsets) ? json.beatmapsets : [];

    return sets.map(bms => {
        const beatmaps = Array.isArray(bms.beatmaps) ? bms.beatmaps : [];
        const sortedDiffs = [...beatmaps].sort(
            (a, b) => Number(a.difficulty_rating || 0) - Number(b.difficulty_rating || 0)
        );
        const minDiff = sortedDiffs[0];
        const maxDiff = sortedDiffs[sortedDiffs.length - 1];

        return {
            id: Number(bms.id),
            title: bms.title,
            artist: bms.artist,
            creator: bms.creator || 'Unknown',
            status: bms.status || 'graveyard',
            bpm: bms.bpm || '?',
            minStar: minDiff ? Number(minDiff.difficulty_rating || 0) : 0,
            maxStar: maxDiff ? Number(maxDiff.difficulty_rating || 0) : 0,
            diffCount: sortedDiffs.length,
            coverUrl: bms.covers?.['card@2x'] || bms.covers?.card || null,
            previewUrl: `https://b.ppy.sh/preview/${bms.id}.mp3`,
            url: `https://osu.ppy.sh/beatmapsets/${bms.id}`
        };
    });
}

async function getOsuAccessToken() {
    const now = Date.now();
    if (tokenCache.accessToken && now < tokenCache.expiresAt - 60_000) {
        return tokenCache.accessToken;
    }

    const clientId = (process.env.OSU_CLIENT_ID || '').trim();
    const clientSecret = (process.env.OSU_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) {
        throw new Error('Thiếu OSU_CLIENT_ID hoặc OSU_CLIENT_SECRET trong biến môi trường.');
    }

    const res = await fetch('https://osu.ppy.sh/oauth/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        },
        body: JSON.stringify({
            client_id: Number(clientId),
            client_secret: clientSecret,
            grant_type: 'client_credentials',
            scope: 'public'
        })
    });

    if (!res.ok) {
        throw new Error(`OSU_OAUTH_HTTP_${res.status}`);
    }

    const data = await res.json();
    tokenCache = {
        accessToken: data.access_token,
        expiresAt: now + Number(data.expires_in || 86400) * 1000
    };
    return tokenCache.accessToken;
}

// Tìm các beatmapset có độ khó > 5 sao (mode 0 = osu!standard)
async function searchBeatmapsOverFiveStars() {
    const token = await getOsuAccessToken();

    const params = new URLSearchParams({
        q: 'stars>5',
        m: '0',
        s: 'any',
        sort: 'ranked_desc'
    });

    const res = await fetch(`https://osu.ppy.sh/api/v2/beatmapsets/search?${params.toString()}`, {
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json'
        }
    });

    if (!res.ok) {
        throw new Error(`OSU_SEARCH_HTTP_${res.status}`);
    }

    const json = await res.json();
    const sets = Array.isArray(json?.beatmapsets) ? json.beatmapsets : [];
    const results = [];

    for (const bms of sets) {
        const beatmaps = Array.isArray(bms.beatmaps) ? bms.beatmaps : [];
        const overFiveMaps = beatmaps.filter(bm => Number(bm.difficulty_rating || 0) > MIN_STARS);
        if (!overFiveMaps.length) continue;

        overFiveMaps.sort((a, b) => Number(b.difficulty_rating || 0) - Number(a.difficulty_rating || 0));
        const topDiff = overFiveMaps[0];

        results.push({
            id: Number(bms.id),
            title: bms.title,
            titleUnicode: bms.title_unicode || bms.title,
            artist: bms.artist,
            creator: bms.creator,
            status: bms.status,
            bpm: bms.bpm,
            rankedDate: bms.ranked_date || null,
            submittedDate: bms.submitted_date || null,
            lastUpdated: bms.last_updated || null,
            maxStar: Number(topDiff.difficulty_rating),
            diffName: topDiff.version,
            diffCountOver5: overFiveMaps.length,
            coverUrl: bms.covers?.['card@2x'] || bms.covers?.card || bms.covers?.cover || null,
            url: `https://osu.ppy.sh/beatmapsets/${bms.id}`,
            fetchedAt: Date.now()
        });
    }

    return results;
}

async function refreshBeatmapPool(store) {
    try {
        const fetched = await searchBeatmapsOverFiveStars();
        const mapById = new Map();

        for (const item of store.pool || []) {
            if (item && item.id) mapById.set(Number(item.id), item);
        }
        for (const item of fetched) {
            mapById.set(Number(item.id), item);
        }

        const merged = Array.from(mapById.values());
        for (let i = merged.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [merged[i], merged[j]] = [merged[j], merged[i]];
        }

        store.pool = merged.slice(0, 300);
        return true;
    } catch (err) {
        console.error('[osuDaily] Lỗi tìm beatmap > 5★:', err.message || err);
        return false;
    }
}

function buildDailyBeatmapEmbed(item, index, totalInBatch) {
    const embed = new EmbedBuilder()
        .setColor(0xFF66AA)
        .setTitle(`🎵 [${index + 1}/${totalInBatch}] ${item.artist} - ${item.title}`)
        .setURL(item.url)
        .addFields(
            { name: 'Star Rating (Max > 5★)', value: `⭐ **${item.maxStar.toFixed(2)}★** (${item.diffName})`, inline: true },
            { name: 'Mapper', value: item.creator || 'Unknown', inline: true },
            { name: 'BPM / Status', value: `${item.bpm || '?'} BPM • \`${item.status || 'ranked'}\``, inline: true },
            { name: 'Thời gian ra mắt / Ranked', value: formatReleaseInfo(item), inline: false }
        )
        .setFooter({ text: `osu! Daily (> 5★) • Có ${item.diffCountOver5} diff > 5★` })
        .setTimestamp();

    if (item.coverUrl) {
        embed.setImage(item.coverUrl);
    }

    return embed;
}

async function sendDailyBatchToGuild(client, store, guildId, { forceNow = false } = {}) {
    const channelId = store.guildChannels[guildId];
    if (!channelId) return false;

    const now = Date.now();
    const prevSentAt = Number(store.lastSentAt[guildId] || 0);
    if (!forceNow && prevSentAt > 0 && now - prevSentAt < TWENTY_FOUR_HOURS_MS) {
        return false;
    }

    if (!store.pool || store.pool.length < BATCH_SIZE) {
        await refreshBeatmapPool(store);
    }

    if (!Array.isArray(store.sentByGuild[guildId])) {
        store.sentByGuild[guildId] = [];
    }
    const sentSet = new Set(store.sentByGuild[guildId].map(Number));

    let candidates = (store.pool || []).filter(item => !sentSet.has(Number(item.id)));

    if (candidates.length < BATCH_SIZE && (store.pool || []).length >= BATCH_SIZE) {
        sentSet.clear();
        candidates = [...store.pool];
    }

    const batch = candidates.slice(0, BATCH_SIZE);
    if (!batch.length) return false;

    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return false;

    await ch.send(`🌟 **osu! Daily Beatmaps (> 5★)** — Danh sách **${batch.length} bài** hôm nay cho server!`);

    for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        await ch.send({ embeds: [buildDailyBeatmapEmbed(item, i, batch.length)] });
        sentSet.add(Number(item.id));
    }

    store.sentByGuild[guildId] = Array.from(sentSet).slice(-500);
    store.lastSentAt[guildId] = now;
    return true;
}

async function runOsuDailyTick(client) {
    const store = loadOsuStore();
    const guildIds = Object.keys(store.guildChannels).filter(gId => Boolean(store.guildChannels[gId]));
    if (!guildIds.length) return;

    let dirty = false;
    const anyDue = guildIds.some(gId => {
        const lastAt = Number(store.lastSentAt[gId] || 0);
        return lastAt === 0 || Date.now() - lastAt >= TWENTY_FOUR_HOURS_MS;
    });

    if (anyDue) {
        const refreshed = await refreshBeatmapPool(store);
        if (refreshed) dirty = true;
    }

    for (const guildId of guildIds) {
        const sent = await sendDailyBatchToGuild(client, store, guildId, { forceNow: false });
        if (sent) dirty = true;
    }

    if (dirty) {
        saveOsuStore(store);
    }
}

async function setupGuildOsuDailyNow(client, guildId, channelId) {
    const store = loadOsuStore();
    store.guildChannels[guildId] = channelId;
    if (!Array.isArray(store.sentByGuild[guildId])) {
        store.sentByGuild[guildId] = [];
    }

    await refreshBeatmapPool(store);
    await sendDailyBatchToGuild(client, store, guildId, { forceNow: true });
    saveOsuStore(store);
}

async function runVnMidnightOsuDailyCheck(client) {
    const todayVn = getVnDateKey();
    const vnNow = getVnNowParts();

    // Chỉ chạy từ 00:00 giờ VN trở đi trong ngày hôm nay
    const guilds = loadOsuDailyGuilds(); // hàm đọc cấu hình các server đã bật osu daily
    for (const [guildId, cfg] of Object.entries(guilds)) {
        if (!cfg || !cfg.enabled || !cfg.channelId) continue;

        // Nếu chưa từng gửi ngày hôm nay theo giờ VN thì chạy osu! Daily trước
        if (cfg.lastSentVnDate !== todayVn) {
            try {
                await sendOsuDailyToGuild(client, guildId, cfg);
                cfg.lastSentVnDate = todayVn;
                cfg.lastSentVnTime = vnNow.timeString;
                saveOsuDailyGuilds(guilds);
            } catch (err) {
                console.error(`[osu! Daily][${guildId}] Lỗi gửi ngày ${todayVn}:`, err.message || err);
            }
        }
    }
}

function startOsuDailyScheduler(client) {
    // Kiểm tra ngay khi khởi động (nếu qua 00:00 VN mà chưa gửi thì gửi luôn)
    runVnMidnightOsuDailyCheck(client).catch(() => {});

    // Kiểm tra mỗi 30 giây để bắt chuẩn mốc qua 00:00 giờ VN
    setInterval(() => {
        runVnMidnightOsuDailyCheck(client).catch(() => {});
    }, 30 * 1000);
}

module.exports = {
    setOsuDailyChannel,
    getOsuDailyChannel,
    setupGuildOsuDailyNow,
    runOsuDailyTick,
    startOsuDailyScheduler,
    searchBeatmapsetsCustom
};
