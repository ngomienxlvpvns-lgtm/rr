const { SlashCommandBuilder } = require('discord.js');
const { getGuildQueue, setLoopMode } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('loop')
        .setDescription('Chỉnh chế độ lặp lại cho hàng đợi nhạc')
        .addStringOption(option =>
            option
                .setName('che_do')
                .setDescription('Chọn kiểu lặp lại')
                .setRequired(true)
                .addChoices(
                    { name: '🔁 Lặp toàn bộ danh sách (hết bài cuối quay lại bài đầu)', value: 'all' },
                    { name: '🔂 Lặp 1 bài đang phát', value: 'single' },
                    { name: '➡️ Tắt lặp lại', value: 'off' }
                )
        ),

    async execute(interaction) {
        const state = getGuildQueue(interaction.guildId);
        if (!state || (!state.current && state.queue.length === 0)) {
            return interaction.reply({
                content: '⚠️ Hiện chưa có bài nào đang phát trong hàng đợi.',
                ephemeral: true
            });
        }

        const mode = interaction.options.getString('che_do', true);
        const applied = setLoopMode(interaction.guildId, mode);

        if (applied === 'all') {
            return interaction.reply('🔁 Đã bật **Lặp toàn bộ hàng đợi**: phát hết các bài phía sau sẽ tự quay lại từ đầu.');
        }
        if (applied === 'single') {
            return interaction.reply('🔂 Đã bật **Lặp 1 bài**: sẽ phát lặp lại bài hiện tại.');
        }
        return interaction.reply('➡️ Đã **tắt chế độ lặp lại**.');
    }
};
