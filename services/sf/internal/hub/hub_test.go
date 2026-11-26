package hub

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ssh-fleet/internal/agent"
	"ssh-fleet/internal/keyring"
	"ssh-fleet/internal/power"
	"ssh-fleet/internal/protocol"
	"ssh-fleet/internal/updater"
	"ssh-fleet/internal/version"
	"ssh-fleet/internal/wol"
	"ssh-fleet/internal/ws"
)

type fakePowerExec struct {
	mu          sync.Mutex
	softSlept   bool
	woke        bool
	hardSlept   bool
	hardSleepCh chan struct{}
	powerOff    bool
	powerOffCh  chan struct{}
	powerOffErr error
}

func (f *fakePowerExec) StartInhibitor() (*exec.Cmd, error) { return nil, nil }

func (f *fakePowerExec) SoftSleep() error {
	f.mu.Lock()
	f.softSlept = true
	f.mu.Unlock()
	return nil
}

func (f *fakePowerExec) WakeDisplay() error {
	f.mu.Lock()
	f.woke = true
	f.mu.Unlock()
	return nil
}

func (f *fakePowerExec) HardSleep() error {
	f.mu.Lock()
	f.hardSlept = true
	ch := f.hardSleepCh
	f.mu.Unlock()
	if ch != nil {
		close(ch)
	}
	return nil
}

func (f *fakePowerExec) CheckPowerOff() error {
	f.mu.Lock()
	err := f.powerOffErr
	f.mu.Unlock()
	return err
}

func (f *fakePowerExec) PowerOff() error {
	f.mu.Lock()
	if f.powerOffErr != nil {
		err := f.powerOffErr
		f.mu.Unlock()
		return err
	}
	f.powerOff = true
	ch := f.powerOffCh
	f.mu.Unlock()
	if ch != nil {
		close(ch)
	}
	return nil
}

func TestHubEndToEndProxyPowerWoLAndVaultSync(t *testing.T) {
	tmp := t.TempDir()
	const token = "test-hub-secret-token"

	srv, err := NewServer(token, tmp)
	if err != nil {
		t.Fatalf("NewServer error: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(80 * time.Millisecond)
	}()

	// 1. Start mock local SSHD echo server on ephemeral port.
	sshdLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mock sshd: %v", err)
	}
	defer sshdLn.Close()
	sshdPort := sshdLn.Addr().(*net.TCPAddr).Port

	go func() {
		for {
			c, err := sshdLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = conn.Write([]byte("SSH-2.0-MockSSHD\r\n"))
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// 2. Connect laptop-1 and home-pc-relay on the same simulated LAN subnet 192.168.10.0/24.
	notVPS := false
	laptopExec := &fakePowerExec{hardSleepCh: make(chan struct{})}
	laptopPower := power.NewManager(laptopExec)
	laptopAgent, err := agent.NewClient(agent.Options{
		HubURL:  ts.URL,
		Token:   token,
		NodeID:  "laptop-1",
		Name:    "laptop-1",
		IsVPS:   &notVPS,
		SSHPort: sshdPort,
		SSHUser: "khoi",
		Power:   laptopPower,
		NetworkInfoFn: func() ([]wol.NetInterfaceInfo, error) {
			return []wol.NetInterfaceInfo{
				{
					Name:        "wlan0",
					MAC:         "aa:bb:cc:dd:ee:01",
					IPv4:        "192.168.10.21",
					SubnetCIDR:  "192.168.10.0/24",
					BroadcastIP: "192.168.10.255",
				},
			}, nil
		},
		PingInterval:   5 * time.Second,
		ReconnectDelay: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient laptopAgent: %v", err)
	}

	laptopCtx, cancelLaptop := context.WithCancel(context.Background())
	defer cancelLaptop()
	go func() { _ = laptopAgent.Run(laptopCtx) }()

	var wolMu sync.Mutex
	var wolReceived []string
	relayAgent, err := agent.NewClient(agent.Options{
		HubURL:  ts.URL,
		Token:   token,
		NodeID:  "home-pc-relay",
		Name:    "home-pc-relay",
		IsVPS:   &notVPS,
		SSHPort: 22,
		SSHUser: "relay",
		WoLHandler: func(mac, broadcastIP string) error {
			wolMu.Lock()
			wolReceived = append(wolReceived, fmt.Sprintf("%s@%s", mac, broadcastIP))
			wolMu.Unlock()
			return nil
		},
		NetworkInfoFn: func() ([]wol.NetInterfaceInfo, error) {
			return []wol.NetInterfaceInfo{
				{
					Name:        "eth0",
					MAC:         "aa:bb:cc:dd:ee:02",
					IPv4:        "192.168.10.10",
					SubnetCIDR:  "192.168.10.0/24",
					BroadcastIP: "192.168.10.255",
				},
			}, nil
		},
		PingInterval:   5 * time.Second,
		ReconnectDelay: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient relayAgent: %v", err)
	}
	relayCtx, cancelRelay := context.WithCancel(context.Background())
	defer cancelRelay()
	go func() { _ = relayAgent.Run(relayCtx) }()

	// Wait for both agents to register on Hub.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		nodes := srv.ListNodes()
		onlineCount := 0
		for _, n := range nodes {
			if n.Online {
				onlineCount++
			}
		}
		if onlineCount == 2 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if len(srv.ListNodes()) != 2 {
		t.Fatalf("expected 2 registered nodes, got %d", len(srv.ListNodes()))
	}

	// 3. Test NAT-traversal proxy stream Client -> Hub -> laptop-1 -> MockSSHD.
	proxyConn, br, err := agent.DialUpgrade(context.Background(), ts.URL, "/tunnel/client-proxy?node_id=laptop-1", token, "ssh-fleet-proxy")
	if err != nil {
		t.Fatalf("DialUpgrade proxy error: %v", err)
	}
	banner, err := br.ReadString('\n')
	if err != nil || banner != "SSH-2.0-MockSSHD\r\n" {
		t.Fatalf("unexpected SSH banner via proxy: %q (err=%v)", banner, err)
	}
	if _, err := proxyConn.Write([]byte("hello-over-nat-tunnel\n")); err != nil {
		t.Fatalf("write to proxy: %v", err)
	}
	echo, err := br.ReadString('\n')
	if err != nil || echo != "hello-over-nat-tunnel\n" {
		t.Fatalf("unexpected echo via proxy: %q (err=%v)", echo, err)
	}
	_ = proxyConn.Close()

	// 4. Test Keep-Awake, Soft-Sleep, and Direct Soft-Wake.
	postPower := func(nodeID string, payload protocol.PowerRequest) protocol.PowerResponse {
		body, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/"+nodeID+"/power", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("postPower error: %v", err)
		}
		defer resp.Body.Close()
		var out protocol.PowerResponse
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out
	}

	kaRes := postPower("laptop-1", protocol.PowerRequest{Action: protocol.ActionKeepAwakeOn})
	if !kaRes.OK || kaRes.PowerState != protocol.PowerKeepAwake {
		t.Fatalf("keep-awake-on failed: %+v", kaRes)
	}

	ssRes := postPower("laptop-1", protocol.PowerRequest{Action: protocol.ActionSoftSleep})
	if !ssRes.OK || ssRes.PowerState != protocol.PowerSoftSleep {
		t.Fatalf("soft-sleep failed: %+v", ssRes)
	}

	wakeRes := postPower("laptop-1", protocol.PowerRequest{Action: protocol.ActionWake})
	if !wakeRes.OK || wakeRes.Method != "direct-soft-wake" {
		t.Fatalf("direct soft wake failed: %+v", wakeRes)
	}

	// 5. Simulate Hard-Sleep (suspend S3) and disconnect laptop-1, then wake via LAN Relay WoL.
	hsRes := postPower("laptop-1", protocol.PowerRequest{Action: protocol.ActionHardSleep})
	if !hsRes.OK {
		t.Fatalf("hard-sleep failed: %+v", hsRes)
	}
	select {
	case <-laptopExec.hardSleepCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("laptop HardSleep executor was not invoked")
	}

	cancelLaptop()
	// Wait until Hub sees laptop-1 offline.
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		var laptopOnline = true
		for _, n := range srv.ListNodes() {
			if n.NodeID == "laptop-1" {
				laptopOnline = n.Online
			}
		}
		if !laptopOnline {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Unbound offline laptop must refuse wake until manually bound to MAC + ESP32 Wake Relay.
	unboundRes := postPower("laptop-1", protocol.PowerRequest{Action: protocol.ActionWake})
	if unboundRes.OK {
		t.Fatalf("expected wake to fail when WoL is not bound, got %+v", unboundRes)
	}

	// Binding to a Peer PC instead of a registered ESP32 Wake Relay must be rejected (404).
	bindPeerPayload := []byte(`{"wol":{"mac":"aa:bb:cc:dd:ee:01","broadcast_ip":"192.168.10.255","port":9,"wake_relay_id":"home-pc-relay"}}`)
	bindPeerReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/nodes/laptop-1/wol", bytes.NewReader(bindPeerPayload))
	bindPeerReq.Header.Set("Authorization", "Bearer "+token)
	bindPeerResp, err := http.DefaultClient.Do(bindPeerReq)
	if err != nil {
		t.Fatalf("PATCH wol bind err: %v", err)
	}
	_ = bindPeerResp.Body.Close()
	if bindPeerResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 rejecting peer PC as wake relay, got %d", bindPeerResp.StatusCode)
	}

	// 6. Test encrypted Vault blob PUT and GET on Hub.
	vaultBlob := []byte(`{"magic":"SFV1","ciphertext":"opaque-e2ee-data"}`)
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/vault", bytes.NewReader(vaultBlob))
	putReq.Header.Set("Authorization", "Bearer "+token)
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("vault PUT failed: err=%v resp=%v", err, putResp)
	}
	_ = putResp.Body.Close()

	getReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/vault", nil)
	getReq.Header.Set("Authorization", "Bearer "+token)
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil || getResp.StatusCode != http.StatusOK {
		t.Fatalf("vault GET failed: err=%v resp=%v", err, getResp)
	}
	gotBlob, _ := io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if !bytes.Equal(gotBlob, vaultBlob) {
		t.Fatalf("vault blob mismatch: got %q, want %q", gotBlob, vaultBlob)
	}
}

func TestCloudflareAccessAuthAndHeadlessHub(t *testing.T) {
	tmp := t.TempDir()
	srv, err := NewServerWithOptions(Options{
		Token:         "hub-tok",
		DataDir:       tmp,
		PublicURL:     "https://hub.example.com/",
		TrustCFAccess: true,
		CFAccessEmail: "Khoi@example.com, admin@example.com",
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(80 * time.Millisecond)
	}()

	// 1. Unauthorized without CF Access email or Bearer token
	req0, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	resp0, err := http.DefaultClient.Do(req0)
	if err != nil {
		t.Fatalf("nodes unauth err: %v", err)
	}
	_ = resp0.Body.Close()
	if resp0.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without credentials, got %d", resp0.StatusCode)
	}

	// Removed Web UI auth endpoints must return 404
	for _, removed := range []string{"/api/v1/auth/status", "/api/v1/auth/login", "/api/v1/ws/terminal", "/index.html"} {
		r, rErr := http.Get(ts.URL + removed)
		if rErr != nil {
			t.Fatalf("GET %s err: %v", removed, rErr)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for removed route %s, got %d", removed, r.StatusCode)
		}
	}

	// 2. Denied for unlisted CF Access email
	reqDeny, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	reqDeny.Header.Set("Cf-Access-Authenticated-User-Email", "stranger@example.com")
	respDeny, err := http.DefaultClient.Do(reqDeny)
	if err != nil {
		t.Fatalf("reqDeny err: %v", err)
	}
	_ = respDeny.Body.Close()
	if respDeny.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unlisted email, got %d", respDeny.StatusCode)
	}

	// 3. Allowed for matching CF Access email (case-insensitive)
	reqAllow, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	reqAllow.Header.Set("Cf-Access-Authenticated-User-Email", "khoi@example.com")
	respAllow, err := http.DefaultClient.Do(reqAllow)
	if err != nil {
		t.Fatalf("reqAllow err: %v", err)
	}
	_ = respAllow.Body.Close()
	if respAllow.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for allowed CF Access email, got %d", respAllow.StatusCode)
	}

	// 3b. Verify /api/v1/hub-info rejects unauthenticated and returns redacted token + public_url + cf_access_enabled
	infoUnauth, err := http.Get(ts.URL + "/api/v1/hub-info")
	if err != nil || infoUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauth /api/v1/hub-info, got err=%v resp=%v", err, infoUnauth)
	}
	_ = infoUnauth.Body.Close()

	reqInfo, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/hub-info", nil)
	reqInfo.Header.Set("Cf-Access-Authenticated-User-Email", "khoi@example.com")
	respInfo, err := http.DefaultClient.Do(reqInfo)
	if err != nil || respInfo.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/hub-info failed: err=%v resp=%v", err, respInfo)
	}
	var hubInfo struct {
		OK               bool   `json:"ok"`
		HubToken         string `json:"hub_token"`
		HubTokenRedacted string `json:"hub_token_redacted"`
		JoinTokenTTLSec  int    `json:"join_token_ttl_sec"`
		PublicURL        string `json:"public_url"`
		CFAccessEnabled  bool   `json:"cf_access_enabled"`
	}
	_ = json.NewDecoder(respInfo.Body).Decode(&hubInfo)
	_ = respInfo.Body.Close()
	if !hubInfo.OK || hubInfo.HubToken != "" || hubInfo.HubTokenRedacted == "" || hubInfo.JoinTokenTTLSec != 300 ||
		hubInfo.PublicURL != "https://hub.example.com" || !hubInfo.CFAccessEnabled {
		t.Fatalf("unexpected /api/v1/hub-info payload: %+v", hubInfo)
	}

	// 3c. Mint a 5-min one-time join token, exchange once -> succeeds, replay -> 401
	jtReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/join-tokens", nil)
	jtReq.Header.Set("Cf-Access-Authenticated-User-Email", "khoi@example.com")
	jtResp, err := http.DefaultClient.Do(jtReq)
	if err != nil || jtResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/join-tokens failed: err=%v resp=%v", err, jtResp)
	}
	var jtOut struct {
		OK        bool   `json:"ok"`
		JoinToken string `json:"join_token"`
		TTLSec    int    `json:"ttl_sec"`
	}
	_ = json.NewDecoder(jtResp.Body).Decode(&jtOut)
	_ = jtResp.Body.Close()
	if !jtOut.OK || !strings.HasPrefix(jtOut.JoinToken, "sfj_") || jtOut.TTLSec != 300 {
		t.Fatalf("unexpected join token: %+v", jtOut)
	}

	exPayload, _ := json.Marshal(map[string]string{"join_token": jtOut.JoinToken, "node_id": "enrolled-laptop"})
	exResp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exPayload))
	if err != nil || exResp.StatusCode != http.StatusOK {
		t.Fatalf("exchange join token failed: err=%v resp=%v", err, exResp)
	}
	var exOut struct {
		OK        bool   `json:"ok"`
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(exResp.Body).Decode(&exOut)
	_ = exResp.Body.Close()
	if !exOut.OK || !strings.HasPrefix(exOut.NodeToken, "sfn_enrolled-laptop.") {
		t.Fatalf("unexpected node_token: %+v", exOut)
	}

	// Replay same one-time join token must fail with 401
	exResp2, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exPayload))
	_ = exResp2.Body.Close()
	if exResp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed join token, got %d", exResp2.StatusCode)
	}

	// Verify expired join token is rejected
	expTok, _ := srv.joinTokens.Create(1 * time.Millisecond)
	time.Sleep(15 * time.Millisecond)
	if srv.joinTokens.Consume(expTok) {
		t.Fatalf("expected expired join token to be rejected")
	}

	// 4. Headless root "/" returns JSON status
	rootResp, err := http.Get(ts.URL + "/")
	if err != nil || rootResp.StatusCode != http.StatusOK {
		t.Fatalf("GET / failed: err=%v resp=%v", err, rootResp)
	}
	var rootJSON struct {
		OK      bool   `json:"ok"`
		Service string `json:"service"`
	}
	_ = json.NewDecoder(rootResp.Body).Decode(&rootJSON)
	_ = rootResp.Body.Close()
	if !rootJSON.OK || rootJSON.Service != "ssh-fleet-hub" {
		t.Fatalf("unexpected root JSON response: %+v", rootJSON)
	}

	// 5. Connect an agent and test /tunnel/client-shell via CF Access header
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        "hub-tok",
		NodeID:       "ws-test-node",
		Name:         "ws-test-node",
		PingInterval: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "ws-test-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "ws-test-node", true, 3*time.Second)

	wsc, err := ws.DialClient(ctx, ts.URL, "/tunnel/client-shell?node_id=ws-test-node", "", map[string]string{
		"Cf-Access-Authenticated-User-Email": "khoi@example.com",
	})
	if err != nil {
		t.Fatalf("DialClient /tunnel/client-shell err: %v", err)
	}
	defer wsc.Close()

	if _, err := wsc.Write([]byte("echo WS_OK\nexit\n")); err != nil {
		t.Fatalf("write shell cmd err: %v", err)
	}
	_ = wsc.SetReadDeadline(time.Now().Add(5 * time.Second))
	outBytes, _ := io.ReadAll(wsc)
	if !strings.Contains(string(outBytes), "WS_OK") {
		t.Fatalf("expected WS_OK in shell output, got: %q", string(outBytes))
	}
}

