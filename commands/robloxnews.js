const { SlashCommandBuilder, ChannelType } = require('discord.js');
const { setNewsChannel, checkAndPostRobloxNews } = require('../utils/robloxNews');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('robloxnews')
        .setDescription('Chọn kênh tự động cập nhật tin tức game Roblox mới hoặc đang nổi')
        .addChannelOption(opt =>
            opt.setName('channel')
                .setDescription('Chọn kênh để tự động nhận tin game mới / nổi')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(true)
        ),

    async execute(interaction) {
        const channel = interaction.options.getChannel('channel');
        setNewsChannel(interaction.guildId, channel.id);

        await interaction.reply({
            content: `✅ Đã cài đặt <#${channel.id}> để tự động cập nhật tin tức game Roblox mới & đang nổi!`
        });

        // Quét thử ngay một lượt để cập nhật nếu có game nổi bật
        checkAndPostRobloxNews(interaction.client, { initialSilentSeed: false }).catch(() => {});
    }
};
