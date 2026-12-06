import { isStarMapSource } from './intake.js';

const sources = [
    { id: 'bai', label: '柏宝绘', directories: ['st-baibai-image-r3', 'st-baibai-image'] },
    { id: 'starmap', label: '星绘', directories: ['st-starmap-tools', 'st-starport'] },
];

export function installedImageSourceOptions(extensions) {
    const directories = new Set(extensions
        .filter(extension => extension?.type === 'local' || extension?.type === 'global')
        .map(({ name }) => typeof name === 'string' ? name.toLowerCase().replace(/^third-party\//, '').replace(/-(main|master)$/, '') : ''));
    return sources.filter(source => source.directories.some(directory => directories.has(directory)))
        .map(({ id, label }) => [id, label]);
}

export function imageSourceLabel(id, fallback = id) {
    const sourceId = isStarMapSource(id) ? 'starmap' : id;
    return sources.find(source => source.id === sourceId)?.label ?? fallback;
}
