#!/usr/bin/env node

const { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { dirname, join, resolve } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { Writable } = require('node:stream');

function isTavernRoot(directory) {
    try {
        const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        return ['sillytavern', 'luker', '@funnycups/luker'].includes(manifest.name) && statSync(join(directory, 'server.js')).isFile();
    } catch {
        return false;
    }
}

function findAncestor(directory) {
    for (let current = resolve(directory);; current = dirname(current)) {
        if (isTavernRoot(current)) return current;
        if (current === dirname(current)) return null;
    }
}

async function selectRoot(argument) {
    if (argument !== undefined) return resolve(argument);
    const installedLocation = findAncestor(__dirname);
    if (installedLocation) return installedLocation;

    const guesses = [findAncestor(process.cwd()), ...['SillyTavern', 'Luker'].flatMap(name => [join(homedir(), name), join(homedir(), 'Documents', name)])];
    const suggestion = guesses.find(path => path && isTavernRoot(path));
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const label = suggestion ? `回车使用 ${suggestion}，或粘贴另一个酒馆目录：` : '请粘贴 SillyTavern 或 Luker 根目录（含 server.js 的文件夹）：';
        const input = (await terminal.question(label)).trim().replace(/^"(.*)"$/, '$1');
        if (!input && !suggestion) throw new Error('没有提供酒馆安装目录。');
        return resolve(input || suggestion);
    } finally {
        terminal.close();
    }
}

function enabledConfig(root, source) {
    let yaml;
    try {
        yaml = createRequire(join(root, 'package.json'))('yaml');
    } catch {
        throw new Error('找不到酒馆的 YAML 依赖。请先运行一次酒馆以安装运行所需的依赖。');
    }
    const doc = yaml.parseDocument(source);
    if (doc.errors.length || !yaml.isMap(doc.contents)) throw new Error('config.yaml 的格式无法读取，请先检查酒馆配置文件。');
    if (doc.get('enableServerPlugins') === true) return source;

    const flag = doc.get('enableServerPlugins', true);
    if (flag?.anchor) throw new Error('enableServerPlugins 与其他设置共享 YAML 锚点。请先把该项改为独立的布尔值。');
    if (yaml.isScalar(flag) && flag.range && flag.range[0] < flag.range[1]) {
        return source.slice(0, flag.range[0]) + 'true' + source.slice(flag.range[1]);
    }
    doc.set('enableServerPlugins', true);
    return doc.toString({ lineWidth: 0 });
}

function writeAtomically(path, bytes, mode) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, bytes, { mode, flag: 'wx' });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

async function configureManagedTarget(plugin) {
    const { parseManagedTarget } = await import('./server/bai-discord/index.mjs');
    let hidden = false;
    const output = new Writable({
        write(chunk, encoding, done) {
            if (hidden) done();
            else process.stdout.write(chunk, encoding, done);
        },
    });
    const terminal = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
    const lines = process.stdin.isTTY ? null : terminal[Symbol.asyncIterator]();
    const ask = async prompt => {
        process.stdout.write(prompt);
        const answer = lines ? (await lines.next()).value : await terminal.question('');
        if (answer === undefined) throw new Error('管理员转发设置未完成。');
        return answer.trim();
    };
    let entry;
    try {
        const account = await ask('酒馆账号 ID（单人酒馆直接回车） ') || 'default-user';
        const label = await ask('帖子备注 ');
        const link = await ask('Discord 帖子链接 ');
        hidden = true;
        const webhookUrl = await ask('Discord Webhook URL（输入时隐藏） ');
        entry = { account, label, link, webhookUrl };
    } finally {
        terminal.close();
        if (hidden) process.stdout.write('\n');
    }
    const selected = parseManagedTarget(entry);
    const directory = join(plugin, 'data');
    const file = join(directory, 'managed-targets.json');
    const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
    let entries;
    try {
        entries = JSON.parse(previous ?? '[]');
        if (!Array.isArray(entries)) throw new TypeError();
    } catch {
        throw new Error('管理员转发配置格式无效，请检查 VPS 上的 managed-targets.json。');
    }
    const index = entries.findIndex(item => {
        const existing = parseManagedTarget(item);
        return existing.account === selected.account && existing.target.threadId === selected.target.threadId;
    });
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if ((existsSync(file) ? readFileSync(file, 'utf8') : null) !== previous) {
        throw new Error('管理员转发配置已被另一个进程修改，请重新运行安装命令。');
    }
    writeAtomically(file, JSON.stringify(entries, null, 2) + '\n', 0o600);
    console.log(`已为 ${selected.account} 开放帖子「${selected.target.label}」。`);
}

async function main() {
    const args = process.argv.slice(2);
    const managed = args.includes('--managed');
    const [rootArgument, configArgument] = args.filter(arg => arg !== '--managed');
    const selected = await selectRoot(rootArgument);
    if (!isTavernRoot(selected)) throw new Error(`找不到 SillyTavern 或 Luker 的根目录：${selected}`);
    const root = realpathSync(selected);
    const standardConfig = resolve(root, configArgument ?? 'config.yaml');
    const existingConfig = existsSync(standardConfig);
    if (configArgument !== undefined && !existingConfig) throw new Error(`找不到酒馆配置文件：${standardConfig}`);
    const config = existingConfig ? realpathSync(standardConfig) : standardConfig;
    const oldConfig = readFileSync(existingConfig ? config : join(root, 'default', 'config.yaml'), 'utf8');
    const newConfig = enabledConfig(root, oldConfig);
    const files = ['tweetnacl.LICENSE.txt', 'tweetnacl.cjs', 'image-metadata.mjs', 'stealth-png.mjs', 'intake.mjs', 'role-routing.mjs', 'marked-queues.mjs', 'archive-marks.mjs', 'library.mjs', 'receipt-inventory.mjs', 'gallery-database.mjs', 'sync-vault.mjs', 'index.mjs']
        .map(name => [name, readFileSync(join(__dirname, 'server', 'bai-discord', name))]);
    const plugin = join(root, 'plugins', 'bai-discord');

    mkdirSync(plugin, { recursive: true });
    for (const [name, bytes] of files) {
        const path = join(plugin, name);
        if (!existsSync(path) || !readFileSync(path).equals(bytes)) writeAtomically(path, bytes, 0o644);
    }

    if (!existingConfig || newConfig !== oldConfig) {
        if (existsSync(config) !== existingConfig || (existingConfig && readFileSync(config, 'utf8') !== oldConfig)) {
            throw new Error('安装时 config.yaml 已发生变化，请再运行一次安装器。');
        }
        const mode = existingConfig ? statSync(config).mode & 0o777 : 0o600;
        if (existingConfig) {
            const backup = `${config}.bai-discord-${Date.now()}-${randomUUID().slice(0, 8)}.bak`;
            writeFileSync(backup, oldConfig, { mode, flag: 'wx' });
            console.log(`原配置已备份到 ${backup}`);
        }
        writeAtomically(config, newConfig, mode);
    }
    if (managed) await configureManagedTarget(plugin);
    const { info } = await import('./server/bai-discord/index.mjs');
    console.log(`图库投递服务端 ${info.version} 已安装到 ${plugin}`);
    console.log('重启酒馆后，在魔法棒菜单打开「图库投递」。');
}

main().catch(error => {
    console.error(`图库投递服务端安装失败。${error.message}`);
    process.exitCode = 1;
});
