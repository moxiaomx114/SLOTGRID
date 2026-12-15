export function decodeUtf8(bytes: Uint8Array): string {
  let result = '';
  for (let offset = 0; offset < bytes.length;) {
    const first = bytes[offset];
    let codePoint: number;
    let length: number;
    if (first < 0x80) {
      codePoint = first;
      length = 1;
    } else if ((first & 0xe0) === 0xc0) {
      codePoint = first & 0x1f;
      length = 2;
    } else if ((first & 0xf0) === 0xe0) {
      codePoint = first & 0x0f;
      length = 3;
    } else if ((first & 0xf8) === 0xf0) {
      codePoint = first & 0x07;
      length = 4;
    } else {
      result += '\ufffd';
      offset += 1;
      continue;
    }
    if (offset + length > bytes.length) {
      result += '\ufffd';
      break;
    }
    let valid = true;
    for (let index = 1; index < length; index += 1) {
      const continuation = bytes[offset + index];
      if ((continuation & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      codePoint = (codePoint << 6) | (continuation & 0x3f);
    }
    if (!valid || (length === 2 && codePoint < 0x80) || (length === 3 && codePoint < 0x800) || (length === 4 && codePoint < 0x10000) || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      result += '\ufffd';
      offset += 1;
      continue;
    }
    result += String.fromCodePoint(codePoint);
    offset += length;
  }
  return result;
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const minimumOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= minimumOffset; offset -= 1) {
    if (readUint32(bytes, offset) === 0x06054b50) return offset;
  }
  throw new Error('Invalid XLSX ZIP: end record not found');
}

function readZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const endOffset = findEndOfCentralDirectory(bytes);
  const count = readUint16(bytes, endOffset + 10);
  const directoryOffset = readUint32(bytes, endOffset + 16);
  const entries = new Map<string, Uint8Array>();

  let offset = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (readUint32(bytes, offset) !== 0x02014b50) throw new Error('Invalid XLSX ZIP: malformed directory entry');
    const flags = readUint16(bytes, offset + 8);
    const method = readUint16(bytes, offset + 10);
    const compressedSize = readUint32(bytes, offset + 20);
    const uncompressedSize = readUint32(bytes, offset + 24);
    const nameLength = readUint16(bytes, offset + 28);
    const extraLength = readUint16(bytes, offset + 30);
    const commentLength = readUint16(bytes, offset + 32);
    const localOffset = readUint32(bytes, offset + 42);
    const name = decodeUtf8(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (flags & 1) throw new Error('Encrypted XLSX files are unsupported');
    if (readUint32(bytes, localOffset) !== 0x04034b50) throw new Error('Invalid XLSX ZIP: malformed local entry');

    const localNameLength = readUint16(bytes, localOffset + 26);
    const localExtraLength = readUint16(bytes, localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataOffset, dataOffset + compressedSize);
    const content = method === 0
      ? compressed.slice()
      : method === 8
        ? inflateRaw(compressed, uncompressedSize)
        : null;
    if (content === null) throw new Error(`Unsupported XLSX ZIP compression method ${method}`);
    entries.set(name, content);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

class BitReader {
  private bitOffset = 0;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBits(count: number): number {
    let value = 0;
    for (let bit = 0; bit < count; bit += 1) {
      const byteOffset = this.bitOffset >>> 3;
      if (byteOffset >= this.bytes.length) throw new Error('Invalid XLSX ZIP: truncated DEFLATE data');
      value |= ((this.bytes[byteOffset] >>> (this.bitOffset & 7)) & 1) << bit;
      this.bitOffset += 1;
    }
    return value;
  }

  alignToByte(): void {
    this.bitOffset = (this.bitOffset + 7) & ~7;
  }

  readAlignedBytes(count: number): Uint8Array {
    this.alignToByte();
    const start = this.bitOffset >>> 3;
    const end = start + count;
    if (end > this.bytes.length) throw new Error('Invalid XLSX ZIP: truncated stored DEFLATE block');
    this.bitOffset = end << 3;
    return this.bytes.subarray(start, end);
  }
}

type Huffman = {
  maximumLength: number;
  symbols: Map<number, number>;
};

function reverseBits(value: number, length: number): number {
  let reversed = 0;
  for (let bit = 0; bit < length; bit += 1) {
    reversed = (reversed << 1) | (value & 1);
    value >>>= 1;
  }
  return reversed;
}

function createHuffman(lengths: number[]): Huffman {
  const counts = new Array<number>(16).fill(0);
  for (const length of lengths) {
    if (length > 15) throw new Error('Invalid XLSX ZIP: invalid DEFLATE Huffman length');
    if (length > 0) counts[length] += 1;
  }
  const nextCode = new Array<number>(16).fill(0);
  let code = 0;
  for (let bits = 1; bits <= 15; bits += 1) {
    code = (code + counts[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const symbols = new Map<number, number>();
  let maximumLength = 0;
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol];
    if (length === 0) continue;
    const reversed = reverseBits(nextCode[length], length);
    symbols.set((length << 16) | reversed, symbol);
    nextCode[length] += 1;
    maximumLength = Math.max(maximumLength, length);
  }
  if (maximumLength === 0) throw new Error('Invalid XLSX ZIP: empty DEFLATE Huffman tree');
  return { maximumLength, symbols };
}

function decodeSymbol(reader: BitReader, tree: Huffman): number {
  let code = 0;
  for (let length = 1; length <= tree.maximumLength; length += 1) {
    code |= reader.readBits(1) << (length - 1);
    const symbol = tree.symbols.get((length << 16) | code);
    if (symbol !== undefined) return symbol;
  }
  throw new Error('Invalid XLSX ZIP: invalid DEFLATE Huffman code');
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function fixedTrees(): [Huffman, Huffman] {
  const literalLengths = new Array<number>(288).fill(0);
  literalLengths.fill(8, 0, 144);
  literalLengths.fill(9, 144, 256);
  literalLengths.fill(7, 256, 280);
  literalLengths.fill(8, 280, 288);
  return [createHuffman(literalLengths), createHuffman(new Array<number>(32).fill(5))];
}

function dynamicTrees(reader: BitReader): [Huffman, Huffman] {
  const literalCount = reader.readBits(5) + 257;
  const distanceCount = reader.readBits(5) + 1;
  const codeLengthCount = reader.readBits(4) + 4;
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const codeLengthLengths = new Array<number>(19).fill(0);
  for (let index = 0; index < codeLengthCount; index += 1) codeLengthLengths[order[index]] = reader.readBits(3);
  const codeLengthTree = createHuffman(codeLengthLengths);
  const allLengths: number[] = [];
  const total = literalCount + distanceCount;
  while (allLengths.length < total) {
    const symbol = decodeSymbol(reader, codeLengthTree);
    if (symbol <= 15) {
      allLengths.push(symbol);
    } else if (symbol === 16) {
      if (allLengths.length === 0) throw new Error('Invalid XLSX ZIP: invalid repeated DEFLATE code length');
      const repeat = reader.readBits(2) + 3;
      const previous = allLengths[allLengths.length - 1];
      for (let index = 0; index < repeat; index += 1) allLengths.push(previous);
    } else if (symbol === 17) {
      const repeat = reader.readBits(3) + 3;
      for (let index = 0; index < repeat; index += 1) allLengths.push(0);
    } else if (symbol === 18) {
      const repeat = reader.readBits(7) + 11;
      for (let index = 0; index < repeat; index += 1) allLengths.push(0);
    }
    if (allLengths.length > total) throw new Error('Invalid XLSX ZIP: too many DEFLATE code lengths');
  }
  return [createHuffman(allLengths.slice(0, literalCount)), createHuffman(allLengths.slice(literalCount))];
}

function inflateRaw(bytes: Uint8Array, expectedSize: number): Uint8Array {
  const reader = new BitReader(bytes);
  const output: number[] = [];
  let finalBlock = false;
  while (!finalBlock) {
    finalBlock = reader.readBits(1) === 1;
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      const header = reader.readAlignedBytes(4);
      const length = readUint16(header, 0);
      const inverseLength = readUint16(header, 2);
      if ((length ^ 0xffff) !== inverseLength) throw new Error('Invalid XLSX ZIP: invalid stored DEFLATE block length');
      for (const byte of reader.readAlignedBytes(length)) output.push(byte);
      continue;
    }
    if (blockType === 3) throw new Error('Invalid XLSX ZIP: reserved DEFLATE block type');
    const [literalTree, distanceTree] = blockType === 1 ? fixedTrees() : dynamicTrees(reader);
    while (true) {
      const symbol = decodeSymbol(reader, literalTree);
      if (symbol < 256) {
        output.push(symbol);
      } else if (symbol === 256) {
        break;
      } else {
        const lengthIndex = symbol - 257;
        if (lengthIndex < 0 || lengthIndex >= LENGTH_BASE.length) throw new Error('Invalid XLSX ZIP: invalid DEFLATE length');
        const length = LENGTH_BASE[lengthIndex] + reader.readBits(LENGTH_EXTRA[lengthIndex]);
        const distanceSymbol = decodeSymbol(reader, distanceTree);
        if (distanceSymbol >= DISTANCE_BASE.length) throw new Error('Invalid XLSX ZIP: invalid DEFLATE distance');
        const distance = DISTANCE_BASE[distanceSymbol] + reader.readBits(DISTANCE_EXTRA[distanceSymbol]);
        if (distance > output.length) throw new Error('Invalid XLSX ZIP: DEFLATE distance exceeds output');
        for (let index = 0; index < length; index += 1) output.push(output[output.length - distance]);
      }
      if (output.length > expectedSize) throw new Error('Invalid XLSX ZIP: inflated data exceeds declared size');
    }
  }
  if (output.length !== expectedSize) throw new Error('Invalid XLSX ZIP: inflated size does not match directory');
  return Uint8Array.from(output);
}

function attribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(["'])(.*?)\\1`).exec(tag)?.[2];
}

function elements(xml: string, localName: string): RegExpMatchArray[] {
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<((?:[\\w.-]+:)?${escaped})(?=[\\s>])([^>]*)(?<!/)>([\\s\\S]*?)<\\/\\1\\s*>`, 'g');
  return [...xml.matchAll(pattern)];
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, encoded: string) => {
    if (encoded[0] !== '#') {
      return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[encoded.toLocaleLowerCase()] ?? entity;
    }
    const codePoint = encoded[1]?.toLocaleLowerCase() === 'x' ? Number.parseInt(encoded.slice(2), 16) : Number.parseInt(encoded.slice(1), 10);
    return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  });
}

function textElements(xml: string): string {
  return elements(xml, 't').map((match) => decodeXmlText(match[3])).join('');
}

function columnIndex(reference: string): { row: number; column: number } | null {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(reference);
  if (!match) return null;
  let column = 0;
  for (const letter of match[1]) column = (column * 26) + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (!Number.isSafeInteger(row) || row > 1_048_576 || column > 16_384) return null;
  return { row, column };
}

function readSharedStrings(files: Map<string, Uint8Array>): string[] {
  const sharedStringsBytes = files.get('xl/sharedStrings.xml');
  const stringsXml = sharedStringsBytes ? decodeUtf8(sharedStringsBytes) : '';
  return elements(stringsXml, 'si').map((match) => textElements(match[3]));
}

function readWorksheetCells(sheetXml: string, sharedStrings: string[]) {
  const cells: { row: number; column: number; reference: string; value: string }[] = [];
  const data = elements(sheetXml, 'sheetData')[0]?.[3] ?? sheetXml;
  for (const cell of elements(data, 'c')) {
    const reference = attribute(cell[2], 'r');
    if (!reference) continue;
    const position = columnIndex(reference);
    if (!position) continue;
    const type = attribute(cell[2], 't');
    const body = cell[3];
    let value = '';
    if (type === 'inlineStr') {
      const inline = elements(body, 'is')[0];
      value = inline ? textElements(inline[3]) : '';
    } else {
      const valueElement = elements(body, 'v')[0];
      const rawValue = valueElement ? decodeXmlText(valueElement[3]) : '';
      value = type === 's' ? (rawValue ? sharedStrings[Number(rawValue)] ?? '' : '') : rawValue;
    }
    cells.push({ ...position, reference, value });
  }
  return cells;
}

function openingTags(xml: string, name: string): RegExpStringIterator<RegExpMatchArray> {
  return xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${name}(?=[\\s/>])([^>]*)>`, 'g'));
}

function worksheetParts(files: Map<string, Uint8Array>): { name: string; bytes: Uint8Array }[] {
  const workbook = files.get('xl/workbook.xml');
  const relations = files.get('xl/_rels/workbook.xml.rels');
  const sheets = [];
  if (workbook && relations) {
    const targets = new Map<string, string>();
    for (const [, tag] of openingTags(decodeUtf8(relations), 'Relationship')) {
      const id = attribute(tag, 'Id');
      const target = attribute(tag, 'Target');
      const type = attribute(tag, 'Type');
      if (!id || !target || (type && !type.endsWith('/worksheet')) || attribute(tag, 'TargetMode') === 'External') continue;
      const path = decodeXmlText(target);
      const parts: string[] = [];
      for (const part of (path.startsWith('/') ? path : `xl/${path}`).split('/')) {
        if (part === '..') parts.pop();
        else if (part && part !== '.') parts.push(part);
      }
      targets.set(id, parts.join('/'));
    }
    for (const [, tag] of openingTags(decodeUtf8(workbook), 'sheet')) {
      const path = targets.get(attribute(tag, 'r:id') ?? '');
      const bytes = path && files.get(path);
      if (bytes) sheets.push({ name: decodeXmlText(attribute(tag, 'name') ?? `Sheet${sheets.length + 1}`), bytes });
    }
  }
  if (sheets.length) return sheets;
  return [...files.keys()].filter((path) => /^xl\/worksheets\/[^/]+\.xml$/i.test(path))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((path) => ({ name: path.slice('xl/worksheets/'.length, -4), bytes: files.get(path)! }));
}

export function* extractXlsxWorksheetLines(bytes: Uint8Array): Generator<string> {
  const files = readZipEntries(bytes);
  const sheets = worksheetParts(files);
  if (!sheets.length) throw new Error('XLSX 文件中没有可读取的工作表。');
  const sharedStrings = readSharedStrings(files);
  for (const [index, sheet] of sheets.entries()) {
    if (index) yield '';
    yield `### Sheet: ${sheet.name.replace(/[\t\r\n]+/g, ' ')}`;
    const xml = decodeUtf8(sheet.bytes);
    const merged = Array.from(openingTags(xml, 'mergeCell'), ([, tag]) => attribute(tag, 'ref'))
      .filter((ref) => ref && /^[A-Z]+\d+:[A-Z]+\d+$/.test(ref));
    if (merged.length) yield `Merged: ${merged.join(', ')}`;
    const cells = readWorksheetCells(xml, sharedStrings).filter((cell) => cell.value.trim())
      .sort((a, b) => a.row - b.row || a.column - b.column);
    let row = 0;
    let line = '';
    for (const cell of cells) {
      if (cell.row !== row) {
        if (line) yield line;
        row = cell.row;
        line = String(row);
      }
      const column = cell.reference.replace(/\d+$/, '');
      line += `\t${column}:${cell.value.trim().replace(/\r\n?|\n/g, '\\n').replace(/\t/g, ' ')}`;
    }
    if (line) yield line;
  }
}

export function extractRowsFromXlsxBytes(bytes: Uint8Array): string[][] {
  const files = readZipEntries(bytes);
  const sheetBytes = files.get('xl/worksheets/sheet1.xml') ?? worksheetParts(files)[0]?.bytes;
  if (!sheetBytes) throw new Error('XLSX workbook has no first worksheet');
  const cells = readWorksheetCells(decodeUtf8(sheetBytes), readSharedStrings(files));
  let maximumRow = 0;
  let maximumColumn = 0;
  for (const cell of cells) {
    maximumRow = Math.max(maximumRow, cell.row);
    maximumColumn = Math.max(maximumColumn, cell.column);
  }

  if (maximumRow === 0 || maximumColumn === 0) return [];
  if (maximumRow * maximumColumn > 2_000_000) throw new Error('工作表范围过大，无法使用本地表格规则解析。');
  const rows = Array.from({ length: maximumRow }, () => new Array<string>(maximumColumn).fill(''));
  for (const cell of cells) rows[cell.row - 1][cell.column - 1] = cell.value;
  return rows;
}

function escapeCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function convertXlsxBytesToCsvText(bytes: Uint8Array): string {
  return extractRowsFromXlsxBytes(bytes).map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}
