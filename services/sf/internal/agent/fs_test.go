package agent

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"ssh-fleet/internal/protocol"
)

func TestExtraFSRoots(t *testing.T) {
	home, services := t.TempDir(), t.TempDir()
	project := filepath.Join(services, "bds-dev")
	if err := os.Mkdir(project, 0755); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]string{"Services": services})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("SF_FS_ROOTS", string(raw))
	client := &Client{opts: Options{FSRoot: home}}
	cfg := client.fsConfig()
	for path, want := range map[string]string{"": "@Services", "@Services": "bds-dev"} {
		res := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "list", Path: path})
		if !res.OK || len(res.Entries) != 1 || res.Entries[0].Name != want {
			t.Fatalf("list %q: %+v", path, res)
		}
	}
	for path, want := range map[string]string{"@Services/bds-dev": project, "token-studio": filepath.Join(home, "token-studio")} {
		got, err := resolveExecDirWithConfig(cfg, path)
		root, _ := filepath.EvalSymlinks(filepath.Dir(want))
		if err != nil || got != filepath.Join(root, filepath.Base(want)) {
			t.Fatalf("cwd %q: %s %v", path, got, err)
		}
	}
	for _, path := range []string{"@Services", "@Services/../other"} {
		if _, _, _, _, err := resolveFSPathWithConfig(cfg, path, false); err == nil {
			t.Fatalf("accepted %q", path)
		}
	}
	write := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op: "write", Path: "@Services/bds-dev/test.txt", ContentB64: base64.StdEncoding.EncodeToString([]byte("test")),
	})
	if got, err := os.ReadFile(filepath.Join(project, "test.txt")); !write.OK || err != nil || string(got) != "test" {
		t.Fatalf("write: %+v %v", write, err)
	}
	if err := os.Mkdir(filepath.Join(home, "@Services"), 0755); err != nil {
		t.Fatal(err)
	}
	res := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "list", Path: "@Services"})
	if !res.OK || len(res.Entries) != 0 {
		t.Fatalf("shadowed home directory: %+v", res)
	}
	if extraFSRoots(`{"Services":"relative"}`) != nil || extraFSRoots(`{"../bad":"relative"}`) != nil {
		t.Fatal("invalid roots accepted")
	}
}

func TestExecuteFSRequestOperationsAndJail(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	// Write + Mkdir + Read
	mk := executeFSRequest(root, protocol.FSRequest{ID: "1", Op: "mkdir", Path: "sub/nested"})
	if !mk.OK {
		t.Fatalf("mkdir failed: %s", mk.Error)
	}
	content := "hello world\nline two\nFIND_ME_HERE\n"
	wr := executeFSRequest(root, protocol.FSRequest{
		ID:         "2",
		Op:         "write",
		Path:       "sub/nested/app.ts",
		ContentB64: base64.StdEncoding.EncodeToString([]byte(content)),
	})
	if !wr.OK || wr.Size != int64(len(content)) {
		t.Fatalf("write failed: %+v", wr)
	}

	rd := executeFSRequest(root, protocol.FSRequest{ID: "3", Op: "read", Path: "sub/nested/app.ts"})
	if !rd.OK {
		t.Fatalf("read failed: %s", rd.Error)
	}
	gotBytes, err := base64.StdEncoding.DecodeString(rd.ContentB64)
	if err != nil || string(gotBytes) != content {
		t.Fatalf("read mismatch: got=%q err=%v", string(gotBytes), err)
	}

	// Binary read rejected
	bin := executeFSRequest(root, protocol.FSRequest{
		ID:         "4",
		Op:         "write",
		Path:       "sub/data.bin",
		ContentB64: base64.StdEncoding.EncodeToString([]byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x01}),
	})
	if !bin.OK {
		t.Fatalf("write binary failed: %s", bin.Error)
	}
	binRead := executeFSRequest(root, protocol.FSRequest{ID: "5", Op: "read", Path: "sub/data.bin"})
	if binRead.OK {
		t.Fatalf("expected binary read to be rejected")
	}
	binAllow := executeFSRequest(root, protocol.FSRequest{ID: "5b", Op: "read", Path: "sub/data.bin", AllowBinary: true})
	if !binAllow.OK {
		t.Fatalf("expected allow_binary read to succeed: %s", binAllow.Error)
	}
	decBin, err := base64.StdEncoding.DecodeString(binAllow.ContentB64)
	if err != nil || !bytes.Equal(decBin, []byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x01}) {
		t.Fatalf("unexpected allow_binary bytes: err=%v bytes=%x", err, decBin)
	}

	// List + Tree + Glob + Grep
	ls := executeFSRequest(root, protocol.FSRequest{ID: "6", Op: "list", Path: "sub"})
	if !ls.OK || len(ls.Entries) != 2 || ls.Entries[0].Type != "directory" || ls.Entries[0].Name != "nested" {
		t.Fatalf("unexpected list output: %+v", ls)
	}

	// Ignored dir should be skipped in tree/glob/grep
	_ = os.MkdirAll(filepath.Join(root, "node_modules", "pkg"), 0755)
	_ = os.WriteFile(filepath.Join(root, "node_modules", "pkg", "ignored.ts"), []byte("FIND_ME_HERE"), 0644)

	tr := executeFSRequest(root, protocol.FSRequest{ID: "7", Op: "tree", Path: ""})
	if !tr.OK {
		t.Fatalf("tree failed: %s", tr.Error)
	}
	for _, e := range tr.Entries {
		if e.Name == "node_modules" || e.Name == "ignored.ts" {
			t.Fatalf("tree leaked ignored entry: %+v", e)
		}
	}

	gl := executeFSRequest(root, protocol.FSRequest{ID: "8", Op: "glob", Path: "", Pattern: "**/*.ts"})
	if !gl.OK || len(gl.Matches) != 1 || gl.Matches[0] != "sub/nested/app.ts" {
		t.Fatalf("unexpected glob matches: %+v", gl)
	}

	gr := executeFSRequest(root, protocol.FSRequest{ID: "9", Op: "grep", Path: "sub", Pattern: "find_me_here"})
	if !gr.OK || len(gr.Grep) != 1 || gr.Grep[0].Path != "nested/app.ts" || gr.Grep[0].Line != 3 {
		t.Fatalf("unexpected grep output: %+v", gr)
	}

	// Security jail: traversal, absolute path, symlink escape, delete root
	if r := executeFSRequest(root, protocol.FSRequest{Op: "read", Path: "../secret.txt"}); r.OK {
		t.Fatalf("expected .. traversal to be rejected")
	}
	if r := executeFSRequest(root, protocol.FSRequest{Op: "read", Path: outsideFile}); r.OK {
		t.Fatalf("expected absolute path to be rejected")
	}
	if r := executeFSRequest(root, protocol.FSRequest{Op: "delete", Path: ""}); r.OK {
		t.Fatalf("expected root delete to be rejected")
	}
	symPath := filepath.Join(root, "escape-link")
	if err := os.Symlink(outsideFile, symPath); err == nil {
		if r := executeFSRequest(root, protocol.FSRequest{Op: "read", Path: "escape-link"}); r.OK {
			t.Fatalf("expected symlink escape to be rejected")
		}
	}

	// Delete nested dir
	del := executeFSRequest(root, protocol.FSRequest{Op: "delete", Path: "sub/nested"})
	if !del.OK {
		t.Fatalf("delete failed: %s", del.Error)
	}
	if _, err := os.Stat(filepath.Join(root, "sub", "nested")); !os.IsNotExist(err) {
		t.Fatalf("expected sub/nested to be removed")
	}
}