func TestVPSSleepProtectionAndESP32WakeRelay(t *testing.T) {
	tmp := t.TempDir()
	const token = "vps-esp32-token"

	srv, err := NewServer(token, tmp)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(60 * time.Millisecond)
	}()

	// 1. Register a VPS node (IsVPS=true) and verify soft-sleep and hard-sleep are blocked.
	isVPS := true
	vpsAgent, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        token,
		NodeID:       "prod-vps-1",
		Name:         "prod-vps-1",
		IsVPS:        &isVPS,
		PingInterval: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient vpsAgent: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer func() {
		cancel()
		time.Sleep(40 * time.Millisecond)
	}()
	go func() { _ = vpsAgent.Run(ctx) }()

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if len(srv.ListNodes()) == 1 && srv.ListNodes()[0].Online {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	for _, act := range []protocol.PowerAction{protocol.ActionSoftSleep, protocol.ActionHardSleep, protocol.ActionPowerOff} {
		b, _ := json.Marshal(protocol.PowerRequest{Action: act})
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/prod-vps-1/power", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("post %s err: %v", act, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 refusing %s on VPS, got %d", act, resp.StatusCode)
		}
	}

	// 2. Register an ESP32 wake relay via POST /api/v1/wake-relays and verify status tracking.
	createRelayReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/wake-relays", bytes.NewReader([]byte(`{"name":"Home ESP32"}`)))
	createRelayReq.Header.Set("Authorization", "Bearer "+token)
	createRelayResp, err := http.DefaultClient.Do(createRelayReq)
	if err != nil || createRelayResp.StatusCode != http.StatusCreated {
		t.Fatalf("create wake relay failed: err=%v resp=%v", err, createRelayResp)
	}
	var createdRelay struct {
		OK    bool                        `json:"ok"`
		Relay protocol.WakeRelaySummary `json:"relay"`
		Token string                      `json:"token"`
	}
	_ = json.NewDecoder(createRelayResp.Body).Decode(&createdRelay)
	_ = createRelayResp.Body.Close()
	if !createdRelay.OK || createdRelay.Relay.ID != "home-esp32" || createdRelay.Relay.Online || !strings.HasPrefix(createdRelay.Token, "home-esp32.") {
		t.Fatalf("unexpected created relay: %+v", createdRelay)
	}

	// Connect ESP32 using its dedicated <id>.<secret> token.
	espConn, err := ws.DialClient(context.Background(), ts.URL, "/hub/ws/wake", createdRelay.Token, nil)
	if err != nil {
		t.Fatalf("DialClient /hub/ws/wake: %v", err)
	}
	defer espConn.Close()

	_ = espConn.WriteText(`{"t":"hello","firmwareVersion":"1.0.0"}`)
	_, ackRaw, err := espConn.ReadMessage()
	if err != nil || !strings.Contains(string(ackRaw), `"home-esp32"`) {
		t.Fatalf("expected hello-ack with home-esp32 from /hub/ws/wake, got %q (err=%v)", ackRaw, err)
	}

	// Check GET /api/v1/wake-relays shows online=true and firmware_version=1.0.0.
	listReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/wake-relays", nil)
	listReq.Header.Set("Authorization", "Bearer "+token)
	listResp, err := http.DefaultClient.Do(listReq)
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/wake-relays failed: err=%v resp=%v", err, listResp)
	}
	var listOut struct {
		WakeRelays []protocol.WakeRelaySummary `json:"wake_relays"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listOut)
	_ = listResp.Body.Close()
	if len(listOut.WakeRelays) != 1 || !listOut.WakeRelays[0].Online || listOut.WakeRelays[0].FirmwareVersion != "1.0.0" {
		t.Fatalf("expected home-esp32 online with fw 1.0.0, got %+v", listOut.WakeRelays)
	}

	espWakeReceived := make(chan string, 1)
	go func() {
		for {
			_, raw, err := espConn.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				T         string `json:"t"`
				RequestID string `json:"requestId"`
				MAC       string `json:"mac"`
			}
			if json.Unmarshal(raw, &msg) == nil && msg.T == "wake" {
				espWakeReceived <- msg.MAC
				resp, _ := json.Marshal(map[string]any{
					"t":         "wake-ack",
					"requestId": msg.RequestID,
					"ok":        true,
				})
				_ = espConn.WriteText(string(resp))
			}
		}
	}()

	// Register a non-VPS home-pc, disconnect it, and test manual WoL binding requirement.
	notVPS := false
	pcAgent, _ := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        token,
		NodeID:       "home-pc",
		Name:         "home-pc",
		IsVPS:        &notVPS,
		PingInterval: 5 * time.Second,
	})
	pcCtx, pcCancel := context.WithCancel(context.Background())
	go func() { _ = pcAgent.Run(pcCtx) }()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		foundOnline := false
		for _, n := range srv.ListNodes() {
			if n.NodeID == "home-pc" && n.Online {
				foundOnline = true
			}
		}
		if foundOnline {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	pcCancel()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		stillOnline := true
		for _, n := range srv.ListNodes() {
			if n.NodeID == "home-pc" {
				stillOnline = n.Online
			}
		}
		if !stillOnline {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Unbound -> 400 Bad Request
	wakeBody, _ := json.Marshal(protocol.PowerRequest{Action: protocol.ActionWake})
	wakeReq0, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/home-pc/power", bytes.NewReader(wakeBody))
	wakeReq0.Header.Set("Authorization", "Bearer "+token)
	wakeResp0, _ := http.DefaultClient.Do(wakeReq0)
	_ = wakeResp0.Body.Close()
	if wakeResp0.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for unbound home-pc wake, got %d", wakeResp0.StatusCode)
	}

	// Bind home-pc to home-esp32 manually
	bindReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/nodes/home-pc/wol", bytes.NewReader([]byte(`{"wol":{"mac":"9c:6b:00:13:9e:b3","broadcast_ip":"192.168.1.255","port":9,"wake_relay_id":"home-esp32"}}`)))
	bindReq.Header.Set("Authorization", "Bearer "+token)
	bindResp, err := http.DefaultClient.Do(bindReq)
	if err != nil || bindResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH home-pc wol failed: err=%v resp=%v", err, bindResp)
	}
	_ = bindResp.Body.Close()

	// Wake succeeds via bound home-esp32
	wakeReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/home-pc/power", bytes.NewReader(wakeBody))
	wakeReq.Header.Set("Authorization", "Bearer "+token)
	wakeResp, err := http.DefaultClient.Do(wakeReq)
	if err != nil {
		t.Fatalf("wake home-pc err: %v", err)
	}
	var wakeOut protocol.PowerResponse
	_ = json.NewDecoder(wakeResp.Body).Decode(&wakeOut)
	_ = wakeResp.Body.Close()

	if !wakeOut.OK || wakeOut.Method != "wol-esp32-relay" || len(wakeOut.Relays) != 1 || wakeOut.Relays[0] != "home-esp32" {
		t.Fatalf("expected home-esp32 wake relay success, got %+v", wakeOut)
	}
	select {
	case mac := <-espWakeReceived:
		if mac != "9c:6b:00:13:9e:b3" {
			t.Fatalf("unexpected MAC on ESP32 wake frame: %s", mac)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ESP32 did not receive wake command")
	}

	// Disconnect ESP32 -> Wake returns 503 Service Unavailable
	_ = espConn.Close()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		relays := srv.ListWakeRelays()
		if len(relays) == 1 && !relays[0].Online {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	wakeReqOff, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/home-pc/power", bytes.NewReader(wakeBody))
	wakeReqOff.Header.Set("Authorization", "Bearer "+token)
	wakeRespOff, _ := http.DefaultClient.Do(wakeReqOff)
	_ = wakeRespOff.Body.Close()
	if wakeRespOff.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when bound ESP32 relay is offline, got %d", wakeRespOff.StatusCode)
	}
}

type fakeKeyringHandler struct {
	mu          sync.Mutex
	locked      bool
	expectedPw  string
	unlockCalls atomic.Int32
	lastPw      string
}

func (f *fakeKeyringHandler) setLocked(v bool) {
	f.mu.Lock()
	f.locked = v
	f.mu.Unlock()
}

func (f *fakeKeyringHandler) IsLocked(context.Context) *bool {
	f.mu.Lock()
	v := f.locked
	f.mu.Unlock()
	return &v
}

func (f *fakeKeyringHandler) Unlock(_ context.Context, password string) keyring.Result {
	f.unlockCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastPw = password
	if password == "" {
		return keyring.Result{OK: false, KeyringLocked: f.locked, Error: "Keyring password cannot be empty."}
	}
	if password != f.expectedPw {
		return keyring.Result{OK: false, KeyringLocked: true, Error: "Incorrect keyring password."}
	}
	f.locked = false
	return keyring.Result{OK: true, KeyringLocked: false}
}

func connectMockESP32Relay(t *testing.T, tsURL, adminToken, name string) (string, *ws.Conn, <-chan string) {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"name": name})
	req, _ := http.NewRequest(http.MethodPost, tsURL+"/api/v1/wake-relays", bytes.NewReader(b))
	req.Header.Set("Authorization", "Bearer "+adminToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create wake relay %s failed: err=%v resp=%v", name, err, resp)
	}
	var out struct {
		Relay protocol.WakeRelaySummary `json:"relay"`
		Token string                      `json:"token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	_ = resp.Body.Close()

	conn, err := ws.DialClient(context.Background(), tsURL, "/hub/ws/wake", out.Token, nil)
	if err != nil {
		t.Fatalf("DialClient /hub/ws/wake: %v", err)
	}
	_ = conn.WriteText(`{"t":"hello","firmwareVersion":"1.0.0"}`)
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatalf("read hello-ack: %v", err)
	}

	wakeCh := make(chan string, 4)
	go func() {
		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				T         string `json:"t"`
				RequestID string `json:"requestId"`
				MAC       string `json:"mac"`
			}
			if json.Unmarshal(raw, &msg) == nil && msg.T == "wake" {
				wakeCh <- msg.MAC
				ack, _ := json.Marshal(map[string]any{
					"t":         "wake-ack",
					"requestId": msg.RequestID,
					"ok":        true,
				})
				_ = conn.WriteText(string(ack))
			}
		}
	}()
	return out.Relay.ID, conn, wakeCh
}

func bindNodeWoL(t *testing.T, tsURL, adminToken, nodeID, mac, relayID string) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{
		"wol": map[string]any{
			"mac":           mac,
			"broadcast_ip":  "192.168.1.255",
			"port":          9,
			"wake_relay_id": relayID,
		},
	})
	req, _ := http.NewRequest(http.MethodPatch, tsURL+"/api/v1/nodes/"+nodeID+"/wol", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer "+adminToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("bind WoL failed: err=%v resp=%v", err, resp)
	}
	_ = resp.Body.Close()
}

