//go:build windows

package agent

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const (
	winDriveUnknown   = 0
	winDriveNoRootDir = 1
	winDriveRemovable = 2
	winDriveFixed     = 3
	winDriveRemote    = 4
	winDriveCDROM     = 5
	winDriveRAMDisk   = 6
)

var (
	kernel32DLL         = syscall.NewLazyDLL("kernel32.dll")
	procGetLogicalDrive = kernel32DLL.NewProc("GetLogicalDrives")
	procGetDriveTypeW   = kernel32DLL.NewProc("GetDriveTypeW")
)

type driveRoot struct {
	Name string // e.g. "C:"
	Root string // e.g. "C:\"
}

func defaultMultiDriveMode(explicitFSRoot string) bool {
	return strings.TrimSpace(explicitFSRoot) == ""
}

func enumerateWindowsDrives() []driveRoot {
	mask, _, _ := procGetLogicalDrive.Call()
	if mask == 0 {
		return nil
	}
	drives := make([]driveRoot, 0, 8)
	for i := 0; i < 26; i++ {
		if mask&(1<<uint(i)) == 0 {
			continue
		}
		letter := byte('A' + i)
		name := string([]byte{letter, ':'})
		root := name + `\`

		rootUTF16, err := syscall.UTF16PtrFromString(root)
		if err != nil {
			continue
		}
		driveType, _, _ := procGetDriveTypeW.Call(uintptr(unsafe.Pointer(rootUTF16)))
		switch driveType {
		case winDriveFixed, winDriveRemote, winDriveRAMDisk:
			// Always check accessibility below.
		case winDriveRemovable:
			// Skip legacy floppy letters A:/B: to avoid stalling on empty floppy drives.
			if letter == 'A' || letter == 'B' {
				continue
			}
		case winDriveUnknown, winDriveNoRootDir, winDriveCDROM:
			continue
		default:
			continue
		}

		if st, err := os.Stat(root); err == nil && st.IsDir() {
			drives = append(drives, driveRoot{Name: name, Root: root})
		}
	}
	return drives
}
