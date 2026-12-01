import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyArtifactKindFromPath,
  createInlineMarkdownRegex,
  parseFileUriLink,
  resolveProjectRelFromAbsPath,
} from "./markdown-links.ts";

test("parseFileUriLink parses POSIX, Windows, percent-encoded, and line-range file URIs", () => {
  assert.deepEqual(
    parseFileUriLink(
      "file:///Users/admin/.gemini/antigravity-cli/brain/11d67ea5-5a16-4e2c-aae6-99b078acfbb0/job_search_report_v3_cdp.md",
    ),
    {
      ref: "/Users/admin/.gemini/antigravity-cli/brain/11d67ea5-5a16-4e2c-aae6-99b078acfbb0/job_search_report_v3_cdp.md",
      displayPath:
        "/Users/admin/.gemini/antigravity-cli/brain/11d67ea5-5a16-4e2c-aae6-99b078acfbb0/job_search_report_v3_cdp.md",
    },
  );

  assert.deepEqual(
    parseFileUriLink("file:///Users/admin/Documents/token-studio/apps/web/src/App.tsx#L10-L25"),
    {
      ref: "/Users/admin/Documents/token-studio/apps/web/src/App.tsx:10-25",
      displayPath: "/Users/admin/Documents/token-studio/apps/web/src/App.tsx",
    },
  );

  assert.deepEqual(
    parseFileUriLink("file:///C:/Users/khoi/My%20Reports/report.md#L42"),
    {
      ref: "C:/Users/khoi/My Reports/report.md:42",
      displayPath: "C:/Users/khoi/My Reports/report.md",
    },
  );

  assert.deepEqual(parseFileUriLink("file://localhost/home/khoi/notes.txt"), {
    ref: "/home/khoi/notes.txt",
    displayPath: "/home/khoi/notes.txt",
  });

  assert.equal(parseFileUriLink("https://example.com/a.md"), null);
  assert.equal(parseFileUriLink("/api/sessions/s1/attachments/a.png"), null);
});

test("createInlineMarkdownRegex matches file:// links alongside https links and inline code", () => {
  const sample =
    "👉 [job_search_report_v3_cdp.md](file:///Users/admin/.gemini/antigravity-cli/brain/11d67ea5/job_search_report_v3_cdp.md) và [App](https://agent.dounus.id.vn)";
  const matches = [...sample.matchAll(createInlineMarkdownRegex())];
  assert.equal(matches.length, 2);
  assert.equal(matches[0]?.[4], "job_search_report_v3_cdp.md");
  assert.equal(
    matches[0]?.[5],
    "file:///Users/admin/.gemini/antigravity-cli/brain/11d67ea5/job_search_report_v3_cdp.md",
  );
  assert.equal(matches[1]?.[4], "App");
  assert.equal(matches[1]?.[5], "https://agent.dounus.id.vn");
});

test("resolveProjectRelFromAbsPath extracts project-relative path on POSIX and Windows", () => {
  assert.equal(
    resolveProjectRelFromAbsPath(
      "/Users/admin/Documents/token-studio/apps/web/src/App.tsx",
      "token-studio",
    ),
    "apps/web/src/App.tsx",
  );
  assert.equal(
    resolveProjectRelFromAbsPath(
      "C:\\Users\\khoi\\Project\\BDS\\src\\main.ts",
      "Project/BDS",
    ),
    "src/main.ts",
  );
  assert.equal(
    resolveProjectRelFromAbsPath(
      "/Users/admin/.gemini/antigravity-cli/brain/abc/report.md",
      "token-studio",
    ),
    null,
  );
});

test("classifyArtifactKindFromPath identifies image, html, markdown, and fallback files", () => {
  assert.equal(classifyArtifactKindFromPath("/tmp/a.PNG"), "image");
  assert.equal(classifyArtifactKindFromPath("/tmp/a.html"), "html");
  assert.equal(classifyArtifactKindFromPath("/tmp/report.md"), "markdown");
  assert.equal(classifyArtifactKindFromPath("/tmp/script.py"), "file");
});
