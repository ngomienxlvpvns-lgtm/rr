const { SlashCommandBuilder } = require('discord.js');
const { handleStopCommand } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Dừng nhạc và rời voice (người gọi bài hoặc đủ 2 vote sẽ stop)'),

    async execute(interaction) {
        const res = handleStopCommand(interaction.guildId, interaction.user.id);

        if (res.status === 'no_playing') {
            return interaction.reply({ content: '⚠️ Bot hiện không phát nhạc.', ephemeral: true });
        }

        if (res.status === 'stopped') {
            return interaction.reply(
                res.byRequester
                    ? '⏹️ Người thêm bài đã yêu cầu **stop** — đã dừng nhạc và rời kênh thoại.'
                    : '⏹️ Đã đủ **2/2 vote** — đã dừng nhạc và rời kênh thoại.'
            );
        }

        return interaction.reply(`🗳️ Vote stop: **${res.votes}/${res.needed}**. Cần thêm **${res.needed - res.votes}** vote nữa (hoặc người thêm bài gõ /stop) để dừng hẳn.`);
    }
};
