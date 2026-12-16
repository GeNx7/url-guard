'use strict';

const { Permissions } = require('discord.js-selfbot-v13');
const Settings = require('../config/settings');
const logger = require('../logs/logger');
const { initialize, startPolling } = require('../guard/vanityGuard');

module.exports = {
    name: 'ready',
    once: true,

    async execute(client) {
        logger.info(`Selfbot giriş yaptı: ${client.user.tag} (${client.user.id})`);

        // Presence ayarla (Normal kullanıcı gibi sade görünüm, aktivite yok)
        try {
            const presenceOptions = {
                status: Settings.Presence.Status || 'online',
                activities: [],
            };
            if (Settings.Presence.Message) {
                presenceOptions.activities = [
                    {
                        name: Settings.Presence.Message,
                        type: Settings.Presence.Type,
                    },
                ];
            }
            client.user.setPresence(presenceOptions);
        } catch (error) {
            logger.warn(`Presence ayarlanamadı: ${error.message}`);
        }

        // Sunucu kontrolü
        let guild = client.guilds.cache.get(Settings.ServerID);

        if (!guild) {
            logger.warn(`Sunucu cache'de yok, Discord'dan çekiliyor: ${Settings.ServerID}`);
            guild = await client.guilds.fetch(Settings.ServerID).catch(() => null);
        }

        if (!guild) {
            logger.error(
                `Sunucu bulunamadı: ${Settings.ServerID}. ` +
                'Selfbot hesabı bu sunucuda mı ve SERVER_ID doğru mu?',
            );
            await logger.sendAlert(
                'Sunucu bulunamadı',
                `SERVER_ID=${Settings.ServerID} için guild bulunamadı. Hesabın sunucuda olduğunu kontrol et.`,
                'guild-not-found',
            );
            // Guild sonradan cache'e düşebilir; poll yine başlasın.
            startPolling(client);
            return;
        }

        logger.info(`Sunucu: ${guild.name} (${guild.id})`);

        // İzin kontrolü
        const me =
            guild.members.me ||
            (await guild.members.fetch(client.user.id).catch(() => null));

        if (me) {
            const required = [
                ['ManageGuild (Sunucuyu Yönet)',         Permissions.FLAGS.MANAGE_GUILD],
                ['ViewAuditLog (Denetim Kaydını Gör)',   Permissions.FLAGS.VIEW_AUDIT_LOG],
                ['BanMembers (Üyeleri Yasakla)',          Permissions.FLAGS.BAN_MEMBERS],
            ];

            for (const [name, flag] of required) {
                if (!me.permissions.has(flag)) {
                    logger.warn(`Eksik izin: ${name}`);
                }
            }
        }

        // Vanity URL özelliği kontrolü
        if (Array.isArray(guild.features) && !guild.features.includes('VANITY_URL')) {
            logger.warn(
                'Sunucuda VANITY_URL özelliği görünmüyor. ' +
                'Vanity URL için Nitro boost seviyesi 3 gerekir.',
            );
        }

        // Başlangıç snapshot + startup diff kontrolü
        try {
            const { known, current } = await initialize(guild, client);
            logger.info(
                `Vanity durumu: bilinen=${known ? `discord.gg/${known}` : 'yok'}, ` +
                `mevcut=${current ? `discord.gg/${current}` : 'yok'}`,
            );
        } catch (error) {
            logger.warn(`Vanity başlatma hatası: ${error.message}`);
            await logger.sendAlert(
                'Vanity başlatma hatası',
                `Sunucu: ${guild.name}\nHata: ${error.message}`,
                'vanity-init-error',
            );
        }

        startPolling(client);
        logger.info('URL Guard aktif (Sniper modu). Vanity değişiklikleri izleniyor.');
    },
};