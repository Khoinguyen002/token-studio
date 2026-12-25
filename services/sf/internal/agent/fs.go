package agent

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"ssh-fleet/internal/protocol"
	"ssh-fleet/internal/ws"
)

const (
	maxGrepFileBytes   = 2 * 1024 * 1024
	maxGrepLineRunes   = 500
	defaultTreeDepth   = 4
	maxTreeDepthCap    = 8
	defaultTreeResults = 2000
	maxTreeResultsCap  = 5000
	defaultGlobResults = 200
	maxGlobResultsCap  = 500
	defaultGrepResults = 100
	maxGrepResultsCap  = 200

	defaultFSStreamPingInterval = 25 * time.Second
	defaultFSStreamReadTimeout  = 65 * time.Second
)

var ignoredFSDirs = map[string]bool{
	"node_modules": true,
	".git":         true,
	"dist":         true,
	".pnpm-store":  true,
	".next":        true,
	".turbo":       true,
	"coverage":     true,
	".gradle":      true,
	".cxx":         true,
	"__pycache__":  true,
	".venv":        true,
	".idea":        true,
}

var ignoredBuildOutputDirs = map[string]bool{
	"build":  true,
	"target": true,
}

var ignoredDriveSystemDirs = map[string]bool{
	"$recycle.bin":              true,
	"system volume information": true,
	"config.msi":                true,
	"recovery":                  true,
}

func isIgnoredWalkDir(name string) bool {
	if ignoredFSDirs[name] {
		return true
	}
	return ignoredDriveSystemDirs[strings.ToLower(name)]
}

func globPatternMentionsSegment(pattern, seg string) bool {
	if pattern == "" || seg == "" {
		return false
	}
	for _, part := range strings.Split(strings.ReplaceAll(pattern, "\\", "/"), "/") {
		if part == seg {
			return true
		}
	}
	return false
}

func isIgnoredWalkDirForOp(name, op, pattern string) bool {
	if isIgnoredWalkDir(name) {
		return true
	}
	if ignoredBuildOutputDirs[name] {
		if op == "glob" && globPatternMentionsSegment(pattern, name) {
			return false
		}
		return true
	}
	return false
}

type fsConfig struct {
	ExtraRoots  map[string]string
	DefaultRoot string
	MultiDrive  bool
	ListDrives  func() []driveRoot
	TmpRoot     string
}

func defaultPosixTmpRoot() string {
	if runtime.GOOS == "windows" {
		return ""
	}
	return "/tmp"
}

func (c *Client) fsRoot() string {
	if r := strings.TrimSpace(c.opts.FSRoot); r != "" {
		if abs, err := filepath.Abs(r); err == nil {
			return abs
		}
		return r
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	if wd, err := os.Getwd(); err == nil && wd != "" {
		return wd
	}
	return "."
}

// SF_FS_ROOTS is an opt-in JSON map of names to absolute directories.
// Keep the default root flat so stored project paths remain valid.
func extraFSRoots(raw string) map[string]string {
	var roots map[string]string
	if json.Unmarshal([]byte(raw), &roots) != nil {
		return nil
	}
	for name, root := range roots {
		if !rootNamePattern.MatchString(name) || !filepath.IsAbs(root) {
			return nil
		}
	}
	return roots
}

var rootNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

func (c *Client) fsConfig() fsConfig {
	return fsConfig{
		DefaultRoot: c.fsRoot(),
		ExtraRoots:  extraFSRoots(os.Getenv("SF_FS_ROOTS")),
		MultiDrive:  defaultMultiDriveMode(c.opts.FSRoot),
		ListDrives:  enumerateWindowsDrives,
		TmpRoot:     defaultPosixTmpRoot(),
	}
}

func (cfg fsConfig) drives() []driveRoot {
	if !cfg.MultiDrive || cfg.ListDrives == nil {
		return nil
	}
	return cfg.ListDrives()
}

func canonicalRootPath(root string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("invalid fs root: %w", err)
	}
	if realRoot, err := filepath.EvalSymlinks(absRoot); err == nil {
		return realRoot, nil
	}
	if _, err := os.Stat(absRoot); err != nil {
		return "", fmt.Errorf("fs root unavailable: %w", err)
	}
	return absRoot, nil
}

func parseDrivePath(rel string) (driveName string, subSegs []string, isDrive bool, err error) {
	if !hasWindowsDrivePrefix(rel) {
		return "", nil, false, nil
	}
	letter := rel[0]
	if letter >= 'a' && letter <= 'z' {
		letter = letter - 'a' + 'A'
	}
	driveName = string([]byte{letter, ':'})
	rest := rel[2:]
	if rest == "" {
		return driveName, nil, true, nil
	}
	if rest[0] != '/' && rest[0] != '\\' {
		return "", nil, true, errors.New("invalid drive path: expected X:/...")
	}
	rawSegs := strings.FieldsFunc(rest, func(r rune) bool { return r == '/' || r == '\\' })
	segs := make([]string, 0, len(rawSegs))
	for _, s := range rawSegs {
		if s == ".." {
			return "", nil, true, errors.New("path must stay inside drive root")
		}
		if s == "" || s == "." {
			continue
		}
		segs = append(segs, s)
	}
	return driveName, segs, true, nil
}

func resolveExecDir(baseRoot, dir string) (string, error) {
	return resolveExecDirWithConfig(fsConfig{DefaultRoot: baseRoot}, dir)
}