func waitForNodeOnline(t *testing.T, srv *Server, nodeID string, wantOnline bool, timeout time.Duration) protocol.NodeInfo {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, n := range srv.ListNodes() {
			if n.NodeID == nodeID && n.Online == wantOnline {
				return n
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for node %s online=%v (nodes=%+v)", nodeID, wantOnline, srv.ListNodes())
	return protocol.NodeInfo{}
}

func TestHardSleepEvictsAgentAndWakesViaESP32(t *testing.T) {
	const token = "hard-sleep-token"
	srv, err := NewServer(token, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	relayID, espConn, espWakeCh := connectMockESP32Relay(t, ts.URL, token, "Lab ESP32")
	defer espConn.Close()

	notVPS := false
	execImpl := &fakePowerExec{hardSleepCh: make(chan struct{})}
	ag, err := agent.NewClient(agent.Options{
		HubURL:         ts.URL,
		Token:          token,
		NodeID:         "workstation",
		Name:           "workstation",
		IsVPS:          &notVPS,
		Power:          power.NewManager(execImpl),
		PingInterval:   5 * time.Second,
		ReconnectDelay: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = ag.Run(ctx) }()

	waitForNodeOnline(t, srv, "workstation", true, 3*time.Second)
	bindNodeWoL(t, ts.URL, token, "workstation", "9c:6b:00:13:9e:b3", relayID)

	// HardSleep must evict the agent immediately so Hub marks it offline/sleeping.
	hsBody, _ := json.Marshal(protocol.PowerRequest{Action: protocol.ActionHardSleep})
	hsReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/workstation/power", bytes.NewReader(hsBody))
	hsReq.Header.Set("Authorization", "Bearer "+token)
	hsResp, err := http.DefaultClient.Do(hsReq)
	if err != nil {
		t.Fatalf("hard-sleep request err: %v", err)
	}
	var hsOut protocol.PowerResponse
	_ = json.NewDecoder(hsResp.Body).Decode(&hsOut)
	_ = hsResp.Body.Close()
	if hsResp.StatusCode != http.StatusOK || !hsOut.OK {
		t.Fatalf("hard-sleep failed: status=%d out=%+v", hsResp.StatusCode, hsOut)
	}

	var gotNode *protocol.NodeInfo
	for _, n := range srv.ListNodes() {
		if n.NodeID == "workstation" {
			cp := n
			gotNode = &cp
		}
	}
	if gotNode == nil || gotNode.Online || gotNode.PowerState != protocol.PowerSleeping {
		t.Fatalf("expected immediate eviction to offline/sleeping after HardSleep, got %+v", gotNode)
	}

	select {
	case <-execImpl.hardSleepCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("agent did not invoke HardSleep executor")
	}

	// Wake immediately routes via ESP32 WoL instead of hitting a stale tunnel and returning 502.
	wakeBody, _ := json.Marshal(protocol.PowerRequest{Action: protocol.ActionWake})
	wakeReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/workstation/power", bytes.NewReader(wakeBody))
	wakeReq.Header.Set("Authorization", "Bearer "+token)
	wakeResp, err := http.DefaultClient.Do(wakeReq)
	if err != nil {
		t.Fatalf("wake request err: %v", err)
	}
	var wakeOut protocol.PowerResponse
	_ = json.NewDecoder(wakeResp.Body).Decode(&wakeOut)
	_ = wakeResp.Body.Close()
	if wakeResp.StatusCode != http.StatusOK || !wakeOut.OK || wakeOut.Method != "wol-esp32-relay" {
		t.Fatalf("expected ESP32 WoL wake success, got status=%d out=%+v", wakeResp.StatusCode, wakeOut)
	}
	select {
	case mac := <-espWakeCh:
		if mac != "9c:6b:00:13:9e:b3" {
			t.Fatalf("unexpected MAC sent to ESP32: %s", mac)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ESP32 did not receive wake command")
	}
}

func TestWakeFallsBackToESP32WhenSocketIsZombie(t *testing.T) {
	const token = "zombie-fallback-token"
	srv, err := NewServerWithOptions(Options{
		Token:           token,
		DataDir:         t.TempDir(),
		SoftWakeTimeout: 150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	relayID, espConn, espWakeCh := connectMockESP32Relay(t, ts.URL, token, "LivingRoom ESP32")
	defer espConn.Close()

	// Helper to register a silent (zombie) raw WebSocket control connection.
	connectZombie := func(nodeID string) *ws.Conn {
		c, err := ws.DialClient(context.Background(), ts.URL, "/tunnel/control", token, nil)
		if err != nil {
			t.Fatalf("DialClient /tunnel/control: %v", err)
		}
		regFrame, _ := json.Marshal(protocol.ControlFrame{
			Type: "register",
			Node: &protocol.NodeInfo{
				NodeID:     nodeID,
				Name:       nodeID,
				OS:         "linux",
				Arch:       "amd64",
				PowerState: protocol.PowerActive,
			},
		})
		if err := c.WriteBinary(append(regFrame, '\n')); err != nil {
			t.Fatalf("write register: %v", err)
		}
		waitForNodeOnline(t, srv, nodeID, true, 2*time.Second)
		return c
	}

	// 1. Bound zombie socket -> soft-wake times out, evicts socket, and falls back to ESP32 WoL.
	z1 := connectZombie("zombie-bound")
	defer z1.Close()
	bindNodeWoL(t, ts.URL, token, "zombie-bound", "aa:bb:cc:dd:ee:11", relayID)

	wakeBody, _ := json.Marshal(protocol.PowerRequest{Action: protocol.ActionWake})
	req1, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/zombie-bound/power", bytes.NewReader(wakeBody))
	req1.Header.Set("Authorization", "Bearer "+token)
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("wake zombie-bound err: %v", err)
	}
	var out1 protocol.PowerResponse
	_ = json.NewDecoder(resp1.Body).Decode(&out1)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK || !out1.OK || out1.Method != "wol-esp32-relay" {
		t.Fatalf("expected fallback to wol-esp32-relay, got status=%d out=%+v", resp1.StatusCode, out1)
	}
	select {
	case mac := <-espWakeCh:
		if mac != "aa:bb:cc:dd:ee:11" {
			t.Fatalf("unexpected fallback MAC: %s", mac)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ESP32 did not receive fallback wake")
	}
	waitForNodeOnline(t, srv, "zombie-bound", false, 1*time.Second)

	// 2. Unbound zombie socket -> evicts socket and returns 503 (never 502) JSON error.
	z2 := connectZombie("zombie-unbound")
	defer z2.Close()
	req2, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/zombie-unbound/power", bytes.NewReader(wakeBody))
	req2.Header.Set("Authorization", "Bearer "+token)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("wake zombie-unbound err: %v", err)
	}
	var out2 protocol.PowerResponse
	_ = json.NewDecoder(resp2.Body).Decode(&out2)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable || out2.OK {
		t.Fatalf("expected 503 JSON error for unbound zombie, got status=%d out=%+v", resp2.StatusCode, out2)
	}
	waitForNodeOnline(t, srv, "zombie-unbound", false, 1*time.Second)
}

func TestReadDeadlineEvictsDeadAgentAndESP32(t *testing.T) {
	const token = "deadline-evict-token"
	srv, err := NewServerWithOptions(Options{
		Token:            token,
		DataDir:          t.TempDir(),
		AgentReadTimeout: 250 * time.Millisecond,
		ESP32ReadTimeout: 250 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	// Silent raw agent socket (never sends pings after register).
	deadConn, err := ws.DialClient(context.Background(), ts.URL, "/tunnel/control", token, nil)
	if err != nil {
		t.Fatalf("DialClient dead-pc: %v", err)
	}
	defer deadConn.Close()
	reg, _ := json.Marshal(protocol.ControlFrame{
		Type: "register",
		Node: &protocol.NodeInfo{NodeID: "dead-pc", Name: "dead-pc", OS: "linux", Arch: "amd64"},
	})
	_ = deadConn.WriteBinary(append(reg, '\n'))
	waitForNodeOnline(t, srv, "dead-pc", true, 2*time.Second)

	// Live agent sending pings every 70ms stays online past deadline.
	liveAgent, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        token,
		NodeID:       "live-pc",
		Name:         "live-pc",
		PingInterval: 70 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient live-pc: %v", err)
	}
	liveCtx, liveCancel := context.WithCancel(context.Background())
	defer liveCancel()
	go func() { _ = liveAgent.Run(liveCtx) }()
	waitForNodeOnline(t, srv, "live-pc", true, 2*time.Second)

	// Silent ESP32 relay vs live pinging ESP32 relay.
	deadRelayID, deadESP, _ := connectMockESP32Relay(t, ts.URL, token, "Dead ESP32")
	defer deadESP.Close()
	liveRelayID, liveESP, _ := connectMockESP32Relay(t, ts.URL, token, "Live ESP32")
	defer liveESP.Close()

	liveESPStop := make(chan struct{})
	defer close(liveESPStop)
	go func() {
		ticker := time.NewTicker(70 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-liveESPStop:
				return
			case <-ticker.C:
				_ = liveESP.WriteText(`{"t":"ping"}`)
			}
		}
	}()

	time.Sleep(450 * time.Millisecond)

	nodes := map[string]protocol.NodeInfo{}
	for _, n := range srv.ListNodes() {
		nodes[n.NodeID] = n
	}
	if nodes["dead-pc"].Online || nodes["dead-pc"].PowerState != protocol.PowerOffline {
		t.Fatalf("expected dead-pc evicted to offline, got %+v", nodes["dead-pc"])
	}
	if !nodes["live-pc"].Online {
		t.Fatalf("expected live-pc to remain online, got %+v", nodes["live-pc"])
	}

	relays := map[string]protocol.WakeRelaySummary{}
	for _, r := range srv.ListWakeRelays() {
		relays[r.ID] = r
	}
	if relays[deadRelayID].Online {
		t.Fatalf("expected silent ESP32 relay %s evicted, got online=true", deadRelayID)
	}
	if !relays[liveRelayID].Online {
		t.Fatalf("expected pinging ESP32 relay %s to remain online", liveRelayID)
	}
}

func TestAuthPrivilegeSeparationAndNodeSpoofingBlocked(t *testing.T) {
	const adminTok = "admin-master-token"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	// Mint one-time join token as admin and exchange it for node-a's per-node token.
	jtReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/join-tokens", nil)
	jtReq.Header.Set("Authorization", "Bearer "+adminTok)
	jtResp, err := http.DefaultClient.Do(jtReq)
	if err != nil || jtResp.StatusCode != http.StatusCreated {
		t.Fatalf("mint join token failed: err=%v resp=%v", err, jtResp)
	}
	var jtOut struct {
		JoinToken string `json:"join_token"`
	}
	_ = json.NewDecoder(jtResp.Body).Decode(&jtOut)
	_ = jtResp.Body.Close()

	exBody, _ := json.Marshal(map[string]string{"join_token": jtOut.JoinToken, "node_id": "node-a"})
	exResp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exBody))
	if err != nil || exResp.StatusCode != http.StatusOK {
		t.Fatalf("join exchange failed: err=%v resp=%v", err, exResp)
	}
	var exOut struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(exResp.Body).Decode(&exOut)
	_ = exResp.Body.Close()
	nodeTok := exOut.NodeToken

	// node-a token must get 403 Forbidden on admin endpoints.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/hub-info", ""},
		{http.MethodPost, "/api/v1/join-tokens", ""},
		{http.MethodGet, "/api/v1/wake-relays", ""},
		{http.MethodGet, "/tunnel/client-fs?node_id=node-a", ""},
		{http.MethodPatch, "/api/v1/nodes/node-a/wol", `{"wol":null}`},
		{http.MethodPost, "/api/v1/nodes/node-a/unlock-keyring", `{"password":"pw"}`},
		{http.MethodPost, "/api/v1/nodes/node-a/power", `{"action":"wake","keyring_password":"pw"}`},
	} {
		req, _ := http.NewRequest(tc.method, ts.URL+tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+nodeTok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s err: %v", tc.method, tc.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for node token on %s %s, got %d", tc.method, tc.path, resp.StatusCode)
		}
	}

	// node token CAN read GET /api/v1/nodes.
	nodesReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	nodesReq.Header.Set("Authorization", "Bearer "+nodeTok)
	nodesResp, _ := http.DefaultClient.Do(nodesReq)
	_ = nodesResp.Body.Close()
	if nodesResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for node token on GET /api/v1/nodes, got %d", nodesResp.StatusCode)
	}

	// Anti-spoofing: node-a's credential must NOT be allowed to register as node-b.
	spoofConn, err := ws.DialClient(context.Background(), ts.URL, "/tunnel/control", nodeTok, nil)
	if err != nil {
		t.Fatalf("DialClient spoof: %v", err)
	}
	defer spoofConn.Close()
	spoofReg, _ := json.Marshal(protocol.ControlFrame{
		Type: "register",
		Node: &protocol.NodeInfo{NodeID: "node-b", Name: "node-b", OS: "linux", Arch: "amd64"},
	})
	_ = spoofConn.WriteBinary(append(spoofReg, '\n'))

	_ = spoofConn.SetReadDeadline(time.Now().Add(1 * time.Second))
	buf := make([]byte, 64)
	if _, rErr := spoofConn.Read(buf); rErr == nil {
		t.Fatalf("expected Hub to close spoofed tunnel connection")
	}
	for _, n := range srv.ListNodes() {
		if n.NodeID == "node-b" {
			t.Fatalf("spoofed node-b must not be registered: %+v", n)
		}
	}

	// Registering with matching node_id ("node-a") succeeds.
	legitConn, err := ws.DialClient(context.Background(), ts.URL, "/tunnel/control", nodeTok, nil)
	if err != nil {
		t.Fatalf("DialClient legit node-a: %v", err)
	}
	defer legitConn.Close()
	legitReg, _ := json.Marshal(protocol.ControlFrame{
		Type: "register",
		Node: &protocol.NodeInfo{NodeID: "node-a", Name: "node-a", OS: "linux", Arch: "amd64"},
	})
	_ = legitConn.WriteBinary(append(legitReg, '\n'))
	waitForNodeOnline(t, srv, "node-a", true, 2*time.Second)
}

func TestWakeQueuedKeyringUnlockAndManualUnlock(t *testing.T) {
	const token = "keyring-unlock-token"
	const secretPw = "super-secret-keyring-pass"
	dataDir := t.TempDir()

	srv, err := NewServerWithOptions(Options{
		Token:            token,
		DataDir:          dataDir,
		KeyringUnlockTTL: 5 * time.Minute,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	relayID, espConn, espWakeCh := connectMockESP32Relay(t, ts.URL, token, "Ubuntu ESP32")

	notVPS := false
	kr := &fakeKeyringHandler{locked: true, expectedPw: secretPw}
	execImpl := &fakePowerExec{hardSleepCh: make(chan struct{})}
	startUbuntuAgent := func() context.CancelFunc {
		ag, err := agent.NewClient(agent.Options{
			HubURL:         ts.URL,
			Token:          token,
			NodeID:         "ubuntu-box",
			Name:           "ubuntu-box",
			IsVPS:          &notVPS,
			Power:          power.NewManager(execImpl),
			Keyring:        kr,
			PingInterval:   100 * time.Millisecond,
			ReconnectDelay: 100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewClient ubuntu-box: %v", err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		go func() { _ = ag.Run(ctx) }()
		return cancel
	}

	cancel1 := startUbuntuAgent()
	n0 := waitForNodeOnline(t, srv, "ubuntu-box", true, 3*time.Second)
	if n0.KeyringLocked == nil || !*n0.KeyringLocked {
		t.Fatalf("expected keyring_locked=true on register, got %+v", n0.KeyringLocked)
	}
	bindNodeWoL(t, ts.URL, token, "ubuntu-box", "11:22:33:44:55:66", relayID)

	// 1. Manual unlock validation: empty -> 400, wrong -> 401, right -> 200.
	callUnlock := func(pw string) (int, protocol.UnlockKeyringResponse) {
		b, _ := json.Marshal(protocol.UnlockKeyringRequest{Password: pw})
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/ubuntu-box/unlock-keyring", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("unlock-keyring request err: %v", err)
		}
		defer resp.Body.Close()
		var out protocol.UnlockKeyringResponse
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	if code, _ := callUnlock(""); code != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty keyring password, got %d", code)
	}
	if code, out := callUnlock("wrong-pw"); code != http.StatusUnauthorized || out.OK || out.KeyringLocked == nil || !*out.KeyringLocked {
		t.Fatalf("expected 401 + locked=true on wrong password, got code=%d out=%+v", code, out)
	}
	if code, out := callUnlock(secretPw); code != http.StatusOK || !out.OK || out.KeyringLocked == nil || *out.KeyringLocked {
		t.Fatalf("expected 200 + locked=false on right password, got code=%d out=%+v", code, out)
	}

	// 2. HardSleep and take ESP32 offline -> Wake with keyring_password must fail 503 and NOT leave unlock queued.
	kr.setLocked(true)
	hsBody, _ := json.Marshal(protocol.PowerRequest{Action: protocol.ActionHardSleep})
	hsReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/ubuntu-box/power", bytes.NewReader(hsBody))
	hsReq.Header.Set("Authorization", "Bearer "+token)
	hsResp, _ := http.DefaultClient.Do(hsReq)
	_ = hsResp.Body.Close()
	cancel1()
	waitForNodeOnline(t, srv, "ubuntu-box", false, 2*time.Second)

	_ = espConn.Close()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		relays := srv.ListWakeRelays()
		if len(relays) == 1 && !relays[0].Online {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	wakePayload, _ := json.Marshal(protocol.PowerRequest{
		Action:          protocol.ActionWake,
		KeyringPassword: secretPw,
	})
	failReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/ubuntu-box/power", bytes.NewReader(wakePayload))
	failReq.Header.Set("Authorization", "Bearer "+token)
	failResp, _ := http.DefaultClient.Do(failReq)
	_ = failResp.Body.Close()
	if failResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when ESP32 relay offline, got %d", failResp.StatusCode)
	}

	// 3. Reconnect ESP32 relay, wake with keyring_password -> queued in RAM only (never persisted to hub-nodes.json).
	relayID2, espConn2, espWakeCh2 := connectMockESP32Relay(t, ts.URL, token, "Ubuntu ESP32 2")
	defer espConn2.Close()
	bindNodeWoL(t, ts.URL, token, "ubuntu-box", "11:22:33:44:55:66", relayID2)
	_ = espWakeCh

	wakeReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/ubuntu-box/power", bytes.NewReader(wakePayload))
	wakeReq.Header.Set("Authorization", "Bearer "+token)
	wakeResp, err := http.DefaultClient.Do(wakeReq)
	if err != nil {
		t.Fatalf("wake with keyring err: %v", err)
	}
	var wakeOut protocol.PowerResponse
	_ = json.NewDecoder(wakeResp.Body).Decode(&wakeOut)
	_ = wakeResp.Body.Close()
	if wakeResp.StatusCode != http.StatusOK || !wakeOut.OK || !wakeOut.UnlockQueued {
		t.Fatalf("expected 200 + unlock_queued=true, got status=%d out=%+v", wakeResp.StatusCode, wakeOut)
	}
	select {
	case <-espWakeCh2:
	case <-time.After(2 * time.Second):
		t.Fatalf("ESP32 did not receive wake command")
	}

	diskBytes, err := os.ReadFile(filepath.Join(dataDir, "hub-nodes.json"))
	if err != nil {
		t.Fatalf("read hub-nodes.json: %v", err)
	}
	if bytes.Contains(diskBytes, []byte(secretPw)) {
		t.Fatalf("keyring password must NEVER be written to hub-nodes.json")
	}

	// 4. Agent reconnects after wake -> Hub auto-dispatches queued unlock-keyring (single-use).
	prevCalls := kr.unlockCalls.Load()
	cancel2 := startUbuntuAgent()
	defer cancel2()
	waitForNodeOnline(t, srv, "ubuntu-box", true, 3*time.Second)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		var unlocked bool
		for _, n := range srv.ListNodes() {
			if n.NodeID == "ubuntu-box" && n.KeyringLocked != nil && !*n.KeyringLocked && !n.KeyringUnlockPending {
				unlocked = true
			}
		}
		if unlocked && kr.unlockCalls.Load() == prevCalls+1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if kr.unlockCalls.Load() != prevCalls+1 {
		t.Fatalf("expected auto-unlock once on reconnect, calls=%d (want %d)", kr.unlockCalls.Load(), prevCalls+1)
	}

	// Single-use: disconnect & reconnect with locked=true -> must NOT re-run queued unlock.
	cancel2()
	waitForNodeOnline(t, srv, "ubuntu-box", false, 2*time.Second)
	kr.setLocked(true)
	cancel3 := startUbuntuAgent()
	defer cancel3()
	waitForNodeOnline(t, srv, "ubuntu-box", true, 3*time.Second)
	time.Sleep(150 * time.Millisecond)
	if kr.unlockCalls.Load() != prevCalls+1 {
		t.Fatalf("queued unlock must be single-use, got calls=%d", kr.unlockCalls.Load())
	}
	cancel3()

	// 5. TTL expiry: queued password must expire and not fire on late reconnect.
	ttlSrv, err := NewServerWithOptions(Options{
		Token:            token,
		DataDir:          t.TempDir(),
		KeyringUnlockTTL: 120 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions TTL: %v", err)
	}
	ttlTS := httptest.NewServer(ttlSrv.Handler())
	defer func() {
		_ = ttlSrv.Close()
		ttlTS.Close()
		time.Sleep(40 * time.Millisecond)
	}()

	ttlRelayID, ttlESP, ttlWakeCh := connectMockESP32Relay(t, ttlTS.URL, token, "TTL ESP32")
	defer ttlESP.Close()
	ttlKR := &fakeKeyringHandler{locked: true, expectedPw: secretPw}
	startTTLAgent := func() context.CancelFunc {
		ag, _ := agent.NewClient(agent.Options{
			HubURL:  ttlTS.URL,
			Token:   token,
			NodeID:  "ttl-box",
			Name:    "ttl-box",
			IsVPS:   &notVPS,
			Keyring: ttlKR,
		})
		ctx, cancel := context.WithCancel(context.Background())
		go func() { _ = ag.Run(ctx) }()
		return cancel
	}
	cTTL1 := startTTLAgent()
	waitForNodeOnline(t, ttlSrv, "ttl-box", true, 2*time.Second)
	bindNodeWoL(t, ttlTS.URL, token, "ttl-box", "22:33:44:55:66:77", ttlRelayID)
	cTTL1()
	waitForNodeOnline(t, ttlSrv, "ttl-box", false, 2*time.Second)

	wReq, _ := http.NewRequest(http.MethodPost, ttlTS.URL+"/api/v1/nodes/ttl-box/power", bytes.NewReader(wakePayload))
	wReq.Header.Set("Authorization", "Bearer "+token)
	wResp, _ := http.DefaultClient.Do(wReq)
	_ = wResp.Body.Close()
	<-ttlWakeCh

	time.Sleep(220 * time.Millisecond)
	cTTL2 := startTTLAgent()
	defer cTTL2()
	waitForNodeOnline(t, ttlSrv, "ttl-box", true, 2*time.Second)
	time.Sleep(150 * time.Millisecond)
	if ttlKR.unlockCalls.Load() != 0 {
		t.Fatalf("expected expired queued unlock not to run, got %d calls", ttlKR.unlockCalls.Load())
	}
}

func TestPowerOffEvictsAgentAndWakesViaESP32(t *testing.T) {
	const token = "poweroff-token"
	srv, err := NewServer(token, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	relayID, espConn, espWakeCh := connectMockESP32Relay(t, ts.URL, token, "Office ESP32")
	defer espConn.Close()

	notVPS := false
	execImpl := &fakePowerExec{
		powerOffCh:  make(chan struct{}),
		powerOffErr: errors.New("shutdown permission denied (polkit or passwordless sudo required)"),
	}
	ag, err := agent.NewClient(agent.Options{
		HubURL:         ts.URL,
		Token:          token,
		NodeID:         "desktop-pc",
		Name:           "desktop-pc",
		IsVPS:          &notVPS,
		Power:          power.NewManager(execImpl),
		PingInterval:   5 * time.Second,
		ReconnectDelay: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = ag.Run(ctx) }()

	waitForNodeOnline(t, srv, "desktop-pc", true, 3*time.Second)
	bindNodeWoL(t, ts.URL, token, "desktop-pc", "9c:6b:00:13:9e:b4", relayID)

	sendPowerReq := func(payload protocol.PowerRequest) (int, protocol.PowerResponse) {
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/desktop-pc/power", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("power request err: %v", err)
		}
		defer resp.Body.Close()
		var out protocol.PowerResponse
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Permission error must fail 503 BEFORE ACKing or evicting the agent.
	codeFail, outFail := sendPowerReq(protocol.PowerRequest{Action: protocol.ActionPowerOff})
	if codeFail != http.StatusServiceUnavailable || outFail.OK || !strings.Contains(outFail.Error, "permission denied") {
		t.Fatalf("expected 503 permission error without eviction, got code=%d out=%+v", codeFail, outFail)
	}
	waitForNodeOnline(t, srv, "desktop-pc", true, 1*time.Second)

	// 2. Grant permission -> PowerOff succeeds 200, evicts agent immediately to offline, and runs PowerOff().
	execImpl.mu.Lock()
	execImpl.powerOffErr = nil
	execImpl.mu.Unlock()

	codeOK, outOK := sendPowerReq(protocol.PowerRequest{Action: protocol.ActionPowerOff})
	if codeOK != http.StatusOK || !outOK.OK || outOK.Method != "direct-agent" {
		t.Fatalf("expected 200 poweroff success, got code=%d out=%+v", codeOK, outOK)
	}

	var gotNode *protocol.NodeInfo
	for _, n := range srv.ListNodes() {
		if n.NodeID == "desktop-pc" {
			cp := n
			gotNode = &cp
		}
	}
	if gotNode == nil || gotNode.Online || gotNode.PowerState != protocol.PowerOffline {
		t.Fatalf("expected immediate eviction to offline after PowerOff, got %+v", gotNode)
	}

	select {
	case <-execImpl.powerOffCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("agent did not invoke PowerOff executor")
	}

	// 3. Immediately wake via ESP32 S5 WoL + queued keyring password.
	wakeCode, wakeOut := sendPowerReq(protocol.PowerRequest{
		Action:          protocol.ActionWake,
		KeyringPassword: "desktop-keyring-pw",
	})
	if wakeCode != http.StatusOK || !wakeOut.OK || wakeOut.Method != "wol-esp32-relay" || !wakeOut.UnlockQueued {
		t.Fatalf("expected ESP32 WoL + unlock_queued after PowerOff, got code=%d out=%+v", wakeCode, wakeOut)
	}
	select {
	case mac := <-espWakeCh:
		if mac != "9c:6b:00:13:9e:b4" {
			t.Fatalf("unexpected MAC sent to ESP32: %s", mac)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ESP32 did not receive wake command after PowerOff")
	}
}

func TestRenameAndDeleteNodeAndRevokeCred(t *testing.T) {
	const adminTok = "rename-delete-admin-tok"
	dataDir := t.TempDir()
	srv, err := NewServer(adminTok, dataDir)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
		time.Sleep(50 * time.Millisecond)
	}()

	// 1. Mint one-time join token and exchange for temp-pc's per-node credential.
	jtReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/join-tokens", nil)
	jtReq.Header.Set("Authorization", "Bearer "+adminTok)
	jtResp, err := http.DefaultClient.Do(jtReq)
	if err != nil || jtResp.StatusCode != http.StatusCreated {
		t.Fatalf("mint join token failed: err=%v resp=%v", err, jtResp)
	}
	var jtOut struct {
		JoinToken string `json:"join_token"`
	}
	_ = json.NewDecoder(jtResp.Body).Decode(&jtOut)
	_ = jtResp.Body.Close()

	exBody, _ := json.Marshal(map[string]string{"join_token": jtOut.JoinToken, "node_id": "temp-pc"})
	exResp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exBody))
	if err != nil || exResp.StatusCode != http.StatusOK {
		t.Fatalf("join exchange failed: err=%v resp=%v", err, exResp)
	}
	var exOut struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(exResp.Body).Decode(&exOut)
	_ = exResp.Body.Close()
	nodeTok := exOut.NodeToken

	connectTempAgent := func() context.CancelFunc {
		ag, err := agent.NewClient(agent.Options{
			HubURL:         ts.URL,
			Token:          nodeTok,
			NodeID:         "temp-pc",
			Name:           "temp-pc",
			PingInterval:   5 * time.Second,
			ReconnectDelay: 100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewClient temp-pc: %v", err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		go func() { _ = ag.Run(ctx) }()
		return cancel
	}

	cancel1 := connectTempAgent()
	waitForNodeOnline(t, srv, "temp-pc", true, 3*time.Second)

	// 2. Node token must get 403 Forbidden on PATCH and DELETE /api/v1/nodes/temp-pc.
	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		req, _ := http.NewRequest(method, ts.URL+"/api/v1/nodes/temp-pc", strings.NewReader(`{"name":"Hacked"}`))
		req.Header.Set("Authorization", "Bearer "+nodeTok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("nodeTok %s err: %v", method, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for node token on %s /api/v1/nodes/temp-pc, got %d", method, resp.StatusCode)
		}
	}

	// 3. Admin PATCH empty name -> 400; valid name -> 200.
	emptyReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/nodes/temp-pc", strings.NewReader(`{"name":"   "}`))
	emptyReq.Header.Set("Authorization", "Bearer "+adminTok)
	emptyResp, _ := http.DefaultClient.Do(emptyReq)
	_ = emptyResp.Body.Close()
	if emptyResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty rename, got %d", emptyResp.StatusCode)
	}

	renReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/nodes/temp-pc", strings.NewReader(`{"name":"Home Ubuntu PC"}`))
	renReq.Header.Set("Authorization", "Bearer "+adminTok)
	renResp, err := http.DefaultClient.Do(renReq)
	if err != nil || renResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH rename failed: err=%v resp=%v", err, renResp)
	}
	var renOut struct {
		OK   bool              `json:"ok"`
		Node protocol.NodeInfo `json:"node"`
	}
	_ = json.NewDecoder(renResp.Body).Decode(&renOut)
	_ = renResp.Body.Close()
	if !renOut.OK || renOut.Node.Name != "Home Ubuntu PC" || !renOut.Node.CustomName {
		t.Fatalf("unexpected rename response: %+v", renOut)
	}

	// 4. Disconnect and reconnect sending old Name="temp-pc" -> Hub must preserve "Home Ubuntu PC".
	cancel1()
	waitForNodeOnline(t, srv, "temp-pc", false, 2*time.Second)

	cancel2 := connectTempAgent()
	defer cancel2()
	n2 := waitForNodeOnline(t, srv, "temp-pc", true, 3*time.Second)
	if n2.Name != "Home Ubuntu PC" {
		t.Fatalf("expected Hub to preserve custom name 'Home Ubuntu PC' across reconnect, got %q", n2.Name)
	}

	// 5. Admin DELETE removes node from memory + disk, closes tunnel, and revokes sfn_temp-pc.*.
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/nodes/temp-pc", nil)
	delReq.Header.Set("Authorization", "Bearer "+adminTok)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE node failed: err=%v resp=%v", err, delResp)
	}
	_ = delResp.Body.Close()
	cancel2()

	for _, n := range srv.ListNodes() {
		if n.NodeID == "temp-pc" {
			t.Fatalf("expected temp-pc removed from ListNodes(), got %+v", n)
		}
	}
	diskBytes, err := os.ReadFile(filepath.Join(dataDir, "hub-nodes.json"))
	if err == nil && bytes.Contains(diskBytes, []byte("temp-pc")) {
		t.Fatalf("expected temp-pc removed from hub-nodes.json, got %s", diskBytes)
	}

	// Revoked node token must now get 401 Unauthorized on GET /api/v1/nodes.
	revReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	revReq.Header.Set("Authorization", "Bearer "+nodeTok)
	revResp, err := http.DefaultClient.Do(revReq)
	if err != nil {
		t.Fatalf("revoked token GET /api/v1/nodes err: %v", err)
	}
	_ = revResp.Body.Close()
	if revResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for revoked node token, got %d", revResp.StatusCode)
	}
}

func TestRemoteSelfUpdateAndTerminalColorEnv(t *testing.T) {
	const adminTok = "admin-update-term-token"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	// Create join token as admin.
	jtReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/join-tokens", strings.NewReader(`{}`))
	jtReq.Header.Set("Authorization", "Bearer "+adminTok)
	jtReq.Header.Set("Content-Type", "application/json")
	jtResp, err := http.DefaultClient.Do(jtReq)
	if err != nil {
		t.Fatalf("POST /api/v1/join-tokens err: %v", err)
	}
	jtRaw, _ := io.ReadAll(jtResp.Body)
	_ = jtResp.Body.Close()
	if jtResp.StatusCode != http.StatusCreated && jtResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/join-tokens status %d: %s", jtResp.StatusCode, string(jtRaw))
	}
	var jtMap map[string]any
	if err := json.Unmarshal(jtRaw, &jtMap); err != nil {
		t.Fatalf("decode join-tokens err: %v (%s)", err, string(jtRaw))
	}
	joinToken, _ := jtMap["join_token"].(string)
	if joinToken == "" {
		joinToken, _ = jtMap["token"].(string)
	}
	if joinToken == "" {
		t.Fatalf("missing join token in response: %s", string(jtRaw))
	}

	// Exchange join token for a scoped node token.
	exBody, _ := json.Marshal(map[string]string{
		"join_token": joinToken,
		"node_id":    "term-update-node",
	})
	exResp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exBody))
	if err != nil {
		t.Fatalf("POST /api/v1/join/exchange err: %v", err)
	}
	exRaw, _ := io.ReadAll(exResp.Body)
	_ = exResp.Body.Close()
	if exResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/join/exchange status %d: %s", exResp.StatusCode, string(exRaw))
	}
	var exMap map[string]any
	if err := json.Unmarshal(exRaw, &exMap); err != nil {
		t.Fatalf("decode join/exchange err: %v (%s)", err, string(exRaw))
	}
	nodeTok, _ := exMap["node_token"].(string)
	if nodeTok == "" {
		nodeTok, _ = exMap["token"].(string)
	}
	if !strings.HasPrefix(nodeTok, "sfn_") {
		t.Fatalf("expected sfn_ node token, got %q (%s)", nodeTok, string(exRaw))
	}

	updatedCh := make(chan string, 1)
	client, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        nodeTok,
		NodeID:       "term-update-node",
		Name:         "Term Update Node",
		PingInterval: time.Second,
		UpdateFn: func(ctx context.Context) (updater.Result, error) {
			return updater.Result{
				CurrentVersion: "v1.1.0",
				LatestVersion:  "v1.2.0",
				Updated:        true,
				BinaryPath:     "/tmp/mock-sf",
			}, nil
		},
		OnUpdated: func(ver string) {
			select {
			case updatedCh <- ver:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("agent.NewClient err: %v", err)
	}

	agentCtx, agentCancel := context.WithCancel(context.Background())
	defer agentCancel()
	agentDone := make(chan error, 1)
	go func() {
		agentDone <- client.Run(agentCtx)
	}()
	defer func() {
		agentCancel()
		select {
		case <-agentDone:
		case <-time.After(2 * time.Second):
		}
		waitForNodeOnline(t, srv, "term-update-node", false, 2*time.Second)
	}()

	// Wait until node appears online with hub_version and node version reported.
	var listResp struct {
		OK         bool                `json:"ok"`
		HubVersion string              `json:"hub_version"`
		Nodes      []protocol.NodeInfo `json:"nodes"`
	}
	deadline := time.Now().Add(4 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
		req.Header.Set("Authorization", "Bearer "+adminTok)
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = json.NewDecoder(resp.Body).Decode(&listResp)
			_ = resp.Body.Close()
			for _, n := range listResp.Nodes {
				if n.NodeID == "term-update-node" && n.Online {
					if listResp.HubVersion != version.Version {
						t.Fatalf("expected hub_version %q, got %q", version.Version, listResp.HubVersion)
					}
					if n.Version != version.Version {
						t.Fatalf("expected node version %q, got %q", version.Version, n.Version)
					}
					connected = true
					break
				}
			}
		}
		if connected {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !connected {
		t.Fatalf("agent did not connect in time")
	}

	// Node token must be forbidden from triggering remote self-update.
	forbReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/term-update-node/update", nil)
	forbReq.Header.Set("Authorization", "Bearer "+nodeTok)
	forbResp, err := http.DefaultClient.Do(forbReq)
	if err != nil {
		t.Fatalf("node-token update request err: %v", err)
	}
	_ = forbResp.Body.Close()
	if forbResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for node token on /update, got %d", forbResp.StatusCode)
	}

	// Admin token must trigger remote self-update and receive result + OnUpdated callback.
	updReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/term-update-node/update", nil)
	updReq.Header.Set("Authorization", "Bearer "+adminTok)
	updResp, err := http.DefaultClient.Do(updReq)
	if err != nil {
		t.Fatalf("admin update request err: %v", err)
	}
	updRaw, _ := io.ReadAll(updResp.Body)
	_ = updResp.Body.Close()
	if updResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /update, got %d: %s", updResp.StatusCode, string(updRaw))
	}
	var updJSON struct {
		OK      bool   `json:"ok"`
		NodeID  string `json:"node_id"`
		Updated bool   `json:"updated"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(updRaw, &updJSON); err != nil {
		t.Fatalf("decode update response err: %v (%s)", err, string(updRaw))
	}
	if !updJSON.OK || updJSON.NodeID != "term-update-node" || !updJSON.Updated || updJSON.Version != "v1.2.0" {
		t.Fatalf("unexpected update response: %+v", updJSON)
	}
	select {
	case gotPath := <-updatedCh:
		if gotPath != "/tmp/mock-sf" {
			t.Fatalf("expected OnUpdated(\"/tmp/mock-sf\"), got %q", gotPath)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("OnUpdated callback did not fire")
	}

	// Open /tunnel/client-shell session with explicit cols=100 & rows=30.
	shellCtx, shellCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer shellCancel()
	var shellOut bytes.Buffer
	if err := agent.RunInteractiveShell(
		shellCtx,
		ts.URL,
		adminTok,
		"term-update-node",
		100,
		30,
		strings.NewReader("printf '%s|%s\\n' \"$TERM\" \"$COLORTERM\"; stty size; exit\n"),
		&shellOut,
	); err != nil {
		t.Fatalf("RunInteractiveShell err: %v (output=%q)", err, shellOut.String())
	}

	gotOut := shellOut.String()
	if !strings.Contains(gotOut, "xterm-256color|truecolor") {
		t.Fatalf("expected terminal output to contain xterm-256color|truecolor, got:\n%s", gotOut)
	}
	if !strings.Contains(gotOut, "30 100") {
		t.Fatalf("expected terminal output to contain initial stty size '30 100', got:\n%s", gotOut)
	}
}

func signTestRS256JWT(t *testing.T, priv *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdrJSON, _ := json.Marshal(map[string]string{
		"alg": "RS256",
		"typ": "JWT",
		"kid": kid,
	})
	claimsJSON, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrJSON) + "." + base64.RawURLEncoding.EncodeToString(claimsJSON)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("SignPKCS1v15 err: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestCloudflareAccessRS256JWTVerification(t *testing.T) {
	if _, err := NewServerWithOptions(Options{
		Token:              "admin-tok",
		DataDir:            t.TempDir(),
		CFAccessTeamDomain: "myteam.cloudflareaccess.com",
	}); err == nil {
		t.Fatalf("expected error for partial CF Access config without CFAccessAUD")
	}

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey err: %v", err)
	}
	const kid = "cf-test-key-1"
	eBig := big.NewInt(int64(priv.PublicKey.E))
	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]string{{
				"kty": "RSA",
				"kid": kid,
				"n":   base64.RawURLEncoding.EncodeToString(priv.PublicKey.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(eBig.Bytes()),
			}},
		})
	}))
	defer jwksSrv.Close()

	srv, err := NewServerWithOptions(Options{
		Token:              "admin-tok",
		DataDir:            t.TempDir(),
		CFAccessEmail:      "alice@example.com",
		CFAccessTeamDomain: "myteam.cloudflareaccess.com",
		CFAccessAUD:        "aud-tag-xyz",
		CFAccessJWKSURL:    jwksSrv.URL,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	now := time.Now().Unix()
	validJWT := signTestRS256JWT(t, priv, kid, map[string]any{
		"iss":   "https://myteam.cloudflareaccess.com",
		"aud":   "aud-tag-xyz",
		"email": "Alice@Example.com",
		"exp":   now + 300,
	})

	// 1. Valid JWT via header -> 200.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	req.Header.Set("Cf-Access-Jwt-Assertion", validJWT)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid CF JWT header, got err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// 2. Valid JWT via CF_Authorization cookie -> 200.
	reqCookie, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	reqCookie.AddCookie(&http.Cookie{Name: "CF_Authorization", Value: validJWT})
	respCookie, err := http.DefaultClient.Do(reqCookie)
	if err != nil || respCookie.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid CF_Authorization cookie, got err=%v status=%v", err, respCookie)
	}
	_ = respCookie.Body.Close()

	// 3. Raw email header without JWT when verifier configured -> 401.
	reqSpoof, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
	reqSpoof.Header.Set("Cf-Access-Authenticated-User-Email", "alice@example.com")
	respSpoof, _ := http.DefaultClient.Do(reqSpoof)
	_ = respSpoof.Body.Close()
	if respSpoof.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when raw CF email header used without JWT, got %d", respSpoof.StatusCode)
	}

	// 4. Wrong AUD, expired, tampered sig, disallowed email -> all 401.
	badTokens := []string{
		signTestRS256JWT(t, priv, kid, map[string]any{
			"iss":   "https://myteam.cloudflareaccess.com",
			"aud":   "wrong-aud",
			"email": "alice@example.com",
			"exp":   now + 300,
		}),
		signTestRS256JWT(t, priv, kid, map[string]any{
			"iss":   "https://myteam.cloudflareaccess.com",
			"aud":   "aud-tag-xyz",
			"email": "alice@example.com",
			"exp":   now - 600,
		}),
		signTestRS256JWT(t, priv, kid, map[string]any{
			"iss":   "https://myteam.cloudflareaccess.com",
			"aud":   "aud-tag-xyz",
			"email": "bob@example.com",
			"exp":   now + 300,
		}),
		validJWT[:len(validJWT)-4] + "AAAA",
	}
	for i, bad := range badTokens {
		r, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/nodes", nil)
		r.Header.Set("Cf-Access-Jwt-Assertion", bad)
		res, _ := http.DefaultClient.Do(r)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("bad JWT case %d expected 401, got %d", i, res.StatusCode)
		}
	}

	// 5. Legacy header-only mode enforces loopback RemoteAddr check.
	hdrSrv, err := NewServerWithOptions(Options{
		Token:         "admin-tok",
		DataDir:       t.TempDir(),
		TrustCFAccess: true,
		CFAccessEmail: "alice@example.com",
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions header-only err: %v", err)
	}
	defer func() { _ = hdrSrv.Close() }()

	h := hdrSrv.Handler()
	loopReq := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	loopReq.RemoteAddr = "127.0.0.1:12345"
	loopReq.Header.Set("Cf-Access-Authenticated-User-Email", "alice@example.com")
	loopRec := httptest.NewRecorder()
	h.ServeHTTP(loopRec, loopReq)
	if loopRec.Code != http.StatusOK {
		t.Fatalf("expected loopback CF header-only request to return 200, got %d", loopRec.Code)
	}

	extReq := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	extReq.RemoteAddr = "203.0.113.5:12345"
	extReq.Header.Set("Cf-Access-Authenticated-User-Email", "alice@example.com")
	extRec := httptest.NewRecorder()
	h.ServeHTTP(extRec, extReq)
	if extRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected non-loopback CF header-only request to return 401, got %d", extRec.Code)
	}

	// 6. Service-token JWT (common_name present, email empty) must NOT grant admin access even when CFAccessEmail is unset.
	noEmailSrv, err := NewServerWithOptions(Options{
		Token:              "admin-tok",
		DataDir:            t.TempDir(),
		CFAccessTeamDomain: "myteam.cloudflareaccess.com",
		CFAccessAUD:        "aud-tag-xyz",
		CFAccessJWKSURL:    jwksSrv.URL,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions no-email err: %v", err)
	}
	defer func() { _ = noEmailSrv.Close() }()

	svcJWT := signTestRS256JWT(t, priv, kid, map[string]any{
		"iss":         "https://myteam.cloudflareaccess.com",
		"aud":         "aud-tag-xyz",
		"common_name": "service-token-123.access",
		"exp":         now + 300,
	})
	svcReq, _ := http.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	svcReq.Header.Set("Cf-Access-Jwt-Assertion", svcJWT)
	svcRec := httptest.NewRecorder()
	noEmailSrv.Handler().ServeHTTP(svcRec, svcReq)
	if svcRec.Code != http.StatusUnauthorized {
		t.Fatalf("service token JWT without email must return 401, got %d", svcRec.Code)
	}
}

func TestPeerPowerControlAndStreamIsolationAndFailFast(t *testing.T) {
	const adminTok = "peer-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	enrollNode := func(nodeID string) string {
		jt, _ := srv.joinTokens.Create(5 * time.Minute)
		body, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": nodeID})
		resp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("exchange %s failed: err=%v resp=%v", nodeID, err, resp)
		}
		var out struct {
			NodeToken string `json:"node_token"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		_ = resp.Body.Close()
		return out.NodeToken
	}

	tokA := enrollNode("peer-a")
	tokB := enrollNode("peer-b")

	// Allocate and immediately close a local port to simulate dead local sshd on peer-b.
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen err: %v", err)
	}
	deadPort := deadLn.Addr().(*net.TCPAddr).Port
	_ = deadLn.Close()

	fakeExec := &fakePowerExec{}
	notVPS := false
	agB, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        tokB,
		NodeID:       "peer-b",
		Name:         "Peer B",
		SSHPort:      deadPort,
		IsVPS:        &notVPS,
		Power:        power.NewManager(fakeExec),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient peer-b err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- agB.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(2 * time.Second):
		}
		waitForNodeOnline(t, srv, "peer-b", false, 2*time.Second)
	}()
	waitForNodeOnline(t, srv, "peer-b", true, 3*time.Second)

	// 1. Peer-trust model preserved: peer-a can call power (without keyring_password) on peer-b.
	pwrReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/peer-b/power", strings.NewReader(`{"action":"soft-sleep"}`))
	pwrReq.Header.Set("Authorization", "Bearer "+tokA)
	pwrReq.Header.Set("Content-Type", "application/json")
	pwrResp, err := http.DefaultClient.Do(pwrReq)
	if err != nil {
		t.Fatalf("peer power req err: %v", err)
	}
	_ = pwrResp.Body.Close()
	if pwrResp.StatusCode != http.StatusOK {
		t.Fatalf("expected peer-a power call to return 200, got %d", pwrResp.StatusCode)
	}
	fakeExec.mu.Lock()
	slept := fakeExec.softSlept
	fakeExec.mu.Unlock()
	if !slept {
		t.Fatalf("expected peer-b SoftSleep to be invoked")
	}

	// 2. Peer-a cannot pass KeyringPassword on /power -> 403.
	krReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/peer-b/power", strings.NewReader(`{"action":"wake","keyring_password":"secret"}`))
	krReq.Header.Set("Authorization", "Bearer "+tokA)
	krReq.Header.Set("Content-Type", "application/json")
	krResp, _ := http.DefaultClient.Do(krReq)
	_ = krResp.Body.Close()
	if krResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for peer-a sending keyring_password, got %d", krResp.StatusCode)
	}

	// 3. Peer-a cannot attach to peer-b's pending stream on /tunnel/agent-stream -> 403.
	ps := srv.registerPendingStream("sid-peer-b-isolated", "peer-b")
	defer srv.cleanupPendingStream("sid-peer-b-isolated", ps)
	hijackReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/tunnel/agent-stream?stream_id=sid-peer-b-isolated", nil)
	hijackReq.Header.Set("Authorization", "Bearer "+tokA)
	hijackResp, err := http.DefaultClient.Do(hijackReq)
	if err != nil {
		t.Fatalf("hijack stream req err: %v", err)
	}
	_ = hijackResp.Body.Close()
	if hijackResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when peer-a claims peer-b stream, got %d", hijackResp.StatusCode)
	}

	// 4. Client proxy to peer-b with closed local SSHPort fails fast (<2s) with 502 stream-error.
	start := time.Now()
	pxReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/tunnel/client-proxy?node_id=peer-b", nil)
	pxReq.Header.Set("Authorization", "Bearer "+tokA)
	pxResp, err := http.DefaultClient.Do(pxReq)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("client-proxy req err: %v", err)
	}
	_ = pxResp.Body.Close()
	if pxResp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 fail-fast on unreachable agent SSHPort, got %d", pxResp.StatusCode)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("expected fail-fast < 2s, took %v", elapsed)
	}
}

