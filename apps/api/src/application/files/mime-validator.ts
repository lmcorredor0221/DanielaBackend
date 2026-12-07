/**
 * Validador de tipo MIME real inspeccionando los bytes iniciales (magic numbers).
 * Soporta PDF, DOCX OOXML, imágenes (PNG, JPEG, GIF, WEBP) y texto plano / markdown.
 */
export interface MagicValidationResult {
  valid: boolean;
  detectedMime?: string;
  category?: 'document' | 'image' | 'text' | 'unknown';
}

export function detectMimeFromBuffer(buffer: Buffer, claimedMime: string = ''): MagicValidationResult {
  if (!buffer || buffer.length === 0) {
    return { valid: false, category: 'unknown' };
  }

  // 1. PDF: %PDF- (hex: 25 50 44 46 2d)
  if (buffer.length >= 5 && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
    return { valid: true, detectedMime: 'application/pdf', category: 'document' };
  }

  // 2. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, detectedMime: 'image/png', category: 'image' };
  }

  // 3. JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, detectedMime: 'image/jpeg', category: 'image' };
  }

  // 4. GIF: GIF87a o GIF89a (47 49 46 38)
  if (buffer.length >= 4 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return { valid: true, detectedMime: 'image/gif', category: 'image' };
  }

  // 5. WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { valid: true, detectedMime: 'image/webp', category: 'image' };
  }

  // DOCX is a ZIP/OOXML package. Require its content-type manifest and Word
  // document entry so a generic ZIP renamed to .docx is not accepted.
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b
      && [0x03,0x05,0x07].includes(buffer[2]) && [0x04,0x06,0x08].includes(buffer[3])) {
    const packageNames=buffer.toString('latin1');
    if(packageNames.includes('[Content_Types].xml')&&packageNames.includes('word/document.xml')){
      return {valid:true,detectedMime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',category:'document'};
    }
  }

  // 6. Texto / Markdown / JSON / CSV: verificar caracteres imprimibles UTF-8 o ASCII
  const sample = buffer.subarray(0, Math.min(buffer.length, 1024));
  let isAsciiOrUtf8 = true;
  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i];
    // Permitir tab, salto de línea, retorno y caracteres legibles (32 a 255 excepto nulos)
    if (byte === 0x00) {
      isAsciiOrUtf8 = false;
      break;
    }
  }

  if (isAsciiOrUtf8) {
    const claimed = (claimedMime || '').toLowerCase();
    if (claimed.includes('markdown') || claimed.includes('text/plain') || claimed.includes('csv') || claimed.includes('json')) {
      return { valid: true, detectedMime: claimed || 'text/plain', category: 'text' };
    }
    // Si no declaró MIME pero es texto
    return { valid: true, detectedMime: 'text/plain', category: 'text' };
  }

  return { valid: false, category: 'unknown' };
}
