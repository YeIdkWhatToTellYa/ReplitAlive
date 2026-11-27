require('dotenv').config();
const express = require('express');
const {
    Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder,
    ButtonBuilder, ButtonStyle, AttachmentBuilder
} = require('discord.js');

const CONFIG = {
    PORT: process.env.PORT || 3000,
    API_PASSCODE: process.env.API_PASSCODE,
    DISCORD_TOKEN: process.env.DISCORD_BOT_TOKEN,
    ADMIN_ROLE: 'Server Head Administrator',
    DATASTORE_NAME: process.env.DATASTORE_NAME || 'PlayerData',
    KEY_PREFIX: process.env.DATASTORE_KEY_PREFIX ?? 'Player_',
    REQUEST_TIMEOUT: 30000,
    MAX_QUEUE_SIZE: 100,
    RESPONSE_COLLECTION_DELAY: Number(process.env.RESPONSE_COLLECTION_DELAY) || 20000,
    LOG_LEVEL: process.env.LOG_LEVEL || 'INFO'
};

const PAGE_SIZE = 6;
const LIST_LIFETIME = 600000;

const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const currentLogLevel = LOG_LEVELS[CONFIG.LOG_LEVEL] ?? LOG_LEVELS.INFO;

function log(level, message, data) {
    if (LOG_LEVELS[level] < currentLogLevel) return;
    const line = `[${new Date().toISOString()}][${level}] ${message}`;
    const out = console[level.toLowerCase()] || console.log;
    if (data) out(line, JSON.stringify(data));
    else out(line);
}

const missing = [];
if (!CONFIG.API_PASSCODE) missing.push('API_PASSCODE');
if (!CONFIG.DISCORD_TOKEN) missing.push('DISCORD_BOT_TOKEN');
if (missing.length > 0) {
    log('ERROR', `Missing environment variables: ${missing.join(', ')}`);
    process.exit(1);
}

const discordClient = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

const commandQueue = new Map();     // requestId -> queued command
const pendingRequests = new Map();  // requestId -> Discord context
const serverListPages = new Map();  // messageId -> pagination data
let commandsProcessed = 0;
let requestCounter = 0;

function newRequestId(type) {
    requestCounter += 1;
    return `${type}_${Date.now()}_${requestCounter}`;
}

function makeEmbed(color, title, description) {
    const embed = new EmbedBuilder().setColor(color).setTitle(title);
    if (description) embed.setDescription(description);
    return embed;
}

function send(channel, payload) {
    return channel.send(payload).catch(err => {
        log('ERROR', 'Failed to send Discord message', { error: err.message });
    });
}

// Sends text in a code block, or as a file if it is too long for Discord.
function sendOutput(channel, header, text, filename, language = '') {
    // Stop the output from closing the code block early
    const safe = text.replace(/```/g, '`\u200b``');
    const inline = `${header}\n\`\`\`${language}\n${safe}\n\`\`\``;

    if (inline.length <= 1900) {
        return send(channel, { content: inline, allowedMentions: { parse: [] } });
    }

    const file = new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: filename });
    return send(channel, {
        content: `${header}\nOutput is long, so it is attached as a file.`,
        files: [file],
        allowedMentions: { parse: [] }
    });
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

// targetJobId: a JobId, '*' (every server) or 'any' (the first server that polls)
function enqueueCommand(requestId, command, targetJobId) {
    if (commandQueue.size >= CONFIG.MAX_QUEUE_SIZE) {
        throw new Error('Command queue is full');
    }
    commandQueue.set(requestId, {
        command,
        targetJobId,
        queuedAt: Date.now(),
        receivedBy: new Set()
    });
    log('INFO', 'Command queued', { requestId, targetJobId });
}

function queueRobloxCommand(channel, type, command, targetJobId, extra = {}) {
    const requestId = newRequestId(type);
    enqueueCommand(requestId, command, targetJobId);
    pendingRequests.set(requestId, {
        ...extra,
        type,
        channel,
        createdAt: Date.now()
    });
    return requestId;
}

setInterval(() => {
    const now = Date.now();

    for (const [id, item] of commandQueue) {
        if (now - item.queuedAt > CONFIG.REQUEST_TIMEOUT) commandQueue.delete(id);
    }

    for (const [id, request] of pendingRequests) {
        // Requests with a collection timer finish on their own
        if (request.timer || now - request.createdAt <= CONFIG.REQUEST_TIMEOUT) continue;

        log('WARN', 'Request timed out', { requestId: id });
        pendingRequests.delete(id);
        send(request.channel, {
            embeds: [makeEmbed(0xFF0000, '⏱️ Request Timeout',
                `No Roblox server answered within ${CONFIG.REQUEST_TIMEOUT / 1000} seconds. ` +
                'Check that a server is running and the Server ID is correct.')]
        });
    }

    for (const [messageId, page] of serverListPages) {
        if (now > page.expiresAt) serverListPages.delete(messageId);
    }
}, 5000);

