const { SlashCommandBuilder } = require('discord.js');
const { getGuildQueue, setLoopMode } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('loop')
        .setDescription('Chế độ lặp nhạc: lặp 1 bài (single), lặp tất cả (all) hoặc tắt (off)')
        .addStringOption(opt =>
            opt.setName('mode')
                .setDescription('Chọn chế độ lặp')
                .setRequired(true)
                .addChoices(
                    { name: 'Single (lặp lại 1 bài hiện tại)', value: 'single' },
                    { name: 'All (lặp lại toàn bộ danh sách)', value: 'all' },
                    { name: 'Off (tắt lặp)', value: 'off' }
                )
        ),

    async execute(interaction) {
        const mode = interaction.options.getString('mode');
        const state = getGuildQueue(interaction.guildId);
        if (!state || (!state.current && state.queue.length === 0)) {
            return interaction.reply({ content: '⚠️ Hiện không có hàng đợi nhạc nào đang hoạt động.', ephemeral: true });
        }

        const updated = setLoopMode(interaction.guildId, mode);
        const labels = {
            single: '🔂 Đã bật **Loop Single** (lặp lại 1 bài hiện tại).',
            all: '🔁 Đã bật **Loop All** (lặp lại toàn bộ hàng đợi).',
            off: '⏹️ Đã tắt chế độ lặp nhạc (**Off**).'
        };

        return interaction.reply(labels[updated] || '✅ Đã cập nhật chế độ lặp.');
    }
};
