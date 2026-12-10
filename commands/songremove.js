const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ComponentType
} = require('discord.js');
const { getGuildQueue, removeQueueItemAt } = require('../utils/musicPlayer');

const PAGE_SIZE = 5;

function buildQueueEmbed(state, page, totalPages) {
    const start = page * PAGE_SIZE;
    const slice = state.queue.slice(start, start + PAGE_SIZE);

    const lines = slice.map((track, idx) => {
        const pos = start + idx + 1;
        const reqText = track.requesterId ? ` • bởi <@${track.requesterId}>` : '';
        return `**${pos}.** ${track.title}${reqText}`;
    });

    return new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(`🗑️ Xóa bài khỏi hàng đợi (${state.queue.length} bài đang chờ)`)
        .setDescription(
            (state.current ? `🎶 **Đang phát:** ${state.current.title}\n\n` : '') +
            lines.join('\n')
        )
        .setFooter({ text: `Trang ${page + 1}/${totalPages} • Chọn bài bên dưới để xóa` })
        .setTimestamp();
}

function buildSelectRow(state, page) {
    const start = page * PAGE_SIZE;
    const slice = state.queue.slice(start, start + PAGE_SIZE);

    const options = slice.map((track, idx) => {
        const actualIndex = start + idx;
        return {
            label: `${actualIndex + 1}. ${track.title}`.slice(0, 100),
            description: `Xóa vị trí #${actualIndex + 1} khỏi hàng đợi`.slice(0, 100),
            value: String(actualIndex)
        };
    });

    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('songremove_select')
            .setPlaceholder('Chọn bài ở trang này để xóa...')
            .addOptions(options)
    );
}

function buildNavRow(page, totalPages) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('songremove_prev')
            .setLabel('◀')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page <= 0),
        new ButtonBuilder()
            .setCustomId('songremove_next')
            .setLabel('▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= totalPages - 1)
    );
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('songremove')
        .setDescription('Xem danh sách hàng đợi theo trang (< / >) và chọn bài để xóa'),

    async execute(interaction) {
        const state = getGuildQueue(interaction.guildId);
        if (!state || !Array.isArray(state.queue) || state.queue.length === 0) {
            return interaction.reply({ content: '⚠️ Hàng đợi hiện đang trống, không có bài nào để xóa.', ephemeral: true });
        }

        let page = 0;
        const getTotalPages = () => Math.max(1, Math.ceil(state.queue.length / PAGE_SIZE));

        const components = [buildSelectRow(state, page)];
        if (getTotalPages() > 1) {
            components.push(buildNavRow(page, getTotalPages()));
        }

        const msg = await interaction.reply({
            embeds: [buildQueueEmbed(state, page, getTotalPages())],
            components,
            fetchReply: true
        });

        const collector = msg.createMessageComponentCollector({
            time: 2 * 60 * 1000
        });

        collector.on('collect', async compInt => {
            if (compInt.user.id !== interaction.user.id) {
                return compInt.reply({ content: '⚠️ Chỉ người dùng lệnh mới thao tác được danh sách này.', ephemeral: true });
            }

            const latestState = getGuildQueue(interaction.guildId);
            if (!latestState || latestState.queue.length === 0) {
                collector.stop('empty');
                return compInt.update({
                    content: '✅ Hàng đợi hiện đã trống.',
                    embeds: [],
                    components: []
                });
            }

            if (compInt.isButton()) {
                const totalPages = getTotalPages();
                if (compInt.customId === 'songremove_prev' && page > 0) page--;
                if (compInt.customId === 'songremove_next' && page < totalPages - 1) page++;
                if (page >= totalPages) page = totalPages - 1;

                const nextRows = [buildSelectRow(latestState, page)];
                if (totalPages > 1) nextRows.push(buildNavRow(page, totalPages));

                return compInt.update({
                    embeds: [buildQueueEmbed(latestState, page, totalPages)],
                    components: nextRows
                });
            }

            if (compInt.isStringSelectMenu() && compInt.customId === 'songremove_select') {
                const targetIndex = Number(compInt.values[0]);
                const removed = removeQueueItemAt(interaction.guildId, targetIndex);

                if (!removed) {
                    return compInt.reply({ content: '⚠️ Bài này đã thay đổi vị trí hoặc không còn trong hàng đợi.', ephemeral: true });
                }

                if (latestState.queue.length === 0) {
                    collector.stop('empty');
                    return compInt.update({
                        content: `🗑️ Đã xóa **${removed.title}** — hàng đợi hiện đã hết bài chờ.`,
                        embeds: [],
                        components: []
                    });
                }

                const totalPages = getTotalPages();
                if (page >= totalPages) page = totalPages - 1;

                const nextRows = [buildSelectRow(latestState, page)];
                if (totalPages > 1) nextRows.push(buildNavRow(page, totalPages));

                await compInt.update({
                    embeds: [buildQueueEmbed(latestState, page, totalPages)],
                    components: nextRows
                });

                await interaction.followUp({
                    content: `🗑️ Đã xóa **${removed.title}** khỏi hàng đợi.`,
                    ephemeral: true
                }).catch(() => {});
            }
        });

        collector.on('end', async (_, reason) => {
            if (reason !== 'empty') {
                await interaction.editReply({ components: [] }).catch(() => {});
            }
        });
    }
};
