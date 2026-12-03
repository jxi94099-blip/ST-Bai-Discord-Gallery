const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('latin1');
const exifHeader = textEncoder.encode('Exif\0\0');
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const textAt = (bytes, start, end) => textDecoder.decode(bytes.subarray(start, end));

function concatenate(parts) {
    const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}
const pngText = new Set(['tEXt', 'zTXt', 'iTXt']);

function invalidImage() {
    return new SyntaxError('The image contains an invalid or unsupported structure.');
}

function orientationOnly(data) {
    const prefixed = textAt(data, 0, 6) === 'Exif\0\0';
    const tiff = prefixed ? data.subarray(6) : data;
    const order = textAt(tiff, 0, 2);
    if (tiff.length < 8 || (order !== 'II' && order !== 'MM')) return null;
    const read16 = (offset) => order === 'II' ? view(tiff).getUint16(offset, true) : view(tiff).getUint16(offset);
    const read32 = (offset) => order === 'II' ? view(tiff).getUint32(offset, true) : view(tiff).getUint32(offset);
    if (read16(2) !== 42) return null;
    const offset = read32(4);
    if (offset < 8 || offset + 2 > tiff.length) return null;
    const end = offset + 2 + read16(offset) * 12;
    if (end > tiff.length) return null;
    for (let position = offset + 2; position < end; position += 12) {
        if (read16(position) !== 0x0112 || read16(position + 2) !== 3 || read32(position + 4) !== 1) continue;
        const orientation = read16(position + 8);
        if (orientation < 2 || orientation > 8) return null;
        const minimal = Uint8Array.of(0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
        view(minimal).setUint16(18, orientation, true);
        return prefixed ? concatenate([exifHeader, minimal]) : minimal;
    }
    return null;
}

function pngExif(data) {
    const chunk = new Uint8Array(data.length + 12);
    view(chunk).setUint32(0, data.length);
    chunk.set(textEncoder.encode('eXIf'), 4);
    chunk.set(data, 8);
    let crc = 0xffffffff;
    for (const byte of chunk.subarray(4, -4)) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    view(chunk).setUint32(chunk.length - 4, (~crc) >>> 0);
    return chunk;
}

function stripPng(bytes) {
    const kept = [bytes.subarray(0, 8)];
    for (let offset = 8; offset + 12 <= bytes.length;) {
        const end = offset + 12 + view(bytes).getUint32(offset);
        if (end > bytes.length) break;
        const type = textAt(bytes, offset + 4, offset + 8);
        if (type === 'eXIf') {
            const orientation = orientationOnly(bytes.subarray(offset + 8, end - 4));
            if (orientation) kept.push(pngExif(orientation));
        } else if (!pngText.has(type)) {
            kept.push(bytes.subarray(offset, end));
        }
        if (type === 'IEND') return concatenate(kept);
        offset = end;
    }
    throw invalidImage();
}

function jpegMarker(bytes, offset) {
    while (bytes[offset] === 0xff) offset++;
    return offset;
}

function jpegScanEnd(bytes, offset) {
    for (let marker = bytes.indexOf(0xff, offset); marker !== -1; marker = bytes.indexOf(0xff, offset)) {
        const codeOffset = jpegMarker(bytes, marker);
        const code = bytes[codeOffset];
        if (code === 0xdc) {
            if (codeOffset + 5 > bytes.length || view(bytes).getUint16(codeOffset + 1) !== 4) throw invalidImage();
            offset = codeOffset + 5;
        } else if (code === 0 || (code >= 0xd0 && code <= 0xd7)) {
            offset = codeOffset + 1;
        } else return marker;
    }
    throw invalidImage();
}

function stripJpeg(bytes) {
    const kept = [bytes.subarray(0, 2)];
    for (let offset = 2; offset < bytes.length;) {
        if (bytes[offset] !== 0xff) throw invalidImage();
        const codeOffset = jpegMarker(bytes, offset);
        const code = bytes[codeOffset];
        if (code === 0xd9) return concatenate([...kept, bytes.subarray(offset, codeOffset + 1)]);
        if (code === 0x01) {
            kept.push(bytes.subarray(offset, codeOffset + 1));
            offset = codeOffset + 1;
            continue;
        }
        if (!code || codeOffset + 3 > bytes.length) throw invalidImage();
        const length = view(bytes).getUint16(codeOffset + 1);
        const end = codeOffset + 1 + length;
        if (length < 2 || end > bytes.length) throw invalidImage();
        const payload = bytes.subarray(codeOffset + 3, end);
        if (code === 0xe2 && textAt(payload, 0, 4) === 'MPF\0') throw invalidImage();
        if (code === 0xe1) {
            const orientation = textAt(payload, 0, 6) === 'Exif\0\0' ? orientationOnly(payload) : null;
            if (orientation) {
                const header = Uint8Array.from([0xff, 0xe1, 0, 0]);
                view(header).setUint16(2, orientation.length + 2);
                kept.push(header, orientation);
            }
        } else if (code !== 0xed && code !== 0xfe) {
            kept.push(bytes.subarray(offset, end));
        }
        offset = end;
        if (code === 0xda) {
            offset = jpegScanEnd(bytes, end);
            kept.push(bytes.subarray(end, offset));
        }
    }
    throw invalidImage();
}

function riffChunk(type, data) {
    const chunk = new Uint8Array(8 + data.length + (data.length % 2));
    chunk.set(textEncoder.encode(type));
    view(chunk).setUint32(4, data.length, true);
    chunk.set(data, 8);
    return chunk;
}

function stripWebp(bytes) {
    if (bytes.length < 12) throw invalidImage();
    const limit = view(bytes).getUint32(4, true) + 8;
    if (limit > bytes.length || limit < 12) throw invalidImage();
    const chunks = [];
    let hasOrientation = false;
    let offset = 12;
    while (offset + 8 <= limit) {
        const type = textAt(bytes, offset, offset + 4);
        const length = view(bytes).getUint32(offset + 4, true);
        const end = offset + 8 + length + (length % 2);
        if (end > limit) throw invalidImage();
        if (type === 'EXIF') {
            const orientation = orientationOnly(bytes.subarray(offset + 8, offset + 8 + length));
            if (orientation && !hasOrientation) {
                chunks.push(riffChunk('EXIF', orientation));
                hasOrientation = true;
            }
        } else if (type !== 'XMP ') {
            chunks.push(bytes.subarray(offset, end));
        }
        offset = end;
    }
    if (offset !== limit) throw invalidImage();
    const kept = chunks.map(chunk => {
        if (textAt(chunk, 0, 4) !== 'VP8X') return chunk;
        if (chunk.length !== 18) throw invalidImage();
        const header = Uint8Array.from(chunk);
        header[8] = (header[8] & ~0x0c) | (hasOrientation ? 0x08 : 0);
        return header;
    });
    const output = concatenate([bytes.subarray(0, 12), ...kept]);
    view(output).setUint32(4, output.length - 8, true);
    return output;
}

function gifSubBlocks(bytes, position) {
    while (position < bytes.length) {
        const size = bytes[position++];
        if (size === 0) return position;
        position += size;
    }
    throw invalidImage();
}

function gifColorTableSize(packed) {
    return packed & 0x80 ? 3 * (2 ** ((packed & 7) + 1)) : 0;
}

function stripGif(bytes) {
    if (bytes.length < 13) throw invalidImage();
    let offset = 13 + gifColorTableSize(bytes[10]);
    const kept = [bytes.subarray(0, offset)];
    while (offset < bytes.length) {
        const start = offset;
        const type = bytes[offset];
        if (type === 0x3b) return concatenate([...kept, bytes.subarray(offset, offset + 1)]);
        if (type === 0x2c) {
            if (offset + 10 >= bytes.length) throw invalidImage();
            offset = gifSubBlocks(bytes, offset + 11 + gifColorTableSize(bytes[offset + 9]));
        } else if (type === 0x21) {
            const label = bytes[offset + 1];
            const application = textAt(bytes, offset + 3, offset + 14);
            offset = gifSubBlocks(bytes, offset + 2);
            if (label === 0xfe || (label === 0xff && application === 'XMP DataXMP')) continue;
        } else throw invalidImage();
        kept.push(bytes.subarray(start, offset));
    }
    throw invalidImage();
}

export function stripGenerationMetadata(bytes, mime) {
    if (mime === 'image/png') return stripPng(bytes);
    if (mime === 'image/jpeg') return stripJpeg(bytes);
    if (mime === 'image/webp') return stripWebp(bytes);
    if (mime === 'image/gif') return stripGif(bytes);
    throw invalidImage();
}
