//go:build !linux

package agent

import (
	"fmt"
	"os"
	"runtime"

	"ssh-fleet/internal/protocol"
)

// Fail closed on platforms where pure stdlib Go 1.22 lacks handle-based
// openat(O_NOFOLLOW) traversal guarantees against symlink/reparse TOCTOU races.
func openScopedFile(_ string, _ []string, _ int64) ([]byte, os.FileInfo, error) {
	return nil, nil, fmt.Errorf("scoped filesystem operations are unsupported on %s (fail-closed)", runtime.GOOS)
}

func listScopedTree(_ string, _ []string, _, _ int) ([]protocol.FSEntry, bool, error) {
	return nil, false, fmt.Errorf("scoped filesystem operations are unsupported on %s (fail-closed)", runtime.GOOS)
}
