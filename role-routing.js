export const folderPrefix = '柏宝绘_';
export const roleName = folder => folder.slice(folderPrefix.length) || '未命名角色';

function nameKey(value) {
    return typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';
}

export function matchingFolder(folders, characterName) {
    if (!nameKey(characterName)) return '';
    const exact = folderPrefix + characterName;
    if (folders.includes(exact)) return exact;
    const matches = folders.filter(folder => nameKey(roleName(folder)) === nameKey(characterName));
    return matches.length === 1 ? matches[0] : '';
}

export function matchingTarget(targets, folder) {
    if (!folder) return null;
    const bound = targets.filter(target => target.folder === folder);
    if (bound.length) return bound.length === 1 ? bound[0] : null;
    const matches = targets.filter(target => !target.folder && nameKey(target.label) === nameKey(roleName(folder)));
    return matches.length === 1 ? matches[0] : null;
}

export function attachedRole(images) {
    const folder = images[0]?.folder;
    if (!folder || !images.every(image => image.folder === folder)) return '';
    const name = roleName(folder).trim();
    return name.length <= 100 ? name : '';
}
