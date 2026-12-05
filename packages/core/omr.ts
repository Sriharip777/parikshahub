import { createHash } from 'node:crypto';

/**
 * The simulated answer-sheet image format. A real system would run OMR on a
 * scanned image; here the "image" is a small text document with a checksum,
 * so corruption and unreadable marks can be generated and detected.
 *
 *   PHOMR1
 *   roll=<roll no>
 *   shift=<1..3>
 *   answers=<150 chars: A-D, '-' blank, '*' multiple marks, '?' unreadable>
 *   check=<first 16 hex of sha256 of the lines above>
 */
export interface SheetFace {
  rollNo: string;
  shift: number;
  answers: string;
}

export function encodeSheet(face: SheetFace): Buffer {
  const body = `PHOMR1\nroll=${face.rollNo}\nshift=${face.shift}\nanswers=${face.answers}\n`;
  const check = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return Buffer.from(`${body}check=${check}\n`);
}

export function decodeSheet(bytes: Buffer): SheetFace {
  const text = bytes.toString('utf8');
  const m = /^PHOMR1\nroll=([0-9]{4,12})\nshift=([1-3])\nanswers=([A-D\-*?]{150})\ncheck=([0-9a-f]{16})\n$/.exec(text);
  if (!m) throw new Error('unrecognised sheet image');
  const body = text.slice(0, text.indexOf('check='));
  if (createHash('sha256').update(body).digest('hex').slice(0, 16) !== m[4]) throw new Error('sheet checksum mismatch');
  return { rollNo: m[1], shift: Number(m[2]), answers: m[3] };
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