// ---------------------------------------------------------------------------
// Response handlers
// ---------------------------------------------------------------------------

function finish(requestId) {
    const request = pendingRequests.get(requestId);
    if (request?.timer) clearTimeout(request.timer);
    pendingRequests.delete(requestId);
    commandQueue.delete(requestId);
    commandsProcessed += 1;
}

function handleGetData(requestId, request, body) {
    finish(requestId);
    const { success, data, error, metadata } = body;
    const header = `📊 **Data for player ${request.userId}** (server \`${metadata?.serverId || 'N/A'}\`)`;

    if (success === false) {
        return sendOutput(request.channel, `❌ **Could not read data for player ${request.userId}**`,
            String(error), 'error.txt');
    }

    const result = data?.result;
    if (result === undefined || result === null) {
        return send(request.channel,
            `⚠️ No data saved for key \`${CONFIG.KEY_PREFIX}${request.userId}\` ` +
            `in DataStore \`${CONFIG.DATASTORE_NAME}\`.`);
    }

    return sendOutput(request.channel, header, JSON.stringify(result, null, 2),
        `player_${request.userId}.json`, 'json');
}

function handleExecute(requestId, request, body) {
    finish(requestId);
    const { success, data, error, metadata } = body;
    const server = `Server: \`${metadata?.serverId || 'N/A'}\``;

    if (success === false) {
        return sendOutput(request.channel, `❌ **Execution Error** | ${server}`, String(error), 'error.txt');
    }

    const result = data?.result;
    let text = 'Command executed successfully';
    if (result !== undefined && result !== null) {
        text = typeof result === 'object' ? JSON.stringify(result, null, 2) : String(result);
    }
    return sendOutput(request.channel, `✅ **Execution Success** | ${server}`, text, 'result.txt');
}

function handleSearch(requestId, request, body) {
    const result = body.data?.result;

    if (result?.found) {
        finish(requestId);
        const embed = makeEmbed(0x00ff00, '✅ Player Found', `**${result.playerName}** (${result.userId})`)
            .addFields({ name: 'Server ID', value: `\`${body.metadata?.serverId || result.serverId || 'Studio'}\`` });
        return send(request.channel, { embeds: [embed] });
    }

    // Another server may still have the player, so wait before giving up
    if (!request.timer) {
        request.timer = setTimeout(() => {
            finish(requestId);
            send(request.channel, {
                embeds: [makeEmbed(0xFF9900, '⚠️ Player Not Found',
                    'Player not found in any server that responded')]
            });
        }, CONFIG.RESPONSE_COLLECTION_DELAY);
    }
}

function handleServerList(requestId, request, body) {
    const result = body.data?.result;

    if (body.success !== false && result) {
        // The bridge's own ID is unique even in Studio, where game.JobId is empty
        const jobId = body.metadata?.serverId || result.jobId || 'Studio';
        request.servers.set(jobId, {
            jobId,
            players: Array.isArray(result.players) ? result.players : [],
            count: result.count || 0,
            maxPlayers: result.maxPlayers || 0
        });
    }

    if (!request.timer) {
        request.timer = setTimeout(() => {
            finish(requestId);
            postServerList(request.channel, [...request.servers.values()]);
        }, CONFIG.RESPONSE_COLLECTION_DELAY);
    }
}

function buildServerListPage(servers, pageIndex) {
    const pageCount = Math.max(1, Math.ceil(servers.length / PAGE_SIZE));
    const start = pageIndex * PAGE_SIZE;
    const pageServers = servers.slice(start, start + PAGE_SIZE);
    const totalPlayers = servers.reduce((sum, s) => sum + s.count, 0);

    const embed = makeEmbed(0x00ff00, `🌐 Active Servers (${pageIndex + 1}/${pageCount})`,
        `Servers ${start + 1}-${start + pageServers.length} of ${servers.length}\n` +
        `Total players across all servers: ${totalPlayers}`);

    pageServers.forEach((server, i) => {
        const names = server.players.slice(0, 10).join(', ') + (server.players.length > 10 ? '...' : '');
        embed.addFields({
            name: `#${start + i + 1} (${server.count}/${server.maxPlayers})`,
            value: `ID: \`${server.jobId}\`\nPlayers: ${names || 'No players'}`
        });
    });

    const components = [];
    if (pageCount > 1) {
        components.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`serverlist_${pageIndex - 1}`)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageIndex === 0),
            new ButtonBuilder()
                .setCustomId(`serverlist_${pageIndex + 1}`)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageIndex >= pageCount - 1)
        ));
    }

    return { embeds: [embed], components };
}

