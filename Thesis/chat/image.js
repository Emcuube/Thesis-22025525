const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 8192;
const MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function invalid(message) {
  return Object.assign(new Error(message), {status: 400, code: 'invalid_image'});
}

function pngSize(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  let offset = 8, ended = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (offset + length + 12 > bytes.length) return null;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    // Animated input has several images with a potentially much larger decode.
    if (kind === 'acTL') return null;
    if (kind === 'IEND') {
      if (length !== 0 || offset + 12 !== bytes.length) return null;
      ended = true; break;
    }
    offset += length + 12;
  }
  return ended ? {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)} : null;
}

function jpegSize(bytes) {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null;
  let offset = 2;
  while (offset < bytes.length - 2) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) return null;
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) return null;
      return {width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3)};
    }
    offset += length;
  }
  return null;
}

function webpSize(bytes) {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) return null;
  const kind = bytes.toString('ascii', 12, 16);
  const chunkSize = bytes.readUInt32LE(16);
  if (chunkSize + 20 > bytes.length) return null;
  if (kind === 'VP8X' && chunkSize === 10 && !(bytes[20] & 2)) {
    return {width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1};
  }
  if (kind === 'VP8 ' && chunkSize >= 10 && bytes.subarray(23, 26).equals(Buffer.from('9d012a', 'hex'))) {
    return {width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff};
  }
  if (kind === 'VP8L' && chunkSize >= 5 && bytes[20] === 0x2f) {
    return {width: 1 + (bytes.readUInt32LE(21) & 0x3fff), height: 1 + (bytes.readUInt32LE(21) >>> 14 & 0x3fff)};
  }
  return null;
}

function validateImage(image) {
  if (!image || typeof image !== 'object' || Array.isArray(image) || !MIME_TYPES.has(image.mime_type)) {
    throw invalid('Chọn một ảnh JPG, PNG hoặc WebP. Ảnh động chưa được hỗ trợ.');
  }
  const data = image.data;
  if (typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
      data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw invalid('Ảnh không hợp lệ hoặc vượt quá 4 MB. Vui lòng chọn lại ảnh.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== data) throw invalid('Ảnh không hợp lệ hoặc vượt quá 4 MB.');
  const size = {'image/png': pngSize, 'image/jpeg': jpegSize, 'image/webp': webpSize}[image.mime_type](bytes);
  if (!size || !size.width || !size.height) throw invalid('Nội dung ảnh không khớp định dạng hoặc ảnh bị hỏng. Hãy xuất lại thành JPG/PNG.');
  if (size.width > MAX_IMAGE_DIMENSION || size.height > MAX_IMAGE_DIMENSION || size.width * size.height > MAX_IMAGE_PIXELS) {
    throw invalid('Kích thước ảnh quá lớn. Vui lòng thu nhỏ ảnh trước khi gửi (tối đa 16 triệu điểm ảnh).');
  }
  return {data, mime_type: image.mime_type, width: size.width, height: size.height, bytes: bytes.length};
}

module.exports = {validateImage, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, MAX_IMAGE_DIMENSION};
