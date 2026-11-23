//go:build windows

package agent

import (
	"os/exec"
	"strconv"
)

func prepareExecCmd(_ *exec.Cmd) {}

func killExecTree(cmd *exec.Cmd, _ <-chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid)).Run()
	}
	_ = cmd.Process.Kill()
}
