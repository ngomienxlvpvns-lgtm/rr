const { Client, GatewayIntentBits, REST, Routes, Collection } = require('discord.js');
const { getVoiceConnection } = require('@discordjs/voice');
const fs = require('fs');
const path = require('path');
const { startRobloxNews } = require('./utils/robloxNews');
const express = require('express');
const { startOsuDailyScheduler } = require('./utils/osuDaily');
require('dotenv').config();

const {
    initClearSnipeStore,
    attachDeletedMessageSnipeListener
} = require('./utils/clearSnipeStore');

const { loadData } = require('./utils/storage');
const { getChannelTargetLang, getLangLabel, translateText, speakInVoice } = require('./utils/translator');
// --- 1. WEB SERVER GIỮ BOT CHẠY 24/7 ---
const app = express();
app.get('/', (req, res) => res.send('Bot dang hoat dong 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web server keep-alive da bat!'));

// --- 2. CẤU HÌNH BOT ---

const voiceTranslateCooldown = new Map();
const VOICE_COOLDOWN_MS = 2000;



const TOKEN = (process.env.TOKEN || '').trim();
const CLIENT_ID = (process.env.CLIENT_ID || '').trim();
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});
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
        startRobloxNews(client);
        startOsuDailyScheduler(client);
        initClearSnipeStore().catch(() => {});
        attachDeletedMessageSnipeListener(client);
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

    if (interaction.isStringSelectMenu() || interaction.isButton()) {
        const trCmd = client.commands.get('translate');
        if (trCmd && typeof trCmd.handleComponent === 'function') {
            try {
                const handled = await trCmd.handleComponent(interaction);
                if (handled) return;
            } catch (err) {
                console.error('Lỗi xử lý component /translate:', err);
                const payload = { content: 'Có lỗi khi xử lý thao tác này!', ephemeral: true };
                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp(payload).catch(() => {});
                } else {
                    await interaction.reply(payload).catch(() => {});
                }
            }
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

// Tự động dịch tin nhắn nhắn trong khung chat của Voice Channel khi bot đang join voice đó
client.on('messageCreate', async message => {
    if (!message.guild || message.author.bot) return;
    const content = (message.content || '').trim();
    if (!content) return;

    const conn = getVoiceConnection(message.guild.id);
    if (!conn || conn.joinConfig.channelId !== message.channel.id) return;

    const cdKey = `${message.channel.id}:${message.author.id}`;
    const lastTs = voiceTranslateCooldown.get(cdKey) || 0;
    if (Date.now() - lastTs < VOICE_COOLDOWN_MS) return;
    voiceTranslateCooldown.set(cdKey, Date.now());

    const targetLang = getChannelTargetLang(message.channel.id);

    try {
        const { translated, detectedLang } = await translateText(content, targetLang);
        const textToSpeak = (translated || content).trim();

        // Phát giọng chị Google theo ngôn ngữ đích vào kênh Voice
        await speakInVoice(message.guild.id, textToSpeak, targetLang);

        if (textToSpeak.toLowerCase() !== content.toLowerCase()) {
            await message.reply({
                content: `🔊 **${message.member?.displayName || message.author.username}** (${detectedLang} → ${getLangLabel(targetLang)}):\n> ${textToSpeak}`,
                allowedMentions: { repliedUser: false }
            });
        }
    } catch (err) {
        console.error('Lỗi tự động dịch voice chat:', err);
    }
});

client.on('error', err => {
    console.error('Discord Client Error:', err);
});

client.login(TOKEN);
