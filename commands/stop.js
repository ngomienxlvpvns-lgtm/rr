const { SlashCommandBuilder } = require('discord.js');
const { handleStopCommand } = require('../utils/musicPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Xóa hết nhạc đang phát/chờ (giữ voice nếu đang bật 24/24, hoặc thoát voice nếu tắt 24/24)'),

    async execute(interaction) {
        const result = handleStopCommand(interaction.guildId, interaction.user.id);

        if (result.status === 'no_playing') {
            return interaction.reply({
                content: '⚠️ Hiện không có phiên nhạc nào đang hoạt động.',
                ephemeral: true
            });
        }

        if (result.status === 'not_controller') {
            return interaction.reply({
                content: `⛔ Chỉ <@${result.controllerUserId}> (người đã ra lệnh điều khiển) mới có thể dùng \`/stop\`!`,
                ephemeral: true
            });
        }

        if (result.stayedInVoice) {
            return interaction.reply('🧹 Đã xóa hết nhạc trong hàng đợi và dừng phát, vẫn **giữ nguyên bot trong voice (chế độ 24/24 đang bật)**.');
        }

        return interaction.reply('🛑 Đã xóa hết nhạc và rời voice.');
    }
};
