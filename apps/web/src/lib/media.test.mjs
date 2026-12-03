import assert from "node:assert/strict";
import test from "node:test";
import {
  appendDownloadParam,
  previewKindFromMime,
  previewKindFromName,
  workspacePreviewKindFromName,
} from "./media.ts";

test("previewKindFromName classifies media, pdf, spreadsheets, docx, text, and unsupported binaries", () => {
  assert.equal(previewKindFromName("/tmp/photo.PNG"), "image");
  assert.equal(previewKindFromName("clip.mp4"), "video");
  assert.equal(previewKindFromName("voice.m4a"), "audio");
  assert.equal(previewKindFromName("C:\\Users\\k\\Nguyen_Viet_Khoi.pdf"), "pdf");
  assert.equal(previewKindFromName("Mau_Danh_gia.xlsx"), "spreadsheet");
  assert.equal(previewKindFromName("export.csv"), "spreadsheet");
  assert.equal(previewKindFromName("data.tsv"), "spreadsheet");
  assert.equal(previewKindFromName("contract.docx"), "docx");
  assert.equal(previewKindFromName("notes.md"), "text");
  assert.equal(previewKindFromName("legacy.xls"), "binary");
  assert.equal(previewKindFromName("archive.zip"), "binary");
});

test("previewKindFromMime classifies MIME types cleanly", () => {
  assert.equal(previewKindFromMime("application/pdf"), "pdf");
  assert.equal(
    previewKindFromMime("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "spreadsheet",
  );
  assert.equal(previewKindFromMime("text/csv; charset=utf-8"), "spreadsheet");
  assert.equal(
    previewKindFromMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "docx",
  );
  assert.equal(previewKindFromMime("text/plain; charset=utf-8"), "text");
  assert.equal(previewKindFromMime("application/zip"), "binary");
});

test("workspacePreviewKindFromName leaves csv/tsv/code for Monaco while previewing xlsx/pdf/docx/media", () => {
  assert.equal(workspacePreviewKindFromName("docs/cv.pdf"), "pdf");
  assert.equal(workspacePreviewKindFromName("sheets/eval.xlsx"), "spreadsheet");
  assert.equal(workspacePreviewKindFromName("docs/spec.docx"), "docx");
  assert.equal(workspacePreviewKindFromName("assets/demo.webm"), "video");
  assert.equal(workspacePreviewKindFromName("dist/bundle.zip"), "binary");
  assert.equal(workspacePreviewKindFromName("data/rows.csv"), null);
  assert.equal(workspacePreviewKindFromName("data/rows.tsv"), null);
  assert.equal(workspacePreviewKindFromName("src/App.tsx"), null);
  assert.equal(workspacePreviewKindFromName("README.md"), null);
});

test("appendDownloadParam appends download=1 without duplicating or clobbering token/hash", () => {
  assert.equal(
    appendDownloadParam("/api/sessions/s1/attachments/a.pdf"),
    "/api/sessions/s1/attachments/a.pdf?download=1",
  );
  assert.equal(
    appendDownloadParam("/api/workspace/raw?sessionId=s1&path=a.xlsx&token=abc"),
    "/api/workspace/raw?sessionId=s1&path=a.xlsx&token=abc&download=1",
  );
  assert.equal(
    appendDownloadParam("/api/sessions/s1/attachments/a.pdf?download=1"),
    "/api/sessions/s1/attachments/a.pdf?download=1",
  );
});