async function postServerList(channel, servers) {
    if (servers.length === 0) {
        return send(channel, {
            embeds: [makeEmbed(0xFF9900, '🌐 Active Servers', 'No server returned a valid result.')]
        });
    }

    const message = await send(channel, buildServerListPage(servers, 0));
    if (message && servers.length > PAGE_SIZE) {
        serverListPages.set(message.id, { servers, expiresAt: Date.now() + LIST_LIFETIME });
    }
}

const HANDLERS = {
    GetData: handleGetData,
    Execute: handleExecute,
    SearchPlayer: handleSearch,
    ServerList: handleServerList
};

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '10mb' }));

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'x-api-key, Content-Type');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

function requireAuth(req, res, next) {
    if (req.headers['x-api-key'] !== CONFIG.API_PASSCODE) {
        log('WARN', 'Unauthorized API access attempt', { ip: req.ip, path: req.path });
        return res.status(403).json({ error: 'Invalid API key' });
    }
    next();
}

function status() {
    return {
        uptime: process.uptime(),
        discord: { connected: discordClient.isReady() },
        stats: {
            queueSize: commandQueue.size,
            pendingRequests: pendingRequests.size,
            commandsProcessed
        }
    };
}

app.get('/', (req, res) => res.json({ status: 'online', version: '2.4.0', ...status() }));
app.get('/health', (req, res) => res.json({ status: 'healthy', ...status() }));
app.post('/health', requireAuth, (req, res) => res.json({ status: 'ok' }));

app.get('/get-command', requireAuth, (req, res) => {
    const serverJobId = req.query.serverJobId || req.headers['x-server-jobid'] || 'Studio';

    for (const [requestId, item] of commandQueue) {
        const broadcast = item.targetJobId === '*';
        const any = item.targetJobId === 'any';

        if (!broadcast && !any && item.targetJobId !== serverJobId) continue;
        // Skip (don't stop at) broadcasts this server already has
        if (broadcast && item.receivedBy.has(serverJobId)) continue;

        if (broadcast) item.receivedBy.add(serverJobId);
        else commandQueue.delete(requestId);

        log('INFO', 'Command delivered', { requestId, serverJobId });
        return res.json({
            status: 'success',
            command: item.command,
            commandId: requestId,
            playerId: requestId,
            targetJobId: any ? serverJobId : item.targetJobId
        });
    }

    res.json({ status: 'success', command: 'return "No pending commands"' });
});

app.post('/discord-command', requireAuth, (req, res) => {
    const { command, playerId, targetJobId = '*' } = req.body || {};
    if (!command || !playerId) {
        return res.status(400).json({ error: 'Missing command or playerId' });
    }
    try {
        enqueueCommand(playerId, command, targetJobId);
    } catch (err) {
        return res.status(429).json({ error: err.message });
    }
    res.json({ status: 'success', playerId, targetJobId });
});

