const sources = [
    { id: 'bai', label: '柏宝绘', directories: ['st-baibai-image-r3', 'st-baibai-image'] },
    { id: 'starmap', label: '星航仪', directories: ['st-starmap-tools'] },
];

export function installedImageSourceOptions(extensions) {
    const directories = new Set(extensions
        .filter(extension => extension?.type === 'local' || extension?.type === 'global')
        .map(({ name }) => typeof name === 'string' ? name.toLowerCase().replace(/^third-party\//, '').replace(/-(main|master)$/, '') : ''));
    return sources.filter(source => source.directories.some(directory => directories.has(directory)))
        .map(({ id, label }) => [id, label]);
}

export function imageSourceLabel(id) {
    return sources.find(source => source.id === id)?.label ?? id;
}
