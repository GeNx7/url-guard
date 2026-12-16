#!/usr/bin/env node
/**
 * Yerel MongoDB'yi (portable klasör) başlatır / durdurur / durumunu gösterir.
 *
 * Kullanım:
 *   node scripts/mongo.js start
 *   node scripts/mongo.js stop
 *   node scripts/mongo.js status
 *
 * mongod.exe şu sırayla aranır:
 *   1. MONGOD_BIN ortam değişkeni
 *   2. <proje>/mongodb/bin/mongod.exe (Windows) veya mongod (Linux/macOS)
 *   3. PATH'teki mongod
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const isWindows = process.platform === 'win32';
const dbPath = path.join(root, 'data', 'db');
const logDir = path.join(root, 'logs');
const logPath = path.join(logDir, 'mongod.log');
const pidPath = path.join(root, 'data', 'mongod.pid');
const port = Number(process.env.MONGO_PORT || 27017);

function findMongod() {
    const candidates = [];
    if (process.env.MONGOD_BIN) candidates.push(process.env.MONGOD_BIN);
    candidates.push(path.join(root, 'mongodb', 'bin', isWindows ? 'mongod.exe' : 'mongod'));
    candidates.push('mongod');

    for (const candidate of candidates) {
        if (candidate === 'mongod') return candidate;
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

function isPortOpen(timeout = 1000) {
    return new Promise(resolve => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        const done = result => {
            socket.removeAllListeners();
            socket.destroy();
            resolve(result);
        };
        socket.setTimeout(timeout);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });
}

function readPid() {
    try {
        return Number(fs.readFileSync(pidPath, 'utf8').trim()) || null;
    } catch {
        return null;
    }
}

function tailLog(lines = 15) {
    try {
        const content = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
        return content.slice(-lines).join('\n');
    } catch {
        return '';
    }
}

async function start() {
    if (await isPortOpen()) {
        console.log(`MongoDB zaten çalışıyor (127.0.0.1:${port}).`);
        return;
    }

    const mongod = findMongod();
    if (!mongod) {
        console.error(
            [
                'mongod bulunamadı.',
                `Beklenen konum: ${path.join(root, 'mongodb', 'bin', isWindows ? 'mongod.exe' : 'mongod')}`,
                'MongoDB Community Server indirip bu klasöre çıkar veya MONGOD_BIN ile yolu göster.',
                'Alternatif: .env içindeki MONGO_URI değerini MongoDB Atlas bağlantısıyla değiştir.',
            ].join('\n'),
        );
        process.exitCode = 1;
        return;
    }

    fs.mkdirSync(dbPath, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const args = [
        '--dbpath', dbPath,
        '--port', String(port),
        '--bind_ip', '127.0.0.1',
        '--logpath', logPath,
        '--logappend',
    ];

    console.log(`MongoDB başlatılıyor: ${mongod}`);
    console.log(`Veritabanı klasörü: ${dbPath}`);

    const child = spawn(mongod, args, {
        cwd: root,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    });

    child.unref();
    if (child.pid) fs.writeFileSync(pidPath, String(child.pid));

    for (let i = 0; i < 60; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (await isPortOpen()) {
            console.log(`MongoDB hazır: mongodb://127.0.0.1:${port}/url-guard`);
            return;
        }
    }

    console.error('MongoDB 30 saniye içinde açılmadı.');
    const log = tailLog();
    if (log) console.error(`\nSon log:\n${log}`);
    process.exitCode = 1;
}

async function stop() {
    if (!(await isPortOpen())) {
        console.log('MongoDB çalışmıyor.');
        try {
            fs.unlinkSync(pidPath);
        } catch {
            // yoksay
        }
        return;
    }

    const pid = readPid();
    if (!pid) {
        console.error(
            'Çalışan MongoDB var ama PID dosyası yok. Bu MongoDB bu script ile başlatılmamış olabilir.',
        );
        process.exitCode = 1;
        return;
    }

    console.log(`MongoDB durduruluyor (PID: ${pid})...`);
    try {
        if (isWindows) {
            execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
        } else {
            process.kill(pid, 'SIGTERM');
        }
    } catch (error) {
        console.error(`Durdurulamadı: ${error.message}`);
        process.exitCode = 1;
        return;
    }

    for (let i = 0; i < 30; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (!(await isPortOpen(300))) {
            try {
                fs.unlinkSync(pidPath);
            } catch {
                // yoksay
            }
            console.log('MongoDB durduruldu.');
            return;
        }
    }

    console.error('MongoDB hâlâ yanıt veriyor.');
    process.exitCode = 1;
}

async function status() {
    const open = await isPortOpen();
    console.log(`MongoDB: ${open ? 'çalışıyor' : 'kapalı'} (127.0.0.1:${port})`);
    if (open) {
        const pid = readPid();
        if (pid) console.log(`PID: ${pid}`);
        console.log(`Log: ${logPath}`);
    }
}

async function main() {
    const command = (process.argv[2] || 'status').toLowerCase();
    switch (command) {
        case 'start':
            await start();
            break;
        case 'stop':
            await stop();
            break;
        case 'restart':
            await stop();
            await start();
            break;
        case 'status':
            await status();
            break;
        default:
            console.log('Kullanım: node scripts/mongo.js <start|stop|restart|status>');
    }
}

main().catch(error => {
    console.error('Mongo script hatası:', error.message);
    process.exitCode = 1;
});
