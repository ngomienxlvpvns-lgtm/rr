const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    AttachmentBuilder,
    ComponentType
} = require('discord.js');
const { searchBeatmapsetsCustom } = require('../utils/osuDaily');

const PAGE_SIZE = 5;

function buildSearchEmbed(results, page, totalPages, filtersText) {
    const start = page * PAGE_SIZE;
    const slice = results.slice(start, start + PAGE_SIZE);

    const lines = slice.map((item, idx) => {
        const num = start + idx + 1;
        const starRange =
            item.minStar === item.maxStar
                ? `${item.maxStar.toFixed(2)}★`
                : `${item.minStar.toFixed(2)}★ - ${item.maxStar.toFixed(2)}★`;

        return (
            `**${num}. [${item.artist} - ${item.title}](${item.url})** • [🎧 MP3](${item.previewUrl})\n` +
            `↳ Artist: \`${item.artist}\` • Mapper: \`${item.creator}\` • ⭐ **${starRange}** • \`${item.status}\``
        );
    });

    const embed = new EmbedBuilder()
        .setColor(0xFF66AA)
        .setTitle(`🔍 Kết quả tìm kiếm beatmap osu! (${results.length} bài)`)
        .setDescription(lines.join('\n\n'))
        .setFooter({ text: `Trang ${page + 1}/${totalPages} • Bộ lọc: ${filtersText}` })
        .setTimestamp();

    if (slice[0]?.coverUrl) {
        embed.setThumbnail(slice[0].coverUrl);
    }

    return embed;
}

function buildPageRow(page, totalPages) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('osu_search_prev')
            .setLabel('◀')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page <= 0),
        new ButtonBuilder()
            .setCustomId('osu_search_next')
            .setLabel('▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= totalPages - 1)
    );
}

function buildMp3SelectRow(results, page) {
    const start = page * PAGE_SIZE;
    const slice = results.slice(start, start + PAGE_SIZE);

    const options = slice.map((item, idx) => ({
        label: `${start + idx + 1}. ${item.title}`.slice(0, 100),
        description: `${item.artist} (${item.maxStar.toFixed(2)}★)`.slice(0, 100),
        value: String(item.id)
    }));

    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('osu_search_mp3_select')
            .setPlaceholder('🎧 Chọn 1 bài ở trang này để tải/nghe MP3 preview...')
            .addOptions(options)
    );
}

async function fetchMp3Attachment(item) {
    const res = await fetch(item.previewUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) {
        throw new Error(`MP3_HTTP_${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuffer);
    if (!buf.length) {
        throw new Error('EMPTY_MP3_BUFFER');
    }

    const safeName = `${item.artist} - ${item.title}`
        .replace(/[^a-zA-Z0-9 _-]/g, '')
        .trim()
        .slice(0, 60) || `osu_preview_${item.id}`;

    return new AttachmentBuilder(buf, { name: `${safeName}.mp3` });
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('osusearch')
        .setDescription('Tìm beatmap osu! theo tên bài, artist, tác giả (mapper) hoặc số sao')
        .addStringOption(opt =>
            opt.setName('ten_beat')
                .setDescription('Tên bài hát / beatmap (không bắt buộc)')
                .setRequired(false)
        )
        .addStringOption(opt =>
            opt.setName('artist')
                .setDescription('Tên ca sĩ / nghệ sĩ gốc, ví dụ: Camellia (không bắt buộc)')
                .setRequired(false)
        )
        .addStringOption(opt =>
            opt.setName('tac_gia')
                .setDescription('Tên người tạo map / mapper (không bắt buộc)')
                .setRequired(false)
        )
        .addNumberOption(opt =>
            opt.setName('sao')
                .setDescription('Mức sao mong muốn, ví dụ: 5.5 (không bắt buộc)')
                .setMinValue(0.1)
                .setMaxValue(15)
                .setRequired(false)
        ),

    async execute(interaction) {
        const title = interaction.options.getString('ten_beat');
        const artist = interaction.options.getString('artist');
        const creator = interaction.options.getString('tac_gia');
        const stars = interaction.options.getNumber('sao');

        if (!title && !artist && !creator && stars === null) {
            return interaction.reply({
                content: '⚠️ Bạn cần nhập ít nhất 1 mục: **ten_beat**, **artist**, **tac_gia** hoặc **sao** để tìm kiếm.',
                ephemeral: true
            });
        }

        await interaction.deferReply();

        try {
            const results = await searchBeatmapsetsCustom({ title, artist, creator, stars });
            if (!results.length) {
                return interaction.editReply('❌ Không tìm thấy beatmap nào khớp với bộ lọc bạn nhập.');
            }

            const filterLabels = [];
            if (title) filterLabels.push(`Tên: "${title}"`);
            if (artist) filterLabels.push(`Artist: "${artist}"`);
            if (creator) filterLabels.push(`Mapper: "${creator}"`);
            if (stars !== null) filterLabels.push(`~${stars}★`);
            const filtersText = filterLabels.join(' | ');

            let page = 0;
            const totalPages = Math.ceil(results.length / PAGE_SIZE);

            const components = [buildMp3SelectRow(results, page)];
            if (totalPages > 1) {
                components.push(buildPageRow(page, totalPages));
            }

            const replyMsg = await interaction.editReply({
                embeds: [buildSearchEmbed(results, page, totalPages, filtersText)],
                components
            });

            const collector = replyMsg.createMessageComponentCollector({
                time: 3 * 60 * 1000
            });

            collector.on('collect', async compInt => {
                if (compInt.user.id !== interaction.user.id) {
                    return compInt.reply({
                        content: '⚠️ Chỉ người gõ lệnh mới tương tác được với danh sách này.',
                        ephemeral: true
                    });
                }

                if (compInt.isButton()) {
                    if (compInt.customId === 'osu_search_prev' && page > 0) {
                        page--;
                    } else if (compInt.customId === 'osu_search_next' && page < totalPages - 1) {
                        page++;
                    }

                    const nextComponents = [buildMp3SelectRow(results, page)];
                    if (totalPages > 1) {
                        nextComponents.push(buildPageRow(page, totalPages));
                    }

                    return compInt.update({
                        embeds: [buildSearchEmbed(results, page, totalPages, filtersText)],
                        components: nextComponents
                    });
                }

                if (compInt.isStringSelectMenu() && compInt.customId === 'osu_search_mp3_select') {
                    const selectedId = Number(compInt.values[0]);
                    const chosen = results.find(r => Number(r.id) === selectedId);
                    if (!chosen) {
                        return compInt.reply({ content: '❌ Không tìm thấy thông tin bài này.', ephemeral: true });
                    }

                    await compInt.deferReply();
                    try {
                        const file = await fetchMp3Attachment(chosen);
                        return compInt.editReply({
                            content: `🎧 Bản nghe thử **${chosen.artist} - ${chosen.title}** ([Link beatmap](${chosen.url}) | [Link MP3 trực tiếp](${chosen.previewUrl}))`,
                            files: [file]
                        });
                    } catch {
                        return compInt.editReply(
                            `⚠️ Không tải trực tiếp được file MP3 của **${chosen.artist} - ${chosen.title}**, bạn nghe tạm tại đây nhé: <${chosen.previewUrl}>`
                        );
                    }
                }
            });

            collector.on('end', async () => {
                await interaction.editReply({ components: [] }).catch(() => {});
            });
        } catch (err) {
            console.error('Lỗi /osusearch:', err);
            return interaction.editReply(`❌ Lỗi khi tìm beatmap osu!: \`${err.message || 'Không xác định'}\``);
        }
    }
};
