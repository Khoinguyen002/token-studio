import JSZip from "jszip";

export interface ParsedSheetCell {
  value: string;
  rowSpan?: number;
  colSpan?: number;
  skipped?: boolean;
}

export interface ParsedSheet {
  name: string;
  rows: ParsedSheetCell[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export interface ParsedWorkbook {
  sheets: ParsedSheet[];
}

export const DEFAULT_MAX_PREVIEW_ROWS = 2000;
export const DEFAULT_MAX_PREVIEW_COLS = 80;

interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : full;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : full;
        }
        return full;
      }
    }
  });
}

function parseXmlAttrs(rawAttrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrText)) !== null) {
    const key = m[1]!;
    const rawVal = m[2] ?? m[3] ?? "";
    const decoded = decodeXmlEntities(rawVal);
    attrs[key] = decoded;
    const colon = key.indexOf(":");
    if (colon >= 0) {
      const local = key.slice(colon + 1);
      if (!(local in attrs)) {
        attrs[local] = decoded;
      }
    }
  }
  return attrs;
}

/** Lightweight DOM-free XML parser supporting OpenXML tags, namespaces, attributes, CDATA & entities. */
export function parseXmlTree(xml: string): XmlNode | null {
  const root: XmlNode = {
    tag: "#root",
    localName: "#root",
    attrs: {},
    children: [],
    text: "",
  };
  const stack: XmlNode[] = [root];
  const len = xml.length;
  let i = 0;

  const appendText = (chunk: string) => {
    const top = stack[stack.length - 1];
    if (top) top.text += chunk;
  };

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      appendText(decodeXmlEntities(xml.slice(i)));
      break;
    }
    if (lt > i) {
      appendText(decodeXmlEntities(xml.slice(i, lt)));
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) {
        appendText(xml.slice(lt + 9));
        break;
      }
      appendText(xml.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }

    // Find closing '>' outside quoted attribute values
    let quote: '"' | "'" | null = null;
    let gt = -1;
    for (let j = lt + 1; j < len; j++) {
      const ch = xml[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = j;
        break;
      }
    }
    if (gt < 0) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeTag = rawTag.slice(1).trim();
      const closeLocal = closeTag.includes(":") ? closeTag.slice(closeTag.indexOf(":") + 1) : closeTag;
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]!.tag === closeTag || stack[k]!.localName === closeLocal) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const body = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
    const spaceMatch = /^([^\s/]+)([\s\S]*)$/.exec(body);
    if (!spaceMatch) continue;
    const tag = spaceMatch[1]!;
    const attrText = spaceMatch[2] ?? "";
    const colon = tag.indexOf(":");
    const localName = colon >= 0 ? tag.slice(colon + 1) : tag;
    const node: XmlNode = {
      tag,
      localName,
      attrs: attrText ? parseXmlAttrs(attrText) : {},
      children: [],
      text: "",
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root.children[0] ?? null;
}

