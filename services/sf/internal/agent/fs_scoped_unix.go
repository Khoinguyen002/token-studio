//go:build linux

package agent

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"ssh-fleet/internal/protocol"
)

func openScopedDirFd(realScopeRoot string, relSegs []string) (int, error) {
	dirFd, err := syscall.Open(realScopeRoot, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	for _, seg := range relSegs {
		nextFd, oErr := syscall.Openat(dirFd, seg, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
		_ = syscall.Close(dirFd)
		if oErr != nil {
			if errors.Is(oErr, syscall.ELOOP) || errors.Is(oErr, syscall.ENOTDIR) {
				return -1, errors.New("symlink or non-directory component rejected inside scope_root")
			}
			return -1, oErr
		}
		dirFd = nextFd
	}
	return dirFd, nil
}

func openScopedFile(realScopeRoot string, relSegs []string, maxBytes int64) ([]byte, os.FileInfo, error) {
	if len(relSegs) == 0 {
		return nil, nil, errors.New("missing path")
	}
	dirSegs := relSegs[:len(relSegs)-1]
	leaf := relSegs[len(relSegs)-1]

	dirFd, err := openScopedDirFd(realScopeRoot, dirSegs)
	if err != nil {
		return nil, nil, err
	}
	defer syscall.Close(dirFd)

	fileFd, err := syscall.Openat(dirFd, leaf, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, nil, errors.New("symlink rejected inside scope_root")
		}
		return nil, nil, err
	}
	f := os.NewFile(uintptr(fileFd), leaf)
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, nil, errors.New("scoped read only supports regular files")
	}
	if st.Size() > maxBytes {
		return nil, nil, fmt.Errorf("file exceeds %d bytes limit", maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, nil, fmt.Errorf("file exceeds %d bytes limit", maxBytes)
	}
	return data, st, nil
}

func listScopedTree(realScopeRoot string, subSegs []string, maxDepth, maxResults int) ([]protocol.FSEntry, bool, error) {
	rootFd, err := openScopedDirFd(realScopeRoot, subSegs)
	if err != nil {
		return nil, false, err
	}

	entries := make([]protocol.FSEntry, 0, 64)
	truncated := false
	visited := 0
	const maxVisited = 2000

	var walk func(fd int, relPrefix string, depth int) error
	walk = func(fd int, relPrefix string, depth int) error {
		defer syscall.Close(fd)
		if depth > maxDepth {
			return nil
		}
		dupFd, dErr := syscall.Dup(fd)
		if dErr != nil {
			return dErr
		}
		syscall.CloseOnExec(dupFd)
		dirFile := os.NewFile(uintptr(dupFd), relPrefix)
		dirEntries := make([]os.DirEntry, 0, 128)
		const readDirBatch = 128
		hitBudget := false
		var rErr error
		for {
			remaining := maxVisited - visited
			if remaining <= 0 {
				hitBudget = true
				break
			}
			batchSize := readDirBatch
			if remaining+1 < batchSize {
				batchSize = remaining + 1
			}
			batch, bErr := dirFile.ReadDir(batchSize)
			if len(batch) > 0 {
				allowed := remaining - len(dirEntries)
				if len(batch) > allowed {
					dirEntries = append(dirEntries, batch[:allowed]...)
					hitBudget = true
					break
				}
				dirEntries = append(dirEntries, batch...)
			}
			if bErr != nil {
				if !errors.Is(bErr, io.EOF) {
					rErr = bErr
				}
				break
			}
		}
		_ = dirFile.Close()
		if rErr != nil {
			return rErr
		}
		sort.Slice(dirEntries, func(i, j int) bool {
			return dirEntries[i].Name() < dirEntries[j].Name()
		})
		for _, de := range dirEntries {
			visited++
			if visited > maxVisited {
				truncated = true
				return nil
			}
			name := de.Name()
			if name == "" || name == "." || name == ".." || isIgnoredWalkDir(name) {
				continue
			}
			// Never follow or enumerate symlinks inside scoped tree.
			if de.Type()&os.ModeSymlink != 0 {
				continue
			}
			if len(entries) >= maxResults {
				truncated = true
				return nil
			}
			relPath := name
			if relPrefix != "" {
				relPath = relPrefix + "/" + name
			}
			if de.Type().IsDir() {
				childFd, oErr := syscall.Openat(fd, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
				if oErr != nil {
					if !errors.Is(oErr, syscall.ELOOP) && !errors.Is(oErr, syscall.ENOTDIR) && !errors.Is(oErr, syscall.ENOENT) {
						truncated = true
					}
					continue
				}
				mtime := int64(0)
				dupStatFd, dupErr := syscall.Dup(childFd)
				if dupErr == nil {
					syscall.CloseOnExec(dupStatFd)
					sf := os.NewFile(uintptr(dupStatFd), name)
					if info, iErr := sf.Stat(); iErr == nil {
						mtime = info.ModTime().UnixMilli()
					} else {
						truncated = true
					}
					_ = sf.Close()
				} else {
					truncated = true
				}
				entries = append(entries, protocol.FSEntry{
					Name:    name,
					Path:    filepath.ToSlash(relPath),
					Type:    "directory",
					Size:    0,
					MtimeMs: mtime,
				})
				if depth < maxDepth {
					if wErr := walk(childFd, relPath, depth+1); wErr != nil {
						return wErr
					}
				} else {
					_ = syscall.Close(childFd)
				}
			} else if de.Type()&os.ModeSymlink == 0 {
				// Use openat+O_NOFOLLOW+O_NONBLOCK so we never rely on dirFile.Name(),
				// never follow symlinks, and never block on FIFOs.
				probeFd, pErr := syscall.Openat(fd, name, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
				if pErr != nil {
					if !errors.Is(pErr, syscall.ELOOP) && !errors.Is(pErr, syscall.ENOTDIR) && !errors.Is(pErr, syscall.ENOENT) {
						truncated = true
					}
					continue
				}
				pf := os.NewFile(uintptr(probeFd), name)
				info, iErr := pf.Stat()
				if iErr != nil {
					_ = pf.Close()
					truncated = true
					continue
				}
				if info.IsDir() {
					entries = append(entries, protocol.FSEntry{
						Name:    name,
						Path:    filepath.ToSlash(relPath),
						Type:    "directory",
						Size:    0,
						MtimeMs: info.ModTime().UnixMilli(),
					})
					if depth < maxDepth {
						dupDir, dupErr := syscall.Dup(probeFd)
						_ = pf.Close()
						if dupErr == nil {
							syscall.CloseOnExec(dupDir)
							if wErr := walk(dupDir, relPath, depth+1); wErr != nil {
								return wErr
							}
						} else {
							truncated = true
						}
					} else {
						_ = pf.Close()
					}
				} else if info.Mode().IsRegular() {
					_ = pf.Close()
					entries = append(entries, protocol.FSEntry{
						Name:    name,
						Path:    filepath.ToSlash(relPath),
						Type:    "file",
						Size:    info.Size(),
						MtimeMs: info.ModTime().UnixMilli(),
					})
				} else {
					_ = pf.Close()
				}
			}
			if truncated {
				return nil
			}
		}
		if hitBudget {
			truncated = true
		}
		return nil
	}

	if err := walk(rootFd, "", 1); err != nil {
		return nil, false, err
	}
	sort.Slice(entries, func(i, j int) bool {
		return strings.Compare(entries[i].Path, entries[j].Path) < 0
	})
	return entries, truncated, nil
}
