const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, EmbedBuilder, ActivityType, MessageFlags } = require('discord.js');

const FAVORITE_FILE = path.join(__dirname, '..', 'data', 'favorite_games.json');

const ROBLOX_HEADERS = {
    'User-Agent': 'Mozilla/5.0',
    Accept: 'application/json'
};

function loadFavorites() {
    try {
        if (!fs.existsSync(FAVORITE_FILE)) return {};
        const raw = fs.readFileSync(FAVORITE_FILE, 'utf8').trim();
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

function saveFavorites(data) {
    const dir = path.dirname(FAVORITE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${FAVORITE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, FAVORITE_FILE);
}

function formatDateVi(dateInput) {
    const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (!date || Number.isNaN(date.getTime())) return 'Không rõ';
    const ts = Math.floor(date.getTime() / 1000);
    return `<t:${ts}:F> (<t:${ts}:R>)`;
}

async function fetchRobloxProfileByUsername(username) {
    const cleanName = String(username || '').trim();
    if (!cleanName) return null;

    const lookupRes = await fetch('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { ...ROBLOX_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            usernames: [cleanName],
            excludeBlockingUsers: false
        })
    });
    if (!lookupRes.ok) return null;

    const lookupJson = await lookupRes.json().catch(() => null);
    const basic = lookupJson?.data?.[0];
    if (!basic?.id) return null;

    const userId = Number(basic.id);

    const [detailRes, fullAvatarRes, headshotRes, presenceRes] = await Promise.all([
        fetch(`https://users.roblox.com/v1/users/${userId}`, { headers: ROBLOX_HEADERS }).catch(() => null),
        fetch(
            `https://thumbnails.roblox.com/v1/users/avatar?userIds=${userId}&size=720x720&format=Png&isCircular=false`,
            { headers: ROBLOX_HEADERS }
        ).catch(() => null),
        fetch(
            `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=256x256&format=Png&isCircular=false`,
            { headers: ROBLOX_HEADERS }
        ).catch(() => null),
        fetch('https://presence.roblox.com/v1/presence/users', {
            method: 'POST',
            headers: { ...ROBLOX_HEADERS, 'Content-Type': 'application/json' },
            body: JSON.stringify({ userIds: [userId] })
        }).catch(() => null)
    ]);

    const detail = detailRes?.ok ? await detailRes.json().catch(() => null) : null;
    const fullAvatarJson = fullAvatarRes?.ok ? await fullAvatarRes.json().catch(() => null) : null;
    const headshotJson = headshotRes?.ok ? await headshotRes.json().catch(() => null) : null;
    const presenceJson = presenceRes?.ok ? await presenceRes.json().catch(() => null) : null;

    const presence = presenceJson?.userPresences?.[0] || null;
    const isInGame = presence?.userPresenceType === 2;
    const playingName = isInGame
        ? presence?.lastLocation || (presence?.placeId ? `Place ID ${presence.placeId}` : 'Đang trong game')
        : null;

    return {
        id: userId,
        username: basic.name || cleanName,
        displayName: detail?.displayName || basic.displayName || basic.name || cleanName,
        created: detail?.created || null,
        description: detail?.description || '',
        profileUrl: `https://www.roblox.com/users/${userId}/profile`,
        avatarFullUrl: fullAvatarJson?.data?.[0]?.imageUrl || null,
        avatarSmallUrl: headshotJson?.data?.[0]?.imageUrl || null,
        playingName,
        placeId: presence?.placeId || null,
        universeId: presence?.universeId || null
    };
}