function findDescendants(node: XmlNode, localName: string, skipInside?: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (cur: XmlNode) => {
    for (const child of cur.children) {
      if (skipInside && child.localName === skipInside) continue;
      if (child.localName === localName) out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function findDirectChild(node: XmlNode, localName: string): XmlNode | undefined {
  return node.children.find((c) => c.localName === localName);
}

export function colLettersToIndex(letters: string): number {
  const clean = letters.trim().toUpperCase();
  if (!/^[A-Z]+$/.test(clean)) return -1;
  let result = 0;
  for (let i = 0; i < clean.length; i++) {
    result = result * 26 + (clean.charCodeAt(i) - 64);
  }
  return result - 1;
}

export function indexToColLetters(index: number): string {
  if (index < 0) return "";
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = colLettersToIndex(m[1]!);
  const row = Number.parseInt(m[2]!, 10) - 1;
  if (col < 0 || !Number.isFinite(row) || row < 0) return null;
  return { row, col };
}

export function parseMergeRange(
  ref: string,
): { r1: number; c1: number; r2: number; c2: number } | null {
  const parts = ref.trim().split(":");
  if (parts.length !== 2) return null;
  const start = parseCellRef(parts[0]!);
  const end = parseCellRef(parts[1]!);
  if (!start || !end) return null;
  return {
    r1: Math.min(start.row, end.row),
    c1: Math.min(start.col, end.col),
    r2: Math.max(start.row, end.row),
    c2: Math.max(start.col, end.col),
  };
}

export function isExcelDateFormat(numFmtId: number, formatCode?: string): boolean {
  if (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 50 && numFmtId <= 58)
  ) {
    return true;
  }
  if (!formatCode) return false;
  const cleaned = formatCode
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "")
    .toLowerCase();
  if (!cleaned || cleaned.includes("%") || /^[^ymdhs]*[0#?]+[^ymdhs]*$/.test(cleaned)) {
    return false;
  }
  return /(?:y{2,4}|d{1,4}|m{1,5}|h{1,2}|s{1,2})/.test(cleaned);
}

export function excelSerialToDateString(serial: number, date1904 = false): string {
  if (!Number.isFinite(serial)) return String(serial);
  let days = Math.floor(serial);
  const frac = serial - days;
  const totalSeconds = Math.round(frac * 86400);
  const extraDays = Math.floor(totalSeconds / 86400);
  days += extraDays;
  const remSeconds = totalSeconds - extraDays * 86400;

  if (!date1904) {
    // Excel 1900 leap-year bug treats 1900-02-29 (serial 60) as existing.
    if (days >= 60) days -= 1;
  }
  const baseUtc = date1904
    ? Date.UTC(1904, 0, 1)
    : Date.UTC(1899, 11, 31);
  const ms = baseUtc + days * 86_400_000;
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");

  if (remSeconds === 0) {
    return `${yyyy}-${mm}-${dd}`;
  }
  const hh = String(Math.floor(remSeconds / 3600)).padStart(2, "0");
  const mi = String(Math.floor((remSeconds % 3600) / 60)).padStart(2, "0");
  const ss = String(remSeconds % 60).padStart(2, "0");
  const timeStr = `${hh}:${mi}:${ss}`;
  if (serial < 1 && serial >= 0) {
    return timeStr;
  }
  return `${yyyy}-${mm}-${dd} ${timeStr}`;
}

export function resolveSheetZipPath(target: string): string {
  const cleaned = target.replace(/\\/g, "/").trim();
  const segments = cleaned.startsWith("/")
    ? cleaned.slice(1).split("/")
    : ["xl", ...cleaned.split("/")];
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  return resolved.join("/");
}

export function parseDelimitedTable(
  rawText: string,
  delimiter: "," | "\t",
  sheetName = "Sheet1",
  limits?: { maxRows?: number; maxCols?: number },
): ParsedWorkbook {
  const maxRows = limits?.maxRows ?? DEFAULT_MAX_PREVIEW_ROWS;
  const maxCols = limits?.maxCols ?? DEFAULT_MAX_PREVIEW_COLS;
  const text = rawText.replace(/^\uFEFF/, "");

  const parsedRows: string[][] = [];
  let curRow: string[] = [];
  let curField = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          curField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        curField += ch;
      }
      continue;
    }

    if (ch === '"' && curField.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      curRow.push(curField);
      curField = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      curRow.push(curField);
      parsedRows.push(curRow);
      curRow = [];
      curField = "";
    } else if (ch === "\n") {
      curRow.push(curField);
      parsedRows.push(curRow);
      curRow = [];
      curField = "";
    } else {
      curField += ch;
    }
  }

  if (curField.length > 0 || curRow.length > 0) {
    curRow.push(curField);
    parsedRows.push(curRow);
  }

  // Drop trailing blank line emitted after final newline
  while (
    parsedRows.length > 0 &&
    parsedRows[parsedRows.length - 1]!.every((c) => c.length === 0)
  ) {
    parsedRows.pop();
  }

  const totalRows = parsedRows.length;
  const totalCols = parsedRows.reduce((acc, r) => Math.max(acc, r.length), 0);
  const truncatedRows = totalRows > maxRows;
  const truncatedCols = totalCols > maxCols;
  const visibleRowCount = Math.min(totalRows, maxRows);
  const visibleColCount = Math.min(totalCols, maxCols);

  const rows: ParsedSheetCell[][] = [];
  for (let r = 0; r < visibleRowCount; r++) {
    const srcRow = parsedRows[r]!;
    const outRow: ParsedSheetCell[] = [];
    for (let c = 0; c < visibleColCount; c++) {
      outRow.push({ value: srcRow[c] ?? "" });
    }
    rows.push(outRow);
  }

  return {
    sheets: [
      {
        name: sheetName,
        rows,
        totalRows,
        totalCols,
        truncatedRows,
        truncatedCols,
      },
    ],
  };
}

function getZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const direct = zip.file(targetPath);
  if (direct) return direct;
  const lowerTarget = targetPath.toLowerCase();
  for (const [name, entry] of Object.entries(zip.files)) {
    if (!entry.dir && name.toLowerCase() === lowerTarget) {
      return entry;
    }
  }
  return null;
}

