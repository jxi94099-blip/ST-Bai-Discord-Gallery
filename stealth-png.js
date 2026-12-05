const markers = ['stealth_pngcomp', 'stealth_pnginfo'];
const maxInflatedBytes = 80 * 1024 * 1024;
const idatType = 0x49444154;
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});

function invalidPng() {
    return new SyntaxError('Cannot safely remove metadata from this PNG.');
}

async function inflate(chunks, size) {
    const output = new Uint8Array(size);
    const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    let offset = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (offset + value.length > size) throw invalidPng();
            output.set(value, offset);
            offset += value.length;
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    if (offset !== size) throw invalidPng();
    return output;
}

function predictor(filter, a, b, c) {
    switch (filter) {
        case 0: return 0;
        case 1: return a;
        case 2: return b;
        case 3: return (a + b) >>> 1;
        case 4: {
            const distanceA = Math.abs(b - c);
            const distanceB = Math.abs(a - c);
            const distanceC = Math.abs(a + b - 2 * c);
            if (distanceA <= distanceB && distanceA <= distanceC) return a;
            return distanceB <= distanceC ? b : c;
        }
        default: throw invalidPng();
    }
}

function filterRows(pixels, stride, height, encode) {
    for (let y = encode ? height - 1 : 0; y >= 0 && y < height; y += encode ? -1 : 1) {
        const row = y * stride;
        const filter = pixels[row];
        if (filter > 4) throw invalidPng();
        if (!filter) continue;
        for (let x = encode ? stride - 1 : 1; x > 0 && x < stride; x += encode ? -1 : 1) {
            const i = row + x;
            const left = x > 4 ? pixels[i - 4] : 0;
            const up = y ? pixels[i - stride] : 0;
            const upperLeft = y && x > 4 ? pixels[i - stride - 4] : 0;
            const prediction = predictor(filter, left, up, upperLeft);
            pixels[i] += encode ? -prediction : prediction;
        }
    }
}

function hasMarker(pixels, stride, height) {
    // NovelAI reads alpha down each column before moving to the next.
    let magic = '';
    for (let i = 0; i < markers[0].length * 8; i += 8) {
        let value = 0;
        for (let j = i; j < i + 8; j++) {
            const alpha = (j % height) * stride + (Math.floor(j / height) + 1) * 4;
            value = (value << 1) | (pixels[alpha] & 1);
        }
        magic += String.fromCharCode(value);
    }
    return markers.includes(magic);
}

function makeIdat(compressed) {
    const chunk = new Uint8Array(compressed.length + 12);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, compressed.length);
    view.setUint32(4, idatType);
    chunk.set(compressed, 8);
    let crc = 0xffffffff;
    for (const byte of chunk.subarray(4, -4)) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    view.setUint32(chunk.length - 4, (~crc) >>> 0);
    return chunk;
}

// Input has already passed MIME validation and PNG chunk cleanup.
export async function stripStealthPng(bytes, mime) {
    if (mime !== 'image/png' || bytes.length < 33 || bytes[24] !== 8 || bytes[25] !== 6) return bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw invalidPng();
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (!width || !height) throw invalidPng();
    if (width * height < markers[0].length * 8) return bytes;
    const stride = width * 4 + 1;
    if (bytes[26] || bytes[27] || bytes[28] || stride * height > maxInflatedBytes
        || typeof DecompressionStream !== 'function' || typeof CompressionStream !== 'function') throw invalidPng();

    const parts = [bytes.subarray(0, 8)];
    const idats = [];
    let insertAt;
    for (let offset = 8; offset + 12 <= bytes.length;) {
        const end = offset + 12 + view.getUint32(offset);
        if (end > bytes.length) throw invalidPng();
        if (view.getUint32(offset + 4) === idatType) {
            insertAt ??= parts.length;
            idats.push(bytes.subarray(offset + 8, end - 4));
        } else {
            parts.push(bytes.subarray(offset, end));
        }
        offset = end;
    }
    if (!idats.length) throw invalidPng();
    try {
        const pixels = await inflate(idats, stride * height);
        filterRows(pixels, stride, height, false);
        if (!hasMarker(pixels, stride, height)) return bytes;
        for (let row = 0; row < pixels.length; row += stride) {
            for (let alpha = row + 4; alpha < row + stride; alpha += 4) {
                // Restore opaque pixels and wipe the hidden bit from other alpha samples.
                pixels[alpha] = pixels[alpha] >= 254 ? 255 : pixels[alpha] & 0xfe;
            }
        }
        filterRows(pixels, stride, height, true);
        const stream = new Blob([pixels]).stream().pipeThrough(new CompressionStream('deflate'));
        const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
        parts.splice(insertAt, 0, makeIdat(compressed));
        return new Uint8Array(await new Blob(parts).arrayBuffer());
    } catch {
        throw invalidPng();
    }
}
