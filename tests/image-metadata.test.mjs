import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripGenerationMetadata as stripInBrowser } from '../image-metadata.js';
import { stripStealthPng as stripHiddenInBrowser } from '../stealth-png.js';
import { stripStealthPng as stripHiddenOnServer } from '../server/bai-discord/stealth-png.mjs';
import { inspectPng, samplePng } from './fixtures/stealth-png.mjs';

test('clears NovelAI hidden artist metadata without altering color samples or transparency outside the payload', async () => {
    const source = samplePng();
    assert.equal(inspectPng(source).magic, 'stealth_pngcomp');
    for (const stripHidden of [stripHiddenInBrowser, stripHiddenOnServer]) {
        const ordinary = samplePng({ hidden: false, text: false });
        const cleaned = stripInBrowser(source, 'image/png');
        const attachment = await stripHidden(cleaned, 'image/png');
        assert.deepEqual(inspectPng(attachment), { ...inspectPng(ordinary), types: ['IHDR', 'sRGB', 'IDAT', 'IEND'] });
        assert.equal(await stripHidden(ordinary, 'image/png'), ordinary);
        assert.equal(inspectPng(cleaned).magic, 'stealth_pngcomp');
    }
});

function stripGenerationMetadata(bytes, mime) {
    return Buffer.from(stripInBrowser(new Uint8Array(bytes), mime));
}

const text = Buffer.from('prompt\0private-artist-string');
const tiff = Buffer.from('49492a0008000000010012010300010000000600000000000000', 'hex');
const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff, text]);

function pngChunk(type, data) {
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length);
    chunk.write(type, 4);
    data.copy(chunk, 8);
    return chunk;
}

test('PNG keeps IDAT, APNG frame data and color information byte-for-byte', () => {
    const starting = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        pngChunk('IHDR', Buffer.alloc(13)),
        pngChunk('iCCP', Buffer.from([1, 2])),
        pngChunk('acTL', Buffer.alloc(8)),
    ]);
    const ending = Buffer.concat([pngChunk('IDAT', Buffer.from([8, 7, 6])), pngChunk('fdAT', Buffer.from([5, 4, 3])), pngChunk('IEND', Buffer.alloc(0))]);
    const source = Buffer.concat([starting, pngChunk('tEXt', text), pngChunk('iTXt', text), pngChunk('zTXt', text), ending]);
    assert.deepEqual(stripGenerationMetadata(source, 'image/png'), Buffer.concat([starting, ending]));
    assert.throws(() => stripGenerationMetadata(source.subarray(0, -1), 'image/png'), SyntaxError);
});

function jpegSegment(type, data) {
    const segment = Buffer.concat([Buffer.from([0xff, type, 0, 0]), data]);
    segment.writeUInt16BE(data.length + 2, 2);
    return segment;
}

test('JPEG retains packed scan bytes, color profile and EXIF orientation', () => {
    const start = Buffer.from('ffd8', 'hex');
    const colorProfile = jpegSegment(0xe2, Buffer.from('ICC_PROFILE\0'));
    const sos = jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
    const scan = Buffer.from('07ff0032ffd03d', 'hex');
    const end = Buffer.from('ffd9', 'hex');
    const source = Buffer.concat([
        start, jpegSegment(0xe1, exif), colorProfile, jpegSegment(0xed, text),
        sos, scan, jpegSegment(0xfe, text), sos, scan, end,
    ]);
    const orientation = jpegSegment(0xe1, exif.subarray(0, 6 + tiff.length));
    assert.deepEqual(stripGenerationMetadata(source, 'image/jpeg'), Buffer.concat([start, orientation, colorProfile, sos, scan, sos, scan, end]));
});

function webpChunk(type, data) {
    const chunk = Buffer.alloc(8 + data.length + data.length % 2);
    chunk.write(type);
    chunk.writeUInt32LE(data.length, 4);
    data.copy(chunk, 8);
    return chunk;
}

function webp(...chunks) {
    const file = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), ...chunks]);
    file.writeUInt32LE(file.length - 8, 4);
    return file;
}

test('WebP removes generation metadata while keeping animation and ICC chunks', () => {
    const originalFlags = Buffer.from([0x2e, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const flagsWithoutXmp = Buffer.from(originalFlags);
    flagsWithoutXmp[0] = 0x2a;
    const kept = [webpChunk('ICCP', Buffer.from([0, 1, 2])), webpChunk('ANIM', Buffer.alloc(6)), webpChunk('ANMF', Buffer.alloc(21))];
    const source = webp(webpChunk('VP8X', originalFlags), ...kept, webpChunk('EXIF', exif), webpChunk('XMP ', text));
    const expected = webp(webpChunk('VP8X', flagsWithoutXmp), ...kept, webpChunk('EXIF', exif.subarray(0, 6 + tiff.length)));
    assert.deepEqual(stripGenerationMetadata(source, 'image/webp'), expected);
});

test('GIF removes comments and XMP while preserving pixels, transparency and looping', () => {
    const head = Buffer.from('47494638396101000100800000000000ffffff', 'hex');
    const looping = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0])]);
    const comment = Buffer.concat([Buffer.from([0x21, 0xfe, text.length]), text, Buffer.from([0])]);
    const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP'), Buffer.from([text.length]), text, Buffer.from([0])]);
    const frame = Buffer.from('21f90401000000002c0000000001000100000202440100', 'hex');
    const tail = Buffer.from([0x3b]);
    assert.deepEqual(stripGenerationMetadata(Buffer.concat([head, xmp, looping, frame, comment, frame, tail]), 'image/gif'), Buffer.concat([head, looping, frame, frame, tail]));
});
