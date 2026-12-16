module.exports = {
    apps: [
        {
            name: 'url-guard',
            script: 'src/index.js',
            cwd: __dirname,
            watch: false,
            autorestart: true,
            // Exit code 2 = kimlik doğrulama / yapılandırma müdahalesi gerekli.
            // PM2 bu durumda yeniden başlatmaz; token girildikten sonra
            // `pm2 restart url-guard` çalıştırılır.
            stop_exit_codes: [2],
            restart_delay: 10000,
            exp_backoff_restart_delay: 5000,
            max_memory_restart: '500M',
            min_uptime: '30s',
            max_restarts: 20,
            kill_timeout: 10000,
            time: true,
            merge_logs: true,
            args: ['--color'],
            env: {
                NODE_ENV: 'production',
            },
        },
    ],
};
