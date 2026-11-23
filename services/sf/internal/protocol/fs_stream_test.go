package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestFSFrameRoundTrip(t *testing.T) {
	req := FSRequest{
		ID:         "req-1",
		Op:         "grep",
		Path:       "src",
		Pattern:    "hello",
		MaxResults: 50,
	}
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("Marshal err: %v", err)
	}

	var buf bytes.Buffer
	if err := WriteFSFrame(&buf, FSFrameRequest, raw); err != nil {
		t.Fatalf("WriteFSFrame err: %v", err)
	}

	ft, got, err := ReadFSFrame(&buf)
	if err != nil {
		t.Fatalf("ReadFSFrame err: %v", err)
	}
	if ft != FSFrameRequest {
		t.Fatalf("expected frame type 0x%02x, got 0x%02x", FSFrameRequest, ft)
	}
	var decoded FSRequest
	if err := json.Unmarshal(got, &decoded); err != nil {
		t.Fatalf("Unmarshal err: %v", err)
	}
	if decoded.ID != req.ID || decoded.Op != req.Op || decoded.Pattern != req.Pattern {
		t.Fatalf("decoded mismatch: %+v", decoded)
	}
}

func TestFSFrameRejectsOversizedPayload(t *testing.T) {
	var buf bytes.Buffer
	var hdr [5]byte
	hdr[0] = FSFrameResponse
	binary.BigEndian.PutUint32(hdr[1:5], MaxFSFrameBytes+1)
	buf.Write(hdr[:])

	if _, _, err := ReadFSFrame(&buf); err == nil {
		t.Fatalf("expected error for oversized frame")
	}
	if err := WriteFSFrame(&buf, FSFrameRequest, make([]byte, MaxFSFrameBytes+1)); err == nil {
		t.Fatalf("expected WriteFSFrame error for oversized payload")
	}
}
