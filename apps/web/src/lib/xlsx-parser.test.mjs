import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import {
  colLettersToIndex,
  excelSerialToDateString,
  indexToColLetters,
  isExcelDateFormat,
  parseCellRef,
  parseDelimitedTable,
  parseMergeRange,
  parseXlsxBuffer,
  resolveSheetZipPath,
} from "./xlsx-parser.ts";

test("Excel coordinate, merge range, date format, and path helpers", () => {
  assert.equal(colLettersToIndex("A"), 0);
  assert.equal(colLettersToIndex("Z"), 25);
  assert.equal(colLettersToIndex("AA"), 26);
  assert.equal(indexToColLetters(0), "A");
  assert.equal(indexToColLetters(26), "AA");

  assert.deepEqual(parseCellRef("$B$12"), { row: 11, col: 1 });
  assert.deepEqual(parseMergeRange("A1:C2"), { r1: 0, c1: 0, r2: 1, c2: 2 });

  assert.equal(isExcelDateFormat(14), true);
  assert.equal(isExcelDateFormat(164, "dd/mm/yyyy"), true);
  assert.equal(isExcelDateFormat(165, "#,##0.00"), false);
  assert.equal(excelSerialToDateString(46000), "2025-12-09");

  assert.equal(resolveSheetZipPath("worksheets/sheet1.xml"), "xl/worksheets/sheet1.xml");
  assert.equal(resolveSheetZipPath("/xl/worksheets/sheet2.xml"), "xl/worksheets/sheet2.xml");
  assert.equal(resolveSheetZipPath("../xl/worksheets/sheet3.xml"), "xl/worksheets/sheet3.xml");
});

test("parseDelimitedTable handles BOM, quoted commas, escaped quotes, multiline cells, and truncation", () => {
  const csv = '\uFEFFName,Note,Score\r\n"Nguyễn, Văn A","Line 1\nLine ""2""",9.5\r\nB,Simple,10\r\n';
  const wb = parseDelimitedTable(csv, ",", "students.csv");
  assert.equal(wb.sheets.length, 1);
  const sheet = wb.sheets[0];
  assert.equal(sheet.totalRows, 3);
  assert.equal(sheet.totalCols, 3);
  assert.equal(sheet.rows[0]?.[0]?.value, "Name");
  assert.equal(sheet.rows[1]?.[0]?.value, "Nguyễn, Văn A");
  assert.equal(sheet.rows[1]?.[1]?.value, 'Line 1\nLine "2"');
  assert.equal(sheet.rows[2]?.[2]?.value, "10");

  const truncated = parseDelimitedTable("a,b,c\n1,2,3\n4,5,6\n", ",", "t", {
    maxRows: 2,
    maxCols: 2,
  });
  assert.equal(truncated.sheets[0].truncatedRows, true);
  assert.equal(truncated.sheets[0].truncatedCols, true);
  assert.equal(truncated.sheets[0].rows.length, 2);
  assert.equal(truncated.sheets[0].rows[0].length, 2);
});

test("parseXlsxBuffer parses multi-sheet workbook with sharedStrings, inlineStr, booleans, dates, formulas, and merged cells", async () => {
  const zip = new JSZip();

  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheets>
        <sheet name="Đánh giá" sheetId="1" r:id="rId1"/>
        <sheet name="Hướng dẫn" sheetId="2" r:id="rId2"/>
      </sheets>
    </workbook>`,
  );

  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
    </Relationships>`,
  );

  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Phiếu Đánh Giá &amp; Nhận Xét</t></si>
      <si><r><t>Nguyễn </t></r><r><t>Khôi</t></r><rPh sb="0" eb="1"><t>ignore</t></rPh></si>
    </sst>`,
  );

  zip.file(
    "xl/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <numFmts count="1">
        <numFmt numFmtId="164" formatCode="dd/mm/yyyy"/>
      </numFmts>
      <cellXfs count="2">
        <xf numFmtId="0"/>
        <xf numFmtId="164"/>
      </cellXfs>
    </styleSheet>`,
  );

  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>1</v></c>
          <c r="B2" t="inlineStr"><is><t>  Inline Text  </t></is></c>
          <c r="C2" t="b"><v>1</v></c>
        </row>
        <row r="3">
          <c r="A3" s="1"><v>46000</v></c>
          <c r="B3"><f>SUM(1,2)</f><v>3</v></c>
          <c r="C3"><f>A1</f></c>
        </row>
      </sheetData>
      <mergeCells count="1">
        <mergeCell ref="A1:C1"/>
      </mergeCells>
    </worksheet>`,
  );

  zip.file(
    "xl/worksheets/sheet2.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="str"><v>Rubric CLO1</v></c>
        </row>
      </sheetData>
    </worksheet>`,
  );

  const buf = await zip.generateAsync({ type: "uint8array" });
  const wb = await parseXlsxBuffer(buf);

  assert.equal(wb.sheets.length, 2);
  assert.equal(wb.sheets[0].name, "Đánh giá");
  assert.equal(wb.sheets[1].name, "Hướng dẫn");

  const s1 = wb.sheets[0];
  assert.equal(s1.rows[0][0].value, "Phiếu Đánh Giá & Nhận Xét");
  assert.equal(s1.rows[0][0].colSpan, 3);
  assert.equal(s1.rows[0][1].skipped, true);
  assert.equal(s1.rows[0][2].skipped, true);

  assert.equal(s1.rows[1][0].value, "Nguyễn Khôi");
  assert.equal(s1.rows[1][1].value, "  Inline Text  ");
  assert.equal(s1.rows[1][2].value, "TRUE");

  assert.equal(s1.rows[2][0].value, "2025-12-09");
  assert.equal(s1.rows[2][1].value, "3");
  assert.equal(s1.rows[2][2].value, "=A1");

  assert.equal(wb.sheets[1].rows[0][0].value, "Rubric CLO1");
});
