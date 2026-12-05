import QRCode from 'qrcode';

/**
 * A small, dependency-free PDF writer for admit cards: text lines, boxes and
 * a QR code drawn as filled squares. Enough for a one-page card, and fast
 * (no headless browser) for bulk generation.
 */
export interface CardContent {
  title: string;
  lines: [string, string][];
  qrText: string;
  footer: string;
  photoLabel: string;
}

const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');

export function renderAdmitCardPdf(c: CardContent): Buffer {
  const ops: string[] = [];
  const text = (x: number, y: number, size: number, s: string, bold = false) =>
    ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${esc(s)}) Tj ET`);

  // frame and header band
  ops.push('0.12 0.30 0.55 rg 40 760 515 50 re f 0 0 0 rg');
  ops.push('1 1 1 rg');
  text(56, 780, 18, c.title, true);
  ops.push('0 0 0 rg');
  ops.push('0.6 w 40 400 515 410 re S');

  // details
  let y = 720;
  for (const [k, v] of c.lines) {
    text(56, y, 10, k);
    text(200, y, 12, v, true);
    y -= 26;
  }

  // photo box
  ops.push('0.85 0.85 0.85 rg 430 600 100 120 re f 0 0 0 rg 430 600 100 120 re S');
  text(447, 655, 9, c.photoLabel);

  // QR code, bottom right
  const qr = QRCode.create(c.qrText, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const cell = Math.max(1, Math.floor(140 / n));
  const ox = 400;
  const oy = 420;
  for (let r = 0; r < n; r++) {
    for (let col = 0; col < n; col++) {
      if (qr.modules.get(r, col)) ops.push(`${ox + col * cell} ${oy + (n - 1 - r) * cell} ${cell} ${cell} re`);
    }
  }
  ops.push('f');
  text(56, 440, 8, c.footer);
  text(56, 425, 8, c.qrText);

  const stream = ops.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