func TestNodeIDValidationOnlineCollisionAndVaultGuard(t *testing.T) {
	const adminTok = "val-admin-tok"
	dataDir := t.TempDir()
	srv, err := NewServer(adminTok, dataDir)
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	// 1. Invalid node_id (with dot) returns 400 and does NOT consume the one-time join token.
	jt1, _ := srv.joinTokens.Create(5 * time.Minute)
	badBody, _ := json.Marshal(map[string]string{"join_token": jt1, "node_id": "bad.node"})
	badResp, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(badBody))
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid node_id 'bad.node', got %d", badResp.StatusCode)
	}

	goodBody, _ := json.Marshal(map[string]string{"join_token": jt1, "node_id": "good-node"})
	goodResp, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(goodBody))
	_ = goodResp.Body.Close()
	if goodResp.StatusCode != http.StatusOK {
		t.Fatalf("expected same join token to remain valid after 400 rejection, got %d", goodResp.StatusCode)
	}

	// 2. Online node collision returns 409 and does NOT consume the join token.
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        adminTok,
		NodeID:       "online-node",
		Name:         "Online Node",
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(2 * time.Second):
		}
		waitForNodeOnline(t, srv, "online-node", false, 2*time.Second)
	}()
	waitForNodeOnline(t, srv, "online-node", true, 3*time.Second)

	jt2, _ := srv.joinTokens.Create(5 * time.Minute)
	colBody, _ := json.Marshal(map[string]string{"join_token": jt2, "node_id": "online-node"})
	colResp, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(colBody))
	_ = colResp.Body.Close()
	if colResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for online node_id, got %d", colResp.StatusCode)
	}

	okAfterCol, _ := json.Marshal(map[string]string{"join_token": jt2, "node_id": "other-node"})
	okResp, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(okAfterCol))
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected join token to remain unconsumed after 409 Conflict, got %d", okResp.StatusCode)
	}

	// 3. Vault PUT envelope validation & backup creation.
	putVault := func(payload string) int {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/vault", strings.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+adminTok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("PUT /api/v1/vault err: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	if code := putVault(`{not-json`); code != http.StatusBadRequest {
		t.Fatalf("expected 400 on malformed JSON vault PUT, got %d", code)
	}
	if code := putVault(`{"magic":"NOPE","ciphertext":"abc"}`); code != http.StatusBadRequest {
		t.Fatalf("expected 400 on wrong magic vault PUT, got %d", code)
	}
	if code := putVault(`{"magic":"SFV1","ciphertext":""}`); code != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty ciphertext vault PUT, got %d", code)
	}
	if code := putVault(`{"magic":"SFV1","ciphertext":"first-cipher"}`); code != http.StatusOK {
		t.Fatalf("expected 200 on first valid vault PUT, got %d", code)
	}
	if code := putVault(`{"magic":"SFV1","ciphertext":"second-cipher"}`); code != http.StatusOK {
		t.Fatalf("expected 200 on second valid vault PUT, got %d", code)
	}

	bakBytes, err := os.ReadFile(filepath.Join(dataDir, "vault.enc.bak"))
	if err != nil || !bytes.Contains(bakBytes, []byte("first-cipher")) {
		t.Fatalf("expected vault.enc.bak to hold first-cipher, err=%v got=%s", err, string(bakBytes))
	}

	getReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/vault", nil)
	getReq.Header.Set("Authorization", "Bearer "+adminTok)
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil || getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/vault failed: err=%v resp=%v", err, getResp)
	}
	getBytes, _ := io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if !bytes.Contains(getBytes, []byte("second-cipher")) {
		t.Fatalf("expected GET /api/v1/vault to return second-cipher, got %s", string(getBytes))
	}
}

