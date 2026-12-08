const { SlashCommandBuilder } = require('discord.js');
const { loadData, saveData } = require('../utils/storage');
const { formatVND } = require('../utils/helpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('themvatpham')
        .setDescription('Thêm vật phẩm mới vào danh sách')
        .addStringOption(opt => opt.setName('tenvatpham').setDescription('Tên vật phẩm').setRequired(true))
        .addIntegerOption(opt => opt.setName('sotien').setDescription('Giá tiền (VNĐ) cho gói số lượng bên dưới').setRequired(true))
        .addIntegerOption(opt => opt.setName('soluong').setDescription('Số lượng vật phẩm ứng với số tiền trên (VD: 2 cái = 5000đ thì nhập 2)').setRequired(true)),

    async execute(interaction) {
        const data = loadData();
        const name = interaction.options.getString('tenvatpham').trim().toLowerCase();
        const price = interaction.options.getInteger('sotien');
        const unitQty = interaction.options.getInteger('soluong');

        if (price <= 0 || unitQty <= 0) {
            return interaction.reply({ content: 'Số tiền và số lượng phải lớn hơn 0!', ephemeral: true });
        }

        data[name] = { price, unitQty, defaultQty: unitQty };
        saveData(data);

        return interaction.reply(`Đã lưu vật phẩm: **${name}** — Quy cách: **${unitQty} cái = ${formatVND(price)}**`);
    }
};