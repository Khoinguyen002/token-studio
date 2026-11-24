package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ssh-fleet/internal/protocol"
)

func TestParseExecArgs(t *testing.T) {
	cases := []struct {
		name    string
		args    []string
		want    execOpts
		wantErr bool
	}{
		{
			name: "target with dash-dash and flags command",
			args: []string{"khoi", "--", "ls", "-la"},
			want: execOpts{targetQuery: "khoi", command: "ls -la", waitSec: 45},
		},
		{
			name: "target without dash-dash",
			args: []string{"khoi", "ls", "-la"},
			want: execOpts{targetQuery: "khoi", command: "ls -la", waitSec: 45},
		},
		{
			name: "flags before target with dash-dash",
			args: []string{"--wake", "--cwd", "/tmp", "khoi", "--", "echo", "hi"},
			want: execOpts{targetQuery: "khoi", command: "echo hi", dir: "/tmp", wakeFirst: true, waitSec: 45},
		},
		{
			name: "flags after target before dash-dash",
			args: []string{"khoi", "--cwd", "/tmp", "--timeout", "10", "--", "uname", "-a"},
			want: execOpts{targetQuery: "khoi", command: "uname -a", dir: "/tmp", waitSec: 45, timeoutSec: 10},
		},
		{
			name: "short no-stdin flag",
			args: []string{"-n", "khoi", "hostname"},
			want: execOpts{targetQuery: "khoi", command: "hostname", waitSec: 45, noStdin: true},
		},
		{
			name:    "missing target and command",
			args:    nil,
			wantErr: true,
		},
		{
			name:    "missing command with dash-dash",
			args:    []string{"khoi", "--"},
			wantErr: true,
		},
		{
			name:    "missing command without dash-dash",
			args:    []string{"khoi"},
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseExecArgs(tc.args)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestCmdJoinSSHConfigOptIn(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/nodes" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"nodes": []protocol.NodeInfo{
					{NodeID: "desktop-1", Name: "DESKTOP-TEST", SSHUser: "Archer", Online: true},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	// 1. Default `sf join` must NOT create/modify ~/.ssh/config.
	homeDefault := t.TempDir()
	t.Setenv("HOME", homeDefault)
	t.Setenv("SF_CONFIG", filepath.Join(homeDefault, "config.json"))
	t.Setenv("SF_SYNC_SSH", "")
	if err := cmdJoin([]string{"--hub", srv.URL, "--token", "sfn_test_token", "--no-agent"}); err != nil {
		t.Fatalf("cmdJoin default error: %v", err)
	}
	sshCfgDefault := filepath.Join(homeDefault, ".ssh", "config")
	if _, err := os.Stat(sshCfgDefault); !os.IsNotExist(err) {
		t.Fatalf("expected %s not to exist by default, got err=%v", sshCfgDefault, err)
	}

	// 2. Opt-in `sf join --sync-ssh` writes the managed block.
	homeOptIn := t.TempDir()
	t.Setenv("HOME", homeOptIn)
	t.Setenv("SF_CONFIG", filepath.Join(homeOptIn, "config.json"))
	if err := cmdJoin([]string{"--hub", srv.URL, "--token", "sfn_test_token", "--no-agent", "--sync-ssh"}); err != nil {
		t.Fatalf("cmdJoin --sync-ssh error: %v", err)
	}
	sshCfgOptIn := filepath.Join(homeOptIn, ".ssh", "config")
	raw, err := os.ReadFile(sshCfgOptIn)
	if err != nil {
		t.Fatalf("expected %s to exist with --sync-ssh: %v", sshCfgOptIn, err)
	}
	if !strings.Contains(string(raw), "Host DESKTOP-TEST") {
		t.Fatalf("expected DESKTOP-TEST in synced ssh config, got:\n%s", string(raw))
	}
}