function collectTextNodes(node: XmlNode): string {
  return findDescendants(node, "t", "rPh")
    .map((t) => t.text)
    .join("");
}

export async function parseXlsxBuffer(
  data: ArrayBuffer | Uint8Array,
  opts?: { maxRows?: number; maxCols?: number },
): Promise<ParsedWorkbook> {
  const maxRows = opts?.maxRows ?? DEFAULT_MAX_PREVIEW_ROWS;
  const maxCols = opts?.maxCols ?? DEFAULT_MAX_PREVIEW_COLS;
  const zip = await JSZip.loadAsync(data);

  const sharedStrings: string[] = [];
  const sstFile = getZipEntry(zip, "xl/sharedStrings.xml");
  if (sstFile) {
    const sstTree = parseXmlTree(await sstFile.async("string"));
    if (sstTree) {
      for (const si of findDescendants(sstTree, "si")) {
        sharedStrings.push(collectTextNodes(si));
      }
    }
  }

  const customNumFmts = new Map<number, string>();
  const xfNumFmtIds: number[] = [];
  const stylesFile = getZipEntry(zip, "xl/styles.xml");
  if (stylesFile) {
    const stylesTree = parseXmlTree(await stylesFile.async("string"));
    if (stylesTree) {
      for (const nf of findDescendants(stylesTree, "numFmt")) {
        const id = Number.parseInt(nf.attrs.numFmtId ?? "", 10);
        const code = nf.attrs.formatCode;
        if (Number.isFinite(id) && typeof code === "string") {
          customNumFmts.set(id, code);
        }
      }
      const cellXfs = findDescendants(stylesTree, "cellXfs")[0];
      if (cellXfs) {
        for (const xf of cellXfs.children) {
          if (xf.localName !== "xf") continue;
          const id = Number.parseInt(xf.attrs.numFmtId ?? "0", 10);
          xfNumFmtIds.push(Number.isFinite(id) ? id : 0);
        }
      }
    }
  }

  let date1904 = false;
  const sheetTargets: Array<{ name: string; target: string }> = [];
  const wbFile = getZipEntry(zip, "xl/workbook.xml");
  const relsFile = getZipEntry(zip, "xl/_rels/workbook.xml.rels");

  const relMap = new Map<string, string>();
  if (relsFile) {
    const relsTree = parseXmlTree(await relsFile.async("string"));
    if (relsTree) {
      for (const rel of findDescendants(relsTree, "Relationship")) {
        const id = rel.attrs.Id;
        const target = rel.attrs.Target;
        if (id && target) relMap.set(id, target);
      }
    }
  }

  if (wbFile) {
    const wbTree = parseXmlTree(await wbFile.async("string"));
    if (wbTree) {
      const wbPr = findDescendants(wbTree, "workbookPr")[0];
      const d1904 = wbPr?.attrs.date1904;
      date1904 = d1904 === "1" || d1904 === "true";

      const sheetNodes = findDescendants(wbTree, "sheet");
      sheetNodes.forEach((sn, idx) => {
        const name = sn.attrs.name || `Sheet${idx + 1}`;
        const rid = sn.attrs["r:id"] ?? sn.attrs.id ?? "";
        const rawTarget = relMap.get(rid);
        const target = rawTarget
          ? resolveSheetZipPath(rawTarget)
          : `xl/worksheets/sheet${idx + 1}.xml`;
        sheetTargets.push({ name, target });
      });
    }
  }

  if (sheetTargets.length === 0) {
    const fallbackNames = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    fallbackNames.forEach((target, idx) => {
      sheetTargets.push({ name: `Sheet${idx + 1}`, target });
    });
  }

  const sheets: ParsedSheet[] = [];

  for (const { name, target } of sheetTargets) {
    const sheetFile = getZipEntry(zip, target);
    if (!sheetFile) continue;
    const sheetTree = parseXmlTree(await sheetFile.async("string"));
    if (!sheetTree) continue;

    const cellValues = new Map<string, string>();
    let maxFoundRow = -1;
    let maxFoundCol = -1;

    const sheetData = findDescendants(sheetTree, "sheetData")[0];
    if (sheetData) {
      let autoRow = 0;
      for (const rowNode of sheetData.children) {
        if (rowNode.localName !== "row") continue;
        const explicitRow = rowNode.attrs.r ? Number.parseInt(rowNode.attrs.r, 10) - 1 : autoRow;
        const rowIdx = Number.isFinite(explicitRow) && explicitRow >= 0 ? explicitRow : autoRow;
        autoRow = rowIdx + 1;

        let autoCol = 0;
        for (const cNode of rowNode.children) {
          if (cNode.localName !== "c") continue;
          const parsedRef = cNode.attrs.r ? parseCellRef(cNode.attrs.r) : null;
          const r = parsedRef ? parsedRef.row : rowIdx;
          const c = parsedRef ? parsedRef.col : autoCol;
          autoCol = c + 1;

          const cType = cNode.attrs.t ?? "";
          const styleIdx = cNode.attrs.s ? Number.parseInt(cNode.attrs.s, 10) : -1;
          const vNode = findDirectChild(cNode, "v");
          const isNode = findDirectChild(cNode, "is");
          const fNode = findDirectChild(cNode, "f");

          let val = "";
          if (cType === "s" && vNode) {
            const sstIdx = Number.parseInt(vNode.text.trim(), 10);
            val = sharedStrings[sstIdx] ?? "";
          } else if (cType === "inlineStr" && isNode) {
            val = collectTextNodes(isNode);
          } else if (cType === "b" && vNode) {
            const raw = vNode.text.trim();
            val = raw === "1" || raw.toLowerCase() === "true" ? "TRUE" : "FALSE";
          } else if ((cType === "str" || cType === "e") && vNode) {
            val = vNode.text;
          } else if (vNode && vNode.text.length > 0) {
            const rawNum = vNode.text.trim();
            const num = Number(rawNum);
            const numFmtId = styleIdx >= 0 ? (xfNumFmtIds[styleIdx] ?? 0) : 0;
            const customFmt = customNumFmts.get(numFmtId);
            if (Number.isFinite(num) && isExcelDateFormat(numFmtId, customFmt)) {
              val = excelSerialToDateString(num, date1904);
            } else {
              val = rawNum;
            }
          } else if (fNode && fNode.text.trim()) {
            val = `=${fNode.text.trim()}`;
          }

          if (val.length > 0) {
            if (r < maxRows && c < maxCols) {
              cellValues.set(`${r}:${c}`, val);
            }
            if (r > maxFoundRow) maxFoundRow = r;
            if (c > maxFoundCol) maxFoundCol = c;
          }
        }
      }
    }

    const merges: Array<{ r1: number; c1: number; r2: number; c2: number }> = [];
    for (const mc of findDescendants(sheetTree, "mergeCell")) {
      const ref = mc.attrs.ref;
      if (!ref) continue;
      const range = parseMergeRange(ref);
      if (!range) continue;
      merges.push(range);
      // Only let non-empty merges expand empty bounds, or keep small header merges visible
      const hasVal = cellValues.has(`${range.r1}:${range.c1}`);
      if (hasVal) {
        if (range.r2 > maxFoundRow) maxFoundRow = range.r2;
        if (range.c2 > maxFoundCol) maxFoundCol = range.c2;
      }
    }

    const totalRows = maxFoundRow + 1;
    const totalCols = maxFoundCol + 1;
    const truncatedRows = totalRows > maxRows;
    const truncatedCols = totalCols > maxCols;
    const visibleRows = Math.min(Math.max(totalRows, 0), maxRows);
    const visibleCols = Math.min(Math.max(totalCols, 0), maxCols);

    const rows: ParsedSheetCell[][] = [];
    for (let r = 0; r < visibleRows; r++) {
      const rowCells: ParsedSheetCell[] = [];
      for (let c = 0; c < visibleCols; c++) {
        rowCells.push({ value: cellValues.get(`${r}:${c}`) ?? "" });
      }
      rows.push(rowCells);
    }

    for (const m of merges) {
      if (m.r1 >= visibleRows || m.c1 >= visibleCols) continue;
      const rEnd = Math.min(m.r2, visibleRows - 1);
      const cEnd = Math.min(m.c2, visibleCols - 1);
      const rowSpan = rEnd - m.r1 + 1;
      const colSpan = cEnd - m.c1 + 1;
      const anchor = rows[m.r1]?.[m.c1];
      if (!anchor) continue;
      if (rowSpan > 1) anchor.rowSpan = rowSpan;
      if (colSpan > 1) anchor.colSpan = colSpan;
      for (let r = m.r1; r <= rEnd; r++) {
        for (let c = m.c1; c <= cEnd; c++) {
          if (r === m.r1 && c === m.c1) continue;
          const covered = rows[r]?.[c];
          if (covered) covered.skipped = true;
        }
      }
    }

    sheets.push({
      name,
      rows,
      totalRows,
      totalCols,
      truncatedRows,
      truncatedCols,
    });
  }

  return { sheets };
}
