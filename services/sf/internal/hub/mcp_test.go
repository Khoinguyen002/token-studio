package hub

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"ssh-fleet/internal/agent"
	"ssh-fleet/internal/protocol"
	"ssh-fleet/internal/version"
)

func postMCP(t *testing.T, tsURL, token string, body any) (*http.Response, []byte) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal rpc: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, tsURL+"/mcp", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post /mcp: %v", err)
	}
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	_ = resp.Body.Close()
	return resp, buf.Bytes()
}

func TestHubMCPEndpoint(t *testing.T) {
	const adminTok = "admin-secret-token"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Auth enforcement: missing token -> 401; node token -> 403.
	unauthResp, _ := postMCP(t, ts.URL, "", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthResp.StatusCode)
	}
	nodeTok := srv.nodeCreds.Issue("mac-1")
	nodeResp, _ := postMCP(t, ts.URL, nodeTok, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
	if nodeResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for node token, got %d", nodeResp.StatusCode)
	}

	// 2. Method checks.
	getReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/mcp", nil)
	getReq.Header.Set("Authorization", "Bearer "+adminTok)
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatalf("GET /mcp: %v", err)
	}
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET /mcp, got %d", getResp.StatusCode)
	}

	// 3. initialize + notification + tools/list.
	initResp, initRaw := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2024-11-05"},
	})
	if initResp.StatusCode != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", initResp.StatusCode, initRaw)
	}
	var initRPC struct {
		Result struct {
			ServerInfo struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	if err := json.Unmarshal(initRaw, &initRPC); err != nil {
		t.Fatalf("unmarshal initialize: %v", err)
	}
	if initRPC.Result.ServerInfo.Name != "ssh-fleet" || initRPC.Result.ServerInfo.Version != version.Version {
		t.Fatalf("unexpected serverInfo: %+v", initRPC.Result.ServerInfo)
	}

	notifResp, _ := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	if notifResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 for notification, got %d", notifResp.StatusCode)
	}

	listResp, listRaw := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
	})
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("tools/list status=%d body=%s", listResp.StatusCode, listRaw)
	}
	var toolsRPC struct {
		Result struct {
			Tools []mcpToolDef `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRaw, &toolsRPC); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	gotTools := map[string]mcpToolDef{}
	for _, tool := range toolsRPC.Result.Tools {
		gotTools[tool.Name] = tool
	}
	for _, want := range []string{"sf_list", "sf_exec", "sf_wake", "sf_sleep", "sf_poweroff", "sf_keep_awake", "sf_unlock_keyring"} {
		if _, ok := gotTools[want]; !ok {
			t.Fatalf("missing tool %q in tools/list", want)
		}
	}
	if !gotTools["sf_list"].Annotations.ReadOnlyHint {
		t.Fatalf("expected sf_list to have readOnlyHint=true")
	}
	if !gotTools["sf_exec"].Annotations.DestructiveHint {
		t.Fatalf("expected sf_exec to have destructiveHint=true")
	}

	// 4. Register a VPS node and a fake agent responding to open-exec-stream.
	srv.mu.Lock()
	srv.nodes["vps-1"] = &protocol.NodeInfo{
		NodeID:     "vps-1",
		Name:       "Prod VPS",
		OS:         "linux",
		Arch:       "amd64",
		IsVPS:      true,
		Online:     false,
		PowerState: protocol.PowerOffline,
	}
	srv.mu.Unlock()

	ctrlConn, ctrlBR, err := agent.DialUpgrade(context.Background(), ts.URL, "/tunnel/control", adminTok, "ssh-fleet-control")
	if err != nil {
		t.Fatalf("dial control: %v", err)
	}
	defer ctrlConn.Close()

	regFrame, _ := json.Marshal(protocol.ControlFrame{
		Type: "register",
		Node: &protocol.NodeInfo{
			NodeID:     "mac-1",
			Name:       "Khoi's Mac",
			OS:         "darwin",
			Arch:       "arm64",
			PowerState: protocol.PowerActive,
		},
	})
	if _, err := ctrlConn.Write(append(regFrame, '\n')); err != nil {
		t.Fatalf("write register: %v", err)
	}
	scanner := bufio.NewScanner(ctrlBR)
	if !scanner.Scan() {
		t.Fatalf("missing register-ack")
	}

	// Serve one open-exec-stream from the fake agent.
	execDone := make(chan string, 1)
	go func() {
		for scanner.Scan() {
			var f protocol.ControlFrame
			if json.Unmarshal(scanner.Bytes(), &f) != nil {
				continue
			}
			if f.Type == "open-exec-stream" {
				sConn, sBR, dErr := agent.DialUpgrade(context.Background(), ts.URL, "/tunnel/agent-stream?stream_id="+url.QueryEscape(f.StreamID), adminTok, "ssh-fleet-stream")
				if dErr != nil {
					execDone <- "dial err: " + dErr.Error()
					return
				}
				ft, payload, rErr := protocol.ReadExecFrame(sBR)
				if rErr != nil || ft != protocol.ExecFrameStart {
					_ = sConn.Close()
					execDone <- "bad start frame"
					return
				}
				var req protocol.ExecStartRequest
				_ = json.Unmarshal(payload, &req)
				_ = protocol.WriteExecFrame(sConn, protocol.ExecFrameStdout, []byte("hello:"+req.Command+"\n"))
				_ = protocol.WriteExecFrame(sConn, protocol.ExecFrameStderr, []byte("warn\n"))
				exitPayload, _ := json.Marshal(protocol.ExecExitPayload{Code: 0})
				_ = protocol.WriteExecFrame(sConn, protocol.ExecFrameExit, exitPayload)
				_ = sConn.Close()
				execDone <- req.Command
				return
			}
		}
	}()

	// 5. sf_list returns both nodes.
	_, sfListRaw := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params":  map[string]any{"name": "sf_list", "arguments": map[string]any{}},
	})
	if !bytes.Contains(sfListRaw, []byte("Khoi's Mac")) || !bytes.Contains(sfListRaw, []byte("Prod VPS")) {
		t.Fatalf("unexpected sf_list response: %s", sfListRaw)
	}

	// 6. sf_exec resolves target by name and returns stdout/stderr/exit_code.
	_, sfExecRaw := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "sf_exec",
			"arguments": map[string]any{
				"target":  "khoi's mac",
				"command": "uname -s",
			},
		},
	})
	select {
	case gotCmd := <-execDone:
		if gotCmd != "uname -s" {
			t.Fatalf("expected fake agent cmd 'uname -s', got %q", gotCmd)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for fake agent exec")
	}
	var callRPC struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(sfExecRaw, &callRPC); err != nil {
		t.Fatalf("unmarshal sf_exec: %v", err)
	}
	if callRPC.Result.IsError || len(callRPC.Result.Content) == 0 {
		t.Fatalf("unexpected sf_exec error result: %s", sfExecRaw)
	}
	if !bytes.Contains([]byte(callRPC.Result.Content[0].Text), []byte("hello:uname -s\\n")) {
		t.Fatalf("missing stdout in sf_exec result: %s", callRPC.Result.Content[0].Text)
	}

	// 7. sf_poweroff refuses VPS nodes.
	_, vpsRaw := postMCP(t, ts.URL, adminTok, map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "sf_poweroff",
			"arguments": map[string]any{"target": "vps-1"},
		},
	})
	if !bytes.Contains(vpsRaw, []byte(`"isError":true`)) || !bytes.Contains(vpsRaw, []byte("refusing to sleep or power off a VPS")) {
		t.Fatalf("expected VPS refusal for sf_poweroff, got: %s", vpsRaw)
	}
}