func TestQueryTokenGuardAndJoinRateLimit(t *testing.T) {
	const adminTok = "ws-guard-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	// Query ?token= must no longer authenticate requests.
	qResp, err := http.Get(ts.URL + "/api/v1/nodes?token=" + url.QueryEscape(adminTok))
	if err != nil {
		t.Fatalf("query token GET err: %v", err)
	}
	_ = qResp.Body.Close()
	if qResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when passing ?token= query parameter, got %d", qResp.StatusCode)
	}

	// Rate-limit /api/v1/join/exchange after 10 attempts from same IP.
	for i := 0; i < 10; i++ {
		r, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", strings.NewReader(`{"join_token":"sfj_wrong","node_id":"test-node"}`))
		_ = r.Body.Close()
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("join attempt %d expected 401, got %d", i+1, r.StatusCode)
		}
	}
	r11, _ := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", strings.NewReader(`{"join_token":"sfj_wrong","node_id":"test-node"}`))
	_ = r11.Body.Close()
	if r11.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("join attempt 11 expected 429 Too Many Requests, got %d", r11.StatusCode)
	}
}

func TestShellStreamClosesCleanlyOnWSDisconnect(t *testing.T) {
	const adminTok = "shell-close-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	fakeExec := &fakePowerExec{}
	notVPS := false
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        adminTok,
		NodeID:       "shell-close-node",
		Name:         "Shell Close Node",
		IsVPS:        &notVPS,
		Power:        power.NewManager(fakeExec),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- ag.Run(ctx)
	}()
	defer func() {
		cancel()
		select {
		case <-doneCh:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "shell-close-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "shell-close-node", true, 3*time.Second)

	wsCtx, wsCancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer wsCancel()
	wsc, err := ws.DialClient(wsCtx, ts.URL, "/tunnel/client-shell?node_id=shell-close-node", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient err: %v", err)
	}

	if err := wsc.WriteText("echo shell-ok\n"); err != nil {
		t.Fatalf("WriteText err: %v", err)
	}

	var out strings.Builder
	_ = wsc.SetReadDeadline(time.Now().Add(4 * time.Second))
	for {
		op, payload, err := wsc.ReadMessage()
		if err != nil {
			t.Fatalf("ReadMessage before shell-ok err: %v (output=%q)", err, out.String())
		}
		if op == 0x1 || op == 0x2 {
			out.Write(payload)
			if strings.Contains(out.String(), "shell-ok") {
				break
			}
		}
	}

	// Abruptly close client WebSocket while interactive shell is still open.
	_ = wsc.Close()
	time.Sleep(450 * time.Millisecond)

	// Control tunnel must remain online and responsive.
	pwrReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/nodes/shell-close-node/power", strings.NewReader(`{"action":"soft-sleep"}`))
	pwrReq.Header.Set("Authorization", "Bearer "+adminTok)
	pwrReq.Header.Set("Content-Type", "application/json")
	pwrResp, err := http.DefaultClient.Do(pwrReq)
	if err != nil {
		t.Fatalf("post-disconnect power req err: %v", err)
	}
	_ = pwrResp.Body.Close()
	if pwrResp.StatusCode != http.StatusOK {
		t.Fatalf("expected agent control tunnel healthy after shell WS close (200), got %d", pwrResp.StatusCode)
	}

	cancel()
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("agent did not exit promptly after context cancel")
	}
}

