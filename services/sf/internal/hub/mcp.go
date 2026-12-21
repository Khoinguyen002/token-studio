package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"ssh-fleet/internal/protocol"
	"ssh-fleet/internal/version"
)

const (
	mcpProtocolVersion  = "2024-11-05"
	mcpMaxOutputBytes   = 512 * 1024 // 512 KiB per stream (stdout/stderr)
	mcpDefaultExecSecs  = 30
	mcpMaxExecSecs      = 300
	mcpMaxRequestBytes  = 1 << 20 // 1 MiB JSON-RPC body
)

type mcpRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *mcpRPCError    `json:"error,omitempty"`
}

type mcpRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpToolAnnotations struct {
	ReadOnlyHint    bool `json:"readOnlyHint,omitempty"`
	DestructiveHint bool `json:"destructiveHint,omitempty"`
	OpenWorldHint   bool `json:"openWorldHint,omitempty"`
}

type mcpToolDef struct {
	Name        string             `json:"name"`
	Description string             `json:"description"`
	Annotations mcpToolAnnotations `json:"annotations,omitempty"`
	InputSchema map[string]any     `json:"inputSchema"`
}

func mcpToolDefinitions() []mcpToolDef {
	return []mcpToolDef{
		{
			Name:        "sf_list",
			Description: "List all ssh-fleet Hub devices with exact node_id, name, online/power state, OS/arch, IPs, SSH user/port, WoL status, and agent version.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: true, DestructiveHint: false, OpenWorldHint: false},
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "sf_exec",
			Description: "Execute a shell command on any online ssh-fleet device over the Hub tunnel. Call sf_list first to confirm exact device name/ID and OS shell (POSIX bash/sh on Linux/macOS; PowerShell on Windows).",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: true, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target", "command"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list (case-insensitive).",
					},
					"command": map[string]any{
						"type":        "string",
						"description": "Command string executed by the remote device's default shell.",
					},
					"cwd": map[string]any{
						"type":        "string",
						"description": "Optional working directory on the remote device.",
					},
					"timeoutSeconds": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"maximum":     mcpMaxExecSecs,
						"description": "Command timeout in seconds (default 30, max 300).",
					},
				},
			},
		},
		{
			Name:        "sf_wake",
			Description: "Wake a fleet device via direct soft-wake (if sleeping with agent connected) or its bound ESP32 Wake-on-LAN relay.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: false, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list.",
					},
					"mac": map[string]any{
						"type":        "string",
						"description": "Optional MAC address override for Wake-on-LAN.",
					},
					"broadcastIP": map[string]any{
						"type":        "string",
						"description": "Optional broadcast IP override for Wake-on-LAN.",
					},
					"relayID": map[string]any{
						"type":        "string",
						"description": "Optional bound wake relay ID override.",
					},
					"keyringPassword": map[string]any{
						"type":        "string",
						"description": "Optional Linux GNOME keyring password to unlock automatically after wake.",
					},
				},
			},
		},
		{
			Name:        "sf_sleep",
			Description: "Put an online non-VPS fleet device into soft-sleep (keeps network/SSH alive) or hard-sleep (S3 suspend). Refused for VPS/VM nodes.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: true, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list.",
					},
					"mode": map[string]any{
						"type":        "string",
						"enum":        []string{"soft", "hard"},
						"description": "Sleep mode: 'soft' (default, keeps Wi-Fi/SSH alive) or 'hard' (OS suspend S3).",
					},
				},
			},
		},
		{
			Name:        "sf_poweroff",
			Description: "Shut down an online non-VPS fleet device completely (requires S5 WoL or manual boot to wake). Refused for VPS/VM nodes.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: true, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list.",
					},
				},
			},
		},
		{
			Name:        "sf_keep_awake",
			Description: "Toggle the keep-awake inhibitor on an online fleet device.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: false, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target", "enabled"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list.",
					},
					"enabled": map[string]any{
						"type":        "boolean",
						"description": "true to keep awake, false to release inhibitor.",
					},
				},
			},
		},
		{
			Name:        "sf_unlock_keyring",
			Description: "Unlock the Linux GNOME login keyring on an online fleet device.",
			Annotations: mcpToolAnnotations{ReadOnlyHint: false, DestructiveHint: false, OpenWorldHint: true},
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"target", "password"},
				"properties": map[string]any{
					"target": map[string]any{
						"type":        "string",
						"description": "Device node_id or name from sf_list.",
					},
					"password": map[string]any{
						"type":        "string",
						"description": "Login keyring password (never logged or echoed).",
					},
				},
			},
		},
	}
}