func TestExecuteFSRequestMultiDriveAndSecurity(t *testing.T) {
	driveC := t.TempDir()
	driveD := t.TempDir()
	outside := t.TempDir()
	homeDir := filepath.Join(driveC, "Users", "khoi")
	if err := os.MkdirAll(filepath.Join(homeDir, "legacy-proj"), 0755); err != nil {
		t.Fatalf("mkdir home: %v", err)
	}
	if err := os.WriteFile(filepath.Join(homeDir, "legacy-proj", "readme.txt"), []byte("legacy-home"), 0644); err != nil {
		t.Fatalf("write legacy file: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(driveD, "Projects", "demo"), 0755); err != nil {
		t.Fatalf("mkdir driveD: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(driveC, "$Recycle.Bin"), 0755); err != nil {
		t.Fatalf("mkdir recycle bin: %v", err)
	}
	if err := os.WriteFile(filepath.Join(driveD, "Projects", "demo", "main.go"), []byte("package main\n// MULTI_DRIVE_OK\n"), 0644); err != nil {
		t.Fatalf("write driveD file: %v", err)
	}
	outsideFile := filepath.Join(outside, "nope.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	cfg := fsConfig{
		DefaultRoot: homeDir,
		MultiDrive:  true,
		ListDrives: func() []driveRoot {
			return []driveRoot{
				{Name: "C:", Root: driveC},
				{Name: "D:", Root: driveD},
			}
		},
	}

	// 1. Virtual root list returns all mounted drives
	rootList := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m1", Op: "list", Path: ""})
	if !rootList.OK || len(rootList.Entries) != 2 || rootList.Entries[0].Name != "C:" || rootList.Entries[1].Name != "D:" {
		t.Fatalf("unexpected multi-drive root list: %+v", rootList)
	}

	// 2. Drive root list works (both uppercase & lowercase drive letter)
	dList := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m2", Op: "list", Path: "d:"})
	if !dList.OK || len(dList.Entries) != 1 || dList.Entries[0].Name != "Projects" {
		t.Fatalf("unexpected D: list: %+v", dList)
	}

	// 3. Tree at virtual root includes both drives & top-level entries, skipping $Recycle.Bin
	vTree := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m3", Op: "tree", Path: "", MaxDepth: 4})
	if !vTree.OK {
		t.Fatalf("virtual root tree failed: %s", vTree.Error)
	}
	seenPaths := map[string]bool{}
	for _, e := range vTree.Entries {
		seenPaths[e.Path] = true
		if e.Name == "$Recycle.Bin" {
			t.Fatalf("virtual tree leaked $Recycle.Bin")
		}
	}
	if !seenPaths["C:"] || !seenPaths["D:"] || !seenPaths["C:/Users"] || !seenPaths["D:/Projects"] {
		t.Fatalf("virtual tree missing expected entries: %+v", vTree.Entries)
	}

	// 4. Read, write, mkdir, glob, grep, delete inside D:/Projects
	rd := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m4", Op: "read", Path: "D:/Projects/demo/main.go"})
	if !rd.OK {
		t.Fatalf("read on D: failed: %s", rd.Error)
	}
	if decoded, err := base64.StdEncoding.DecodeString(rd.ContentB64); err != nil || string(decoded) != "package main\n// MULTI_DRIVE_OK\n" {
		t.Fatalf("unexpected D: read content: %q err=%v", string(decoded), err)
	}

	wr := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		ID:         "m5",
		Op:         "write",
		Path:       "D:/Projects/demo/new.txt",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("written-on-d")),
	})
	if !wr.OK {
		t.Fatalf("write on D: failed: %s", wr.Error)
	}

	gl := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m6", Op: "glob", Path: "D:/Projects", Pattern: "**/*.go"})
	if !gl.OK || len(gl.Matches) != 1 || gl.Matches[0] != "demo/main.go" {
		t.Fatalf("unexpected D: glob: %+v", gl)
	}

	gr := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m7", Op: "grep", Path: "D:/Projects", Pattern: "MULTI_DRIVE_OK"})
	if !gr.OK || len(gr.Grep) != 1 || gr.Grep[0].Path != "demo/main.go" {
		t.Fatalf("unexpected D: grep: %+v", gr)
	}

	// 5. Backward compatibility: legacy relative path without drive resolves inside DefaultRoot (Home)
	legacyRd := executeFSRequestWithConfig(cfg, protocol.FSRequest{ID: "m8", Op: "read", Path: "legacy-proj/readme.txt"})
	if !legacyRd.OK {
		t.Fatalf("legacy relative read failed: %s", legacyRd.Error)
	}

	// 6. Security & validation checks
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "delete", Path: ""}); r.OK {
		t.Fatalf("expected virtual root delete to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "delete", Path: "D:"}); r.OK {
		t.Fatalf("expected drive root delete to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "write", Path: "D:", ContentB64: ""}); r.OK {
		t.Fatalf("expected drive root write to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "mkdir", Path: "D:"}); r.OK {
		t.Fatalf("expected drive root mkdir to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "read", Path: "D:/../secret.txt"}); r.OK {
		t.Fatalf("expected .. traversal on drive to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "read", Path: "D:relative.txt"}); r.OK {
		t.Fatalf("expected drive-relative path without slash to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "list", Path: "Z:"}); r.OK {
		t.Fatalf("expected unmounted drive Z: to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "glob", Path: "", Pattern: "*.go"}); r.OK {
		t.Fatalf("expected virtual root glob to be rejected")
	}
	if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "grep", Path: "", Pattern: "abc"}); r.OK {
		t.Fatalf("expected virtual root grep to be rejected")
	}
	// Symlink escaping outside all mounted drives must be rejected
	escapeLink := filepath.Join(driveD, "Projects", "escape")
	if err := os.Symlink(outsideFile, escapeLink); err == nil {
		if r := executeFSRequestWithConfig(cfg, protocol.FSRequest{Op: "read", Path: "D:/Projects/escape"}); r.OK {
			t.Fatalf("expected symlink escaping all drives to be rejected")
		}
	}
	// Single-root mode (explicit --fs-root) MUST still reject drive prefixes
	if r := executeFSRequest(driveC, protocol.FSRequest{Op: "list", Path: "D:"}); r.OK {
		t.Fatalf("expected explicit single-root mode to reject drive paths")
	}

	// 7. Exec dir resolution in multi-drive mode
	if dir, err := resolveExecDirWithConfig(cfg, ""); err != nil || dir != homeDir {
		t.Fatalf("empty exec dir should default to homeDir, got %q err=%v", dir, err)
	}
	realD, _ := filepath.EvalSymlinks(driveD)
	if dir, err := resolveExecDirWithConfig(cfg, "D:"); err != nil || dir != realD {
		t.Fatalf("D: exec dir should resolve to driveD (%q), got %q err=%v", realD, dir, err)
	}
	if dir, err := resolveExecDirWithConfig(cfg, "D:/Projects/demo"); err != nil || dir != filepath.Join(realD, "Projects", "demo") {
		t.Fatalf("D:/Projects/demo exec dir mismatch: got %q err=%v", dir, err)
	}
	if _, err := resolveExecDirWithConfig(cfg, "D:/../outside"); err == nil {
		t.Fatalf("expected .. exec dir on drive to fail")
	}
}

func TestExecuteFSRequestSlicedReadWriteDiffAndAtomicEdit(t *testing.T) {
	root := t.TempDir()
	sumHex := func(s string) string {
		h := sha256.Sum256([]byte(s))
		return hex.EncodeToString(h[:])
	}

	// 1. Write with IncludeDiff on create vs overwrite
	v1 := "line1\nline2\nline3\nline4\nline5\n"
	wNew := executeFSRequest(root, protocol.FSRequest{
		ID:          "w1",
		Op:          "write",
		Path:        "src/demo.txt",
		ContentB64:  base64.StdEncoding.EncodeToString([]byte(v1)),
		IncludeDiff: true,
	})
	if !wNew.OK || !wNew.Created || wNew.SHA256 != sumHex(v1) || wNew.Diff == nil || wNew.Diff.Added != 5 || wNew.Diff.Removed != 0 {
		t.Fatalf("unexpected write-create diff: %+v", wNew)
	}

	// Empty file slice read edge case
	wEmpty := executeFSRequest(root, protocol.FSRequest{
		ID:          "we",
		Op:          "write",
		Path:        "src/empty.txt",
		ContentB64:  "",
		IncludeDiff: true,
	})
	if !wEmpty.OK || !wEmpty.Created || wEmpty.Diff == nil || wEmpty.Diff.Added != 0 {
		t.Fatalf("unexpected empty write: %+v", wEmpty)
	}
	rdEmptySlice := executeFSRequest(root, protocol.FSRequest{
		ID:        "re",
		Op:        "read",
		Path:      "src/empty.txt",
		StartLine: 1,
		EndLine:   5,
	})
	if !rdEmptySlice.OK || !rdEmptySlice.Sliced || rdEmptySlice.TotalLines != 0 || rdEmptySlice.StartLine != 1 || rdEmptySlice.EndLine != 0 || rdEmptySlice.ContentB64 != "" {
		t.Fatalf("unexpected empty slice read: %+v", rdEmptySlice)
	}

	// 2. Sliced read returns sliced lines + full-file SHA256
	rdSlice := executeFSRequest(root, protocol.FSRequest{
		ID:        "rs",
		Op:        "read",
		Path:      "src/demo.txt",
		StartLine: 2,
		EndLine:   4,
	})
	if !rdSlice.OK || !rdSlice.Sliced || rdSlice.TotalLines != 6 || rdSlice.StartLine != 2 || rdSlice.EndLine != 4 || rdSlice.SHA256 != sumHex(v1) || rdSlice.Size != int64(len(v1)) {
		t.Fatalf("unexpected sliced read metadata: %+v", rdSlice)
	}
	decSlice, err := base64.StdEncoding.DecodeString(rdSlice.ContentB64)
	if err != nil || string(decSlice) != "line2\nline3\nline4" {
		t.Fatalf("unexpected slice payload: %q err=%v", string(decSlice), err)
	}
	if badRange := executeFSRequest(root, protocol.FSRequest{Op: "read", Path: "src/demo.txt", StartLine: 4, EndLine: 2}); badRange.OK {
		t.Fatalf("expected invalid line range error")
	}

	// Overwrite with IncludeDiff
	v2 := "line1\nline2_mod\nline3\nline4\nline5\n"
	wOver := executeFSRequest(root, protocol.FSRequest{
		ID:          "w2",
		Op:          "write",
		Path:        "src/demo.txt",
		ContentB64:  base64.StdEncoding.EncodeToString([]byte(v2)),
		IncludeDiff: true,
	})
	if !wOver.OK || wOver.Created || wOver.Diff == nil || wOver.Diff.Added != 1 || wOver.Diff.Removed != 1 || wOver.Diff.StartLine != 2 {
		t.Fatalf("unexpected overwrite diff: %+v", wOver)
	}

	// 3. Atomic edit: hash conflict, identical noop, not found hint, multi-edit with line scope & replace_all
	if cErr := executeFSRequest(root, protocol.FSRequest{
		Op:           "edit",
		Path:         "src/demo.txt",
		ExpectedHash: "deadbeef",
		Edits:        []protocol.FSEditOp{{OldString: "line3", NewString: "line3_x"}},
	}); cErr.OK || !strings.Contains(cErr.Error, "Conflict:") {
		t.Fatalf("expected conflict error, got %+v", cErr)
	}
	if noopErr := executeFSRequest(root, protocol.FSRequest{
		Op:    "edit",
		Path:  "src/demo.txt",
		Edits: []protocol.FSEditOp{{OldString: "line3", NewString: "line3"}},
	}); noopErr.OK || !strings.Contains(noopErr.Error, "identical") {
		t.Fatalf("expected identical error, got %+v", noopErr)
	}
	if hintErr := executeFSRequest(root, protocol.FSRequest{
		Op:    "edit",
		Path:  "src/demo.txt",
		Edits: []protocol.FSEditOp{{OldString: "line2_modified", NewString: "x"}},
	}); hintErr.OK || !strings.Contains(hintErr.Error, "oldString not found") {
		t.Fatalf("expected not found error, got %+v", hintErr)
	}

	ed := executeFSRequest(root, protocol.FSRequest{
		ID:           "ed1",
		Op:           "edit",
		Path:         "src/demo.txt",
		ExpectedHash: wOver.SHA256,
		Edits: []protocol.FSEditOp{
			{OldString: "line2_mod", NewString: "line2_a\nline2_b"},
			{OldString: "line", NewString: "row", ReplaceAll: true, StartLine: 5, EndLine: 6},
		},
	})
	if !ed.OK || ed.Replacements != 3 || ed.Diff == nil || len(ed.Diff.Hunks) != 2 {
		t.Fatalf("unexpected atomic edit result: %+v", ed)
	}
	afterBytes, _ := os.ReadFile(filepath.Join(root, "src/demo.txt"))
	wantAfter := "line1\nline2_a\nline2_b\nline3\nrow4\nrow5\n"
	if string(afterBytes) != wantAfter || ed.SHA256 != sumHex(wantAfter) {
		t.Fatalf("edited content mismatch: got=%q want=%q resp=%+v", string(afterBytes), wantAfter, ed)
	}

	// 4. CRLF preservation on edit + traversal & binary rejection
	_ = os.WriteFile(filepath.Join(root, "src/crlf.txt"), []byte("a=1\r\nb=2\r\n"), 0644)
	edCRLF := executeFSRequest(root, protocol.FSRequest{
		Op:    "edit",
		Path:  "src/crlf.txt",
		Edits: []protocol.FSEditOp{{OldString: "a=1\nb=2", NewString: "a=10\nb=20"}},
	})
	if !edCRLF.OK {
		t.Fatalf("expected CRLF edit to succeed: %s", edCRLF.Error)
	}
	gotCRLF, _ := os.ReadFile(filepath.Join(root, "src/crlf.txt"))
	if string(gotCRLF) != "a=10\r\nb=20\r\n" {
		t.Fatalf("CRLF not preserved: %q", string(gotCRLF))
	}
	_ = os.WriteFile(filepath.Join(root, "src/bin.dat"), []byte{0x00, 0x01, 0x02}, 0644)
	if binEdit := executeFSRequest(root, protocol.FSRequest{
		Op:    "edit",
		Path:  "src/bin.dat",
		Edits: []protocol.FSEditOp{{OldString: "a", NewString: "b"}},
	}); binEdit.OK {
		t.Fatalf("expected binary edit to fail")
	}
	if travEdit := executeFSRequest(root, protocol.FSRequest{
		Op:    "edit",
		Path:  "../escape.txt",
		Edits: []protocol.FSEditOp{{OldString: "a", NewString: "b"}},
	}); travEdit.OK {
		t.Fatalf("expected traversal edit to fail")
	}
}


func TestExecuteFSRequestPosixTmpScopeAndSecurity(t *testing.T) {
	root := t.TempDir()
	tmpDir := t.TempDir()
	outsideDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("topsecret"), 0644)

	cfg := fsConfig{
		DefaultRoot: root,
		TmpRoot:     tmpDir,
	}

	// Write, read, edit, list, and delete under /tmp/... succeed inside TmpRoot.
	wr := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:         "write",
		Path:       "/tmp/sub/cdp.mjs",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("console.log('hi')\n")),
	})
	if !wr.OK {
		t.Fatalf("expected /tmp write to succeed: %s", wr.Error)
	}

	rd := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "read",
		Path: "/tmp/sub/cdp.mjs",
	})
	if !rd.OK {
		t.Fatalf("expected /tmp read to succeed: %s", rd.Error)
	}
	gotBytes, _ := base64.StdEncoding.DecodeString(rd.ContentB64)
	if string(gotBytes) != "console.log('hi')\n" {
		t.Fatalf("unexpected /tmp read content: %q", string(gotBytes))
	}

	ed := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "edit",
		Path: "/tmp/sub/cdp.mjs",
		Edits: []protocol.FSEditOp{
			{OldString: "'hi'", NewString: "'ok'"},
		},
	})
	if !ed.OK {
		t.Fatalf("expected /tmp edit to succeed: %s", ed.Error)
	}
	editedBytes, _ := os.ReadFile(filepath.Join(tmpDir, "sub/cdp.mjs"))
	if string(editedBytes) != "console.log('ok')\n" {
		t.Fatalf("unexpected edited /tmp file content: %q", string(editedBytes))
	}

	ls := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "list",
		Path: "/tmp/sub",
	})
	if !ls.OK || len(ls.Entries) != 1 || ls.Entries[0].Name != "cdp.mjs" {
		t.Fatalf("expected /tmp/sub list to return cdp.mjs, got %+v", ls)
	}

	del := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "delete",
		Path: "/tmp/sub/cdp.mjs",
	})
	if !del.OK {
		t.Fatalf("expected /tmp delete to succeed: %s", del.Error)
	}

	// Reject direct write/delete on /tmp root.
	if wRoot := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:         "write",
		Path:       "/tmp",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("bad")),
	}); wRoot.OK {
		t.Fatalf("expected direct write on /tmp to fail")
	}
	if dRoot := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "delete",
		Path: "/tmp",
	}); dRoot.OK {
		t.Fatalf("expected direct delete on /tmp to fail")
	}

	// Reject traversal out of /tmp, escaping symlinks, and non-/tmp absolute paths.
	if trav := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "read",
		Path: "/tmp/../outside.txt",
	}); trav.OK {
		t.Fatalf("expected traversal out of /tmp to fail")
	}
	if sErr := os.Symlink(filepath.Join(outsideDir, "secret.txt"), filepath.Join(tmpDir, "leak.txt")); sErr == nil {
		if sym := executeFSRequestWithConfig(cfg, protocol.FSRequest{
			Op:   "read",
			Path: "/tmp/leak.txt",
		}); sym.OK {
			t.Fatalf("expected symlink escaping /tmp to fail")
		}
	}
	if etc := executeFSRequestWithConfig(cfg, protocol.FSRequest{
		Op:   "read",
		Path: "/etc/passwd",
	}); etc.OK {
		t.Fatalf("expected non-/tmp absolute path to fail")
	}
}

func TestHandleFSRequestWriteBinaryUpTo10MiB(t *testing.T) {
	root := t.TempDir()
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		realRoot = root
	}

	const payloadSize = 5 * 1024 * 1024
	payload := make([]byte, payloadSize)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	payload[0] = 0x00
	payload[1] = 0x25 // %PDF-like NUL + binary bytes
	payload[2] = 'P'
	payload[3] = 'D'
	payload[4] = 'F'

	wr := executeFSRequest(root, protocol.FSRequest{
		ID:          "bin-5mb",
		Op:          "write",
		Path:        "bin/big.dat",
		ContentB64:  base64.StdEncoding.EncodeToString(payload),
		IncludeDiff: false,
	})
	if !wr.OK {
		t.Fatalf("expected 5 MiB binary write to succeed: %s", wr.Error)
	}
	if wr.Size != payloadSize {
		t.Fatalf("unexpected size: got %d want %d", wr.Size, payloadSize)
	}
	expectedPath := filepath.Join(realRoot, "bin", "big.dat")
	if wr.AbsPath != expectedPath {
		t.Fatalf("unexpected abs_path: got %q want %q", wr.AbsPath, expectedPath)
	}
	sum := sha256.Sum256(payload)
	expectedHash := hex.EncodeToString(sum[:])
	if wr.SHA256 != expectedHash {
		t.Fatalf("unexpected sha256: got %q want %q", wr.SHA256, expectedHash)
	}
	diskBytes, err := os.ReadFile(expectedPath)
	if err != nil {
		t.Fatalf("read written file: %v", err)
	}
	if !bytes.Equal(diskBytes, payload) {
		t.Fatalf("written bytes mismatch")
	}

	tooBig := make([]byte, protocol.MaxFSWriteBytes+1)
	over := executeFSRequest(root, protocol.FSRequest{
		ID:         "bin-over",
		Op:         "write",
		Path:       "bin/too-big.dat",
		ContentB64: base64.StdEncoding.EncodeToString(tooBig),
	})
	if over.OK {
		t.Fatalf("expected >10 MiB write to fail")
	}
	if !strings.Contains(over.Error, "exceeds") {
		t.Fatalf("expected exceeds error, got %q", over.Error)
	}
}

func TestHandleFSRequestReadBinaryUpTo10MiB(t *testing.T) {
	root := t.TempDir()

	const payloadSize = 5 * 1024 * 1024
	payload := make([]byte, payloadSize)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	payload[0] = 0x00
	payload[1] = 0x25
	payload[2] = 'P'
	payload[3] = 'D'
	payload[4] = 'F'

	binPath := filepath.Join(root, "bin", "big.dat")
	if err := os.MkdirAll(filepath.Dir(binPath), 0755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	if err := os.WriteFile(binPath, payload, 0600); err != nil {
		t.Fatalf("write binary file: %v", err)
	}

	rd := executeFSRequest(root, protocol.FSRequest{
		ID:          "bin-read-5mb",
		Op:          "read",
		Path:        "bin/big.dat",
		AllowBinary: true,
	})
	if !rd.OK {
		t.Fatalf("expected 5 MiB binary read to succeed: %s", rd.Error)
	}
	if rd.Size != payloadSize {
		t.Fatalf("unexpected size: got %d want %d", rd.Size, payloadSize)
	}
	sum := sha256.Sum256(payload)
	expectedHash := hex.EncodeToString(sum[:])
	if rd.SHA256 != expectedHash {
		t.Fatalf("unexpected sha256: got %q want %q", rd.SHA256, expectedHash)
	}
	decoded, err := base64.StdEncoding.DecodeString(rd.ContentB64)
	if err != nil {
		t.Fatalf("decode content_b64: %v", err)
	}
	if !bytes.Equal(decoded, payload) {
		t.Fatalf("read bytes mismatch")
	}

	txtPath := filepath.Join(root, "big.txt")
	if err := os.WriteFile(txtPath, bytes.Repeat([]byte("a"), payloadSize), 0600); err != nil {
		t.Fatalf("write 5 MiB text file: %v", err)
	}
	txtDenied := executeFSRequest(root, protocol.FSRequest{
		ID:          "txt-read-5mb",
		Op:          "read",
		Path:        "big.txt",
		AllowBinary: false,
	})
	if txtDenied.OK {
		t.Fatalf("expected 5 MiB non-binary read to fail")
	}
	if !strings.Contains(txtDenied.Error, "exceeds") {
		t.Fatalf("expected exceeds error for text read, got %q", txtDenied.Error)
	}

	tooBigPath := filepath.Join(root, "too-big.bin")
	if err := os.WriteFile(tooBigPath, make([]byte, protocol.MaxFSBinaryBytes+1), 0600); err != nil {
		t.Fatalf("write >10 MiB file: %v", err)
	}
	over := executeFSRequest(root, protocol.FSRequest{
		ID:          "bin-read-over",
		Op:          "read",
		Path:        "too-big.bin",
		AllowBinary: true,
	})
	if over.OK {
		t.Fatalf("expected >10 MiB binary read to fail")
	}
	if !strings.Contains(over.Error, "exceeds") {
		t.Fatalf("expected exceeds error for >10 MiB binary read, got %q", over.Error)
	}
}

func TestExecuteFSRequestScopedContainment(t *testing.T) {
	root := t.TempDir()
	projA := filepath.Join(root, "proj-a")
	projB := filepath.Join(root, "proj-b")
	skillDir := filepath.Join(projA, ".agents", "skills", "demo")
	refDir := filepath.Join(skillDir, "references")
	if err := os.MkdirAll(refDir, 0755); err != nil {
		t.Fatalf("mkdir projA: %v", err)
	}
	if err := os.MkdirAll(projB, 0755); err != nil {
		t.Fatalf("mkdir projB: %v", err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: demo\n---\nHello scoped"), 0600); err != nil {
		t.Fatalf("write SKILL.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(refDir, "guide.md"), []byte("Guide content"), 0600); err != nil {
		t.Fatalf("write guide.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(refDir, "big.txt"), bytes.Repeat([]byte("x"), 1024), 0600); err != nil {
		t.Fatalf("write big.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(refDir, "bin.dat"), []byte{0x00, 0x01, 0x02, 0x03}, 0600); err != nil {
		t.Fatalf("write bin.dat: %v", err)
	}
	secretB := filepath.Join(projB, "secret.txt")
	if err := os.WriteFile(secretB, []byte("TOP_SECRET_PROJ_B"), 0600); err != nil {
		t.Fatalf("write secretB: %v", err)
	}

	if runtime.GOOS != "linux" {
		if r := executeFSRequest(root, protocol.FSRequest{
			Op:        "read_scoped",
			ScopeRoot: "proj-a/.agents/skills/demo",
			Path:      "references/guide.md",
		}); r.OK || !strings.Contains(r.Error, "unsupported on") {
			t.Fatalf("expected fail-closed unsupported on %s for read_scoped, got %+v", runtime.GOOS, r)
		}
		if r := executeFSRequest(root, protocol.FSRequest{
			Op:        "tree_scoped",
			ScopeRoot: "proj-a/.agents/skills/demo",
		}); r.OK || !strings.Contains(r.Error, "unsupported on") {
			t.Fatalf("expected fail-closed unsupported on %s for tree_scoped, got %+v", runtime.GOOS, r)
		}
		return
	}

	// Normal scoped read works
	okRead := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: "proj-a/.agents/skills/demo",
		Path:      "references/guide.md",
		MaxBytes:  2048,
	})
	if !okRead.OK {
		t.Fatalf("expected scoped read ok, got %q", okRead.Error)
	}
	decoded, err := base64.StdEncoding.DecodeString(okRead.ContentB64)
	if err != nil || string(decoded) != "Guide content" {
		t.Fatalf("unexpected decoded content: %q err=%v", string(decoded), err)
	}

	// max_bytes enforced
	if r := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: "proj-a/.agents/skills/demo",
		Path:      "references/big.txt",
		MaxBytes:  512,
	}); r.OK {
		t.Fatalf("expected max_bytes rejection")
	}

	// binary rejected
	if r := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: "proj-a/.agents/skills/demo",
		Path:      "references/bin.dat",
	}); r.OK {
		t.Fatalf("expected binary file rejection")
	}

	// Reject traversal, absolute, ADS, trailing dot/space, leading/trailing whitespace, empty segment, invalid UTF-8
	if err := os.WriteFile(filepath.Join(refDir, "badutf8.txt"), []byte{0xff, 0xfe, 'a', 'b'}, 0600); err != nil {
		t.Fatalf("write badutf8.txt: %v", err)
	}
	for _, bad := range []protocol.FSRequest{
		{Op: "read_scoped", ScopeRoot: "", Path: "SKILL.md"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo ", Path: "SKILL.md"},
		{Op: "read_scoped", ScopeRoot: "proj-a", Path: "../proj-b/secret.txt"},
		{Op: "read_scoped", ScopeRoot: "proj-a", Path: "/etc/passwd"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "SKILL.md:stream"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "references/guide."},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "references/guide.md "},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: " references/guide.md"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "references//guide.md"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "references/./guide.md"},
		{Op: "read_scoped", ScopeRoot: "proj-a/.agents/skills/demo", Path: "references/badutf8.txt"},
	} {
		if r := executeFSRequest(root, bad); r.OK {
			t.Fatalf("expected bad request rejected: %+v", bad)
		}
	}

	// Root project scope_root="." works for valid descendant
	if r := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: ".",
		Path:      "proj-a/.agents/skills/demo/references/guide.md",
	}); !r.OK {
		t.Fatalf("expected root scope_root='.' read ok, got %q", r.Error)
	}

	// C1 regressions: symlinks anywhere along scope_root or descendant pointing to sibling project in SAME allowedRoot MUST fail.
	mustSymlink := func(target, link string) {
		if err := os.Symlink(target, link); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("symlink unavailable on windows: %v", err)
			}
			t.Fatalf("symlink %s -> %s failed: %v", link, target, err)
		}
	}
	mustSymlink(secretB, filepath.Join(refDir, "leak-file.md"))
	if r := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: "proj-a/.agents/skills/demo",
		Path:      "references/leak-file.md",
	}); r.OK {
		t.Fatalf("expected symlink to sibling project to be rejected")
	}
	mustSymlink(projB, filepath.Join(skillDir, "leak-dir"))
	if r := executeFSRequest(root, protocol.FSRequest{
		Op:        "read_scoped",
		ScopeRoot: "proj-a/.agents/skills/demo",
		Path:      "leak-dir/secret.txt",
	}); r.OK {
		t.Fatalf("expected symlinked parent dir to sibling project to be rejected")
	}

	// Symlink at .agents itself (proj-c/.agents -> proj-b/.agents) MUST fail on both tree_scoped and read_scoped
	projBAgents := filepath.Join(projB, ".agents", "skills", "b-skill")
	if err := os.MkdirAll(projBAgents, 0755); err != nil {
		t.Fatalf("mkdir projB .agents: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projBAgents, "SKILL.md"), []byte("SECRET_B_SKILL"), 0600); err != nil {
		t.Fatalf("write projB SKILL.md: %v", err)
	}
	projC := filepath.Join(root, "proj-c")
	if err := os.MkdirAll(projC, 0755); err != nil {
		t.Fatalf("mkdir projC: %v", err)
	}
	mustSymlink(filepath.Join(projB, ".agents"), filepath.Join(projC, ".agents"))
	if r := executeFSRequest(root, protocol.FSRequest{Op: "tree_scoped", ScopeRoot: "proj-c", Path: ".agents"}); r.OK {
		t.Fatalf("expected symlinked .agents tree_scoped rejected")
	}
	if r := executeFSRequest(root, protocol.FSRequest{Op: "read_scoped", ScopeRoot: "proj-c", Path: ".agents/skills/b-skill/SKILL.md"}); r.OK {
		t.Fatalf("expected symlinked .agents read_scoped rejected")
	}

	// Symlink at scope_root itself (proj-link -> proj-b) MUST fail
	mustSymlink(projB, filepath.Join(root, "proj-link"))
	if r := executeFSRequest(root, protocol.FSRequest{Op: "read_scoped", ScopeRoot: "proj-link", Path: "secret.txt"}); r.OK {
		t.Fatalf("expected symlinked scope_root rejected")
	}

	// Swapped skill root after discovery (proj-d/.agents/skills/swap -> proj-b) MUST fail
	projDSkills := filepath.Join(projD(root), ".agents", "skills")
	if err := os.MkdirAll(projDSkills, 0755); err != nil {
		t.Fatalf("mkdir projD skills: %v", err)
	}
	mustSymlink(projB, filepath.Join(projDSkills, "swap"))
	if r := executeFSRequest(root, protocol.FSRequest{Op: "read_scoped", ScopeRoot: "proj-d", Path: ".agents/skills/swap/secret.txt"}); r.OK {
		t.Fatalf("expected symlinked skill root rejected")
	}

	// tree_scoped lists regular files/dirs and skips symlinks
	tr := executeFSRequest(root, protocol.FSRequest{
		Op:         "tree_scoped",
		ScopeRoot:  "proj-a/.agents/skills/demo",
		MaxDepth:   4,
		MaxResults: 100,
	})
	if !tr.OK {
		t.Fatalf("tree_scoped failed: %q", tr.Error)
	}
	for _, e := range tr.Entries {
		if strings.Contains(e.Path, "leak-") {
			t.Fatalf("tree_scoped leaked symlink entry: %+v", e)
		}
	}
	foundGuide := false
	for _, e := range tr.Entries {
		if e.Path == "references/guide.md" && e.Type == "file" {
			foundGuide = true
		}
	}
	if !foundGuide {
		t.Fatalf("tree_scoped missing references/guide.md: %+v", tr.Entries)
	}

	// tree_scoped respects max_results & truncated
	trCap := executeFSRequest(root, protocol.FSRequest{
		Op:         "tree_scoped",
		ScopeRoot:  "proj-a/.agents/skills/demo",
		MaxDepth:   4,
		MaxResults: 2,
	})
	if !trCap.OK || !trCap.Truncated || len(trCap.Entries) != 2 {
		t.Fatalf("expected truncated tree_scoped with 2 entries, got %+v", trCap)
	}

	// M1: large directory (>2000 entries) sets Truncated cleanly without unbounded ReadDir(-1)
	bigDir := filepath.Join(root, "big-dir")
	if err := os.MkdirAll(bigDir, 0755); err != nil {
		t.Fatalf("mkdir bigDir: %v", err)
	}
	for i := 0; i < 2050; i++ {
		if err := os.WriteFile(filepath.Join(bigDir, fmt.Sprintf("f-%04d.txt", i)), []byte("x"), 0600); err != nil {
			t.Fatalf("write big file %d: %v", i, err)
		}
	}
	trBig := executeFSRequest(root, protocol.FSRequest{
		Op:         "tree_scoped",
		ScopeRoot:  "big-dir",
		MaxDepth:   2,
		MaxResults: 500,
	})
	if !trBig.OK || !trBig.Truncated {
		t.Fatalf("expected truncated=true for >2000 dir entries, got ok=%v truncated=%v err=%q len=%d", trBig.OK, trBig.Truncated, trBig.Error, len(trBig.Entries))
	}
}

func projD(root string) string {
	return filepath.Join(root, "proj-d")
}

func TestExecuteFSRequestSkipsBuildAndCacheDirsUnlessTargeted(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{
		"app/src/main.kt":                                   "NOISE_PROBE main\n",
		"app/build/generated.kt":                            "NOISE_PROBE build_gen\n",
		"app/build/outputs/apk/release/app-release.apk":     "APK_BYTES",
		".gradle/cache.txt":                                 "NOISE_PROBE gradle\n",
		".cxx/foo.cpp":                                      "NOISE_PROBE cxx\n",
		"target/debug/a.rs":                                 "NOISE_PROBE target\n",
		"__pycache__/a.py":                                  "NOISE_PROBE pycache\n",
		".venv/lib.py":                                      "NOISE_PROBE venv\n",
		".idea/misc.xml":                                    "NOISE_PROBE idea\n",
	}
	for rel, content := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	// 1. tree from root skips all build/cache dirs
	tr := executeFSRequest(root, protocol.FSRequest{ID: "t1", Op: "tree", Path: "", MaxDepth: 6, MaxResults: 200})
	if !tr.OK {
		t.Fatalf("tree failed: %+v", tr)
	}
	for _, e := range tr.Entries {
		for _, noisy := range []string{"build", ".gradle", ".cxx", "target", "__pycache__", ".venv", ".idea"} {
			if e.Name == noisy || strings.Contains("/"+e.Path+"/", "/"+noisy+"/") {
				t.Fatalf("tree should skip %s, got entry %+v", noisy, e)
			}
		}
	}

	// 2. grep from root skips all build/cache dirs, finds only app/src/main.kt
	gr := executeFSRequest(root, protocol.FSRequest{ID: "g1", Op: "grep", Path: "", Pattern: "NOISE_PROBE"})
	if !gr.OK || len(gr.Grep) != 1 || gr.Grep[0].Path != "app/src/main.kt" {
		t.Fatalf("expected only app/src/main.kt from root grep, got %+v", gr)
	}

	// 3. glob("**/*.kt") skips app/build/generated.kt
	gl := executeFSRequest(root, protocol.FSRequest{ID: "gl1", Op: "glob", Path: "", Pattern: "**/*.kt"})
	if !gl.OK || len(gl.Matches) != 1 || gl.Matches[0] != "app/src/main.kt" {
		t.Fatalf("expected only app/src/main.kt from glob **/*.kt, got %+v", gl)
	}

	// 4. Explicit glob mentioning build still finds app-release.apk
	glApk := executeFSRequest(root, protocol.FSRequest{ID: "gl2", Op: "glob", Path: "", Pattern: "app/build/outputs/apk/**/*.apk"})
	if !glApk.OK || len(glApk.Matches) != 1 || glApk.Matches[0] != "app/build/outputs/apk/release/app-release.apk" {
		t.Fatalf("expected targeted build apk glob to match, got %+v", glApk)
	}

	// 5. Explicit grep scoped to app/build still finds app/build/generated.kt
	grBuild := executeFSRequest(root, protocol.FSRequest{ID: "g2", Op: "grep", Path: "app/build", Pattern: "NOISE_PROBE"})
	if !grBuild.OK || len(grBuild.Grep) != 1 || grBuild.Grep[0].Path != "generated.kt" {
		t.Fatalf("expected explicit app/build grep to find generated.kt, got %+v", grBuild)
	}
}