func TestFullMeshPeerExecAndShell(t *testing.T) {
	const adminTok = "mesh-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	enrollNode := func(nodeID string) string {
		jt, _ := srv.joinTokens.Create(5 * time.Minute)
		body, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": nodeID})
		resp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("exchange %s failed: err=%v resp=%v", nodeID, err, resp)
		}
		var out struct {
			NodeToken string `json:"node_token"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		_ = resp.Body.Close()
		return out.NodeToken
	}

	tokA := enrollNode("peer-a")
	tokB := enrollNode("peer-b")

	notVPS := false
	agB, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        tokB,
		NodeID:       "peer-b",
		Name:         "Peer B",
		IsVPS:        &notVPS,
		Power:        power.NewManager(&fakePowerExec{}),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient peer-b err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- agB.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "peer-b", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "peer-b", true, 3*time.Second)

	// 1. Peer exec separates stdout and stderr and returns exit code 0.
	execCtx, execCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer execCancel()
	var stdout, stderr bytes.Buffer
	code, err := agent.RunRemoteExec(execCtx, ts.URL, tokA, "peer-b", protocol.ExecStartRequest{
		Command: "printf 'hello-out\\n'; printf 'hello-err\\n' >&2",
	}, nil, &stdout, &stderr)
	if err != nil || code != 0 {
		t.Fatalf("RunRemoteExec stdout/stderr failed: code=%d err=%v stderr=%q", code, err, stderr.String())
	}
	if stdout.String() != "hello-out\n" {
		t.Fatalf("unexpected stdout: %q", stdout.String())
	}
	if stderr.String() != "hello-err\n" {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}

	// 2. Peer exec forwards stdin and closes it cleanly on EOF.
	stdout.Reset()
	stderr.Reset()
	code, err = agent.RunRemoteExec(execCtx, ts.URL, tokA, "peer-b", protocol.ExecStartRequest{
		Command: "cat",
	}, strings.NewReader("piped-payload\n"), &stdout, &stderr)
	if err != nil || code != 0 || stdout.String() != "piped-payload\n" {
		t.Fatalf("RunRemoteExec stdin cat failed: code=%d err=%v stdout=%q stderr=%q", code, err, stdout.String(), stderr.String())
	}

	// 3. Peer exec preserves non-zero remote exit code.
	stdout.Reset()
	stderr.Reset()
	code, err = agent.RunRemoteExec(execCtx, ts.URL, tokA, "peer-b", protocol.ExecStartRequest{
		Command: "exit 7",
	}, nil, &stdout, &stderr)
	if err != nil || code != 7 {
		t.Fatalf("expected exit code 7 and nil err, got code=%d err=%v", code, err)
	}

	// 4. Peer exec honors requested working directory.
	workDir := t.TempDir()
	wantDir, _ := filepath.EvalSymlinks(workDir)
	stdout.Reset()
	stderr.Reset()
	code, err = agent.RunRemoteExec(execCtx, ts.URL, tokA, "peer-b", protocol.ExecStartRequest{
		Command: "pwd",
		Dir:     workDir,
	}, nil, &stdout, &stderr)
	if err != nil || code != 0 {
		t.Fatalf("RunRemoteExec pwd failed: code=%d err=%v stderr=%q", code, err, stderr.String())
	}
	gotDir, _ := filepath.EvalSymlinks(strings.TrimSpace(stdout.String()))
	if gotDir != wantDir {
		t.Fatalf("expected remote pwd %q, got %q", wantDir, gotDir)
	}

	// 5. Peer interactive shell works across nodes using authNode token without sshd.
	shellCtx, shellCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer shellCancel()
	var shellOut bytes.Buffer
	if err := agent.RunInteractiveShell(
		shellCtx,
		ts.URL,
		tokA,
		"peer-b",
		80,
		24,
		strings.NewReader("echo PEER_SHELL_OK; exit\n"),
		&shellOut,
	); err != nil {
		t.Fatalf("RunInteractiveShell failed: %v (output=%q)", err, shellOut.String())
	}
	if !strings.Contains(shellOut.String(), "PEER_SHELL_OK") {
		t.Fatalf("expected PEER_SHELL_OK in shell output, got %q", shellOut.String())
	}

	// 6. Guardrails: unauthenticated -> 401, offline -> 503, bad node_id -> 400, client-fs stays authAdmin -> 403.
	for _, tc := range []struct {
		path string
		tok  string
		want int
	}{
		{"/tunnel/client-exec?node_id=peer-b", "", http.StatusUnauthorized},
		{"/tunnel/client-shell?node_id=peer-b", "", http.StatusUnauthorized},
		{"/tunnel/client-fs?node_id=peer-b", "", http.StatusUnauthorized},
		{"/tunnel/client-exec?node_id=missing-node", tokA, http.StatusServiceUnavailable},
		{"/tunnel/client-shell?node_id=missing-node", tokA, http.StatusServiceUnavailable},
		{"/tunnel/client-exec?node_id=bad.node", tokA, http.StatusBadRequest},
		{"/tunnel/client-shell?node_id=bad.node", tokA, http.StatusBadRequest},
		{"/tunnel/client-fs?node_id=peer-b", tokA, http.StatusForbidden},
	} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
		if tc.tok != "" {
			req.Header.Set("Authorization", "Bearer "+tc.tok)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s err: %v", tc.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Fatalf("%s expected %d, got %d", tc.path, tc.want, resp.StatusCode)
		}
	}
}

func TestClientFSStreamAndExecCancelProcessTree(t *testing.T) {
	const adminTok = "fs-exec-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	fsRoot := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	notVPS := false
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        adminTok,
		NodeID:       "fs-node",
		Name:         "FS Node",
		FSRoot:       fsRoot,
		IsVPS:        &notVPS,
		Power:        power.NewManager(&fakePowerExec{}),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "fs-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "fs-node", true, 3*time.Second)

	fsCtx, fsCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer fsCancel()
	fsConn, err := ws.DialClient(fsCtx, ts.URL, "/tunnel/client-fs?node_id=fs-node", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient /tunnel/client-fs err: %v", err)
	}
	defer fsConn.Close()

	callFS := func(req protocol.FSRequest) protocol.FSResponse {
		raw, _ := json.Marshal(req)
		if err := protocol.WriteFSFrame(fsConn, protocol.FSFrameRequest, raw); err != nil {
			t.Fatalf("WriteFSFrame %s err: %v", req.Op, err)
		}
		ft, payload, err := protocol.ReadFSFrame(fsConn)
		if err != nil {
			t.Fatalf("ReadFSFrame %s err: %v", req.Op, err)
		}
		if ft != protocol.FSFrameResponse {
			t.Fatalf("expected FSFrameResponse, got 0x%02x", ft)
		}
		var resp protocol.FSResponse
		if err := json.Unmarshal(payload, &resp); err != nil {
			t.Fatalf("Unmarshal FSResponse err: %v", err)
		}
		return resp
	}

	if r := callFS(protocol.FSRequest{ID: "1", Op: "mkdir", Path: "proj/src"}); !r.OK {
		t.Fatalf("mkdir failed: %s", r.Error)
	}
	if r := callFS(protocol.FSRequest{
		ID:         "2",
		Op:         "write",
		Path:       "proj/src/main.go",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("package main\n// TOKEN_123\n")),
	}); !r.OK {
		t.Fatalf("write failed: %s", r.Error)
	}
	rd := callFS(protocol.FSRequest{ID: "3", Op: "read", Path: "proj/src/main.go"})
	if !rd.OK {
		t.Fatalf("read failed: %s", rd.Error)
	}
	dec, _ := base64.StdEncoding.DecodeString(rd.ContentB64)
	if !strings.Contains(string(dec), "TOKEN_123") {
		t.Fatalf("unexpected read content: %q", string(dec))
	}
	ls := callFS(protocol.FSRequest{ID: "4", Op: "list", Path: "proj"})
	if !ls.OK || len(ls.Entries) != 1 || ls.Entries[0].Name != "src" {
		t.Fatalf("unexpected list: %+v", ls)
	}
	tr := callFS(protocol.FSRequest{ID: "5", Op: "tree", Path: "proj"})
	if !tr.OK || len(tr.Entries) < 2 {
		t.Fatalf("unexpected tree: %+v", tr)
	}
	gl := callFS(protocol.FSRequest{ID: "6", Op: "glob", Path: "proj", Pattern: "**/*.go"})
	if !gl.OK || len(gl.Matches) != 1 || gl.Matches[0] != "src/main.go" {
		t.Fatalf("unexpected glob: %+v", gl)
	}
	gr := callFS(protocol.FSRequest{ID: "7", Op: "grep", Path: "proj", Pattern: "token_123"})
	if !gr.OK || len(gr.Grep) != 1 || gr.Grep[0].Line != 2 {
		t.Fatalf("unexpected grep: %+v", gr)
	}
	if err := os.Symlink(outsideFile, filepath.Join(fsRoot, "proj", "leak")); err == nil {
		if leak := callFS(protocol.FSRequest{ID: "8", Op: "read", Path: "proj/leak"}); leak.OK {
			t.Fatalf("expected symlink escape to be rejected")
		}
	}
	if del := callFS(protocol.FSRequest{ID: "9", Op: "delete", Path: "proj/src/main.go"}); !del.OK {
		t.Fatalf("delete failed: %s", del.Error)
	}

	// Verify relative dir works on RunRemoteExec against fsRoot
	var pwdOut, pwdErr bytes.Buffer
	code, err := agent.RunRemoteExec(fsCtx, ts.URL, adminTok, "fs-node", protocol.ExecStartRequest{
		Command: "pwd",
		Dir:     "proj/src",
	}, nil, &pwdOut, &pwdErr)
	if err != nil || code != 0 {
		t.Fatalf("relative dir RunRemoteExec err=%v code=%d stderr=%q", err, code, pwdErr.String())
	}
	wantDir, _ := filepath.EvalSymlinks(filepath.Join(fsRoot, "proj", "src"))
	gotDir, _ := filepath.EvalSymlinks(strings.TrimSpace(pwdOut.String()))
	if gotDir != wantDir {
		t.Fatalf("expected relative pwd %q, got %q", wantDir, gotDir)
	}

	// Verify /tunnel/client-shell honors &dir= against fsRoot
	shellConn, err := ws.DialClient(fsCtx, ts.URL, "/tunnel/client-shell?node_id=fs-node&dir="+url.QueryEscape("proj/src"), adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient shell with dir err: %v", err)
	}
	_, _ = shellConn.Write([]byte("pwd\nexit\n"))
	_ = shellConn.SetReadDeadline(time.Now().Add(4 * time.Second))
	shellBytes, _ := io.ReadAll(shellConn)
	_ = shellConn.Close()
	if !strings.Contains(string(shellBytes), "proj/src") {
		t.Fatalf("expected shell pwd to contain proj/src, got %q", string(shellBytes))
	}

	// Verify ExecFrameCancel kills spawned child process group promptly (does not hang 30s)
	cancelCtx, cancelExec := context.WithCancel(context.Background())
	readyCh := make(chan struct{})
	pr, pw := io.Pipe()
	go func() {
		buf := make([]byte, 256)
		for {
			n, rErr := pr.Read(buf)
			if n > 0 && strings.Contains(string(buf[:n]), "CHILD_READY") {
				select {
				case <-readyCh:
				default:
					close(readyCh)
				}
			}
			if rErr != nil {
				return
			}
		}
	}()
	execDone := make(chan error, 1)
	go func() {
		_, e := agent.RunRemoteExec(cancelCtx, ts.URL, adminTok, "fs-node", protocol.ExecStartRequest{
			Command: "sleep 30 & echo CHILD_READY; wait",
		}, nil, pw, io.Discard)
		_ = pw.Close()
		execDone <- e
	}()
	select {
	case <-readyCh:
	case <-time.After(4 * time.Second):
		t.Fatalf("timed out waiting for child process to print CHILD_READY")
	}
	cancelExec()
	select {
	case <-execDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("RunRemoteExec did not abort promptly (child process group leaked stdout pipe)")
	}
}

func TestDownloadEndpointsAuthAndAssets(t *testing.T) {
	const adminTok = "dl-admin-tok"
	relDir := t.TempDir()
	dataDir := t.TempDir()

	srv, err := NewServerWithOptions(Options{
		Token:       adminTok,
		DataDir:     dataDir,
		ReleasesDir: relDir,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	// Before release artifacts exist: releases_available is false.
	reqInfo0, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/hub-info", nil)
	reqInfo0.Header.Set("Authorization", "Bearer "+adminTok)
	respInfo0, err := http.DefaultClient.Do(reqInfo0)
	if err != nil || respInfo0.StatusCode != http.StatusOK {
		t.Fatalf("hub-info before release failed: err=%v resp=%v", err, respInfo0)
	}
	var info0 struct {
		OK                bool `json:"ok"`
		ReleasesAvailable bool `json:"releases_available"`
	}
	_ = json.NewDecoder(respInfo0.Body).Decode(&info0)
	_ = respInfo0.Body.Close()
	if !info0.OK || info0.ReleasesAvailable {
		t.Fatalf("expected releases_available=false, got %+v", info0)
	}

	// Write release artifacts.
	fakeBin := []byte("ELF-fake-sf-binary-payload")
	if err := os.WriteFile(filepath.Join(relDir, "sf-linux-amd64"), fakeBin, 0755); err != nil {
		t.Fatalf("write binary: %v", err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "SHA256SUMS.txt"), []byte("deadbeef  sf-linux-amd64\n"), 0644); err != nil {
		t.Fatalf("write SHA256SUMS: %v", err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "VERSION"), []byte("v1.9.0\n"), 0644); err != nil {
		t.Fatalf("write VERSION: %v", err)
	}

	// Unauthenticated /dl/* must return 401.
	for _, p := range []string{"/dl/install.sh", "/dl/install.ps1", "/dl/version", "/dl/SHA256SUMS.txt", "/dl/sf-linux-amd64"} {
		resp, err := http.Get(ts.URL + p)
		if err != nil {
			t.Fatalf("GET %s err: %v", p, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 for unauth %s, got %d", p, resp.StatusCode)
		}
	}

	// Mint one-time join token: valid for /dl/* without consuming it!
	jt, _ := srv.joinTokens.Create(DefaultJoinTokenTTL)
	doAuthGet := func(p, tok string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+p, nil)
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s err: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, body
	}

	rSh, bSh := doAuthGet("/dl/install.sh", jt)
	if rSh.StatusCode != http.StatusOK || !strings.Contains(string(bSh), "/dl/${ASSET}") {
		t.Fatalf("unexpected /dl/install.sh: status=%d", rSh.StatusCode)
	}
	if strings.Contains(strings.ToLower(string(bSh)), "github.com") || strings.Contains(strings.ToLower(string(bSh)), "githubusercontent.com") {
		t.Fatalf("install.sh must not reference GitHub")
	}

	rPs1, bPs1 := doAuthGet("/dl/install.ps1", jt)
	if rPs1.StatusCode != http.StatusOK || !strings.Contains(string(bPs1), "/dl/$Asset") {
		t.Fatalf("unexpected /dl/install.ps1: status=%d", rPs1.StatusCode)
	}
	if len(bPs1) >= 3 && bPs1[0] == 0xEF && bPs1[1] == 0xBB && bPs1[2] == 0xBF {
		t.Fatalf("install.ps1 must not contain UTF-8 BOM")
	}
	for idx, ch := range bPs1 {
		if ch > 0x7F {
			t.Fatalf("install.ps1 must stay pure ASCII, found byte 0x%x at %d", ch, idx)
		}
	}
	if strings.Contains(strings.ToLower(string(bPs1)), "github.com") || strings.Contains(strings.ToLower(string(bPs1)), "githubusercontent.com") {
		t.Fatalf("install.ps1 must not reference GitHub")
	}

	rVer, bVer := doAuthGet("/dl/version", jt)
	if rVer.StatusCode != http.StatusOK || !strings.Contains(string(bVer), `"v1.9.0"`) {
		t.Fatalf("unexpected /dl/version: status=%d body=%s", rVer.StatusCode, string(bVer))
	}

	rSum, bSum := doAuthGet("/dl/SHA256SUMS.txt", jt)
	if rSum.StatusCode != http.StatusOK || !strings.Contains(string(bSum), "deadbeef  sf-linux-amd64") {
		t.Fatalf("unexpected /dl/SHA256SUMS.txt: status=%d", rSum.StatusCode)
	}

	rBin, bBin := doAuthGet("/dl/sf-linux-amd64", jt)
	if rBin.StatusCode != http.StatusOK || !bytes.Equal(bBin, fakeBin) {
		t.Fatalf("unexpected /dl/sf-linux-amd64: status=%d", rBin.StatusCode)
	}

	// Non-allowlisted / traversal paths must return 404.
	for _, p := range []string{"/dl/unknown-file", "/dl/VERSION", "/dl/../../etc/passwd"} {
		resp, _ := doAuthGet(p, adminTok)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for %s, got %d", p, resp.StatusCode)
		}
	}

	// Join token must STILL work once for /api/v1/join/exchange!
	exPayload, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": "dl-node-1"})
	exResp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(exPayload))
	if err != nil || exResp.StatusCode != http.StatusOK {
		t.Fatalf("expected join/exchange after /dl/* to return 200, got err=%v resp=%v", err, exResp)
	}
	var exOut struct {
		OK        bool   `json:"ok"`
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(exResp.Body).Decode(&exOut)
	_ = exResp.Body.Close()
	if !exOut.OK || !strings.HasPrefix(exOut.NodeToken, "sfn_") {
		t.Fatalf("unexpected exchange output: %+v", exOut)
	}

	// Consumed join token can no longer download /dl/*; issued node token CAN.
	rConsumed, _ := doAuthGet("/dl/version", jt)
	if rConsumed.StatusCode != http.StatusUnauthorized {
		t.Fatalf("consumed join token must return 401 on /dl/*, got %d", rConsumed.StatusCode)
	}
	rNodeVer, _ := doAuthGet("/dl/version", exOut.NodeToken)
	if rNodeVer.StatusCode != http.StatusOK {
		t.Fatalf("valid node token must be allowed on /dl/version, got %d", rNodeVer.StatusCode)
	}

	// hub-info now shows releases_available=true.
	reqInfo1, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/hub-info", nil)
	reqInfo1.Header.Set("Authorization", "Bearer "+adminTok)
	respInfo1, err := http.DefaultClient.Do(reqInfo1)
	if err != nil {
		t.Fatalf("hub-info after release err: %v", err)
	}
	var info1 struct {
		OK                bool `json:"ok"`
		ReleasesAvailable bool `json:"releases_available"`
	}
	_ = json.NewDecoder(respInfo1.Body).Decode(&info1)
	_ = respInfo1.Body.Close()
	if !info1.OK || !info1.ReleasesAvailable {
		t.Fatalf("expected releases_available=true, got %+v", info1)
	}
}

func TestExecStreamNoPrematureEOF(t *testing.T) {
	const adminTok = "exec-stress-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	jt, _ := srv.joinTokens.Create(5 * time.Minute)
	body, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": "exec-stress-node"})
	resp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(body))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("exchange failed: err=%v resp=%v", err, resp)
	}
	var exOut struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&exOut)
	_ = resp.Body.Close()

	notVPS := false
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        exOut.NodeToken,
		NodeID:       "exec-stress-node",
		Name:         "Exec Stress",
		IsVPS:        &notVPS,
		Power:        power.NewManager(&fakePowerExec{}),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "exec-stress-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "exec-stress-node", true, 3*time.Second)

	execCtx, execCancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer execCancel()

	for i := 0; i < 40; i++ {
		var stdout, stderr bytes.Buffer
		var cmdStr string
		var stdinReader io.Reader
		wantCode := 0
		switch i % 4 {
		case 0:
			cmdStr = fmt.Sprintf("printf 'FAST_%d\\n'", i)
		case 1:
			// Simulate Go CLI passing os.Stdin (causes concurrent goroutine sending ExecFrameEOF in flight)
			cmdStr = fmt.Sprintf("printf 'STDIN_%d:'; cat", i)
			stdinReader = strings.NewReader("payload")
		case 2:
			cmdStr = fmt.Sprintf("head -c 65536 /dev/zero | tr '\\0' 'X'; echo '_TAIL_%d'", i)
		case 3:
			wantCode = 3
			cmdStr = fmt.Sprintf("printf 'ERR_%d\\n' >&2; exit 3", i)
		}

		code, rErr := agent.RunRemoteExec(execCtx, ts.URL, adminTok, "exec-stress-node", protocol.ExecStartRequest{
			Command: cmdStr,
		}, stdinReader, &stdout, &stderr)
		if rErr != nil {
			t.Fatalf("iteration %d RunRemoteExec err=%v code=%d stdout=%q stderr=%q", i, rErr, code, stdout.String(), stderr.String())
		}
		if code != wantCode {
			t.Fatalf("iteration %d expected exit code %d, got %d (stdout=%q stderr=%q)", i, wantCode, code, stdout.String(), stderr.String())
		}
		switch i % 4 {
		case 0:
			if stdout.String() != fmt.Sprintf("FAST_%d\n", i) {
				t.Fatalf("iteration %d unexpected stdout: %q", i, stdout.String())
			}
		case 1:
			if stdout.String() != fmt.Sprintf("STDIN_%d:payload", i) {
				t.Fatalf("iteration %d unexpected stdin stdout: %q", i, stdout.String())
			}
		case 2:
			if !strings.HasSuffix(stdout.String(), fmt.Sprintf("_TAIL_%d\n", i)) || len(stdout.String()) < 65536 {
				t.Fatalf("iteration %d truncated output len=%d", i, len(stdout.String()))
			}
		case 3:
			if stderr.String() != fmt.Sprintf("ERR_%d\n", i) {
				t.Fatalf("iteration %d unexpected stderr: %q", i, stderr.String())
			}
		}
	}
}

func TestPersistentFSMultiplexingConcurrent(t *testing.T) {
	const adminTok = "fs-mux-admin-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	jt, _ := srv.joinTokens.Create(5 * time.Minute)
	body, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": "fs-mux-node"})
	resp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(body))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("exchange failed: err=%v resp=%v", err, resp)
	}
	var exOut struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&exOut)
	_ = resp.Body.Close()

	fsRoot := t.TempDir()
	for i := 0; i < 12; i++ {
		name := fmt.Sprintf("file_%02d.txt", i)
		if wErr := os.WriteFile(filepath.Join(fsRoot, name), []byte(fmt.Sprintf("alpha_%d\nbeta_%d\ngamma_%d\n", i, i, i)), 0644); wErr != nil {
			t.Fatalf("seed file %s: %v", name, wErr)
		}
	}

	notVPS := false
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        exOut.NodeToken,
		NodeID:       "fs-mux-node",
		Name:         "FS Mux",
		FSRoot:       fsRoot,
		IsVPS:        &notVPS,
		Power:        power.NewManager(&fakePowerExec{}),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "fs-mux-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "fs-mux-node", true, 3*time.Second)

	conn, err := ws.DialClient(ctx, ts.URL, "/tunnel/client-fs?node_id=fs-mux-node", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient /tunnel/client-fs err: %v", err)
	}
	defer conn.Close()

	const totalReqs = 12
	var writeM sync.Mutex
	var sendWG sync.WaitGroup
	for i := 0; i < totalReqs; i++ {
		sendWG.Add(1)
		go func(idx int) {
			defer sendWG.Done()
			req := protocol.FSRequest{
				ID:   fmt.Sprintf("req-%d", idx),
				Op:   "read",
				Path: fmt.Sprintf("file_%02d.txt", idx),
			}
			if idx%3 == 1 {
				req.StartLine = 2
				req.EndLine = 2
			} else if idx%3 == 2 {
				req = protocol.FSRequest{
					ID:          fmt.Sprintf("req-%d", idx),
					Op:          "edit",
					Path:        fmt.Sprintf("file_%02d.txt", idx),
					Edits:       []protocol.FSEditOp{{OldString: fmt.Sprintf("beta_%d", idx), NewString: fmt.Sprintf("beta_%d_ok", idx)}},
				}
			}
			raw, _ := json.Marshal(req)
			writeM.Lock()
			wErr := protocol.WriteFSFrame(conn, protocol.FSFrameRequest, raw)
			writeM.Unlock()
			if wErr != nil {
				t.Errorf("WriteFSFrame %d err: %v", idx, wErr)
			}
		}(i)
	}
	sendWG.Wait()

	got := make(map[string]protocol.FSResponse, totalReqs)
	_ = conn.SetReadDeadline(time.Now().Add(8 * time.Second))
	for i := 0; i < totalReqs; i++ {
		ft, payload, rErr := protocol.ReadFSFrame(conn)
		if rErr != nil {
			t.Fatalf("ReadFSFrame %d err: %v", i, rErr)
		}
		if ft != protocol.FSFrameResponse {
			t.Fatalf("unexpected frame type 0x%02x", ft)
		}
		var fsResp protocol.FSResponse
		if uErr := json.Unmarshal(payload, &fsResp); uErr != nil {
			t.Fatalf("unmarshal FSResponse err: %v", uErr)
		}
		got[fsResp.ID] = fsResp
	}

	for i := 0; i < totalReqs; i++ {
		r, ok := got[fmt.Sprintf("req-%d", i)]
		if !ok || !r.OK {
			t.Fatalf("missing or failed response for req-%d: %+v", i, r)
		}
		if i%3 == 1 {
			dec, _ := base64.StdEncoding.DecodeString(r.ContentB64)
			if !r.Sliced || string(dec) != fmt.Sprintf("beta_%d", i) {
				t.Fatalf("req-%d unexpected slice: %+v dec=%q", i, r, string(dec))
			}
		} else if i%3 == 2 {
			if r.Replacements != 1 {
				t.Fatalf("req-%d expected 1 replacement, got %+v", i, r)
			}
		} else {
			dec, _ := base64.StdEncoding.DecodeString(r.ContentB64)
			if !strings.Contains(string(dec), fmt.Sprintf("alpha_%d", i)) {
				t.Fatalf("req-%d unexpected full read: %q", i, string(dec))
			}
		}
	}
}

func TestExecStreamStaysOpenUntilClientCloses(t *testing.T) {
	const adminTok = "exec-open-wait-tok"
	srv, err := NewServer(adminTok, t.TempDir())
	if err != nil {
		t.Fatalf("NewServer err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	jt, _ := srv.joinTokens.Create(5 * time.Minute)
	body, _ := json.Marshal(map[string]string{"join_token": jt, "node_id": "exec-hold-node"})
	resp, err := http.Post(ts.URL+"/api/v1/join/exchange", "application/json", bytes.NewReader(body))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("exchange failed: err=%v resp=%v", err, resp)
	}
	var exOut struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&exOut)
	_ = resp.Body.Close()

	notVPS := false
	ag, err := agent.NewClient(agent.Options{
		HubURL:       ts.URL,
		Token:        exOut.NodeToken,
		NodeID:       "exec-hold-node",
		Name:         "Exec Hold",
		IsVPS:        &notVPS,
		Power:        power.NewManager(&fakePowerExec{}),
		PingInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient err: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agDone := make(chan error, 1)
	go func() { agDone <- ag.Run(ctx) }()
	defer func() {
		cancel()
		select {
		case <-agDone:
		case <-time.After(3 * time.Second):
		}
		waitForNodeOnline(t, srv, "exec-hold-node", false, 3*time.Second)
	}()
	waitForNodeOnline(t, srv, "exec-hold-node", true, 3*time.Second)

	conn, err := ws.DialClient(ctx, ts.URL, "/tunnel/client-exec?node_id=exec-hold-node", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient /tunnel/client-exec err: %v", err)
	}
	defer conn.Close()

	startPayload, _ := json.Marshal(protocol.ExecStartRequest{Command: "printf 'hi\\n'; exit 7"})
	if wErr := protocol.WriteExecFrame(conn, protocol.ExecFrameStart, startPayload); wErr != nil {
		t.Fatalf("write start frame err: %v", wErr)
	}
	if wErr := protocol.WriteExecFrame(conn, protocol.ExecFrameEOF, nil); wErr != nil {
		t.Fatalf("write eof frame err: %v", wErr)
	}

	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	gotExit := false
	for !gotExit {
		ft, payload, rErr := protocol.ReadExecFrame(conn)
		if rErr != nil {
			t.Fatalf("ReadExecFrame before exit err: %v", rErr)
		}
		if ft == protocol.ExecFrameExit {
			var exitPayload protocol.ExecExitPayload
			if uErr := json.Unmarshal(payload, &exitPayload); uErr != nil || exitPayload.Code != 7 {
				t.Fatalf("unexpected exit payload: %+v err=%v", exitPayload, uErr)
			}
			gotExit = true
		}
	}

	// Verify server/agent does NOT immediately send a WebSocket Close frame right after ExecFrameExit:
	// reading should hit our short client read timeout instead of EOF/Close.
	_ = conn.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	var one [1]byte
	_, nErr := conn.Read(one[:])
	var ne net.Error
	if !errors.As(nErr, &ne) || !ne.Timeout() {
		t.Fatalf("expected stream to remain open waiting for client close, got read err=%v", nErr)
	}
	_ = conn.Close()
}

func TestFSStreamKeepaliveClosesUnresponsiveAgent(t *testing.T) {
	const adminTok = "fs-ka-admin-tok"
	srv, err := NewServerWithOptions(Options{
		Token:              adminTok,
		DataDir:            t.TempDir(),
		StreamPingInterval: 40 * time.Millisecond,
		StreamReadTimeout:  120 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServerWithOptions err: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer func() {
		_ = srv.Close()
		ts.Close()
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ctrlConn, err := ws.DialClient(ctx, ts.URL, "/tunnel/control", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient /tunnel/control err: %v", err)
	}
	defer ctrlConn.Close()

	regFrame, _ := json.Marshal(protocol.ControlFrame{
		Type: "register",
		Node: &protocol.NodeInfo{
			NodeID:     "blackhole-fs-node",
			Name:       "Blackhole FS",
			OS:         "linux",
			Arch:       "amd64",
			PowerState: protocol.PowerActive,
		},
	})
	if err := ctrlConn.WriteBinary(append(regFrame, '\n')); err != nil {
		t.Fatalf("write register: %v", err)
	}
	waitForNodeOnline(t, srv, "blackhole-fs-node", true, 2*time.Second)

	streamConnected := make(chan *ws.Conn, 1)
	ctrlDone := make(chan struct{})
	go func() {
		defer close(ctrlDone)
		for {
			_, msg, rErr := ctrlConn.ReadMessage()
			if rErr != nil {
				return
			}
			for _, line := range bytes.Split(msg, []byte{'\n'}) {
				line = bytes.TrimSpace(line)
				if len(line) == 0 {
					continue
				}
				var cf protocol.ControlFrame
				if json.Unmarshal(line, &cf) != nil {
					continue
				}
				if cf.Type == "open-fs-stream" && cf.StreamID != "" {
					// Connect /tunnel/agent-stream and deliberately never Read() so Hub Pings are never Ponged,
					// reproducing a half-open proxy blackhole where TCP remains open without agent activity.
					sConn, dErr := ws.DialClient(ctx, ts.URL, "/tunnel/agent-stream?stream_id="+url.QueryEscape(cf.StreamID), adminTok, nil)
					if dErr != nil {
						t.Errorf("DialClient /tunnel/agent-stream err: %v", dErr)
						return
					}
					t.Cleanup(func() { _ = sConn.Close() })
					select {
					case streamConnected <- sConn:
					default:
						_ = sConn.Close()
					}
				}
			}
		}
	}()
	defer func() {
		_ = ctrlConn.Close()
		<-ctrlDone
	}()

	fsConn, err := ws.DialClient(ctx, ts.URL, "/tunnel/client-fs?node_id=blackhole-fs-node", adminTok, nil)
	if err != nil {
		t.Fatalf("DialClient /tunnel/client-fs err: %v", err)
	}
	defer fsConn.Close()

	select {
	case <-streamConnected:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for fake agent to open /tunnel/agent-stream")
	}

	rawReq, _ := json.Marshal(protocol.FSRequest{ID: "req-1", Op: "read", Path: "a.txt"})
	if wErr := protocol.WriteFSFrame(fsConn, protocol.FSFrameRequest, rawReq); wErr != nil {
		t.Fatalf("WriteFSFrame err: %v", wErr)
	}

	start := time.Now()
	_ = fsConn.SetReadDeadline(start.Add(2 * time.Second))
	_, _, rErr := protocol.ReadFSFrame(fsConn)
	if !errors.Is(rErr, io.EOF) {
		t.Fatalf("expected Hub keepalive to close client stream with io.EOF, got err=%v (elapsed=%s)", rErr, time.Since(start))
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Fatalf("expected Hub keepalive closure well under 1.5s, took %s", elapsed)
	}
}
