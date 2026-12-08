const { SlashCommandBuilder } = require('discord.js');
const { loadData, saveData } = require('../utils/storage');
const { formatVND } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('doigia')
        .setDescription('Đổi giá tiền (và tùy chọn số lượng) của vật phẩm đã có')
        .addStringOption(opt => opt.setName('vatpham').setDescription('Tên vật phẩm').setRequired(true).setAutocomplete(true))
        .addIntegerOption(opt => opt.setName('sotienvnd').setDescription('Giá tiền mới (VNĐ)').setRequired(true))
        .addIntegerOption(opt => opt.setName('soluong').setDescription('Số lượng mới nếu muốn đổi cả số lượng (tùy chọn)').setRequired(false)),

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
        const newPrice = interaction.options.getInteger('sotienvnd');
        const newQtyOpt = interaction.options.getInteger('soluong');

        if (!data[name]) {
            return interaction.reply({ content: `Không tìm thấy vật phẩm **${name}**. Hãy dùng \`/themvatpham\` hoặc \`/savevatpham\` trước!`, ephemeral: true });
        }
        if (newPrice <= 0) {
            return interaction.reply({ content: 'Số tiền phải lớn hơn 0!', ephemeral: true });
        }
        if (newQtyOpt !== null && newQtyOpt !== undefined && newQtyOpt <= 0) {
            return interaction.reply({ content: 'Số lượng phải lớn hơn 0!', ephemeral: true });
        }

        const oldPrice = data[name].price;
        const unitQty = data[name].unitQty;
        data[name].price = newPrice;

        if (newQtyOpt !== null && newQtyOpt !== undefined) {
            data[name].defaultQty = newQtyOpt;
        }

        saveData(data);

        const activeQty = data[name].defaultQty || unitQty;
        return interaction.reply(
            `Đã cập nhật giá **${name}** (quy cách ${unitQty} cái • SL: ${activeQty} cái): ~~${formatVND(oldPrice)}~~ ➔ **${formatVND(newPrice)}**`
        );
    }
};