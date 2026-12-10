const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const { getGuildQueue } = require('../utils/musicPlayer');

const PAGE_SIZE = 10;

function formatLoopBadge(loopMode) {
    if (loopMode === 'single') return '🔂 Loop Single (1 bài)';
    if (loopMode === 'all') return '🔁 Loop All (tất cả)';
    return '➡️ Tắt';
}

function buildListEmbed(state, page, totalPages) {
    const start = page * PAGE_SIZE;
    const slice = state.queue.slice(start, start + PAGE_SIZE);

    const currentText = state.current
        ? `🎶 **Đang phát:** ${state.current.title}` +
          (state.current.requesterId ? ` • bởi <@${state.current.requesterId}>` : '')
        : '⏸️ **Đang phát:** Không có';

    const queueLines =
        slice.length > 0
            ? slice
                  .map((track, idx) => {
                      const pos = start + idx + 1;
                      const reqText = track.requesterId ? ` • bởi <@${track.requesterId}>` : '';
                      return `**${pos}.** ${track.title}${reqText}`;
                  })
                  .join('\n')
            : '_Hàng đợi tiếp theo đang trống._';

    return new EmbedBuilder()
        .setColor(0x1DB954)
        .setTitle(`📜 Danh sách phát (${state.queue.length} bài đang chờ)`)
        .setDescription(`${currentText}\n**Chế độ lặp:** ${formatLoopBadge(state.loopMode)}\n\n${queueLines}`)
        .setFooter({ text: `Trang ${page + 1}/${totalPages} • Dùng /play để thêm nhạc` })
        .setTimestamp();
}

function buildNavRow(page, totalPages) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('music_list_prev')
            .setLabel('◀')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page <= 0),
        new ButtonBuilder()
            .setCustomId('music_list_next')
            .setLabel('▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= totalPages - 1)
    );
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('list')
        .setDescription('Xem bài đang phát và danh sách nhạc trong hàng đợi'),

    async execute(interaction) {
        const state = getGuildQueue(interaction.guildId);
        if (!state || (!state.current && (!Array.isArray(state.queue) || state.queue.length === 0))) {
            return interaction.reply({
                content: '📭 Danh sách nhạc hiện đang trống. Dùng `/play` để thêm bài hát!',
                ephemeral: true
            });
        }

        let page = 0;
        const getTotalPages = () => Math.max(1, Math.ceil(state.queue.length / PAGE_SIZE));

        const totalPages = getTotalPages();
        const msg = await interaction.reply({
            embeds: [buildListEmbed(state, page, totalPages)],
            components: totalPages > 1 ? [buildNavRow(page, totalPages)] : [],
            fetchReply: true
        });

        if (totalPages <= 1) return;

        const collector = msg.createMessageComponentCollector({
            time: 2 * 60 * 1000
        });

        collector.on('collect', async btnInt => {
            if (btnInt.user.id !== interaction.user.id) {
                return btnInt.reply({
                    content: '⚠️ Chỉ người gõ lệnh mới chuyển trang được danh sách này.',
                    ephemeral: true
                });
            }

            const latestState = getGuildQueue(interaction.guildId);
            if (!latestState || (!latestState.current && latestState.queue.length === 0)) {
                collector.stop('empty');
                return btnInt.update({
                    content: '📭 Danh sách nhạc hiện đã trống.',
                    embeds: [],
                    components: []
                });
            }

            const latestTotalPages = Math.max(1, Math.ceil(latestState.queue.length / PAGE_SIZE));
            if (btnInt.customId === 'music_list_prev' && page > 0) page--;
            if (btnInt.customId === 'music_list_next' && page < latestTotalPages - 1) page++;
            if (page >= latestTotalPages) page = latestTotalPages - 1;

            return btnInt.update({
                embeds: [buildListEmbed(latestState, page, latestTotalPages)],
                components: latestTotalPages > 1 ? [buildNavRow(page, latestTotalPages)] : []
            });
        });

        collector.on('end', async (_, reason) => {
            if (reason !== 'empty') {
                await interaction.editReply({ components: [] }).catch(() => {});
            }
        });
    }
};
