//go:build !windows

package agent

type driveRoot struct {
	Name string
	Root string
}

func defaultMultiDriveMode(_ string) bool {
	return false
}

func enumerateWindowsDrives() []driveRoot {
	return nil
}
