package agent

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"ssh-fleet/internal/protocol"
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
)

var ignoredFSDirs = map[string]bool{
	"node_modules": true,
	".git":         true,
	"dist":         true,
	".pnpm-store":  true,
	".next":        true,
	".turbo":       true,
	"coverage":     true,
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

func resolveExecDir(baseRoot, dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		if baseRoot != "" {
			return baseRoot, nil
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
	if filepath.IsAbs(dir) {
		return dir, nil
	}
	if baseRoot == "" {
		return "", errors.New("fs_root unavailable for relative cwd")
	}
	_, target, err := resolveFSPath(baseRoot, dir, true)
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
	if strings.ContainsRune(rel, '\x00') {
		return "", "", errors.New("invalid path")
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", "", fmt.Errorf("invalid fs root: %w", err)
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", "", fmt.Errorf("fs root unavailable: %w", err)
	}

	if rel == "" {
		if !allowRoot {
			return "", "", errors.New("missing path")
		}
		return realRoot, realRoot, nil
	}
	if strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) || hasWindowsDrivePrefix(rel) {
		return "", "", errors.New("absolute paths are not allowed on remote node")
	}

	rawSegs := strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' })
	segs := make([]string, 0, len(rawSegs))
	for _, s := range rawSegs {
		if s == ".." {
			return "", "", errors.New("path must stay inside fs root")
		}
		if s == "" || s == "." {
			continue
		}
		segs = append(segs, s)
	}
	if len(segs) == 0 {
		if !allowRoot {
			return "", "", errors.New("missing path")
		}
		return realRoot, realRoot, nil
	}

	candidate := filepath.Join(append([]string{realRoot}, segs...)...)
	if _, lerr := os.Lstat(candidate); lerr == nil {
		realTarget, evalErr := filepath.EvalSymlinks(candidate)
		if evalErr != nil {
			return "", "", errors.New("path target is an unreadable or broken symlink")
		}
		if !isInsideRoot(realRoot, realTarget) {
			return "", "", errors.New("symlink escapes fs root")
		}
		return realRoot, realTarget, nil
	} else if !os.IsNotExist(lerr) {
		return "", "", lerr
	}

	cursor := filepath.Dir(candidate)
	for {
		if _, lerr := os.Lstat(cursor); lerr == nil {
			realParent, evalErr := filepath.EvalSymlinks(cursor)
			if evalErr != nil {
				return "", "", errors.New("ancestor symlink is invalid")
			}
			if !isInsideRoot(realRoot, realParent) {
				return "", "", errors.New("ancestor symlink escapes fs root")
			}
			break
		}
		parent := filepath.Dir(cursor)
		if parent == cursor {
			break
		}
		cursor = parent
	}

	if !isInsideRoot(realRoot, candidate) {
		return "", "", errors.New("path escapes fs root")
	}
	return realRoot, candidate, nil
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

func resolveSafeDirEntry(realRoot, fullPath string, d fs.DirEntry) (fs.FileInfo, bool) {
	if d.Type()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(fullPath)
		if err != nil || !isInsideRoot(realRoot, resolved) {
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
	resp := protocol.FSResponse{ID: req.ID}
	fail := func(msg string) protocol.FSResponse {
		resp.OK = false
		resp.Error = msg
		return resp
	}

	switch req.Op {
	case "list":
		realRoot, target, err := resolveFSPath(root, req.Path, true)
		if err != nil {
			return fail(err.Error())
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
		for _, de := range dirEntries {
			info, ok := resolveSafeDirEntry(realRoot, filepath.Join(target, de.Name()), de)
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
		realRoot, target, err := resolveFSPath(root, req.Path, true)
		if err != nil {
			return fail(err.Error())
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if !st.IsDir() {
			return fail("not a directory")
		}
		maxDepth := clampInt(req.MaxDepth, defaultTreeDepth, 1, maxTreeDepthCap)
		maxResults := clampInt(req.MaxResults, defaultTreeResults, 1, maxTreeResultsCap)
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
				if ignoredFSDirs[d.Name()] || depth > maxDepth {
					return filepath.SkipDir
				}
			} else if depth > maxDepth {
				return nil
			}
			info, ok := resolveSafeDirEntry(realRoot, fullPath, d)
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
		realRoot, target, err := resolveFSPath(root, req.Path, true)
		if err != nil {
			return fail(err.Error())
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
				if ignoredFSDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			info, ok := resolveSafeDirEntry(realRoot, fullPath, d)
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
		realRoot, target, err := resolveFSPath(root, req.Path, true)
		if err != nil {
			return fail(err.Error())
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
					if ignoredFSDirs[d.Name()] {
						return filepath.SkipDir
					}
					return nil
				}
				info, ok := resolveSafeDirEntry(realRoot, fullPath, d)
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
		_, target, err := resolveFSPath(root, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		st, err := os.Stat(target)
		if err != nil {
			return fail(err.Error())
		}
		if st.IsDir() {
			return fail("cannot read a directory")
		}
		if st.Size() > protocol.MaxFSFileBytes {
			return fail(fmt.Sprintf("file exceeds %d bytes limit", protocol.MaxFSFileBytes))
		}
		data, err := os.ReadFile(target)
		if err != nil {
			return fail(err.Error())
		}
		if isLikelyBinaryBytes(data) {
			return fail("refusing to read binary file")
		}
		resp.OK = true
		resp.ContentB64 = base64.StdEncoding.EncodeToString(data)
		resp.Size = int64(len(data))
		resp.MtimeMs = st.ModTime().UnixMilli()
		return resp

	case "write":
		_, target, err := resolveFSPath(root, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		data, err := base64.StdEncoding.DecodeString(req.ContentB64)
		if err != nil {
			return fail("invalid base64 content")
		}
		if len(data) > protocol.MaxFSFileBytes {
			return fail(fmt.Sprintf("content exceeds %d bytes limit", protocol.MaxFSFileBytes))
		}
		parent := filepath.Dir(target)
		if err := os.MkdirAll(parent, 0755); err != nil {
			return fail(err.Error())
		}
		mode := os.FileMode(0644)
		if st, sErr := os.Stat(target); sErr == nil {
			if st.IsDir() {
				return fail("target is a directory")
			}
			mode = st.Mode().Perm()
		}
		tmp, err := os.CreateTemp(parent, ".sf-write-*")
		if err != nil {
			return fail(err.Error())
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
			return fail(err.Error())
		}
		if err := tmp.Sync(); err != nil {
			_ = tmp.Close()
			return fail(err.Error())
		}
		if err := tmp.Close(); err != nil {
			return fail(err.Error())
		}
		if err := os.Rename(tmpName, target); err != nil {
			return fail(err.Error())
		}
		cleanup = false
		st, err := os.Stat(target)
		mtime := time.Now().UnixMilli()
		if err == nil {
			mtime = st.ModTime().UnixMilli()
		}
		resp.OK = true
		resp.Size = int64(len(data))
		resp.MtimeMs = mtime
		return resp

	case "mkdir":
		_, target, err := resolveFSPath(root, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		if err := os.MkdirAll(target, 0755); err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		return resp

	case "delete":
		_, target, err := resolveFSPath(root, req.Path, false)
		if err != nil {
			return fail(err.Error())
		}
		if _, err := os.Lstat(target); err != nil {
			return fail(err.Error())
		}
		if err := os.RemoveAll(target); err != nil {
			return fail(err.Error())
		}
		resp.OK = true
		return resp

	default:
		return fail("unknown fs op: " + req.Op)
	}
}

func (c *Client) handleOpenFSStream(ctx context.Context, sendFrame func(protocol.ControlFrame) error, streamID string) {
	if streamID == "" {
		return
	}
	remoteConn, br, err := DialUpgradeWithHeaders(ctx, c.opts.HubURL, "/tunnel/agent-stream?stream_id="+url.QueryEscape(streamID), c.opts.Token, "ssh-fleet-stream", c.cfHeaders())
	if err != nil {
		_ = sendFrame(protocol.ControlFrame{
			Type:     "stream-error",
			StreamID: streamID,
			Error:    err.Error(),
		})
		return
	}
	defer remoteConn.Close()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = remoteConn.Close()
		case <-done:
		}
	}()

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

	root := c.fsRoot()
	for {
		ft, payload, rErr := protocol.ReadFSFrame(br)
		if rErr != nil {
			return
		}
		if ft != protocol.FSFrameRequest {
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
		resp := executeFSRequest(root, req)
		if err := writeResponse(resp); err != nil {
			return
		}
	}
}