function getPlayingActivities(member) {
    const activities = member?.presence?.activities || [];
    return activities.filter(act =>
        [ActivityType.Playing, ActivityType.Competing, ActivityType.Streaming].includes(act.type)
    );
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('avatarprofile')
        .setDescription('Xem avatar, thông tin tài khoản, đang chơi và favorite game (Discord hoặc Roblox)')
        .addStringOption(option =>
            option
                .setName('mode')
                .setDescription('Chọn xem của bản thân (myself) hay người khác (user)')
                .setRequired(false)
                .addChoices(
                    { name: '👤 myself (Bản thân)', value: 'myself' },
                    { name: '🔎 user (Người khác)', value: 'user' }
                )
        )
        .addUserOption(option =>
            option
                .setName('target')
                .setDescription('Người dùng Discord cần xem (khi chọn mode user)')
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName('roblox_username')
                .setDescription('Nhập username Roblox để tìm & lấy profile Roblox')
                .setRequired(false)
                .setMaxLength(50)
        )
        .addStringOption(option =>
            option
                .setName('favorite')
                .setDescription('Lưu/cập nhật Favorite game')
                .setRequired(false)
                .setMaxLength(100)
        ),

    async execute(interaction) {
        const mode = interaction.options.getString('mode') || 'myself';
        const targetUser = interaction.options.getUser('target');
        const robloxUsername = interaction.options.getString('roblox_username')?.trim();
        const favoriteInput = interaction.options.getString('favorite')?.trim();

        await interaction.deferReply();

        // Nhánh tra cứu profile Roblox theo username
        if (robloxUsername) {
            const rbProfile = await fetchRobloxProfileByUsername(robloxUsername).catch(() => null);
            if (!rbProfile) {
                return interaction.editReply({
                    content: `⚠️ Không tìm thấy tài khoản Roblox có username **${robloxUsername}**.`
                });
            }

            const storageKey = `roblox:${rbProfile.id}`;
            const favorites = loadFavorites();

            if (favoriteInput) {
                favorites[storageKey] = {
                    game: favoriteInput,
                    updatedAt: Date.now(),
                    autoDetected: false
                };
                saveFavorites(favorites);
            } else if (rbProfile.playingName && !favorites[storageKey]) {
                favorites[storageKey] = {
                    game: rbProfile.playingName,
                    updatedAt: Date.now(),
                    autoDetected: true
                };
                saveFavorites(favorites);
            }

            const savedFav = favorites[storageKey];
            const favoriteText = savedFav?.game
                ? savedFav.autoDetected
                    ? `${savedFav.game} *(tự ghi nhận)*`
                    : savedFav.game
                : 'Chưa đặt (dùng `favorite` để lưu)';

            const embed = new EmbedBuilder()
                .setColor(0x00A2FF)
                .setTitle(`🎮 Hồ sơ Roblox — ${rbProfile.displayName}`)
                .setURL(rbProfile.profileUrl)
                .addFields(
                    { name: 'Display Name', value: rbProfile.displayName, inline: true },
                    { name: 'Username', value: `@${rbProfile.username}`, inline: true },
                    { name: 'Roblox ID', value: `\`${rbProfile.id}\``, inline: true },
                    { name: 'Ngày tạo tài khoản', value: formatDateVi(rbProfile.created), inline: false },
                    {
                        name: 'Hiện đang chơi',
                        value: rbProfile.playingName
                            ? `🎮 **${rbProfile.playingName}**${rbProfile.placeId ? ` (\`Place: ${rbProfile.placeId}\`)` : ''}`
                            : 'Không trong game / đang ẩn trạng thái',
                        inline: false
                    },
                    { name: 'Favorite Game', value: favoriteText, inline: false }
                )
                .setFooter({ text: `Yêu cầu bởi ${interaction.user.username}` })
                .setTimestamp();

            if (rbProfile.avatarSmallUrl) embed.setThumbnail(rbProfile.avatarSmallUrl);
            if (rbProfile.avatarFullUrl) embed.setImage(rbProfile.avatarFullUrl);

            return interaction.editReply({ embeds: [embed] });
        }

        // Nhánh mặc định: Discord profile (myself / user)
        const selectedUser = mode === 'user' && targetUser ? targetUser : interaction.user;
        const fullUser = await interaction.client.users
            .fetch(selectedUser.id, { force: true })
            .catch(() => selectedUser);

        const member = interaction.guild
            ? await interaction.guild.members.fetch(fullUser.id).catch(() => null)
            : null;

        const favorites = loadFavorites();
        if (favoriteInput) {
            favorites[fullUser.id] = {
                game: favoriteInput,
                updatedAt: Date.now(),
                autoDetected: false,
                setBy: interaction.user.id
            };
            saveFavorites(favorites);
        }

        const displayName = member?.displayName || fullUser.globalName || fullUser.username;
        const avatarFullUrl = fullUser.displayAvatarURL({ size: 1024, extension: 'png', forceStatic: false });
        const avatarSmallUrl =
            member?.displayAvatarURL({ size: 256, extension: 'png', forceStatic: false }) || avatarFullUrl;

        const playingActivities = getPlayingActivities(member);
        if (playingActivities.length > 0 && !favorites[fullUser.id]) {
            favorites[fullUser.id] = {
                game: playingActivities[0].name,
                updatedAt: Date.now(),
                autoDetected: true
            };
            saveFavorites(favorites);
        }

        const nowPlayingText = playingActivities.length > 0
            ? playingActivities
                .map(act => `🎮 **${act.name}**${act.details ? ` — ${act.details}` : ''}`)
                .join('\n')
            : 'Không có hoạt động chơi game';

        const savedFav = favorites[fullUser.id];
        const favoriteText = savedFav?.game
            ? savedFav.autoDetected
                ? `${savedFav.game} *(tự ghi nhận)*`
                : savedFav.game
            : 'Chưa đặt (dùng `favorite` để lưu)';

        const embed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle(`🪪 Hồ sơ & Avatar — ${displayName}`)
            .setThumbnail(avatarSmallUrl)
            .setImage(avatarFullUrl)
            .addFields(
                { name: 'Display Name', value: displayName, inline: true },
                { name: 'Username', value: `@${fullUser.username}`, inline: true },
                { name: 'ID', value: `\`${fullUser.id}\``, inline: true },
                { name: 'Ngày tạo tài khoản', value: formatDateVi(fullUser.createdAt), inline: false },
                { name: 'Hiện đang chơi', value: nowPlayingText, inline: false },
                { name: 'Favorite Game', value: favoriteText, inline: false }
            )
            .setFooter({ text: `Yêu cầu bởi ${interaction.user.username}` })
            .setTimestamp();

        return interaction.editReply({ embeds: [embed] });
    }
};
