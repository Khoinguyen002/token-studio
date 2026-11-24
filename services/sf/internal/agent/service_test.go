package agent

import (
	"strings"
	"testing"
)

func TestGenerateServiceFileWindowsVBSQuoting(t *testing.T) {
	t.Setenv("APPDATA", `C:\Users\Test User\AppData\Roaming`)

	binPath := `C:\Users\Test User\.local\bin\sf.exe`
	targetPath, content, _, err := GenerateServiceFile(
		"windows",
		binPath,
		"https://hub.example.com",
		"sfn_token",
		"win-node-1",
		"My Windows PC",
		22,
	)
	if err != nil {
		t.Fatalf("GenerateServiceFile(windows) error: %v", err)
	}
	if !strings.HasSuffix(targetPath, "ssh-fleet-agent.vbs") {
		t.Fatalf("unexpected targetPath: %q", targetPath)
	}
	if strings.Contains(content, `\"`) {
		t.Fatalf("Windows VBS must never use backslash quote escapes (invalid VBScript): %q", content)
	}

	wantLine2 := `WshShell.Run """` + binPath + `"" agent", 0, False`
	lines := strings.Split(strings.TrimRight(content, "\r\n"), "\r\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 CRLF lines in VBS, got %d: %q", len(lines), content)
	}
	if lines[0] != `Set WshShell = CreateObject("WScript.Shell")` {
		t.Fatalf("unexpected line 1: %q", lines[0])
	}
	if lines[1] != wantLine2 {
		t.Fatalf("unexpected line 2:\n got: %q\nwant: %q", lines[1], wantLine2)
	}
}

func TestGenerateServiceFileLinuxAndDarwin(t *testing.T) {
	_, linuxUnit, _, err := GenerateServiceFile("linux", "/usr/local/bin/sf", "https://hub", "tok", "n1", "Linux Box", 22)
	if err != nil {
		t.Fatalf("GenerateServiceFile(linux) error: %v", err)
	}
	if !strings.Contains(linuxUnit, `ExecStart="/usr/local/bin/sf" agent`) {
		t.Fatalf("unexpected linux unit:\n%s", linuxUnit)
	}

	_, darwinPlist, _, err := GenerateServiceFile("darwin", "/usr/local/bin/sf", "https://hub", "tok", "n2", "Mac Mini", 22)
	if err != nil {
		t.Fatalf("GenerateServiceFile(darwin) error: %v", err)
	}
	if !strings.Contains(darwinPlist, "<string>/usr/local/bin/sf</string>") {
		t.Fatalf("unexpected darwin plist:\n%s", darwinPlist)
	}
}
