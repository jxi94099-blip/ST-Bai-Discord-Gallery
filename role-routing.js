export const folderPrefix = '柏宝绘_';
export const previewFolder = '柏宝绘_画师串';
export const isBaiFolder = folder => typeof folder === 'string' && folder.startsWith(folderPrefix) && folder !== previewFolder;
export const isGeneratedStarmapImage = fileName => typeof fileName === 'string'
    && /^illust_\d{8}_\d{6}_(?:0|[1-9]\d{0,2})\.(?:png|jpe?g|webp)$/i.test(fileName);
export const isImportedStarmapImage = fileName => typeof fileName === 'string' && /^illust_import_[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/i.test(fileName);

export function gallerySource(folder, fileName) {
    if (typeof folder !== 'string' || folder.split('/').includes(previewFolder)) return '';
    if (isGeneratedStarmapImage(fileName) || isImportedStarmapImage(fileName)) return 'starmap';
    return isBaiFolder(folder) ? 'bai' : '';
}

export function roleName(folder, source = isBaiFolder(folder) ? 'bai' : 'starmap') {
    return (source === 'bai' ? folder.slice(folderPrefix.length) : folder.split('/').at(-1)) || '未命名角色';
}

function nameKey(value) {
    return typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';
}

export function galleryRoles(images, source) {
    const roles = new Map();
    for (const image of images) {
        if (source !== 'all' && image.source !== source) continue;
        if (!roles.has(image.role)) roles.set(image.role, new Map());
        roles.get(image.role).set(image.folder, image.source);
    }
    return new Map([...roles].sort(([a], [b]) => a.localeCompare(b, 'zh-CN')));
}

export function matchingRole(roles, characterName) {
    if (roles.has(characterName)) return characterName;
    const normalized = nameKey(characterName);
    const matches = [...roles.keys()].filter(role => nameKey(role) === normalized);
    return matches.length === 1 ? matches[0] : '';
}

export function matchingRoleTarget(targets, folders, role) {
    const matches = new Set();
    for (const [folder, source] of folders ?? []) {
        const target = matchingTarget(targets, folder, source, role);
        if (target) matches.add(target);
    }
    return matches.size === 1 ? [...matches][0] : null;
}

export function explicitRoleTarget(targets, role) {
    const matches = targets.filter(target => Array.isArray(target.roleNames) && target.roleNames.includes(role));
    return matches.length === 1 ? matches[0] : null;
}

export function matchingFolder(folders, characterName, source = 'bai') {
    if (!nameKey(characterName)) return '';
    const exact = source === 'starmap' ? characterName : folderPrefix + characterName;
    if (folders.includes(exact)) return exact;
    const matches = folders.filter(folder => nameKey(roleName(folder, source)) === nameKey(characterName));
    return matches.length === 1 ? matches[0] : '';
}

export function matchingTarget(targets, folder, source = isBaiFolder(folder) ? 'bai' : 'starmap', role) {
    if (!folder && !role) return null;
    const name = role || roleName(folder, source);
    const explicit = targets.filter(target => Array.isArray(target.roleNames) && target.roleNames.includes(name));
    if (explicit.length) return explicit.length === 1 ? explicit[0] : null;
    const bound = targets.filter(target => folder && target.folder === folder);
    if (bound.length) return bound.length === 1 ? bound[0] : null;
    const relatedFolders = source === 'bai' ? [name] : [folderPrefix + name, name];
    const related = targets.filter(target => relatedFolders.includes(target.folder));
    if (related.length) return related.length === 1 ? related[0] : null;
    const matches = targets.filter(target => !target.folder && nameKey(target.label) === nameKey(name));
    return matches.length === 1 ? matches[0] : null;
}

export function attachedRole(images) {
    const first = images[0];
    if (!first) return '';
    const imageRole = image => (image.role ?? roleName(image.folder, image.source)).trim();
    const name = imageRole(first);
    if (!images.every(image => imageRole(image) === name)) return '';
    return name.length <= 100 ? name : '';
}

// Scope the cache to one operation so edits to a destination take effect immediately.
export function batchMatcher(targets) {
    const roles = new Map();
    const folders = new Map();
    const labels = new Map();
    function add(index, key, target) {
        index.set(key, index.has(key) ? null : target);
    }
    for (const target of targets) {
        if (Array.isArray(target.roleNames)) {
            for (const role of new Set(target.roleNames)) add(roles, role, target);
        }
        if (target.folder) add(folders, target.folder, target);
        else add(labels, nameKey(target.label), target);
    }
    return ({ folder, source = isBaiFolder(folder) ? 'bai' : 'starmap', role }) => {
        if (!folder && !role) return null;
        const name = role || roleName(folder, source);
        if (roles.has(name)) return roles.get(name);
        if (folder && folders.has(folder)) return folders.get(folder);
        const related = folderPrefix + name;
        if (source !== 'bai' && folders.has(related)) {
            return folders.has(name) ? null : folders.get(related);
        }
        if (folders.has(name)) return folders.get(name);
        return labels.get(nameKey(name)) ?? null;
    };
}