func resolveExecDirWithConfig(cfg fsConfig, dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		if cfg.DefaultRoot != "" {
			return cfg.DefaultRoot, nil
		}
		if home, err := os.UserHomeDir(); err == nil {
			return home, nil
		}
		return "", nil
	}
	if dir == "~" || strings.HasPrefix(dir, "~/") || strings.HasPrefix(dir, `~\`) {
		home, err := os.UserHomeDir()
		if err == nil && home != "" {
			if dir == "~" {
				return home, nil
			}
			return filepath.Join(home, filepath.FromSlash(dir[2:])), nil
		}
	}
	if cfg.MultiDrive && hasWindowsDrivePrefix(dir) {
		_, _, target, _, err := resolveFSPathWithConfig(cfg, dir, true)
		if err != nil {
			return "", err
		}
		return target, nil
	}
	if filepath.IsAbs(dir) {
		return dir, nil
	}
	if cfg.DefaultRoot == "" {
		return "", errors.New("fs_root unavailable for relative cwd")
	}
	_, _, target, _, err := resolveFSPathWithConfig(cfg, dir, true)
	if err != nil {
		return "", err
	}
	return target, nil
}

func isInsideRoot(realRoot, target string) bool {
	rel, err := filepath.Rel(realRoot, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

func isInsideAnyRoot(realRoots []string, target string) bool {
	for _, r := range realRoots {
		if isInsideRoot(r, target) {
			return true
		}
	}
	return false
}

func hasWindowsDrivePrefix(p string) bool {
	if len(p) < 2 {
		return false
	}
	c := p[0]
	return ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) && p[1] == ':'
}

// resolveFSPath resolves a client-supplied relative path safely inside root,
// rejecting absolute paths, `..` traversal, and symlinks pointing outside root.
func resolveFSPath(root, rel string, allowRoot bool) (string, string, error) {
	_, realRoot, target, _, err := resolveFSPathWithConfig(fsConfig{DefaultRoot: root}, rel, allowRoot)
	return realRoot, target, err
}

func resolveCandidateInsideRoots(allowedRoots []string, baseRealRoot string, segs []string) (string, error) {
	candidate := filepath.Join(append([]string{baseRealRoot}, segs...)...)
	if _, lerr := os.Lstat(candidate); lerr == nil {
		realTarget, evalErr := filepath.EvalSymlinks(candidate)
		if evalErr != nil {
			return "", errors.New("path target is an unreadable or broken symlink")
		}
		if !isInsideAnyRoot(allowedRoots, realTarget) {
			return "", errors.New("symlink escapes fs root")
		}
		return realTarget, nil
	} else if !os.IsNotExist(lerr) {
		return "", lerr
	}

	cursor := filepath.Dir(candidate)
	for {
		if _, lerr := os.Lstat(cursor); lerr == nil {
			realParent, evalErr := filepath.EvalSymlinks(cursor)
			if evalErr != nil {
				return "", errors.New("ancestor symlink is invalid")
			}
			if !isInsideAnyRoot(allowedRoots, realParent) {
				return "", errors.New("ancestor symlink escapes fs root")
			}
			break
		}
		parent := filepath.Dir(cursor)
		if parent == cursor {
			break
		}
		cursor = parent
	}

	if !isInsideAnyRoot(allowedRoots, candidate) {
		return "", errors.New("path escapes fs root")
	}
	return candidate, nil
}

func parsePosixTmpPath(rel string) (segs []string, isTmp bool, err error) {
	var rest string
	switch {
	case rel == "/tmp":
		return nil, true, nil
	case strings.HasPrefix(rel, "/tmp/"):
		rest = rel[len("/tmp/"):]
	case runtime.GOOS == "darwin" && rel == "/private/tmp":
		return nil, true, nil
	case runtime.GOOS == "darwin" && strings.HasPrefix(rel, "/private/tmp/"):
		rest = rel[len("/private/tmp/"):]
	default:
		return nil, false, nil
	}
	rawSegs := strings.FieldsFunc(rest, func(r rune) bool { return r == '/' || r == '\\' })
	segs = make([]string, 0, len(rawSegs))
	for _, s := range rawSegs {
		if s == ".." {
			return nil, true, errors.New("path must stay inside /tmp")
		}
		if s == "" || s == "." {
			continue
		}
		segs = append(segs, s)
	}
	return segs, true, nil
}

func resolveFSPathWithConfig(cfg fsConfig, rel string, allowRoot bool) ([]string, string, string, bool, error) {
	if strings.ContainsRune(rel, '\x00') {
		return nil, "", "", false, errors.New("invalid path")
	}

	trimmed := strings.TrimSpace(rel)
	if cfg.MultiDrive {
		if trimmed == "" || trimmed == "." {
			if !allowRoot {
				return nil, "", "", false, errors.New("missing path")
			}
			return nil, "", "", true, nil
		}
		if hasWindowsDrivePrefix(trimmed) {
			driveName, segs, _, err := parseDrivePath(trimmed)
			if err != nil {
				return nil, "", "", false, err
			}
			drives := cfg.drives()
			var matchedRoot string
			allowedRoots := make([]string, 0, len(drives))
			for _, d := range drives {
				realD, cErr := canonicalRootPath(d.Root)
				if cErr == nil {
					allowedRoots = append(allowedRoots, realD)
				}
				if strings.EqualFold(d.Name, driveName) {
					if cErr != nil {
						return nil, "", "", false, fmt.Errorf("drive %s unavailable: %w", driveName, cErr)
					}
					matchedRoot = realD
				}
			}
			if matchedRoot == "" {
				return nil, "", "", false, fmt.Errorf("drive not found: %s", driveName)
			}
			if len(segs) == 0 {
				if !allowRoot {
					return nil, "", "", false, errors.New("cannot operate directly on drive root")
				}
				return allowedRoots, matchedRoot, matchedRoot, false, nil
			}
			target, err := resolveCandidateInsideRoots(allowedRoots, matchedRoot, segs)
			if err != nil {
				return nil, "", "", false, err
			}
			return allowedRoots, matchedRoot, target, false, nil
		}
	}

	if cfg.TmpRoot != "" {
		if segs, isTmp, err := parsePosixTmpPath(trimmed); isTmp {
			if err != nil {
				return nil, "", "", false, err
			}
			realTmp, err := canonicalRootPath(cfg.TmpRoot)
			if err != nil {
				return nil, "", "", false, err
			}
			if len(segs) == 0 {
				if !allowRoot {
					return nil, "", "", false, errors.New("cannot operate directly on /tmp")
				}
				return []string{realTmp}, realTmp, realTmp, false, nil
			}
			target, err := resolveCandidateInsideRoots([]string{realTmp}, realTmp, segs)
			if err != nil {
				return nil, "", "", false, err
			}
			return []string{realTmp}, realTmp, target, false, nil
		}
	}

	realRoot, err := canonicalRootPath(cfg.DefaultRoot)
	if err != nil {
		return nil, "", "", false, err
	}
	allowedRoots := []string{realRoot}
	if cfg.MultiDrive {
		for _, d := range cfg.drives() {
			if realD, cErr := canonicalRootPath(d.Root); cErr == nil {
				allowedRoots = append(allowedRoots, realD)
			}
		}
	}

	if trimmed == "" {
		if !allowRoot {
			return nil, "", "", false, errors.New("missing path")
		}
		return allowedRoots, realRoot, realRoot, false, nil
	}
	if strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) || hasWindowsDrivePrefix(trimmed) {
		return nil, "", "", false, errors.New("absolute paths are not allowed on remote node")
	}

	rawSegs := strings.FieldsFunc(trimmed, func(r rune) bool { return r == '/' || r == '\\' })
	segs := make([]string, 0, len(rawSegs))
	for _, s := range rawSegs {
		if s == ".." {
			return nil, "", "", false, errors.New("path must stay inside fs root")
		}
		if s == "" || s == "." {
			continue
		}
		segs = append(segs, s)
	}
	if len(segs) == 0 {
		if !allowRoot {
			return nil, "", "", false, errors.New("missing path")
		}
		return allowedRoots, realRoot, realRoot, false, nil
	}

	// Only the first component selects a root. Never remap a real home entry.
	if strings.HasPrefix(segs[0], "@") {
		if root, ok := cfg.ExtraRoots[segs[0][1:]]; ok {
			_, statErr := os.Lstat(filepath.Join(realRoot, segs[0]))
			if os.IsNotExist(statErr) {
				return resolveFSPathWithConfig(fsConfig{DefaultRoot: root}, strings.Join(segs[1:], "/"), allowRoot)
			}
		}
	}

	target, err := resolveCandidateInsideRoots(allowedRoots, realRoot, segs)
	if err != nil {
		return nil, "", "", false, err
	}
	return allowedRoots, realRoot, target, false, nil
}

func isLikelyBinaryBytes(buf []byte) bool {
	n := len(buf)
	if n > 8192 {
		n = 8192
	}
	if n == 0 {
		return false
	}
	ctrl := 0
	for i := 0; i < n; i++ {
		b := buf[i]
		if b == 0 {
			return true
		}
		if b < 32 && b != 9 && b != 10 && b != 13 && b != 12 && b != 8 && b != 27 {
			ctrl++
		}
	}
	return n >= 16 && float64(ctrl)/float64(n) > 0.3
}

func clampInt(val, def, minVal, maxVal int) int {
	if val <= 0 {
		return def
	}
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}

func resolveSafeDirEntry(allowedRoots []string, fullPath string, d fs.DirEntry) (fs.FileInfo, bool) {
	if d.Type()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(fullPath)
		if err != nil || !isInsideAnyRoot(allowedRoots, resolved) {
			return nil, false
		}
		info, err := os.Stat(resolved)
		if err != nil {
			return nil, false
		}
		return info, true
	}
	info, err := d.Info()
	if err != nil {
		return nil, false
	}
	return info, true
}

func matchGlobSegment(pat, name string) bool {
	px, nx := 0, 0
	nextPx, nextNx := 0, 0
	for px < len(pat) || nx < len(name) {
		if px < len(pat) {
			switch pat[px] {
			case '?':
				if nx < len(name) {
					_, w := utf8.DecodeRuneInString(name[nx:])
					px++
					nx += w
					continue
				}
			case '*':
				nextPx = px
				nextNx = nx + 1
				px++
				continue
			default:
				if nx < len(name) && pat[px] == name[nx] {
					px++
					nx++
					continue
				}
			}
		}
		if nextNx > 0 && nextNx <= len(name) {
			px = nextPx + 1
			_, w := utf8.DecodeRuneInString(name[nextNx-1:])
			nx = nextNx - 1 + w
			nextNx = nx + 1
			continue
		}
		return false
	}
	return true
}

func matchGlobSegments(patSegs, pathSegs []string) bool {
	if len(patSegs) == 0 {
		return len(pathSegs) == 0
	}
	if patSegs[0] == "**" {
		if len(patSegs) == 1 {
			return true
		}
		for i := 0; i <= len(pathSegs); i++ {
			if matchGlobSegments(patSegs[1:], pathSegs[i:]) {
				return true
			}
		}
		return false
	}
	if len(pathSegs) == 0 {
		return false
	}
	if !matchGlobSegment(patSegs[0], pathSegs[0]) {
		return false
	}
	return matchGlobSegments(patSegs[1:], pathSegs[1:])
}

func matchGlobPattern(pattern, relSlash string) bool {
	pat := strings.TrimSpace(strings.ReplaceAll(pattern, `\`, "/"))
	pat = strings.TrimPrefix(pat, "./")
	if pat == "" {
		return false
	}
	if !strings.Contains(pat, "/") {
		base := relSlash
		if idx := strings.LastIndex(relSlash, "/"); idx >= 0 {
			base = relSlash[idx+1:]
		}
		return matchGlobSegment(pat, base)
	}
	patSegs := strings.Split(strings.Trim(pat, "/"), "/")
	pathSegs := strings.Split(strings.Trim(relSlash, "/"), "/")
	return matchGlobSegments(patSegs, pathSegs)
}

func truncateRunes(s string, maxRunes int) string {
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	b.WriteString("…")
	return b.String()
}

func executeFSRequest(root string, req protocol.FSRequest) protocol.FSResponse {
	return executeFSRequestWithConfig(fsConfig{DefaultRoot: root}, req)
}

func executeFSRequestWithConfig(cfg fsConfig, req protocol.FSRequest) protocol.FSResponse {
	resp := protocol.FSResponse{ID: req.ID}
	fail := func(msg string) protocol.FSResponse {
		resp.OK = false
		resp.Error = msg
		return resp
	}

	switch req.Op {
	case "list":
		allowedRoots, _, target, isVirtualRoot, err := resolveFSPathWithConfig(cfg, req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		if isVirtualRoot {
			drives := cfg.drives()
			entries := make([]protocol.FSEntry, 0, len(drives))
			for _, d := range drives {
				mtime := int64(0)
				if st, sErr := os.Stat(d.Root); sErr == nil {
					mtime = st.ModTime().UnixMilli()
				}
				entries = append(entries, protocol.FSEntry{
					Name:    d.Name,
					Path:    d.Name,
					Type:    "directory",
					Size:    0,
					MtimeMs: mtime,
				})
			}
			sort.Slice(entries, func(i, j int) bool {
				return entries[i].Name < entries[j].Name
			})
			resp.OK = true
			resp.Entries = entries
			return resp
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if !st.IsDir() {
			return fail("not a directory")
		}
		dirEntries, err := os.ReadDir(target)
		if err != nil {
			return fail(err.Error())
		}
		entries := make([]protocol.FSEntry, 0, len(dirEntries))
		if p := strings.TrimSpace(req.Path); p == "" || p == "." {
			for name, root := range cfg.ExtraRoots {
				alias := "@" + name
				if _, err := os.Lstat(filepath.Join(target, alias)); !os.IsNotExist(err) {
					continue
				}
				if info, err := os.Stat(root); err == nil && info.IsDir() {
					entries = append(entries, protocol.FSEntry{Name: alias, Path: alias, Type: "directory", MtimeMs: info.ModTime().UnixMilli()})
				}
			}
		}
		for _, de := range dirEntries {
			info, ok := resolveSafeDirEntry(allowedRoots, filepath.Join(target, de.Name()), de)
			if !ok {
				continue
			}
			kind := "file"
			size := info.Size()
			if info.IsDir() {
				kind = "directory"
				size = 0
			}
			entries = append(entries, protocol.FSEntry{
				Name:    de.Name(),
				Path:    de.Name(),
				Type:    kind,
				Size:    size,
				MtimeMs: info.ModTime().UnixMilli(),
			})
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].Type != entries[j].Type {
				return entries[i].Type == "directory"
			}
			return entries[i].Name < entries[j].Name
		})
		resp.OK = true
		resp.Entries = entries
		return resp

	case "tree":
		allowedRoots, _, target, isVirtualRoot, err := resolveFSPathWithConfig(cfg, req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		maxDepth := clampInt(req.MaxDepth, defaultTreeDepth, 1, maxTreeDepthCap)
		maxResults := clampInt(req.MaxResults, defaultTreeResults, 1, maxTreeResultsCap)
		if isVirtualRoot {
			drives := cfg.drives()
			entries := make([]protocol.FSEntry, 0, len(drives)*16)
			truncated := false
			perDriveLimit := maxResults
			if len(drives) > 0 {
				perDriveLimit = maxResults / len(drives)
				if perDriveLimit < 32 {
					perDriveLimit = 32
				}
				if perDriveLimit > 200 {
					perDriveLimit = 200
				}
			}
			driveRoots := make([]string, 0, len(drives))
			for _, d := range drives {
				if realD, cErr := canonicalRootPath(d.Root); cErr == nil {
					driveRoots = append(driveRoots, realD)
				}
			}
			for _, d := range drives {
				if len(entries) >= maxResults {
					truncated = true
					break
				}
				mtime := int64(0)
				if st, sErr := os.Stat(d.Root); sErr == nil {
					mtime = st.ModTime().UnixMilli()
				}
				entries = append(entries, protocol.FSEntry{
					Name:    d.Name,
					Path:    d.Name,
					Type:    "directory",
					Size:    0,
					MtimeMs: mtime,
				})
				if maxDepth < 2 {
					continue
				}
				dirEntries, rErr := os.ReadDir(d.Root)
				if rErr != nil {
					continue
				}
				addedForDrive := 0
				for _, de := range dirEntries {
					if len(entries) >= maxResults || addedForDrive >= perDriveLimit {
						truncated = true
						break
					}
					if de.IsDir() && isIgnoredWalkDirForOp(de.Name(), "tree", "") {
						continue
					}
					info, ok := resolveSafeDirEntry(driveRoots, filepath.Join(d.Root, de.Name()), de)
					if !ok {
						continue
					}
					kind := "file"
					size := info.Size()
					if info.IsDir() {
						kind = "directory"
						size = 0
					}
					entries = append(entries, protocol.FSEntry{
						Name:    de.Name(),
						Path:    d.Name + "/" + de.Name(),
						Type:    kind,
						Size:    size,
						MtimeMs: info.ModTime().UnixMilli(),
					})
					addedForDrive++
				}
			}
			resp.OK = true
			resp.Entries = entries
			resp.Truncated = truncated
			return resp
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if !st.IsDir() {
			return fail("not a directory")
		}
		entries := make([]protocol.FSEntry, 0, 128)
		truncated := false
		stopWalk := errors.New("stop-walk")

		err = filepath.WalkDir(target, func(fullPath string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if fullPath == target {
				return nil
			}
			relOS, err := filepath.Rel(target, fullPath)
			if err != nil {
				return nil
			}
			relSlash := filepath.ToSlash(relOS)
			depth := strings.Count(relSlash, "/") + 1
			if d.IsDir() {
				if isIgnoredWalkDirForOp(d.Name(), "tree", "") || depth > maxDepth {
					return filepath.SkipDir
				}
			} else if depth > maxDepth {
				return nil
			}
			info, ok := resolveSafeDirEntry(allowedRoots, fullPath, d)
			if !ok {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if len(entries) >= maxResults {
				truncated = true
				return stopWalk
			}
			kind := "file"
			size := info.Size()
			if info.IsDir() {
				kind = "directory"
				size = 0
			}
			entries = append(entries, protocol.FSEntry{
				Name:    d.Name(),
				Path:    relSlash,
				Type:    kind,
				Size:    size,
				MtimeMs: info.ModTime().UnixMilli(),
			})
			if info.IsDir() && depth == maxDepth {
				return filepath.SkipDir
			}
			return nil
		})
		if err != nil && !errors.Is(err, stopWalk) {
			return fail(err.Error())
		}
		resp.OK = true
		resp.Entries = entries
		resp.Truncated = truncated
		return resp

	case "glob":
		if strings.TrimSpace(req.Pattern) == "" {
			return fail("missing glob pattern")
		}
		allowedRoots, _, target, isVirtualRoot, err := resolveFSPathWithConfig(cfg, req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		if isVirtualRoot {
			return fail("specify a drive path (e.g. C:/... or D:/...) when searching on a multi-drive node")
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if !st.IsDir() {
			return fail("not a directory")
		}
		maxResults := clampInt(req.MaxResults, defaultGlobResults, 1, maxGlobResultsCap)
		matches := make([]string, 0, 64)
		truncated := false
		stopWalk := errors.New("stop-walk")

		err = filepath.WalkDir(target, func(fullPath string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if fullPath == target {
				return nil
			}
			if d.IsDir() {
				if isIgnoredWalkDirForOp(d.Name(), "glob", req.Pattern) {
					return filepath.SkipDir
				}
				return nil
			}
			info, ok := resolveSafeDirEntry(allowedRoots, fullPath, d)
			if !ok || info.IsDir() {
				return nil
			}
			relOS, err := filepath.Rel(target, fullPath)
			if err != nil {
				return nil
			}
			relSlash := filepath.ToSlash(relOS)
			if matchGlobPattern(req.Pattern, relSlash) {
				if len(matches) >= maxResults {
					truncated = true
					return stopWalk
				}
				matches = append(matches, relSlash)
			}
			return nil
		})
		if err != nil && !errors.Is(err, stopWalk) {
			return fail(err.Error())
		}
		sort.Strings(matches)
		resp.OK = true
		resp.Matches = matches
		resp.Truncated = truncated
		return resp

	case "grep":
		if req.Pattern == "" {
			return fail("missing grep pattern")
		}
		allowedRoots, _, target, isVirtualRoot, err := resolveFSPathWithConfig(cfg, req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		if isVirtualRoot {
			return fail("specify a drive path (e.g. C:/... or D:/...) when searching on a multi-drive node")
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}

		var rx *regexp.Regexp
		needleLower := strings.ToLower(req.Pattern)
		if req.Regex {
			expr := req.Pattern
			if !req.CaseSensitive {
				expr = "(?i:" + expr + ")"
			}
			rx, err = regexp.Compile(expr)
			if err != nil {
				return fail("invalid regex: " + err.Error())
			}
		}

		maxResults := clampInt(req.MaxResults, defaultGrepResults, 1, maxGrepResultsCap)
		grepMatches := make([]protocol.FSGrepMatch, 0, 32)
		truncated := false

		scanFile := func(fullPath, dispRel string) error {
			info, err := os.Stat(fullPath)
			if err != nil || info.IsDir() || info.Size() > maxGrepFileBytes {
				return nil
			}
			f, err := os.Open(fullPath)
			if err != nil {
				return nil
			}
			defer f.Close()

			probe := make([]byte, 8192)
			n, _ := io.ReadFull(f, probe)
			if isLikelyBinaryBytes(probe[:n]) {
				return nil
			}
			if _, err := f.Seek(0, io.SeekStart); err != nil {
				return nil
			}

			scanner := bufio.NewScanner(f)
			scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
			lineNo := 0
			for scanner.Scan() {
				lineNo++
				line := strings.TrimSuffix(scanner.Text(), "\r")
				matched := false
				if rx != nil {
					matched = rx.MatchString(line)
				} else if req.CaseSensitive {
					matched = strings.Contains(line, req.Pattern)
				} else {
					matched = strings.Contains(strings.ToLower(line), needleLower)
				}
				if matched {
					if len(grepMatches) >= maxResults {
						truncated = true
						return errors.New("stop-grep")
					}
					grepMatches = append(grepMatches, protocol.FSGrepMatch{
						Path: dispRel,
						Line: lineNo,
						Text: truncateRunes(line, maxGrepLineRunes),
					})
				}
			}
			return nil
		}

		if !st.IsDir() {
			_ = scanFile(target, filepath.Base(target))
		} else {
			stopWalk := errors.New("stop-walk")
			err = filepath.WalkDir(target, func(fullPath string, d fs.DirEntry, walkErr error) error {
				if walkErr != nil {
					return nil
				}
				if fullPath == target {
					return nil
				}
				if d.IsDir() {
					if isIgnoredWalkDirForOp(d.Name(), "grep", "") {
						return filepath.SkipDir
					}
					return nil
				}
				info, ok := resolveSafeDirEntry(allowedRoots, fullPath, d)
				if !ok || info.IsDir() || info.Size() > maxGrepFileBytes {
					return nil
				}
				relOS, err := filepath.Rel(target, fullPath)
				if err != nil {
					return nil
				}
				relSlash := filepath.ToSlash(relOS)
				if req.Glob != "" && !matchGlobPattern(req.Glob, relSlash) {
					return nil
				}
				if sErr := scanFile(fullPath, relSlash); sErr != nil {
					return stopWalk
				}
				return nil
			})
			if err != nil && !errors.Is(err, stopWalk) {
				return fail(err.Error())
			}
		}

		resp.OK = true
		resp.Grep = grepMatches
		resp.Truncated = truncated
		return resp

	case "read":
		_, _, target, _, err := resolveFSPathWithConfig(cfg, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		if !req.AllowBinary && req.StartLine > 0 && req.EndLine > 0 && req.EndLine < req.StartLine {
			return fail("Invalid args: endLine must be >= startLine")
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if st.IsDir() {
			return fail("cannot read a directory")
		}
		maxBytes := int64(protocol.MaxFSFileBytes)
		if req.AllowBinary {
			maxBytes = int64(protocol.MaxFSBinaryBytes)
		}
		if st.Size() > maxBytes {
			return fail(fmt.Sprintf("file exceeds %d bytes limit", maxBytes))
		}
		data, err := os.ReadFile(target)
		if err != nil {
			return fail(err.Error())
		}
		if !req.AllowBinary && isLikelyBinaryBytes(data) {
			return fail("refusing to read binary file")
		}
		resp.OK = true
		resp.SHA256 = sha256Hex(data)
		resp.Size = int64(len(data))
		resp.MtimeMs = st.ModTime().UnixMilli()
		if !req.AllowBinary && (req.StartLine > 0 || req.EndLine > 0) {
			lines := splitRawLines(string(data))
			totalLines := len(lines)
			from := req.StartLine
			if from < 1 {
				from = 1
			}
			to := totalLines
			if req.EndLine > 0 && req.EndLine < to {
				to = req.EndLine
			}
			sliceText := ""
			if totalLines > 0 && from <= to && from-1 < totalLines {
				sliceText = strings.Join(lines[from-1:to], "\n")
			}
			resp.ContentB64 = base64.StdEncoding.EncodeToString([]byte(sliceText))
			resp.TotalLines = totalLines
			resp.StartLine = from
			resp.EndLine = to
			resp.Sliced = true
			return resp
		}
		resp.ContentB64 = base64.StdEncoding.EncodeToString(data)
		return resp

	case "write":
		_, _, target, _, err := resolveFSPathWithConfig(cfg, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		data, err := base64.StdEncoding.DecodeString(req.ContentB64)
		if err != nil {
			return fail("invalid base64 content")
		}
		if len(data) > protocol.MaxFSWriteBytes {
			return fail(fmt.Sprintf("content exceeds %d bytes limit", protocol.MaxFSWriteBytes))
		}
		fsWriteMu.Lock()
		defer fsWriteMu.Unlock()

		var created bool
		var diffPtr *protocol.FSLineDiffSummary
		if req.IncludeDiff {
			var beforeText string
			hasBeforeText := false
			stPrev, sErr := os.Stat(target)
			if sErr != nil {
				if errors.Is(sErr, os.ErrNotExist) {
					created = true
				}
			} else if stPrev.IsDir() {
				return fail("target is a directory")
			} else if stPrev.Size() <= protocol.MaxFSFileBytes {
				if prevData, rErr := os.ReadFile(target); rErr == nil && !isLikelyBinaryBytes(prevData) {
					beforeText = string(prevData)
					hasBeforeText = true
				} else {
					// Keep previous semantics: if prior file is binary/unreadable, treat diff as newly written lines
					created = true
				}
			} else {
				created = true
			}
			if hasBeforeText && !isLikelyBinaryBytes(data) {
				d := computeLineDiffSummary(beforeText, string(data))
				diffPtr = &d
			} else {
				newLinesCount := len(splitNormalizedLines(string(data)))
				endLine := 1
				if newLinesCount > 1 {
					endLine = newLinesCount
				}
				d := protocol.FSLineDiffSummary{
					Added:     newLinesCount,
					Removed:   0,
					StartLine: 1,
					EndLine:   endLine,
				}
				diffPtr = &d
			}
		}

		mtime, err := atomicWriteFile(target, data)
		if err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		resp.SHA256 = sha256Hex(data)
		resp.Size = int64(len(data))
		resp.MtimeMs = mtime
		resp.Created = created
		resp.AbsPath = target
		resp.Diff = diffPtr
		return resp

	case "edit":
		if len(req.Edits) == 0 || len(req.Edits) > 50 {
			return fail("Invalid args: edits[] (1..50 items) required")
		}
		_, _, target, _, err := resolveFSPathWithConfig(cfg, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		displayPath := strings.TrimSpace(req.Path)
		if displayPath == "" {
			displayPath = target
		}

		fsWriteMu.Lock()
		defer fsWriteMu.Unlock()

		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if st.IsDir() {
			return fail("cannot edit a directory")
		}
		if st.Size() > protocol.MaxFSFileBytes {
			return fail(fmt.Sprintf("file exceeds %d bytes limit", protocol.MaxFSFileBytes))
		}
		curData, err := os.ReadFile(target)
		if err != nil {
			return fail(err.Error())
		}
		if isLikelyBinaryBytes(curData) {
			return fail("Refusing to edit binary file: " + displayPath)
		}
		currentHash := sha256Hex(curData)
		if req.ExpectedHash != "" && req.ExpectedHash != currentHash {
			return fail(fmt.Sprintf("Conflict: %s changed on node (expected %s, current %s). Re-read the file first.", displayPath, req.ExpectedHash, currentHash))
		}

		content := string(curData)
		working := content
		totalReplacements := 0
		hunks := make([]protocol.FSLineDiffHunk, 0, len(req.Edits))
		for i, op := range req.Edits {
			nextContent, reps, hunk, opErr := applySingleFSEdit(working, op, displayPath)
			if opErr != nil {
				if len(req.Edits) > 1 {
					return fail(fmt.Sprintf("edits[%d]: %v", i, opErr))
				}
				return fail(opErr.Error())
			}
			working = nextContent
			totalReplacements += reps
			if len(hunks) < 20 {
				hunks = append(hunks, hunk)
			}
		}

		nextBytes := []byte(working)
		if len(nextBytes) > protocol.MaxFSFileBytes {
			return fail(fmt.Sprintf("content exceeds %d bytes limit", protocol.MaxFSFileBytes))
		}
		mtime, err := atomicWriteFile(target, nextBytes)
		if err != nil {
			return fail(err.Error())
		}
		totalDiff := computeLineDiffSummary(content, working)
		if len(hunks) > 0 {
			totalDiff.StartLine = hunks[0].StartLine
			totalDiff.EndLine = hunks[0].EndLine
		}
		totalDiff.Hunks = hunks
		resp.OK = true
		resp.SHA256 = sha256Hex(nextBytes)
		resp.Size = int64(len(nextBytes))
		resp.MtimeMs = mtime
		resp.Replacements = totalReplacements
		resp.Diff = &totalDiff
		return resp

	case "mkdir":
		_, _, target, _, err := resolveFSPathWithConfig(cfg, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		fsWriteMu.Lock()
		defer fsWriteMu.Unlock()
		if err := os.MkdirAll(target, 0755); err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		return resp

	case "delete":
		_, _, target, _, err := resolveFSPathWithConfig(cfg, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		fsWriteMu.Lock()
		defer fsWriteMu.Unlock()
		if _, err := os.Lstat(target); err != nil {
			return fail(err.Error())
		}
		if err := os.RemoveAll(target); err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		return resp

	case "read_scoped":
		baseRealRoot, scopeSegs, err := resolveScopedBase(cfg, req.ScopeRoot)
		if err != nil {
			return fail(err.Error())
		}
		relSegs, err := parseScopedRelSegs(req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		allSegs := make([]string, 0, len(scopeSegs)+len(relSegs))
		allSegs = append(allSegs, scopeSegs...)
		allSegs = append(allSegs, relSegs...)
		maxBytes := int64(clampInt(req.MaxBytes, 256*1024, 1, protocol.MaxFSFileBytes))
		data, st, err := openScopedFile(baseRealRoot, allSegs, maxBytes)
		if err != nil {
			return fail(err.Error())
		}
		if !req.AllowBinary && (isLikelyBinaryBytes(data) || !utf8.Valid(data)) {
			return fail("refusing to read binary or invalid UTF-8 file")
		}
		resp.OK = true
		resp.SHA256 = sha256Hex(data)
		resp.Size = int64(len(data))
		resp.MtimeMs = st.ModTime().UnixMilli()
		resp.ContentB64 = base64.StdEncoding.EncodeToString(data)
		return resp

	case "tree_scoped":
		baseRealRoot, scopeSegs, err := resolveScopedBase(cfg, req.ScopeRoot)
		if err != nil {
			return fail(err.Error())
		}
		subSegs, err := parseScopedRelSegs(req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		allSegs := make([]string, 0, len(scopeSegs)+len(subSegs))
		allSegs = append(allSegs, scopeSegs...)
		allSegs = append(allSegs, subSegs...)
		maxDepth := clampInt(req.MaxDepth, defaultTreeDepth, 1, maxTreeDepthCap)
		maxResults := clampInt(req.MaxResults, 200, 1, 500)
		entries, truncated, err := listScopedTree(baseRealRoot, allSegs, maxDepth, maxResults)
		if err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		resp.Entries = entries
		resp.Truncated = truncated
		return resp

	default:
		return fail("unknown fs op: " + req.Op)
	}
}

func resolveScopedBase(cfg fsConfig, scopeRootRel string) (string, []string, error) {
	if scopeRootRel == "" {
		return "", nil, errors.New("missing scope_root")
	}
	if strings.ContainsRune(scopeRootRel, '\x00') || strings.ContainsAny(scopeRootRel, "\r\n") {
		return "", nil, errors.New("invalid scope_root")
	}
	if scopeRootRel != strings.TrimSpace(scopeRootRel) {
		return "", nil, errors.New("scope_root cannot have leading or trailing whitespace")
	}
	if cfg.MultiDrive && hasWindowsDrivePrefix(scopeRootRel) {
		driveName := strings.ToUpper(scopeRootRel[:1]) + ":"
		rest := scopeRootRel[2:]
		if rest != "" {
			if rest[0] != '/' && rest[0] != '\\' {
				return "", nil, errors.New("invalid drive-relative scope_root")
			}
			rest = rest[1:]
		}
		scopeSegs, err := parseScopedRelSegs(rest, true)
		if err != nil {
			return "", nil, err
		}
		var matchedRoot string
		for _, d := range cfg.drives() {
			if strings.EqualFold(d.Name, driveName) {
				realD, cErr := canonicalRootPath(d.Root)
				if cErr != nil {
					return "", nil, fmt.Errorf("drive %s unavailable: %w", driveName, cErr)
				}
				matchedRoot = realD
				break
			}
		}
		if matchedRoot == "" {
			return "", nil, fmt.Errorf("drive not found: %s", driveName)
		}
		return matchedRoot, scopeSegs, nil
	}
	baseRealRoot, err := canonicalRootPath(cfg.DefaultRoot)
	if err != nil {
		return "", nil, err
	}
	if scopeRootRel == "." {
		return baseRealRoot, nil, nil
	}
	scopeSegs, err := parseScopedRelSegs(scopeRootRel, false)
	if err != nil {
		return "", nil, err
	}
	return baseRealRoot, scopeSegs, nil
}

func parseScopedRelSegs(rel string, allowEmpty bool) ([]string, error) {
	if strings.ContainsRune(rel, '\x00') || strings.ContainsAny(rel, "\r\n") {
		return nil, errors.New("invalid path")
	}
	if rel == "" {
		if allowEmpty {
			return nil, nil
		}
		return nil, errors.New("missing path")
	}
	if rel[0] == ' ' || rel[0] == '\t' || rel[len(rel)-1] == ' ' || rel[len(rel)-1] == '\t' {
		return nil, errors.New("scoped path cannot have leading or trailing whitespace")
	}
	if strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) || hasWindowsDrivePrefix(rel) {
		return nil, errors.New("scoped path must be relative")
	}
	normalized := strings.ReplaceAll(rel, `\`, "/")
	rawSegs := strings.Split(normalized, "/")
	segs := make([]string, 0, len(rawSegs))
	for _, s := range rawSegs {
		if s == "" {
			return nil, errors.New("scoped path cannot contain empty segments")
		}
		if s == "." || s == ".." {
			return nil, errors.New("scoped path cannot contain '.' or '..'")
		}
		if strings.ContainsRune(s, ':') {
			return nil, errors.New("scoped path cannot contain ':'")
		}
		if strings.HasSuffix(s, ".") || strings.HasSuffix(s, " ") || strings.HasSuffix(s, "\t") {
			return nil, errors.New("scoped path segment cannot end with dot or whitespace")
		}
		segs = append(segs, s)
	}
	if len(segs) == 0 && !allowEmpty {
		return nil, errors.New("missing path")
	}
	return segs, nil
}

var fsWriteMu sync.Mutex

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func atomicWriteFile(target string, data []byte) (int64, error) {
	parent := filepath.Dir(target)
	if err := os.MkdirAll(parent, 0755); err != nil {
		return 0, err
	}
	mode := os.FileMode(0644)
	if st, sErr := os.Stat(target); sErr == nil {
		if st.IsDir() {
			return 0, errors.New("target is a directory")
		}
		mode = st.Mode().Perm()
	}
	tmp, err := os.CreateTemp(parent, ".sf-write-*")
	if err != nil {
		return 0, err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	_ = tmp.Chmod(mode)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		return 0, err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return 0, err
	}
	cleanup = false
	st, err := os.Stat(target)
	if err == nil {
		return st.ModTime().UnixMilli(), nil
	}
	return time.Now().UnixMilli(), nil
}

func splitRawLines(text string) []string {
	if text == "" {
		return nil
	}
	norm := strings.ReplaceAll(text, "\r\n", "\n")
	return strings.Split(norm, "\n")
}

func splitNormalizedLines(text string) []string {
	if text == "" {
		return nil
	}
	norm := strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	if len(lines) > 1 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func lcsLength1D(a, b []string) int {
	m := len(a)
	n := len(b)
	if m == 0 || n == 0 {
		return 0
	}
	if int64(m)*int64(n) > 2_000_000 {
		counts := make(map[string]int, len(b))
		for _, line := range b {
			counts[line]++
		}
		shared := 0
		for _, line := range a {
			if counts[line] > 0 {
				shared++
				counts[line]--
			}
		}
		return shared
	}
	rows, cols := a, b
	if m < n {
		rows, cols = b, a
	}
	prev := make([]int, len(cols)+1)
	curr := make([]int, len(cols)+1)
	for _, ri := range rows {
		for j := 1; j <= len(cols); j++ {
			if ri == cols[j-1] {
				curr[j] = prev[j-1] + 1
			} else if prev[j] >= curr[j-1] {
				curr[j] = prev[j]
			} else {
				curr[j] = curr[j-1]
			}
		}
		prev, curr = curr, prev
		clear(curr)
	}
	return prev[len(cols)]
}

func computeLineDiffSummary(before, after string) protocol.FSLineDiffSummary {
	oldLines := splitNormalizedLines(before)
	newLines := splitNormalizedLines(after)
	minLen := len(oldLines)
	if len(newLines) < minLen {
		minLen = len(newLines)
	}
	prefix := 0
	for prefix < minLen && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < minLen-prefix && oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}
	oldMid := oldLines[prefix : len(oldLines)-suffix]
	newMid := newLines[prefix : len(newLines)-suffix]
	if len(oldMid) == 0 && len(newMid) == 0 {
		line := 1
		if prefix > 1 {
			line = prefix
		}
		return protocol.FSLineDiffSummary{Added: 0, Removed: 0, StartLine: line, EndLine: line}
	}
	lcs := lcsLength1D(oldMid, newMid)
	added := len(newMid) - lcs
	if added < 0 {
		added = 0
	}
	removed := len(oldMid) - lcs
	if removed < 0 {
		removed = 0
	}
	startLine := prefix + 1
	endLine := len(newLines) - suffix
	if endLine < startLine {
		endLine = startLine
	}
	return protocol.FSLineDiffSummary{
		Added:     added,
		Removed:   removed,
		StartLine: startLine,
		EndLine:   endLine,
	}
}

func lineNumberAtOffset(text string, offset int) int {
	line := 1
	for i := 0; i < offset && i < len(text); i++ {
		if text[i] == '\n' {
			line++
		}
	}
	return line
}

func offsetForLineRange(text string, startLine, endLine int) (int, int) {
	if startLine <= 0 && endLine <= 0 {
		return 0, len(text)
	}
	sLine := startLine
	if sLine <= 0 {
		sLine = 1
	}
	hasEnd := endLine > 0
	line := 1
	startIdx := 0
	if sLine > 1 {
		startIdx = len(text)
	}
	endIdx := len(text)
	for i := 0; i < len(text); i++ {
		if line == sLine && startIdx == len(text) && sLine > 1 {
			startIdx = i
		}
		if text[i] == '\n' {
			if hasEnd && line == endLine {
				endIdx = i + 1
				break
			}
			line++
			if line == sLine {
				startIdx = i + 1
			}
		}
	}
	if startIdx > endIdx {
		return 0, 0
	}
	return startIdx, endIdx
}

func findNearLineHint(content, needle string) string {
	normNeedle := strings.ReplaceAll(needle, "\r\n", "\n")
	firstNonEmpty := ""
	for _, l := range strings.Split(normNeedle, "\n") {
		trimmed := strings.TrimSpace(l)
		if len(trimmed) >= 6 {
			firstNonEmpty = trimmed
			break
		}
	}
	if firstNonEmpty == "" {
		return ""
	}
	normContent := strings.ReplaceAll(content, "\r\n", "\n")
	for i, l := range strings.Split(normContent, "\n") {
		if strings.Contains(strings.TrimSpace(l), firstNonEmpty) {
			return fmt.Sprintf(" (similar line found near line %d — check indentation/whitespace)", i+1)
		}
	}
	return ""
}

func applySingleFSEdit(content string, op protocol.FSEditOp, displayPath string) (string, int, protocol.FSLineDiffHunk, error) {
	if op.OldString == "" {
		return "", 0, protocol.FSLineDiffHunk{}, errors.New("Invalid args: old_string required")
	}
	if op.OldString == op.NewString {
		return "", 0, protocol.FSLineDiffHunk{}, fmt.Errorf("No changes in %s: oldString and newString are identical", displayPath)
	}
	if op.StartLine > 0 && op.EndLine > 0 && op.EndLine < op.StartLine {
		return "", 0, protocol.FSLineDiffHunk{}, fmt.Errorf("Invalid line range: endLine (%d) < startLine (%d)", op.EndLine, op.StartLine)
	}
	startIdx, endIdx := offsetForLineRange(content, op.StartLine, op.EndLine)
	slice := content[startIdx:endIdx]

	matchOld := op.OldString
	matchNew := op.NewString
	count := strings.Count(slice, matchOld)
	if count == 0 && strings.Contains(slice, "\r\n") && !strings.Contains(matchOld, "\r\n") {
		crlfOld := strings.ReplaceAll(matchOld, "\n", "\r\n")
		crlfCount := strings.Count(slice, crlfOld)
		if crlfCount > 0 {
			matchOld = crlfOld
			normNew := strings.ReplaceAll(matchNew, "\r\n", "\n")
			matchNew = strings.ReplaceAll(normNew, "\n", "\r\n")
			count = crlfCount
		}
	}
	if count == 0 {
		scopeNote := ""
		if op.StartLine > 0 || op.EndLine > 0 {
			s := 1
			if op.StartLine > 0 {
				s = op.StartLine
			}
			e := "EOF"
			if op.EndLine > 0 {
				e = fmt.Sprintf("%d", op.EndLine)
			}
			scopeNote = fmt.Sprintf(" within lines %d..%s", s, e)
		}
		hint := findNearLineHint(content, op.OldString)
		return "", 0, protocol.FSLineDiffHunk{}, fmt.Errorf("oldString not found in %s%s%s", displayPath, scopeNote, hint)
	}
	if count > 1 && !op.ReplaceAll {
		return "", 0, protocol.FSLineDiffHunk{}, fmt.Errorf("oldString matched %d places in %s; provide more context, pass startLine/endLine, or set replaceAll=true", count, displayPath)
	}

	firstMatchIdx := strings.Index(slice, matchOld)
	var replacedSlice string
	if op.ReplaceAll {
		replacedSlice = strings.ReplaceAll(slice, matchOld, matchNew)
	} else {
		replacedSlice = slice[:firstMatchIdx] + matchNew + slice[firstMatchIdx+len(matchOld):]
	}
	nextContent := content[:startIdx] + replacedSlice + content[endIdx:]
	firstMatchOffset := startIdx + firstMatchIdx
	opDiff := computeLineDiffSummary(matchOld, matchNew)
	baseLine := lineNumberAtOffset(content, firstMatchOffset)
	sLine := baseLine + opDiff.StartLine - 1
	eLine := baseLine + opDiff.EndLine - 1
	if eLine < sLine {
		eLine = sLine
	}
	reps := 1
	if op.ReplaceAll {
		reps = count
	}
	hunk := protocol.FSLineDiffHunk{
		StartLine: sLine,
		EndLine:   eLine,
		Added:     opDiff.Added * reps,
		Removed:   opDiff.Removed * reps,
	}
	return nextContent, reps, hunk, nil
}

func (c *Client) fsStreamKeepaliveConfig() (time.Duration, time.Duration) {
	pingInterval := c.opts.FSStreamPingInterval
	if pingInterval <= 0 {
		pingInterval = defaultFSStreamPingInterval
	}
	readTimeout := c.opts.FSStreamReadTimeout
	if readTimeout <= 0 {
		readTimeout = defaultFSStreamReadTimeout
	}
	if readTimeout < pingInterval*2 {
		readTimeout = pingInterval * 2
	}
	return pingInterval, readTimeout
}

func (c *Client) handleOpenFSStream(ctx context.Context, sendFrame func(protocol.ControlFrame) error, streamID string) {
	if streamID == "" {
		return
	}
	remoteConn, br, err := DialUpgradeWithHeaders(ctx, c.opts.HubURL, "/tunnel/agent-stream?stream_id="+url.QueryEscape(streamID), c.opts.Token, "ssh-fleet-stream", c.cfHeaders())
	if err != nil {
		fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s dial failed: %v\n", streamID, err)
		_ = sendFrame(protocol.ControlFrame{
			Type:     "stream-error",
			StreamID: streamID,
			Error:    err.Error(),
		})
		return
	}

	startedAt := time.Now()
	var reqCount atomic.Int64
	done := make(chan struct{})
	var auxWG sync.WaitGroup
	var reqWG sync.WaitGroup
	defer func() {
		close(done)
		_ = remoteConn.Close()
		auxWG.Wait()
		reqWG.Wait()
	}()

	auxWG.Add(1)
	go func() {
		defer auxWG.Done()
		select {
		case <-ctx.Done():
			_ = remoteConn.Close()
		case <-done:
		}
	}()

	pingInterval, readTimeout := c.fsStreamKeepaliveConfig()
	if wsConn, ok := remoteConn.(*ws.Conn); ok && pingInterval > 0 {
		auxWG.Add(1)
		go func() {
			defer auxWG.Done()
			ticker := time.NewTicker(pingInterval)
			defer ticker.Stop()
			for {
				select {
				case <-done:
					return
				case <-ctx.Done():
					return
				case <-ticker.C:
					if time.Since(wsConn.LastReadTime()) > readTimeout {
						fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s unresponsive for >%s (reqs=%d, age=%s), closing\n",
							streamID, readTimeout, reqCount.Load(), time.Since(startedAt).Round(time.Millisecond))
						_ = wsConn.Close()
						return
					}
					if pErr := wsConn.WritePing([]byte("sf-fs")); pErr != nil {
						if ctx.Err() == nil && !errors.Is(pErr, net.ErrClosed) {
							fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s ping failed: %v\n", streamID, pErr)
						}
						_ = wsConn.Close()
						return
					}
				}
			}
		}()
	}

	var writeM sync.Mutex
	writeResponse := func(resp protocol.FSResponse) error {
		payload, err := json.Marshal(resp)
		if err != nil {
			return err
		}
		writeM.Lock()
		defer writeM.Unlock()
		return protocol.WriteFSFrame(remoteConn, protocol.FSFrameResponse, payload)
	}

	cfg := c.fsConfig()
	sem := make(chan struct{}, 8)
	for {
		ft, payload, rErr := protocol.ReadFSFrame(br)
		if rErr != nil {
			if ctx.Err() == nil && !errors.Is(rErr, io.EOF) && !errors.Is(rErr, net.ErrClosed) {
				fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s read error (reqs=%d, age=%s): %v\n",
					streamID, reqCount.Load(), time.Since(startedAt).Round(time.Millisecond), rErr)
			}
			return
		}
		if ft != protocol.FSFrameRequest {
			fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s unexpected frame type 0x%02x\n", streamID, ft)
			_ = writeResponse(protocol.FSResponse{
				OK:    false,
				Error: fmt.Sprintf("expected fs request frame, got 0x%02x", ft),
			})
			return
		}
		var req protocol.FSRequest
		if err := json.Unmarshal(payload, &req); err != nil {
			_ = writeResponse(protocol.FSResponse{
				OK:    false,
				Error: "invalid fs request: " + err.Error(),
			})
			continue
		}
		reqCount.Add(1)
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		reqWG.Add(1)
		go func(r protocol.FSRequest) {
			defer func() {
				<-sem
				reqWG.Done()
			}()
			resp := executeFSRequestWithConfig(cfg, r)
			if err := writeResponse(resp); err != nil {
				if ctx.Err() == nil && !errors.Is(err, net.ErrClosed) {
					fmt.Fprintf(os.Stderr, "[sf-agent] fs stream %s write response error (op=%s): %v\n", streamID, r.Op, err)
				}
				_ = remoteConn.Close()
			}
		}(req)
	}
}