func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodPost:
	default:
		w.Header().Set("Allow", "POST, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, mcpMaxRequestBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32700, Message: "failed to read request body"},
		})
		return
	}
	if len(body) > mcpMaxRequestBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32600, Message: "request body too large"},
		})
		return
	}

	var req mcpRPCRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32700, Message: "invalid JSON-RPC payload"},
		})
		return
	}
	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		writeJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &mcpRPCError{Code: -32600, Message: "invalid JSON-RPC request"},
		})
		return
	}

	// Notifications have no id and expect 202 Accepted with no body.
	if len(req.ID) == 0 || bytes.Equal(bytes.TrimSpace(req.ID), []byte("null")) {
		if strings.HasPrefix(req.Method, "notifications/") {
			w.WriteHeader(http.StatusAccepted)
			return
		}
	}

	resp := mcpRPCResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
	}

	switch req.Method {
	case "initialize":
		resp.Result = map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{
					"listChanged": false,
				},
			},
			"serverInfo": map[string]any{
				"name":    "ssh-fleet",
				"version": version.Version,
			},
			"instructions": "ssh-fleet (sf) Hub MCP: call sf_list first to verify exact device names/IDs, OS, and online state before running sf_exec or power actions. Never print secrets or modify ~/.ssh/* without backing up and verifying host key fingerprints directly.",
		}
	case "ping":
		resp.Result = map[string]any{}
	case "tools/list":
		resp.Result = map[string]any{
			"tools": mcpToolDefinitions(),
		}
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.Name) == "" {
			resp.Error = &mcpRPCError{Code: -32602, Message: "invalid tools/call params"}
			break
		}
		res, isErr := s.callMCPTool(r.Context(), params.Name, params.Arguments)
		payload, _ := json.Marshal(res)
		resp.Result = map[string]any{
			"content": []map[string]any{
				{
					"type": "text",
					"text": string(payload),
				},
			},
			"isError": isErr,
		}
	default:
		resp.Error = &mcpRPCError{Code: -32601, Message: fmt.Sprintf("method not found: %s", req.Method)}
	}

	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) resolveNodeTarget(target string) (protocol.NodeInfo, error) {
	q := strings.TrimSpace(target)
	if q == "" {
		return protocol.NodeInfo{}, errors.New("target is required")
	}
	nodes := s.ListNodes()
	for _, n := range nodes {
		if n.NodeID == q {
			return n, nil
		}
	}
	qLower := strings.ToLower(q)
	for _, n := range nodes {
		if strings.ToLower(n.NodeID) == qLower || strings.ToLower(n.Name) == qLower {
			return n, nil
		}
	}
	var matches []protocol.NodeInfo
	for _, n := range nodes {
		if strings.Contains(strings.ToLower(n.Name), qLower) || strings.Contains(strings.ToLower(n.NodeID), qLower) {
			matches = append(matches, n)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		names := make([]string, 0, len(matches))
		for _, m := range matches {
			names = append(names, fmt.Sprintf("%s (%s)", m.Name, m.NodeID))
		}
		return protocol.NodeInfo{}, fmt.Errorf("ambiguous target %q matched: %s", q, strings.Join(names, ", "))
	}
	return protocol.NodeInfo{}, fmt.Errorf("device %q not found (call sf_list to inspect connected nodes)", q)
}

type cappedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (cb *cappedBuffer) Write(p []byte) (int, error) {
	rem := cb.limit - cb.buf.Len()
	if rem <= 0 {
		cb.truncated = true
		return len(p), nil
	}
	if len(p) > rem {
		cb.buf.Write(p[:rem])
		cb.truncated = true
		return len(p), nil
	}
	return cb.buf.Write(p)
}

func (s *Server) callMCPTool(ctx context.Context, name string, rawArgs json.RawMessage) (any, bool) {
	switch name {
	case "sf_list":
		nodes := s.ListNodes()
		return map[string]any{
			"ok":      true,
			"version": version.Version,
			"count":   len(nodes),
			"nodes":   nodes,
		}, false

	case "sf_exec":
		var args struct {
			Target         string `json:"target"`
			Command        string `json:"command"`
			Cwd            string `json:"cwd"`
			TimeoutSeconds int    `json:"timeoutSeconds"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_exec"}, true
			}
		}
		if strings.TrimSpace(args.Command) == "" {
			return map[string]any{"ok": false, "error": "command cannot be empty"}, true
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		timeoutSec := args.TimeoutSeconds
		if timeoutSec <= 0 {
			timeoutSec = mcpDefaultExecSecs
		} else if timeoutSec > mcpMaxExecSecs {
			timeoutSec = mcpMaxExecSecs
		}
		return s.execOnNode(ctx, node, args.Command, args.Cwd, time.Duration(timeoutSec)*time.Second)

	case "sf_wake":
		var args struct {
			Target          string `json:"target"`
			MAC             string `json:"mac"`
			BroadcastIP     string `json:"broadcastIP"`
			RelayID         string `json:"relayID"`
			KeyringPassword string `json:"keyringPassword"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_wake"}, true
			}
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		resp, _ := s.executePowerAction(node.NodeID, protocol.PowerRequest{
			Action:          protocol.ActionWake,
			MAC:             args.MAC,
			BroadcastIP:     args.BroadcastIP,
			RelayNodeID:     args.RelayID,
			KeyringPassword: args.KeyringPassword,
		})
		return resp, !resp.OK

	case "sf_sleep":
		var args struct {
			Target string `json:"target"`
			Mode   string `json:"mode"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_sleep"}, true
			}
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		action := protocol.ActionSoftSleep
		switch strings.ToLower(strings.TrimSpace(args.Mode)) {
		case "", "soft":
			action = protocol.ActionSoftSleep
		case "hard":
			action = protocol.ActionHardSleep
		default:
			return map[string]any{"ok": false, "error": "mode must be 'soft' or 'hard'"}, true
		}
		resp, _ := s.executePowerAction(node.NodeID, protocol.PowerRequest{Action: action})
		return resp, !resp.OK

	case "sf_poweroff":
		var args struct {
			Target string `json:"target"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_poweroff"}, true
			}
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		resp, _ := s.executePowerAction(node.NodeID, protocol.PowerRequest{Action: protocol.ActionPowerOff})
		return resp, !resp.OK

	case "sf_keep_awake":
		var args struct {
			Target  string `json:"target"`
			Enabled *bool  `json:"enabled"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_keep_awake"}, true
			}
		}
		if args.Enabled == nil {
			return map[string]any{"ok": false, "error": "enabled (boolean) is required"}, true
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		action := protocol.ActionKeepAwakeOff
		if *args.Enabled {
			action = protocol.ActionKeepAwakeOn
		}
		resp, _ := s.executePowerAction(node.NodeID, protocol.PowerRequest{Action: action})
		return resp, !resp.OK

	case "sf_unlock_keyring":
		var args struct {
			Target   string `json:"target"`
			Password string `json:"password"`
		}
		if len(rawArgs) > 0 {
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return map[string]any{"ok": false, "error": "invalid arguments for sf_unlock_keyring"}, true
			}
		}
		if args.Password == "" {
			return map[string]any{"ok": false, "error": "password is required"}, true
		}
		node, err := s.resolveNodeTarget(args.Target)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, true
		}
		s.mu.RLock()
		agent := s.agents[node.NodeID]
		s.mu.RUnlock()
		if agent == nil {
			return map[string]any{"ok": false, "node_id": node.NodeID, "error": "target node is offline"}, true
		}
		res, _ := s.unlockWithAgent(node.NodeID, agent, args.Password, 8*time.Second)
		return res, !res.OK

	default:
		return map[string]any{"ok": false, "error": fmt.Sprintf("unknown tool: %s", name)}, true
	}
}

func (s *Server) execOnNode(ctx context.Context, node protocol.NodeInfo, command, cwd string, timeout time.Duration) (any, bool) {
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	agentConn, err := s.openInternalStream(execCtx, node.NodeID, protocol.ControlFrame{Type: "open-exec-stream"})
	if err != nil {
		return map[string]any{
			"ok":      false,
			"node_id": node.NodeID,
			"name":    node.Name,
			"error":   err.Error(),
		}, true
	}
	defer agentConn.Close()

	var writeM sync.Mutex
	writeFrame := func(frameType byte, payload []byte) error {
		writeM.Lock()
		defer writeM.Unlock()
		return protocol.WriteExecFrame(agentConn, frameType, payload)
	}

	reqPayload, err := json.Marshal(protocol.ExecStartRequest{
		Command: command,
		Dir:     strings.TrimSpace(cwd),
	})
	if err != nil {
		return map[string]any{"ok": false, "node_id": node.NodeID, "error": err.Error()}, true
	}
	if err := writeFrame(protocol.ExecFrameStart, reqPayload); err != nil {
		return map[string]any{"ok": false, "node_id": node.NodeID, "error": fmt.Sprintf("failed to send exec request: %v", err)}, true
	}
	_ = writeFrame(protocol.ExecFrameEOF, nil)

	cancelDone := make(chan struct{})
	defer close(cancelDone)
	var timedOut bool
	var timeoutMu sync.Mutex
	go func() {
		select {
		case <-execCtx.Done():
			timeoutMu.Lock()
			timedOut = true
			timeoutMu.Unlock()
			_ = writeFrame(protocol.ExecFrameCancel, nil)
			// Give agent a brief window to flush final exit frame, then unblock ReadExecFrame.
			t := time.NewTimer(2 * time.Second)
			defer t.Stop()
			select {
			case <-cancelDone:
			case <-t.C:
				_ = agentConn.Close()
			}
		case <-cancelDone:
		}
	}()

	stdout := &cappedBuffer{limit: mcpMaxOutputBytes}
	stderr := &cappedBuffer{limit: mcpMaxOutputBytes}

	for {
		ft, payload, rErr := protocol.ReadExecFrame(agentConn)
		if rErr != nil {
			timeoutMu.Lock()
			wasTimeout := timedOut
			timeoutMu.Unlock()
			errMsg := rErr.Error()
			if wasTimeout {
				errMsg = fmt.Sprintf("command timed out after %s", timeout)
			}
			return map[string]any{
				"ok":        false,
				"node_id":   node.NodeID,
				"name":      node.Name,
				"os":        node.OS,
				"arch":      node.Arch,
				"stdout":    stdout.buf.String(),
				"stderr":    stderr.buf.String(),
				"truncated": stdout.truncated || stderr.truncated,
				"error":     errMsg,
			}, true
		}
		switch ft {
		case protocol.ExecFrameStdout:
			_, _ = stdout.Write(payload)
		case protocol.ExecFrameStderr:
			_, _ = stderr.Write(payload)
		case protocol.ExecFrameExit:
			var exit protocol.ExecExitPayload
			_ = json.Unmarshal(payload, &exit)
			out := map[string]any{
				"ok":        exit.Code == 0 && exit.Error == "",
				"node_id":   node.NodeID,
				"name":      node.Name,
				"os":        node.OS,
				"arch":      node.Arch,
				"exit_code": exit.Code,
				"stdout":    stdout.buf.String(),
				"stderr":    stderr.buf.String(),
				"truncated": stdout.truncated || stderr.truncated,
			}
			if exit.Error != "" {
				out["error"] = exit.Error
			}
			return out, exit.Code != 0 || exit.Error != ""
		}
	}
}
