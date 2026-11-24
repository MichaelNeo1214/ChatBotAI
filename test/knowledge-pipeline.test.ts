import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ExtractionError,
  MAX_UPLOAD_BYTES,
  SUPPORTED_EXTENSIONS,
  defaultMalwareScanner,
  extractText,
  scanUpload,
  validateUpload,
} from '../src/services/files/extract.ts';
import { chunkPages } from '../src/services/knowledge/chunk.ts';
import {
  HASH_EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  hashEmbedding,
  hashingEmbeddingClient,
  normaliseVector,
  tokenize,
} from '../src/services/knowledge/embeddings.ts';
import { searchChunks, type IndexedChunk } from '../src/services/knowledge/search.ts';
import { buildGroundedContext, citedNumbers, citationsUsedInAnswer } from '../src/services/knowledge/rag.ts';
import { exportTranscript } from '../src/services/transcript.ts';

/**
 * Slice 2.1 — document pipeline.
 *
 * Covers the three stages that make grounded answers possible: validating the
 * upload, extracting citable text out of each supported format, and ranking
 * chunks so a citation can name the page it came from.
 */

const encoder = new TextEncoder();
const bytesOf = (text: string): Uint8Array => encoder.encode(text);

/** A store-only ZIP, enough to build .docx/.pptx/.xlsx fixtures by hand. */
function zipStore(files: Record<string, string>): Uint8Array {
  const u16 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff];
  const u32 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);

    const local = Buffer.from(
      new Uint8Array([
        0x50, 0x4b, 0x03, 0x04,
        ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0), ...u32(data.length), ...u32(data.length),
        ...u16(nameBytes.length), ...u16(0),
        ...nameBytes, ...data,
      ]),
    );

    const central = Buffer.from(
      new Uint8Array([
        0x50, 0x4b, 0x01, 0x02,
        ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0), ...u32(data.length), ...u32(data.length),
        ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0), ...u32(offset),
        ...nameBytes,
      ]),
    );

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }

  const centralSize = centrals.reduce((total, entry) => total + entry.length, 0);
  const eocd = Buffer.from(
    new Uint8Array([
      0x50, 0x4b, 0x05, 0x06,
      ...u16(0), ...u16(0), ...u16(centrals.length), ...u16(centrals.length),
      ...u32(centralSize), ...u32(offset), ...u16(0),
    ]),
  );

  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

function detected(filename: string, mimeType?: string) {
  const result = validateUpload({ filename, mimeType, sizeBytes: 100 });
  assert.equal(result.ok, true, `expected ${filename} to validate`);
  if (!result.ok) throw new Error('unreachable');
  return result.file;
}

