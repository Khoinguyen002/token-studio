package agent

import (
	"os/exec"
	"runtime"
	"strings"
	"testing"

	"ssh-fleet/internal/protocol"
)

func TestMergeProcessEnv(t *testing.T) {
	base := []string{
		"PATH=/usr/bin",
		"NODE_SECRET=from-node-env",
		"MixedCase=orig",
	}
	extra := map[string]string{
		"LITERAL_SECRET": "p@ss${NODE_SECRET}word",
		"EXPANDED_VAL":   "Bearer ${NODE_SECRET} & ${MISSING_VAR}",
		"mixedcase":      "overwritten",
		"NEW_KEY":        "123",
	}

	gotUnix := mergeProcessEnv(base, extra, []string{"EXPANDED_VAL"}, false)
	envUnix := envSliceToMap(gotUnix)
	if envUnix["LITERAL_SECRET"] != "p@ss${NODE_SECRET}word" {
		t.Fatalf("literal secret should not expand: got %q", envUnix["LITERAL_SECRET"])
	}
	if envUnix["EXPANDED_VAL"] != "Bearer from-node-env & ${MISSING_VAR}" {
		t.Fatalf("expanded value mismatch: got %q", envUnix["EXPANDED_VAL"])
	}
	if envUnix["MixedCase"] != "orig" || envUnix["mixedcase"] != "overwritten" {
		t.Fatalf("unix case-sensitive overwrite mismatch: %+v", envUnix)
	}
	if envUnix["NEW_KEY"] != "123" {
		t.Fatalf("missing NEW_KEY: %+v", envUnix)
	}

	gotWin := mergeProcessEnv(base, extra, []string{"EXPANDED_VAL"}, true)
	if countPrefix(gotWin, "mixedcase=", true) != 1 {
		t.Fatalf("windows case-insensitive merge should replace MixedCase cleanly: %v", gotWin)
	}
	envWin := envSliceToMap(gotWin)
	if envWin["mixedcase"] != "overwritten" {
		t.Fatalf("windows overwrite mismatch: %+v", envWin)
	}
}

func TestBuildExecCmdForRequestDirectNoShellExpansion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX printf test")
	}
	printfBin, err := exec.LookPath("printf")
	if err != nil {
		t.Skip("printf not found in PATH")
	}

	literalArg := "hello $HOME ; echo SHOULD_NOT_RUN"
	cmd := buildExecCmdForRequest(protocol.ExecStartRequest{
		Command:       printfBin,
		Args:          []string{"%s|%s", literalArg, "second arg"},
		Env:           map[string]string{"DIRECT_TEST": "ok"},
		ExpandEnvKeys: nil,
		Direct:        true,
	})
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("direct exec failed: %v", err)
	}
	want := literalArg + "|second arg"
	if string(out) != want {
		t.Fatalf("direct exec expanded or mangled args: got %q want %q", string(out), want)
	}
}

func envSliceToMap(items []string) map[string]string {
	out := make(map[string]string, len(items))
	for _, it := range items {
		eq := strings.IndexByte(it, '=')
		if eq <= 0 {
			continue
		}
		out[it[:eq]] = it[eq+1:]
	}
	return out
}

func countPrefix(items []string, prefix string, fold bool) int {
	n := 0
	for _, it := range items {
		if fold {
			if len(it) >= len(prefix) && strings.EqualFold(it[:len(prefix)], prefix) {
				n++
			}
		} else if strings.HasPrefix(it, prefix) {
			n++
		}
	}
	return n
}
