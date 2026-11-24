/**
 * Minimal DOCX writer.
 *
 * A .docx is a ZIP of XML parts. Writing one by hand keeps the dependency tree
 * unchanged, and the output only needs what Word, LibreOffice and Google Docs
 * all accept: the content-types map, the package relationships and one document
 * part built from paragraphs and bold headings.
 *
 * Entries are STORED (compression method 0) rather than deflated. That is a
 * valid ZIP, costs a little size, and removes any chance of an inflate bug in a
 * file a user takes away.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // Control characters are not legal in XML 1.0 and make Word reject the file.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

interface ZipMember {
  name: Uint8Array;
  data: Uint8Array;
}

/** Builds a stored ZIP from name/content pairs. */
function buildZip(entries: readonly { name: string; content: string }[]): Buffer {
  const encoder = new TextEncoder();
  const members: ZipMember[] = entries.map((entry) => ({
    name: encoder.encode(entry.name),
    data: encoder.encode(entry.content),
  }));

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const member of members) {
    const checksum = crc32(member.data);

    const local = Buffer.alloc(30 + member.name.length + member.data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date (1980-01-01)
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(member.data.length, 18);
    local.writeUInt32LE(member.data.length, 22);
    local.writeUInt16LE(member.name.length, 26);
    local.writeUInt16LE(0, 28);
    Buffer.from(member.name).copy(local, 30);
    Buffer.from(member.data).copy(local, 30 + member.name.length);

    const central = Buffer.alloc(46 + member.name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(member.data.length, 20);
    central.writeUInt32LE(member.data.length, 24);
    central.writeUInt16LE(member.name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    Buffer.from(member.name).copy(central, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }

  const centralSize = centrals.reduce((total, entry) => total + entry.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, end]);
}

export interface DocxSection {
  heading?: string;
  paragraphs: readonly string[];
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELATIONSHIPS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

function paragraph(text: string, options: { bold?: boolean; sizeHalfPoints?: number } = {}): string {
  const properties = [
    options.bold === true ? '<w:b/>' : '',
    options.sizeHalfPoints !== undefined ? `<w:sz w:val="${options.sizeHalfPoints}"/>` : '',
    '<w:spacing w:after="120"/>',
  ].join('');

  return (
    `<w:p><w:pPr><w:pStyle w:val="Normal"/>${properties === '' ? '' : properties}</w:pPr>` +
    `<w:r><w:rPr>${options.bold === true ? '<w:b/>' : ''}</w:rPr>` +
    `<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
  );
}

/** Renders a titled document. Empty paragraphs are skipped. */
export function buildDocx(title: string, sections: readonly DocxSection[]): Buffer {
  const body: string[] = [paragraph(title, { bold: true, sizeHalfPoints: 32 })];

  for (const section of sections) {
    if (section.heading !== undefined && section.heading.trim() !== '') {
      body.push(paragraph(section.heading, { bold: true, sizeHalfPoints: 24 }));
    }
    for (const text of section.paragraphs) {
      if (text.trim() !== '') body.push(paragraph(text));
    }
  }

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${body.join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;

  return buildZip([
    { name: '[Content_Types].xml', content: CONTENT_TYPES },
    { name: '_rels/.rels', content: RELATIONSHIPS },
    { name: 'word/document.xml', content: document },
  ]);
}
