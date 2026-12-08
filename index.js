const { Client, GatewayIntentBits, REST, Routes, Collection } = require('discord.js');
const fs = require('fs');
const path = require('path');
const express = require('express');
require('dotenv').config();

const { loadData } = require('./utils/storage');

// --- 1. WEB SERVER GIỮ BOT CHẠY 24/7 ---
const app = express();
app.get('/', (req, res) => res.send('Bot dang hoat dong 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web server keep-alive da bat!'));

// --- 2. CẤU HÌNH BOT ---
const TOKEN = (process.env.TOKEN || '').trim();
const CLIENT_ID = (process.env.CLIENT_ID || '').trim();
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.commands = new Collection();

const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

const commandsData = [];
for (const file of commandFiles) {
    const filePath = path.join(commandsPath, file);
    const command = require(filePath);
    if (command && command.data && typeof command.execute === 'function') {
        client.commands.set(command.data.name, command);
        commandsData.push(command.data.toJSON());
    }
}

const rest = new REST({ version: '10' }).setToken(TOKEN);

client.once('clientReady', async () => {
    try {
        await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commandsData });
        console.log(`Đã đăng nhập ${client.user.tag} và cập nhật ${commandsData.length} lệnh Slash thành công!`);
    } catch (err) {
        console.error('Lỗi đăng ký lệnh:', err);
    }
});

client.on('interactionCreate', async interaction => {
    if (interaction.isAutocomplete()) {
        const command = client.commands.get(interaction.commandName);
        if (!command || typeof command.autocomplete !== 'function') return;
        try {
            await command.autocomplete(interaction, loadData());
        } catch (err) {
            console.error(`Lỗi autocomplete /${interaction.commandName}:`, err);
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    const command = client.commands.get(interaction.commandName);
    if (!command) return;

    try {
        await command.execute(interaction);
    } catch (error) {
        console.error(`Lỗi thực thi /${interaction.commandName}:`, error);
        const replyPayload = {
            content: 'Có lỗi xảy ra khi thực thi lệnh này!',
            ephemeral: true
        };
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply(replyPayload).catch(() => {});
        } else {
            await interaction.reply(replyPayload).catch(() => {});
        }
    }
});

client.on('error', err => {
    console.error('Discord Client Error:', err);
});

client.login(TOKEN);