describe('upload validation', () => {
  it('accepts every advertised extension', () => {
    for (const extension of SUPPORTED_EXTENSIONS) {
      const result = validateUpload({ filename: `file.${extension}`, sizeBytes: 10 });
      assert.equal(result.ok, true, `.${extension} should be accepted`);
    }
  });

  it('rejects an unsupported type and names what is supported', () => {
    const result = validateUpload({ filename: 'setup.exe', sizeBytes: 10 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'unsupported_type');
    assert.match(result.error, /docx/);
  });

  it('rejects a MIME type that does not belong to the extension', () => {
    // A PDF uploaded as text/html would be rendered as a page by some hosts.
    const result = validateUpload({ filename: 'report.pdf', mimeType: 'text/html', sizeBytes: 10 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'mime_mismatch');
  });

  it('accepts a browser-declared MIME that matches', () => {
    const result = validateUpload({
      filename: 'notes.md',
      mimeType: 'text/markdown; charset=utf-8',
      sizeBytes: 10,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.file.family, 'text');
    assert.equal(result.file.declaredMime, 'text/markdown');
  });

  it('enforces the size ceiling from the actual byte count', () => {
    const result = validateUpload({ filename: 'big.txt', sizeBytes: MAX_UPLOAD_BYTES + 1 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'file_too_large');
  });

  it('rejects an empty file and a file without an extension', () => {
    const empty = validateUpload({ filename: 'a.txt', sizeBytes: 0 });
    assert.equal(empty.ok, false);
    const extensionless = validateUpload({ filename: 'README', sizeBytes: 12 });
    assert.equal(extensionless.ok, false);
  });
});

describe('malware scan hook', () => {
  // Split so this source file is not itself an EICAR test file.
  const eicar = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR', '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join('');

  it('refuses the EICAR test signature in a text upload', async () => {
    const verdict = await scanUpload({ filename: 'sample.txt', extension: 'txt', bytes: bytesOf(eicar) });
    assert.equal(verdict.clean, false);
  });

  it('passes an ordinary text file through', async () => {
    const verdict = await scanUpload({ filename: 'notes.txt', extension: 'txt', bytes: bytesOf('hello world') });
    assert.equal(verdict.clean, true);
  });

  it('refuses an executable header inside a document upload', async () => {
    const verdict = await defaultMalwareScanner({
      filename: 'invoice.pdf',
      extension: 'pdf',
      bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]),
    });
    assert.equal(verdict.clean, false);
  });

  it('never treats a failing scanner as clean', async () => {
    const verdict = await scanUpload(
      { filename: 'notes.txt', extension: 'txt', bytes: bytesOf('hello') },
      () => {
        throw new Error('scanner offline');
      },
    );
    assert.equal(verdict.clean, false);
    assert.match(verdict.reason ?? '', /could not be completed/);
  });
});

describe('text extraction', () => {
  it('reads plain text and strips the BOM', async () => {
    const file = detected('notes.md');
    const result = await extractText(file, bytesOf('\uFEFF# Title\n\nBody text.'));

    assert.equal(result.hasTextLayer, true);
    assert.equal(result.pages.length, 1);
    assert.match(result.pages[0]?.text ?? '', /^# Title/);
  });

  it('pretty-prints JSON and keeps invalid JSON as text', async () => {
    const pretty = await extractText(detected('data.json'), bytesOf('{"a":1}'));
    assert.match(pretty.text, /\n {2}"a": 1/);

    const broken = await extractText(detected('data.json'), bytesOf('{oops'));
    assert.ok(broken.notes.includes('invalid_json_kept_as_text'));
    assert.equal(broken.text, '{oops');
  });

  it('reads CSV and source code as text', async () => {
    const csv = await extractText(detected('rows.csv'), bytesOf('name,age\nAda,36\n'));
    assert.match(csv.text, /Ada,36/);

    const code = await extractText(detected('main.ts'), bytesOf('export const answer = 42;'));
    assert.match(code.text, /answer = 42/);
  });

  it('extracts DOCX paragraphs with page breaks', async () => {
    const docx = zipStore({
      'word/document.xml':
        '<w:document><w:body>' +
        '<w:p><w:r><w:t>Introduction</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>First page body.</w:t></w:r></w:p>' +
        '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' +
        '<w:p><w:r><w:t>Second page body.</w:t></w:r></w:p>' +
        '</w:body></w:document>',
    });

    const result = await extractText(detected('plan.docx'), docx);
    assert.equal(result.pages.length, 2);
    assert.match(result.pages[0]?.text ?? '', /First page body/);
    assert.match(result.pages[1]?.text ?? '', /Second page body/);
  });

  it('extracts PPTX slides in order', async () => {
    const pptx = zipStore({
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:t>Agenda</a:t></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:t>Budget</a:t></a:p></p:sld>',
    });

    const result = await extractText(detected('deck.pptx'), pptx);
    assert.equal(result.pages.length, 2);
    assert.equal(result.pages[0]?.label, 'Slide 1');
    assert.match(result.pages[1]?.text ?? '', /Budget/);
  });

  it('extracts XLSX sheets, resolving shared strings', async () => {
    const xlsx = zipStore({
      'xl/sharedStrings.xml':
        '<sst><si><t>Region</t></si><si><t>Revenue</t></si><si><t>EMEA</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>' +
        '<row r="2"><c t="s"><v>2</v></c><c><v>1200</v></c></row>' +
        '</sheetData></worksheet>',
    });

    const result = await extractText(detected('figures.xlsx'), xlsx);
    assert.equal(result.pages.length, 1);
    assert.match(result.pages[0]?.text ?? '', /Region \| Revenue/);
    assert.match(result.pages[0]?.text ?? '', /EMEA \| 1200/);
  });

  it('reports a corrupt Office archive instead of throwing a raw zip error', async () => {
    await assert.rejects(
      () => extractText(detected('broken.docx'), bytesOf('not a zip at all')),
      (error: unknown) => error instanceof ExtractionError,
    );
  });

  it('extracts PDF text page by page', async () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      id: `m${index}`,
      parent_message_id: index === 0 ? null : `m${index - 1}`,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Message number ${index} about quarterly revenue planning and the retention budget.`,
      status: 'completed' as const,
      model_identifier: 'mock-model',
      created_at: '2026-01-01T00:00:00.000Z',
    }));

    const exported = exportTranscript('pdf', {
      title: 'Quarterly review',
      createdAt: '2026-01-01T00:00:00.000Z',
      messages,
    });

    const bytes = typeof exported.body === 'string' ? Buffer.from(exported.body, 'latin1') : exported.body;
    const result = await extractText(detected('review.pdf', 'application/pdf'), new Uint8Array(bytes));

    assert.equal(result.hasTextLayer, true);
    assert.ok(result.pages.length >= 2, 'a long transcript should span several pages');
    assert.match(result.pages[0]?.text ?? '', /Quarterly review/);
    assert.equal(result.pages[0]?.label, 'Page 1');
  });

  it('reports the absence of a text layer for images, audio and video', async () => {
    for (const [filename, mimeType] of [
      ['shot.png', 'image/png'],
      ['call.mp3', 'audio/mpeg'],
      ['clip.mp4', 'video/mp4'],
    ] as const) {
      const result = await extractText(detected(filename, mimeType), new Uint8Array([1, 2, 3]));
      assert.equal(result.hasTextLayer, false);
      assert.ok(result.notes.length > 0);
      assert.equal(result.text, '');
    }
  });
});

describe('chunking', () => {
  const page = (number: number, text: string) => ({ page: number, label: `Page ${number}`, text });

  it('never lets a chunk span two pages', () => {
    const chunks = chunkPages([page(1, 'alpha '.repeat(60)), page(2, 'beta '.repeat(60))], {
      maxChars: 400,
      overlapChars: 0,
    });

    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(!(chunk.content.includes('alpha') && chunk.content.includes('beta')), 'a chunk must stay on one page');
    }
    assert.ok(chunks.some((chunk) => chunk.page === 2));
  });

  it('keeps chunks under the size limit and carries overlap', () => {
    const text = Array.from({ length: 20 }, (_, index) => `Paragraph ${index} ${'content '.repeat(12)}`).join('\n\n');
    const chunks = chunkPages([page(1, text)], { maxChars: 500, overlapChars: 120 });

    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.content.length <= 560, `chunk too long: ${chunk.content.length}`);
    }
    // The tail of one chunk reappears at the head of the next.
    const firstTail = chunks[0]!.content.slice(-60).trim();
    assert.ok(chunks[1]!.content.includes(firstTail));
  });

  it('records the heading a chunk sits under', () => {
    const text = `# Overview\n\n${'Intro paragraph text. '.repeat(14)}\n\n## Budget\n\n${'Money details here. '.repeat(14)}`;
    const chunks = chunkPages([page(1, text)], { maxChars: 200, overlapChars: 0 });

    assert.ok(chunks.length >= 3);
    assert.ok(chunks.some((chunk) => chunk.section === 'Overview'), 'the intro sits under Overview');
    assert.ok(chunks.some((chunk) => chunk.section === 'Budget'), 'the body sits under Budget');
  });

  it('numbers chunks contiguously', () => {
    const chunks = chunkPages([page(1, 'one'), page(2, 'two'), page(3, '')], { maxChars: 200 });
    assert.deepEqual(
      chunks.map((chunk) => chunk.index),
      chunks.map((_, index) => index),
    );
  });
});

describe('embeddings', () => {
  it('is deterministic and unit length', () => {
    const first = hashEmbedding('retention budget planning');
    const second = hashEmbedding('retention budget planning');

    assert.deepEqual(first, second);
    assert.equal(first.length, HASH_EMBEDDING_DIMENSIONS);
    assert.ok(Math.abs(cosineSimilarity(first, second) - 1) < 1e-9);
  });

  it('ranks a related text above an unrelated one', () => {
    const query = hashEmbedding('quarterly revenue forecast');
    const related = hashEmbedding('the forecast for quarterly revenue was revised');
    const unrelated = hashEmbedding('how do i bake sourdough bread at home');

    assert.ok(cosineSimilarity(query, related) > cosineSimilarity(query, unrelated));
  });

  it('keeps an empty text as a zero vector', () => {
    assert.ok(hashEmbedding('').every((value) => value === 0));
    assert.deepEqual(normaliseVector([0, 0]), [0, 0]);
  });

  it('drops stop words when tokenising', () => {
    assert.deepEqual(tokenize('The cat and the hat'), ['cat', 'hat']);
  });

  it('embeds a batch through the hashing client', async () => {
    const client = hashingEmbeddingClient();
    const vectors = await client.embed(['alpha', 'beta']);
    assert.equal(vectors.length, 2);
    assert.deepEqual(vectors[0], hashEmbedding('alpha'));
  });
});

describe('retrieval', () => {
  const chunk = (id: string, content: string, extra: Partial<IndexedChunk> = {}): IndexedChunk => ({
    id,
    documentId: extra.documentId ?? 'doc-1',
    knowledgeBaseId: extra.knowledgeBaseId ?? 'kb-1',
    documentName: extra.documentName ?? 'handbook.pdf',
    page: extra.page ?? 1,
    pageLabel: extra.pageLabel ?? 'Page 1',
    section: extra.section ?? null,
    content,
    embedding: hashEmbedding(content),
    metadata: extra.metadata ?? {},
  });

  const corpus: IndexedChunk[] = [
    chunk('a', 'The refund window is thirty days from delivery.', { page: 2, pageLabel: 'Page 2', section: 'Refunds' }),
    chunk('b', 'Our support desk answers within one business day.', { page: 3, pageLabel: 'Page 3' }),
    chunk('c', 'Shipping is free above fifty euros.', { page: 3, pageLabel: 'Page 3', metadata: { tags: 'pricing,shipping' } }),
    chunk('d', 'Refund requests over sixty days require a manager.', {
      page: 4,
      pageLabel: 'Page 4',
      documentId: 'doc-2',
      documentName: 'policy.docx',
    }),
  ];

  const search = (query: string, options: Partial<Parameters<typeof searchChunks>[0]> = {}) =>
    searchChunks({ query, queryEmbedding: hashEmbedding(query), chunks: corpus, limit: 5, minScore: 0, ...options });

  it('puts the on-topic chunk first', () => {
    const results = search('how long is the refund window?');
    assert.equal(results[0]?.chunk.id, 'a');
  });

  it('filters by page', () => {
    const results = search('refund', { filter: { page: 4 } });
    assert.deepEqual(
      results.map((entry) => entry.chunk.id),
      ['d'],
    );
  });

  it('filters by knowledge base and document', () => {
    assert.equal(search('refund', { filter: { knowledgeBaseId: 'other' } }).length, 0);
    assert.deepEqual(
      search('refund', { filter: { documentIds: ['doc-2'] } }).map((entry) => entry.chunk.id),
      ['d'],
    );
  });

  it('requires every requested tag', () => {
    assert.deepEqual(
      search('shipping', { filter: { tags: ['shipping'] } }).map((entry) => entry.chunk.id),
      ['c'],
    );
    assert.equal(search('shipping', { filter: { tags: ['shipping', 'enterprise'] } }).length, 0);
  });

  it('returns nothing when the score floor is not met', () => {
    assert.equal(search('completely unrelated zebra topic', { minScore: 0.99 }).length, 0);
  });

  it('can fall back to the best available chunk', () => {
    assert.ok(search('completely unrelated zebra topic', { minScore: 0.99, fallbackToTop: true }).length > 0);
  });
});

describe('grounded context', () => {
  const retrieved = searchChunks({
    query: 'refund window',
    queryEmbedding: hashEmbedding('refund window'),
    chunks: [
      {
        id: 'chunk-1',
        documentId: 'doc-1',
        knowledgeBaseId: 'kb-1',
        documentName: 'handbook.pdf',
        page: 2,
        pageLabel: 'Page 2',
        section: 'Refunds',
        content: 'The refund window is thirty days from delivery.',
        embedding: hashEmbedding('The refund window is thirty days from delivery.'),
        metadata: {},
      },
    ],
    minScore: 0,
  });

  it('numbers the sources and asks for citations', () => {
    const context = buildGroundedContext({ question: 'How long is the refund window?', retrieved });

    assert.equal(context.citations.length, 1);
    assert.equal(context.citations[0]?.n, 1);
    assert.match(context.prompt, /\[1\] handbook\.pdf — Page 2 › Refunds/);
    assert.match(context.prompt, /Cite the source of every factual statement/);
    assert.match(context.prompt, /Question: How long is the refund window\?/);
  });

  it('says so when nothing was retrieved', () => {
    const context = buildGroundedContext({ question: 'Anything?', retrieved: [] });
    assert.deepEqual(context.citations, []);
    assert.match(context.prompt, /No document sources were retrieved/);
  });

  it('drops sources that do not fit the budget, keeping the best first', () => {
    const many = Array.from({ length: 6 }, (_, index) => ({
      ...retrieved[0]!,
      chunk: { ...retrieved[0]!.chunk, id: `chunk-${index}`, content: 'x'.repeat(500) },
    }));

    const context = buildGroundedContext({ question: 'q', retrieved: many, maxChars: 800 });
    assert.ok(context.citations.length >= 1);
    assert.ok(context.citations.length < many.length);
    assert.equal(context.citations[0]?.chunkId, 'chunk-0');
  });

  it('reports only the citations the answer used', () => {
    const context = buildGroundedContext({ question: 'q', retrieved });
    const answer = 'Thirty days [1]. A manager is needed later [9].';

    assert.deepEqual(citedNumbers(answer), [1, 9]);
    const used = citationsUsedInAnswer(answer, context.citations);
    assert.deepEqual(
      used.map((citation) => citation.n),
      [1],
      'an out-of-range marker must not become a citation',
    );
  });
});
