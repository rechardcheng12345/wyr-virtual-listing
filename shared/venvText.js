export const PART_BEGIN = 'BEGIN VENV2';
export const PART_END = '-----END VENV2-----';
export const DEFAULT_PART_CHARS = 50000;

const BASE = 0x4e00;
const BITS = 14;
const TAIL = '=';

export class VenvTextError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'VenvTextError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function encode16384(bytes) {
  const out = [];
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    accBits += 8;
    if (accBits >= BITS) {
      accBits -= BITS;
      out.push(String.fromCharCode(BASE + ((acc >>> accBits) & 0x3fff)));
      acc &= (1 << accBits) - 1;
    }
  }
  let tail = '';
  if (accBits > 0) {
    const pad = BITS - accBits;
    out.push(String.fromCharCode(BASE + ((acc << pad) & 0x3fff)));
    if (pad >= 8) tail = TAIL;
  }
  return out.join('') + tail;
}

export function decode16384(text) {
  let src = text.replace(/\s+/g, '');
  let dropLast = false;
  if (src.endsWith(TAIL)) {
    dropLast = true;
    src = src.slice(0, -1);
  }
  const total = Math.floor((src.length * BITS) / 8);
  const out = new Uint8Array(total);
  let acc = 0;
  let accBits = 0;
  let o = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src.charCodeAt(i) - BASE;
    if (v < 0 || v > 0x3fff) {
      throw new VenvTextError('DAMAGED', 'Text is damaged (unexpected character). Copy it again.');
    }
    acc = (acc << BITS) | v;
    accBits += BITS;
    while (accBits >= 8 && o < total) {
      accBits -= 8;
      out[o++] = (acc >>> accBits) & 0xff;
    }
    acc &= (1 << accBits) - 1;
  }
  return dropLast ? out.subarray(0, total - 1) : out;
}

let crcTable;
export function crc32hex(str) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    crc = crcTable[(crc ^ (code & 0xff)) & 0xff] ^ (crc >>> 8);
    crc = crcTable[(crc ^ (code >>> 8)) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

export function bytesToParts(bytes, { setId, partChars = DEFAULT_PART_CHARS } = {}) {
  if (!/^[0-9a-f]{8}$/.test(setId ?? '')) throw new Error('setId must be 8 lowercase hex characters');
  const encoded = encode16384(bytes);
  const size = partChars > 0 ? partChars : encoded.length || 1;
  const chunks = [];
  for (let i = 0; i < encoded.length; i += size) chunks.push(encoded.slice(i, i + size));
  if (chunks.length === 0) chunks.push('');
  return chunks.map(
    (chunk, i) => `-----${PART_BEGIN} ${i + 1}/${chunks.length} ${setId} ${crc32hex(chunk)}-----\r\n${chunk}\r\n${PART_END}`
  );
}

const PART_RE = /-----\s*BEGIN\s+VENV2\s+(\d+)\s*\/\s*(\d+)\s+([0-9a-fA-F]{8})\s+([0-9a-fA-F]{8})\s*-----([\s\S]*?)-----\s*END\s+VENV2\s*-----/g;

export function hasParts(text) {
  return /-----\s*BEGIN\s+VENV2\s/.test(String(text ?? ''));
}

export function findParts(text) {
  const parts = [];
  for (const m of String(text ?? '').matchAll(PART_RE)) {
    const body = m[5].replace(/\s+/g, '');
    const index = Number(m[1]);
    const total = Number(m[2]);
    const setId = m[3].toLowerCase();
    if (index < 1 || total < 1 || index > total) {
      throw new VenvTextError('DAMAGED', `Part header "${index}/${total}" is invalid. Copy it again.`);
    }
    if (crc32hex(body) !== m[4].toLowerCase()) {
      throw new VenvTextError('DAMAGED', `Part ${index}/${total} is damaged or incomplete. Copy that part again.`, { index, total, setId });
    }
    parts.push({ index, total, setId, body });
  }
  if (parts.length === 0 && hasParts(text)) {
    throw new VenvTextError('INCOMPLETE', 'A part is incomplete (its END line is missing). Copy it again.');
  }
  return parts;
}

export function collectParts(parts, existing = new Map()) {
  const sets = existing;
  for (const p of parts) {
    let set = sets.get(p.setId);
    if (!set) {
      set = { setId: p.setId, total: p.total, bodies: new Map() };
      sets.set(p.setId, set);
    }
    if (set.total !== p.total) {
      throw new VenvTextError('MIXED', `Part ${p.index} says ${p.total} parts, but earlier parts said ${set.total}.`);
    }
    set.bodies.set(p.index, p.body);
  }
  return sets;
}

export function missingParts(set) {
  const missing = [];
  for (let i = 1; i <= set.total; i++) if (!set.bodies.has(i)) missing.push(i);
  return missing;
}

export function assembleSet(set) {
  const missing = missingParts(set);
  if (missing.length) {
    throw new VenvTextError('MISSING', `Missing part${missing.length > 1 ? 's' : ''} ${missing.join(', ')} of ${set.total}.`, {
      missing,
      total: set.total,
    });
  }
  let joined = '';
  for (let i = 1; i <= set.total; i++) joined += set.bodies.get(i);
  return decode16384(joined);
}

export function partsTextToBytes(text) {
  const sets = collectParts(findParts(text));
  if (sets.size === 0) throw new VenvTextError('NOT_FOUND', 'No Virtual Env text found.');
  if (sets.size > 1) throw new VenvTextError('MIXED', 'The text contains parts from more than one file. Use one file at a time.');
  const [set] = sets.values();
  return { bytes: assembleSet(set), setId: set.setId, total: set.total };
}
