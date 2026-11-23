//go:build !windows

package agent

import (
	"os/exec"
	"syscall"
	"time"
)

func prepareExecCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killExecTree(cmd *exec.Cmd, waitDone <-chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	go func() {
		timer := time.NewTimer(200 * time.Millisecond)
		defer timer.Stop()
		if waitDone != nil {
			select {
			case <-waitDone:
				return
			case <-timer.C:
			}
		} else {
			<-timer.C
		}
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = cmd.Process.Kill()
	}()
}
