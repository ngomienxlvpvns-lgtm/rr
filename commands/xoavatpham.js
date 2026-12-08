const { SlashCommandBuilder } = require('discord.js');
const { loadData, saveData } = require('../utils/storage');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('xoavatpham')
        .setDescription('Xóa vật phẩm khỏi danh sách đã lưu')
        .addStringOption(opt => opt.setName('vatpham').setDescription('Tên vật phẩm cần xóa').setRequired(true).setAutocomplete(true)),

    async autocomplete(interaction, data) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const filtered = Object.keys(data)
            .filter(choice => choice.toLowerCase().includes(focusedValue))
            .slice(0, 25);
        await interaction.respond(filtered.map(choice => ({ name: choice, value: choice })));
    },

    async execute(interaction) {
        const data = loadData();
        const name = interaction.options.getString('vatpham').trim().toLowerCase();

        if (!data[name]) {
            return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}** để xóa!`, ephemeral: true });
        }

        delete data[name];
        saveData(data);

        return interaction.reply(`🗑️ Đã xóa vật phẩm **${name}** khỏi danh sách lưu trữ.`);
    }
};