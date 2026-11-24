package agent

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"

	"ssh-fleet/internal/protocol"
)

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

