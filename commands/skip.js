const { SlashCommandBuilder } = require('discord.js');
const { handleSkipCommand } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('skip')
        .setDescription('Bỏ qua bài hiện tại (người gọi bài hoặc đủ 2 vote sẽ skip)'),

    async execute(interaction) {
        const res = handleSkipCommand(interaction.guildId, interaction.user.id);

        if (res.status === 'no_playing') {
            return interaction.reply({ content: '⚠️ Hiện không có bài nào đang phát.', ephemeral: true });
        }

        if (res.status === 'skipped') {
            return interaction.reply(
                res.byRequester
                    ? '⏭️ Người thêm bài đã yêu cầu **skip** — chuyển sang bài tiếp theo!'
                    : '⏭️ Đã đủ **2/2 vote** — chuyển sang bài tiếp theo!'
            );
        }

        return interaction.reply(`🗳️ Vote skip: **${res.votes}/${res.needed}**. Cần thêm **${res.needed - res.votes}** vote nữa (hoặc người thêm bài gõ /skip) để bỏ qua.`);
    }
};
