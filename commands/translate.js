const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType
} = require('discord.js');
const {
    joinVoiceChannel,
    getVoiceConnection
} = require('@discordjs/voice');
const {
    SUPPORTED_LANGUAGES,
    getChannelTargetLang,
    setChannelTargetLang,
    getLangLabel,
    translateText
} = require('../utils/translator');

function normalizeLangCode(input) {
    if (!input) return null;
    const raw = String(input).trim();
    const lower = raw.toLowerCase();

    const aliasMap = {
        vi: 'vi',
        viet: 'vi',
        vietnamese: 'vi',
        en: 'en',
        eng: 'en',
        english: 'en',
        ja: 'ja',
        jp: 'ja',
        nhat: 'ja',
        japanese: 'ja',
        ko: 'ko',
        kr: 'ko',
        han: 'ko',
        korean: 'ko',
        'zh-cn': 'zh-CN',
        zh: 'zh-CN',
        cn: 'zh-CN',
        trung: 'zh-CN',
        chinese: 'zh-CN',
        th: 'th',
        thai: 'th'
    };

    return aliasMap[lower] || raw;
}

function syncTargetLang(guildId, textChannelId, langCode) {
    const normalized = normalizeLangCode(langCode);
    if (!normalized) return;

    setChannelTargetLang(textChannelId, normalized);
    const conn = getVoiceConnection(guildId);
    if (conn?.joinConfig?.channelId) {
        setChannelTargetLang(conn.joinConfig.channelId, normalized);
    }
}

function buildLanguageEmbed(channelId, voiceChannelName = null) {
    const currentLang = getChannelTargetLang(channelId);
    const lines = SUPPORTED_LANGUAGES.map(
        l => `• ${l.flag} **${l.label}** (\`${l.code}\`)`
    );

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🌐 Bảng chọn ngôn ngữ dịch & Voice Chat')
        .setDescription(
            `Ngôn ngữ dịch hiện tại cho kênh này: **${getLangLabel(currentLang)}**\n` +
            `Trạng thái Voice: **${voiceChannelName ? `Đang ở #${voiceChannelName}` : 'Chưa join voice'}**\n\n` +
            `Khi bot đã join voice, mọi tin nhắn nhắn trong **Voice Chat** sẽ tự động dịch sang ngôn ngữ bạn chọn ở menu bên dưới.\n\n` +
            `**Ngôn ngữ hỗ trợ:**\n${lines.join('\n')}`
        )
        .setTimestamp();

    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId('tr_select_lang')
        .setPlaceholder('Chọn ngôn ngữ muốn dịch sang...')
        .addOptions(
            SUPPORTED_LANGUAGES.map(l => ({
                label: l.label,
                description: `Dịch sang ${l.label} (${l.code})`,
                value: l.code,
                emoji: l.flag,
                default: l.code === currentLang
            }))
        );

    const rowMenu = new ActionRowBuilder().addComponents(selectMenu);
    const rowButtons = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('tr_join_voice')
            .setLabel('Join Voice của bạn')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId('tr_leave_voice')
            .setLabel('Rời Voice')
            .setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [rowMenu, rowButtons] };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('translate')
        .setDescription('Mở embed chọn ngôn ngữ dịch, join voice chat hoặc dịch văn bản nhanh')
        .addStringOption(opt =>
            opt.setName('van_ban')
                .setDescription('Nhập văn bản nếu muốn dịch ngay lập tức')
                .setRequired(false)
        )
        .addStringOption(opt =>
            opt.setName('ngon_ngu')
                .setDescription('Chọn ngôn ngữ đích')
                .setRequired(false)
                .addChoices(
                    { name: '🇻🇳 Tiếng Việt (vi)', value: 'vi' },
                    { name: '🇺🇸 English (en)', value: 'en' },
                    { name: '🇯🇵 日本語 - Nhật (ja)', value: 'ja' },
                    { name: '🇰🇷 한국어 - Hàn (ko)', value: 'ko' },
                    { name: '🇨🇳 中文 - Trung (zh-CN)', value: 'zh-CN' },
                    { name: '🇹🇭 ภาษาไทย - Thái (th)', value: 'th' }
                )
        ),

    async execute(interaction) {
        const text = interaction.options.getString('van_ban');
        const langOpt = interaction.options.getString('ngon_ngu');

        if (langOpt) {
            syncTargetLang(interaction.guildId, interaction.channelId, langOpt);
        }

        const targetLang = getChannelTargetLang(interaction.channelId);

        if (text && text.trim()) {
            await interaction.deferReply();
            try {
                const { translated, detectedLang } = await translateText(text, targetLang);
                const embed = new EmbedBuilder()
                    .setColor(0x00AE86)
                    .setTitle('🔤 Kết quả dịch')
                    .addFields(
                        { name: `Gốc (${detectedLang})`, value: text.trim().slice(0, 1024), inline: false },
                        { name: `Dịch sang ${getLangLabel(targetLang)}`, value: translated.slice(0, 1024), inline: false }
                    );
                return interaction.editReply({ embeds: [embed] });
            } catch {
                return interaction.editReply('Không thể dịch văn bản lúc này, thử lại sau nhé.');
            }
        }

        const conn = getVoiceConnection(interaction.guildId);
        const voiceChannel = conn?.joinConfig?.channelId
            ? interaction.guild.channels.cache.get(conn.joinConfig.channelId)
            : null;

        const payload = buildLanguageEmbed(interaction.channelId, voiceChannel?.name || null);
        return interaction.reply(payload);
    },

    async handleComponent(interaction) {
        if (interaction.isStringSelectMenu() && interaction.customId === 'tr_select_lang') {
            const chosenLang = interaction.values[0];
            syncTargetLang(interaction.guildId, interaction.channelId, chosenLang);

            const conn = getVoiceConnection(interaction.guildId);
            const voiceChannel = conn?.joinConfig?.channelId
                ? interaction.guild.channels.cache.get(conn.joinConfig.channelId)
                : null;

            const updated = buildLanguageEmbed(interaction.channelId, voiceChannel?.name || null);
            await interaction.update(updated);
            return true;
        }

        if (interaction.isButton() && interaction.customId === 'tr_join_voice') {
            const voiceChannel = interaction.member?.voice?.channel;
            if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
                await interaction.reply({
                    content: 'Bạn cần vào một **Voice Channel** trước rồi bấm **Join Voice của bạn**!',
                    ephemeral: true
                });
                return true;
            }

            joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: interaction.guildId,
                adapterCreator: interaction.guild.voiceAdapterCreator,
                selfDeaf: false,
                selfMute: false
            });

            const currentLang = getChannelTargetLang(interaction.channelId);
            setChannelTargetLang(voiceChannel.id, currentLang);

            const updated = buildLanguageEmbed(interaction.channelId, voiceChannel.name);
            await interaction.update(updated);
            await interaction.followUp({
                content: `Đã join **#${voiceChannel.name}**! Giờ mọi tin nhắn trong khung chat của voice channel này sẽ được tự động dịch sang **${getLangLabel(currentLang)}**.`,
                ephemeral: true
            });
            return true;
        }

        if (interaction.isButton() && interaction.customId === 'tr_leave_voice') {
            const conn = getVoiceConnection(interaction.guildId);
            if (conn) {
                conn.destroy();
            }
            const updated = buildLanguageEmbed(interaction.channelId, null);
            await interaction.update(updated);
            await interaction.followUp({
                content: 'Đã rời khỏi Voice Channel.',
                ephemeral: true
            });
            return true;
        }

        return false;
    }
};
