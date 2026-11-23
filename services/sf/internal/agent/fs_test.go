package agent

import (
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
