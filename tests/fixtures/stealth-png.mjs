import { crc32, deflateSync, gzipSync, inflateSync } from 'node:zlib';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const width = 64;
const height = 20;
const stride = 1 + width * 4;

function chunk(type, data = Buffer.alloc(0)) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(type, 4, 'ascii');
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
}

export function samplePng({ hidden = true, text = true } = {}) {
    const pixels = Buffer.alloc(stride * height);
    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            const offset = row * stride + 1 + col * 4;
            pixels.set([col * 3, row * 4, row + col, col === width - 1 ? 0 : 255], offset);
        }
    }
    if (hidden) {
        const payload = gzipSync(Buffer.from(JSON.stringify({ prompt: 'artist:ExampleArtist' })));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(payload.length * 8);
        const bits = Buffer.concat([Buffer.from('stealth_pngcomp'), length, payload]);
        for (let bit = 0; bit < bits.length * 8; bit++) {
            const offset = (bit % height) * stride + (Math.floor(bit / height) + 1) * 4;
            pixels[offset] = 254 + ((bits[bit >> 3] >> (7 - bit % 8)) & 1);
        }
    }
    const filtered = Buffer.from(pixels);
    for (let row = 0; row < height; row++) {
        const base = row * stride;
        filtered[base] = 1; // Sub
        for (let col = 5; col < stride; col++) filtered[base + col] -= pixels[base + col - 4];
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const data = deflateSync(filtered);
    return Buffer.concat([
        signature, chunk('IHDR', header), chunk('sRGB', Buffer.of(0)),
        ...(text ? [chunk('tEXt', Buffer.from('Comment\0artist:ExampleArtist'))] : []),
        chunk('IDAT', data.subarray(0, 20)), chunk('IDAT', data.subarray(20)), chunk('IEND'),
    ]);
}

export function inspectPng(png) {
    const bytes = Buffer.from(png);
    const types = [];
    const idat = [];
    for (let offset = 8; offset < bytes.length;) {
        const end = offset + 12 + bytes.readUInt32BE(offset);
        assertChunkCrc(bytes, offset, end);
        const type = bytes.toString('ascii', offset + 4, offset + 8);
        types.push(type);
        if (type === 'IDAT') idat.push(bytes.subarray(offset + 8, end - 4));
        offset = end;
    }
    const filtered = inflateSync(Buffer.concat(idat));
    for (let row = 0; row < height; row++) {
        const base = row * stride;
        for (let col = 5; col < stride; col++) filtered[base + col] += filtered[base + col - 4];
    }
    const pixels = Buffer.concat(Array.from({ length: height }, (_, row) => filtered.subarray(row * stride + 1, (row + 1) * stride)));
    const magic = Buffer.alloc(15);
    for (let bit = 0; bit < magic.length * 8; bit++) {
        const offset = (bit % height) * width * 4 + Math.floor(bit / height) * 4 + 3;
        magic[bit >> 3] = (magic[bit >> 3] << 1) | (pixels[offset] & 1);
    }
    return { types, pixels, magic: magic.toString('ascii') };
}

function assertChunkCrc(bytes, offset, end) {
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw new Error('Invalid PNG CRC');
}
