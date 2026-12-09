const { SlashCommandBuilder, ChannelType } = require('discord.js');
const { setupGuildOsuDailyNow } = require('../utils/osuDaily');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('osudaily')
        .setDescription('Cài đặt kênh nhận osu! Daily (5 bài beatmap > 5 sao mỗi 24 giờ)')
        .addChannelOption(opt =>
            opt.setName('channel')
                .setDescription('Chọn kênh sẽ nhận 5 bài beatmap > 5★ mỗi 24 giờ')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(true)
        ),

    async execute(interaction) {
        const channel = interaction.options.getChannel('channel');
        await interaction.deferReply();

        try {
            await setupGuildOsuDailyNow(interaction.client, interaction.guildId, channel.id);
            return interaction.editReply(
                `✅ Đã lưu kênh <#${channel.id}> cho **osu! Daily**! Mỗi **24 giờ**, bot sẽ tự động gửi **5 bài beatmap > 5★** và lưu mốc thời gian riêng cho server này.`
            );
        } catch (err) {
            console.error('Lỗi /osudaily:', err);
            return interaction.editReply(
                `❌ Không thể chạy osu! Daily ngay lúc này: \`${err.message || 'Lỗi không xác định'}\`. Kiểm tra lại \`OSU_CLIENT_ID\` và \`OSU_CLIENT_SECRET\` nhé.`
            );
        }
    }
};
