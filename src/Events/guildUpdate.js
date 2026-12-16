'use strict';

const Settings = require('../config/settings');
const { handleGuildUpdate, getCached } = require('../guard/vanityGuard');

module.exports = {
    name: 'guildUpdate',

    /**
     * @param {import('discord.js-selfbot-v13').Guild} oldGuild
     * @param {import('discord.js-selfbot-v13').Guild} newGuild
     * @param {import('discord.js-selfbot-v13').Client} client
     */
    async execute(oldGuild, newGuild, client) {
        if (!newGuild || newGuild.id !== Settings.ServerID) return;

        const oldCode = oldGuild?.vanityURLCode ?? null;
        const newCode = newGuild?.vanityURLCode ?? null;

        // Vanity URL değişmediyse çık (rol/kanal/isim güncellemelerinde CPU/zaman harcama)
        if (oldCode === newCode) return;

        // Hedef kodsa veya raw_ws tarafından zaten işlenmişse çık
        const targetCode = Settings.Vanity.AllowedCodes[0] || '';
        if (targetCode && newCode && newCode.toLowerCase() === targetCode.toLowerCase()) return;
        if (getCached(newGuild.id) === newCode) return;

        await handleGuildUpdate(newGuild, client, 'event', newCode);
    },
};
