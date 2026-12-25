package protocol

import (
	"encoding/binary"
	"fmt"
	"io"
)

const (
	FSFrameRequest  byte = 0x10 // Client -> Agent: JSON FSRequest
	FSFrameResponse byte = 0x11 // Agent -> Client: JSON FSResponse

	MaxFSFrameBytes  = 16 * 1024 * 1024 // 16 MiB per frame (fits 10 MiB base64 payload + JSON overhead)
	MaxFSFileBytes   = 4 * 1024 * 1024  // 4 MiB raw text file read/edit limit
	MaxFSWriteBytes  = 10 * 1024 * 1024 // 10 MiB raw file write limit (matches chat attachment cap)
	MaxFSBinaryBytes = 10 * 1024 * 1024 // 10 MiB raw binary read limit (matches chat attachment cap)
)

type FSEditOp struct {
	OldString  string `json:"old_string"`
	NewString  string `json:"new_string"`
	ReplaceAll bool   `json:"replace_all,omitempty"`
	StartLine  int    `json:"start_line,omitempty"`
	EndLine    int    `json:"end_line,omitempty"`
}

type FSLineDiffHunk struct {
	StartLine int `json:"start_line"`
	EndLine   int `json:"end_line"`
	Added     int `json:"added"`
	Removed   int `json:"removed"`
}

type FSLineDiffSummary struct {
	Added     int              `json:"added"`
	Removed   int              `json:"removed"`
	StartLine int              `json:"start_line"`
	EndLine   int              `json:"end_line"`
	Hunks     []FSLineDiffHunk `json:"hunks,omitempty"`
}

type FSRequest struct {
	ID            string     `json:"id"`
	Op            string     `json:"op"` // list|tree|glob|grep|read|write|edit|mkdir|delete|read_scoped|tree_scoped
	Path          string     `json:"path,omitempty"`
	ScopeRoot     string     `json:"scope_root,omitempty"`
	MaxBytes      int        `json:"max_bytes,omitempty"`
	Pattern       string     `json:"pattern,omitempty"`
	Glob          string     `json:"glob,omitempty"`
	CaseSensitive bool       `json:"case_sensitive,omitempty"`
	Regex         bool       `json:"regex,omitempty"`
	MaxDepth      int        `json:"max_depth,omitempty"`
	MaxResults    int        `json:"max_results,omitempty"`
	ContentB64    string     `json:"content_b64,omitempty"`
	AllowBinary   bool       `json:"allow_binary,omitempty"`
	StartLine     int        `json:"start_line,omitempty"`
	EndLine       int        `json:"end_line,omitempty"`
	Edits         []FSEditOp `json:"edits,omitempty"`
	ExpectedHash  string     `json:"expected_hash,omitempty"`
	IncludeDiff   bool       `json:"include_diff,omitempty"`
}

type FSEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Type    string `json:"type"` // "file" | "directory"
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtime_ms"`
}

type FSGrepMatch struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

type FSResponse struct {
	ID           string             `json:"id"`
	OK           bool               `json:"ok"`
	Error        string             `json:"error,omitempty"`
	Entries      []FSEntry          `json:"entries,omitempty"`
	Matches      []string           `json:"matches,omitempty"`
	Grep         []FSGrepMatch      `json:"grep,omitempty"`
	Truncated    bool               `json:"truncated,omitempty"`
	ContentB64   string             `json:"content_b64,omitempty"`
	Size         int64              `json:"size,omitempty"`
	MtimeMs      int64              `json:"mtime_ms,omitempty"`
	SHA256       string             `json:"sha256,omitempty"`
	TotalLines   int                `json:"total_lines,omitempty"`
	StartLine    int                `json:"start_line,omitempty"`
	EndLine      int                `json:"end_line,omitempty"`
	Sliced       bool               `json:"sliced,omitempty"`
	Replacements int                `json:"replacements,omitempty"`
	Created      bool               `json:"created,omitempty"`
	AbsPath      string             `json:"abs_path,omitempty"`
	Diff         *FSLineDiffSummary `json:"diff,omitempty"`
}

// WriteFSFrame writes a single framed FS RPC message:
// [1-byte frameType][4-byte big-endian payload length][payload].
func WriteFSFrame(w io.Writer, frameType byte, payload []byte) error {
	if len(payload) > MaxFSFrameBytes {
		return fmt.Errorf("fs frame payload too large (%d bytes)", len(payload))
	}
	buf := make([]byte, 5+len(payload))
	buf[0] = frameType
	binary.BigEndian.PutUint32(buf[1:5], uint32(len(payload)))
	copy(buf[5:], payload)
	_, err := w.Write(buf)
	return err
}

// ReadFSFrame reads a single framed FS RPC message.
func ReadFSFrame(r io.Reader) (byte, []byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(hdr[1:5])
	if n > MaxFSFrameBytes {
		return 0, nil, fmt.Errorf("fs frame payload too large (%d bytes)", n)
	}
	if n == 0 {
		return hdr[0], nil, nil
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	return hdr[0], payload, nil
}