app.post('/data-response', requireAuth, (req, res) => {
    const requestId = req.body?.playerId;
    if (!requestId) return res.status(400).json({ error: 'Missing playerId' });

    const request = pendingRequests.get(requestId);
    if (!request) return res.json({ status: 'no pending request' });

    try {
        log('INFO', 'Response received', { requestId, success: req.body.success });
        HANDLERS[request.type](requestId, request, req.body);
        res.json({ status: 'success' });
    } catch (err) {
        log('ERROR', 'Error processing response', { error: err.message });
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.delete('/clear-queue', requireAuth, (req, res) => {
    const size = commandQueue.size;
    commandQueue.clear();
    res.json({ status: 'success', message: `Cleared ${size} queued commands` });
});

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

function isAdmin(member) {
    return Boolean(member?.roles?.cache?.some(role => role.name === CONFIG.ADMIN_ROLE));
}

function usage(message, text) {
    return message.reply({ embeds: [makeEmbed(0xffa500, 'ℹ️ Usage', text)] });
}

function confirm(message, title, text) {
    return message.reply({
        embeds: [makeEmbed(0x00ff00, title, text)],
        allowedMentions: { parse: [], repliedUser: true }
    });
}

const COMMANDS = {
    async '!getdata'(message, args) {
        const userId = args[0]?.match(/^\d+$/)?.[0];
        if (!userId) return usage(message, '`!getdata <userId>`\n\nExample: `!getdata 123456789`');

        const key = JSON.stringify(`${CONFIG.KEY_PREFIX}${userId}`);
        const store = JSON.stringify(CONFIG.DATASTORE_NAME);

        // 'any': one server reading the DataStore is enough
        queueRobloxCommand(message.channel, 'GetData',
            `return game:GetService("DataStoreService"):GetDataStore(${store}):GetAsync(${key})`,
            'any', { userId });

        await confirm(message, '✅ Request Queued', `Fetching data for player **${userId}**`);
    },

    async '!getservers'(message) {
        queueRobloxCommand(message.channel, 'ServerList',
            `local names = {}
            for _, player in ipairs(game:GetService("Players"):GetPlayers()) do
                table.insert(names, player.Name)
            end
            return {
                jobId = game.JobId,
                players = names,
                count = #names,
                maxPlayers = game:GetService("Players").MaxPlayers
            }`,
            '*', { servers: new Map() });

        await confirm(message, '✅ Server List Requested',
            `Gathering information. This takes about ${CONFIG.RESPONSE_COLLECTION_DELAY / 1000} seconds.`);
    },

    async '!execute'(message) {
        // Take the raw text so line breaks and spacing survive
        const match = message.content.trim().match(/^\S+\s+(\S+)\s+([\s\S]+)$/);
        if (!match) return usage(message, '`!execute <jobId|*> <lua_code>`\n\nExample: `!execute * print("Hello")`');

        const [, serverId, rawCode] = match;
        const code = rawCode.replace(/^```(?:lua\n)?/i, '').replace(/```$/, '').trim();

        queueRobloxCommand(message.channel, 'Execute', code, serverId);

        await confirm(message, '✅ Command Queued',
            `Executing on server: **${serverId}**\n\`\`\`lua\n${code.substring(0, 100)}\n\`\`\``);
    },

    async '!searchforplayer'(message, args) {
        const userId = args[0]?.match(/^\d+$/)?.[0];
        if (!userId) return usage(message, '`!searchforplayer <userId>`\n\nExample: `!searchforplayer 123456789`');

        queueRobloxCommand(message.channel, 'SearchPlayer',
            `local player = game:GetService("Players"):GetPlayerByUserId(${userId})
            if player then
                return {found = true, serverId = game.JobId, playerName = player.Name, userId = player.UserId}
            end
            return {found = false}`,
            '*');

        await confirm(message, '✅ Search Started', `Searching for player **${userId}** across all servers...`);
    },

    async '!help'(message) {
        const embed = makeEmbed(0x0099ff, '📋 Commands', 'Available commands for administrators:')
            .addFields(
                { name: '!getdata <userId>', value: 'Fetch player data from the DataStore' },
                { name: '!getservers', value: `List active servers (${PAGE_SIZE} per page)` },
                { name: '!execute <jobId|*> <lua>', value: 'Run Lua on one or all servers (* shows the first reply)' },
                { name: '!searchforplayer <userId>', value: 'Find which server a player is on' },
                { name: '!help', value: 'Show this help message' }
            );
        await message.reply({ embeds: [embed] });
    }
};

discordClient.on('ready', () => {
    log('INFO', `Bot logged in as ${discordClient.user.tag}`);
    discordClient.user.setActivity('Roblox servers', { type: 3 });
});

discordClient.on('error', err => log('ERROR', 'Discord client error', { error: err.message }));
discordClient.on('warn', warning => log('WARN', 'Discord client warning', { warning }));

discordClient.on('messageCreate', async message => {
    if (message.author.bot || !isAdmin(message.member)) return;

    const [name, ...args] = message.content.trim().split(/\s+/);
    const command = name.toLowerCase();
    if (!Object.hasOwn(COMMANDS, command)) return;

    try {
        await COMMANDS[command](message, args);
    } catch (err) {
        log('ERROR', 'Command failed', { command, error: err.message });
        await message.reply({
            embeds: [makeEmbed(0xFF0000, '❌ Error', `Failed to execute command: ${err.message}`)]
        }).catch(() => {});
    }
});

discordClient.on('interactionCreate', async interaction => {
    if (!interaction.isButton() || !interaction.customId.startsWith('serverlist_')) return;

    try {
        if (!isAdmin(interaction.member)) {
            return await interaction.reply({ content: 'You are not allowed to do that.', ephemeral: true });
        }

        const page = serverListPages.get(interaction.message.id);
        if (!page || Date.now() > page.expiresAt) {
            return await interaction.reply({ content: 'This server list has expired.', ephemeral: true });
        }

        const index = Number(interaction.customId.split('_')[1]);
        await interaction.update(buildServerListPage(page.servers, index));
    } catch (err) {
        log('ERROR', 'Failed to handle button', { error: err.message });
    }
});

process.on('unhandledRejection', reason => {
    log('ERROR', 'Unhandled Rejection', { reason: String(reason) });
});

process.on('uncaughtException', error => {
    log('ERROR', 'Uncaught Exception', { message: error.message, stack: error.stack });
    process.exit(1);
});

app.listen(CONFIG.PORT, () => log('INFO', `Express server listening on port ${CONFIG.PORT}`));

discordClient.login(CONFIG.DISCORD_TOKEN).catch(err => {
    log('ERROR', 'Discord login failed', { error: err.message });
    process.exit(1);
});
