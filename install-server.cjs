#!/usr/bin/env node

const { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { dirname, join, resolve } = require('node:path');
const { createInterface } = require('node:readline/promises');

function isTavernRoot(directory) {
    try {
        const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        return manifest.name === 'sillytavern' && statSync(join(directory, 'server.js')).isFile();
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

    const guesses = [findAncestor(process.cwd()), join(homedir(), 'SillyTavern'), join(homedir(), 'Documents', 'SillyTavern')];
    const suggestion = guesses.find(path => path && isTavernRoot(path));
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const label = suggestion ? `回车使用 ${suggestion}，或粘贴另一个酒馆目录：` : '请粘贴 SillyTavern 根目录（含 server.js 的文件夹）：';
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

async function main() {
    const selected = await selectRoot(process.argv[2]);
    if (!isTavernRoot(selected)) throw new Error(`这个目录不是 SillyTavern 根目录：${selected}`);
    const root = realpathSync(selected);
    const configArgument = process.argv[3];
    const standardConfig = resolve(root, configArgument ?? 'config.yaml');
    const existingConfig = existsSync(standardConfig);
    if (configArgument !== undefined && !existingConfig) throw new Error(`找不到酒馆配置文件：${standardConfig}`);
    const config = existingConfig ? realpathSync(standardConfig) : standardConfig;
    const oldConfig = readFileSync(existingConfig ? config : join(root, 'default', 'config.yaml'), 'utf8');
    const newConfig = enabledConfig(root, oldConfig);
    const files = ['image-metadata.mjs', 'index.mjs'].map(name => [name, readFileSync(join(__dirname, 'server', 'bai-discord', name))]);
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
    console.log(`图库投递服务端已安装到 ${plugin}`);
    console.log('重启 SillyTavern 后，在酒馆魔法棒菜单打开「柏宝绘 · 图库投递」。');
}

main().catch(error => {
    console.error(`图库投递服务端安装失败。${error.message}`);
    process.exitCode = 1;
});
