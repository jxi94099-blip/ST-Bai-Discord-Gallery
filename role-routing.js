export const folderPrefix = '柏宝绘_';
export const previewFolder = '柏宝绘_画师串';
export const isBaiFolder = folder => typeof folder === 'string' && folder.startsWith(folderPrefix) && folder !== previewFolder;
const starmapFilename = /^illust_\d{8}_\d{6}_(?:0|[1-9]\d{0,2})\.(?:png|jpe?g|webp)$/i;
export const isImportedStarmapImage = fileName => typeof fileName === 'string' && /^illust_import_[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/i.test(fileName);

export function gallerySource(folder, fileName) {
    if (folder === previewFolder) return '';
    if (typeof fileName === 'string' && (starmapFilename.test(fileName) || isImportedStarmapImage(fileName))) return 'starmap';
    return isBaiFolder(folder) ? 'bai' : '';
}

export function roleName(folder, source = isBaiFolder(folder) ? 'bai' : 'starmap') {
    return (source === 'bai' ? folder.slice(folderPrefix.length) : folder) || '未命名角色';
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

export function matchingRoleTarget(targets, folders) {
    const matches = new Set();
    for (const [folder, source] of folders ?? []) {
        const target = matchingTarget(targets, folder, source);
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

export function matchingTarget(targets, folder, source = isBaiFolder(folder) ? 'bai' : 'starmap') {
    if (!folder) return null;
    const name = roleName(folder, source);
    const explicit = explicitRoleTarget(targets, name);
    if (explicit) return explicit;
    const bound = targets.filter(target => target.folder === folder);
    if (bound.length) return bound.length === 1 ? bound[0] : null;
    const alternateFolder = source === 'bai' ? name : folderPrefix + name;
    const alternate = targets.filter(target => target.folder === alternateFolder);
    if (alternate.length) return alternate.length === 1 ? alternate[0] : null;
    const matches = targets.filter(target => !target.folder && nameKey(target.label) === nameKey(name));
    return matches.length === 1 ? matches[0] : null;
}

export function attachedRole(images) {
    const first = images[0];
    if (!first?.folder) return '';
    const name = roleName(first.folder, first.source).trim();
    if (!images.every(image => image.folder && roleName(image.folder, image.source).trim() === name)) return '';
    return name.length <= 100 ? name : '';
}
