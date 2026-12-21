package hub

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ssh-fleet/internal/protocol"
	"ssh-fleet/internal/version"
	"ssh-fleet/internal/ws"
)

type bufferedConn struct {
	net.Conn
	r io.Reader
}

func (bc *bufferedConn) Read(p []byte) (int, error) {
	return bc.r.Read(p)
}

func (bc *bufferedConn) CloseWrite() error {
	if cw, ok := bc.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return bc.Conn.Close()
}

func wrapHijackedConn(conn net.Conn, rw *bufio.ReadWriter) net.Conn {
	if rw == nil || rw.Reader.Buffered() == 0 {
		return conn
	}
	return &bufferedConn{
		Conn: conn,
		r:    io.MultiReader(rw.Reader, conn),
	}
}

type activeAgent struct {
	nodeID     string
	conn       net.Conn
	writeM     sync.Mutex
	pendingMu  sync.Mutex
	pendingReq map[string]chan protocol.ControlFrame
	closed     chan struct{}
	once       sync.Once
}

func (a *activeAgent) send(f protocol.ControlFrame) error {
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	a.writeM.Lock()
	defer a.writeM.Unlock()
	_ = a.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err = a.conn.Write(b)
	_ = a.conn.SetWriteDeadline(time.Time{})
	return err
}

func (a *activeAgent) close() {
	a.once.Do(func() {
		close(a.closed)
		_ = a.conn.Close()
	})
}

type pendingStream struct {
	nodeID string
	ch     chan net.Conn
	errCh  chan string
	mu     sync.Mutex
	closed bool
}

type Options struct {
	Token              string
	DataDir            string
	ReleasesDir        string
	PublicURL          string
	TrustCFAccess      bool
	CFAccessEmail      string
	CFAccessTeamDomain string
	CFAccessAUD        string
	CFAccessJWKSURL    string
	AgentReadTimeout   time.Duration
	ESP32ReadTimeout   time.Duration
	SoftWakeTimeout    time.Duration
	KeyringUnlockTTL   time.Duration
	StreamPingInterval time.Duration
	StreamReadTimeout  time.Duration
}

type authRole int

const (
	authNone authRole = iota
	authNode
	authAdmin
)

type pendingKeyringUnlock struct {
	password  string
	expiresAt time.Time
	timer     *time.Timer
}

type keyringUnlockStatus struct {
	pending bool
	err     string
}

type esp32WakeRelay struct {
	id      string
	ws      *ws.Conn
	pending map[string]chan struct {
		ok  bool
		err string
	}
	mu     sync.Mutex
	closed chan struct{}
	once   sync.Once
}

func (r *esp32WakeRelay) close() {
	r.once.Do(func() {
		close(r.closed)
		_ = r.ws.Close()
	})
}

type Server struct {
	token                 string
	dataDir               string
	releasesDir           string
	publicURL             string
	trustCFAccess         bool
	cfEmails              []string
	cfVerifier            *cfAccessVerifier
	joinLimiter           *ipRateLimiter
	agentReadTimeout      time.Duration
	esp32ReadTimeout      time.Duration
	softWakeTimeout       time.Duration
	keyringUnlockTTL      time.Duration
	streamPingInterval    time.Duration
	streamReadTimeout     time.Duration
	wakeReg               *WakeRelayRegistry
	joinTokens            *JoinTokenStore
	nodeCreds             *NodeCredStore
	mu                    sync.RWMutex
	nodes                 map[string]*protocol.NodeInfo
	agents                map[string]*activeAgent
	esp32Relays           map[string]*esp32WakeRelay
	pendingKeyringUnlocks map[string]*pendingKeyringUnlock
	keyringStatus         map[string]keyringUnlockStatus
	streams               map[string]*pendingStream
	httpSrv               *http.Server
}

func NewServer(token, dataDir string) (*Server, error) {
	return NewServerWithOptions(Options{
		Token:   token,
		DataDir: dataDir,
	})
}

func NewServerWithOptions(opts Options) (*Server, error) {
	if strings.TrimSpace(opts.Token) == "" {
		return nil, errors.New("hub token cannot be empty")
	}
	if opts.DataDir != "" {
		if err := os.MkdirAll(opts.DataDir, 0700); err != nil {
			return nil, err
		}
	}
	if opts.AgentReadTimeout <= 0 {
		opts.AgentReadTimeout = 45 * time.Second
	}
	if opts.ESP32ReadTimeout <= 0 {
		opts.ESP32ReadTimeout = 90 * time.Second
	}
	if opts.SoftWakeTimeout <= 0 {
		opts.SoftWakeTimeout = 3 * time.Second
	}
	if opts.KeyringUnlockTTL <= 0 {
		opts.KeyringUnlockTTL = 5 * time.Minute
	}
	if opts.StreamPingInterval <= 0 {
		opts.StreamPingInterval = 25 * time.Second
	}
	if opts.StreamReadTimeout <= 0 {
		opts.StreamReadTimeout = 65 * time.Second
	}
	if opts.StreamReadTimeout < opts.StreamPingInterval*2 {
		opts.StreamReadTimeout = opts.StreamPingInterval * 2
	}
	cfVerifier, err := newCFAccessVerifier(opts.CFAccessTeamDomain, opts.CFAccessAUD, opts.CFAccessJWKSURL)
	if err != nil {
		return nil, err
	}
	var emails []string
	for _, e := range strings.Split(opts.CFAccessEmail, ",") {
		e = strings.ToLower(strings.TrimSpace(e))
		if e != "" {
			emails = append(emails, e)
		}
	}
	trustCF := opts.TrustCFAccess || len(emails) > 0 || cfVerifier != nil
	releasesDir := strings.TrimSpace(opts.ReleasesDir)
	if releasesDir == "" && opts.DataDir != "" {
		releasesDir = filepath.Join(opts.DataDir, "releases")
	} else if releasesDir != "" {
		releasesDir = filepath.Clean(releasesDir)
	}
	s := &Server{
		token:                 opts.Token,
		dataDir:               opts.DataDir,
		releasesDir:           releasesDir,
		publicURL:             strings.TrimRight(strings.TrimSpace(opts.PublicURL), "/"),
		trustCFAccess:         trustCF,
		cfEmails:              emails,
		cfVerifier:            cfVerifier,
		joinLimiter:           newIPRateLimiter(10, time.Minute),
		agentReadTimeout:      opts.AgentReadTimeout,
		esp32ReadTimeout:      opts.ESP32ReadTimeout,
		softWakeTimeout:       opts.SoftWakeTimeout,
		keyringUnlockTTL:      opts.KeyringUnlockTTL,
		streamPingInterval:    opts.StreamPingInterval,
		streamReadTimeout:     opts.StreamReadTimeout,
		wakeReg:               NewWakeRelayRegistry(opts.DataDir),
		joinTokens:            NewJoinTokenStore(),
		nodeCreds:             NewNodeCredStore(opts.DataDir),
		nodes:                 make(map[string]*protocol.NodeInfo),
		agents:                make(map[string]*activeAgent),
		esp32Relays:           make(map[string]*esp32WakeRelay),
		pendingKeyringUnlocks: make(map[string]*pendingKeyringUnlock),
		keyringStatus:         make(map[string]keyringUnlockStatus),
		streams:               make(map[string]*pendingStream),
	}
	s.loadPersistedNodes()
	return s, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/api/v1/hub-info", s.withAdminAuth(s.handleHubInfo))
	mux.HandleFunc("/api/v1/join-tokens", s.withAdminAuth(s.handleCreateJoinToken))
	mux.HandleFunc("/api/v1/join/exchange", s.handleJoinExchange)
	mux.HandleFunc("/api/v1/nodes", s.withAuth(s.handleListNodes))
	mux.HandleFunc("/api/v1/nodes/", s.withAuth(s.handleNodeAction))
	mux.HandleFunc("/api/v1/wake-relays", s.withAdminAuth(s.handleWakeRelays))
	mux.HandleFunc("/api/v1/wake-relays/", s.withAdminAuth(s.handleWakeRelayByID))
	mux.HandleFunc("/api/v1/vault", s.withAuth(s.handleVault))
	mux.HandleFunc("/tunnel/control", s.withAuth(s.handleControlTunnel))
	mux.HandleFunc("/tunnel/agent-stream", s.withAuth(s.handleAgentStream))
	mux.HandleFunc("/tunnel/client-proxy", s.withAuth(s.handleClientProxy))
	mux.HandleFunc("/tunnel/client-shell", s.withAuth(s.handleClientShell))
	mux.HandleFunc("/tunnel/client-exec", s.withAuth(s.handleClientExec))
	mux.HandleFunc("/tunnel/client-fs", s.withAdminAuth(s.handleClientFS))
	mux.HandleFunc("/hub/ws/wake", s.handleESP32WakeTunnel)
	mux.HandleFunc("/mcp", s.withAdminAuth(s.handleMCP))
	mux.HandleFunc("/dl/", s.handleDownload)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"service": "ssh-fleet-hub",
			"version": version.Version,
		})
	})
	return mux
}

func (s *Server) ListenAndServe(addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	s.httpSrv = &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	return s.httpSrv.Serve(ln)
}

func (s *Server) Close() error {
	s.mu.Lock()
	for _, a := range s.agents {
		a.close()
	}
	for _, er := range s.esp32Relays {
		er.close()
	}
	for id, p := range s.pendingKeyringUnlocks {
		if p.timer != nil {
			p.timer.Stop()
		}
		p.password = ""
		delete(s.pendingKeyringUnlocks, id)
	}
	for id := range s.keyringStatus {
		delete(s.keyringStatus, id)
	}
	s.mu.Unlock()
	if s.httpSrv != nil {
		return s.httpSrv.Close()
	}
	return nil
}

func (s *Server) classifyToken(tok string) (authRole, string) {
	if subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) == 1 {
		return authAdmin, ""
	}
	if nodeID, ok := s.nodeCreds.Verify(tok); ok {
		return authNode, nodeID
	}
	return authNone, ""
}

func (s *Server) authenticateRequest(r *http.Request) (authRole, string) {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	const prefix = "Bearer "
	if strings.HasPrefix(auth, prefix) {
		got := strings.TrimPrefix(auth, prefix)
		if role, sub := s.classifyToken(got); role != authNone {
			return role, sub
		}
	}

	if s.cfVerifier != nil {
		email, ok := s.cfVerifier.VerifyRequest(r)
		if !ok {
			return authNone, ""
		}
		if len(s.cfEmails) == 0 {
			if email == "" {
				return authAdmin, "cf-access-user"
			}
			return authAdmin, email
		}
		for _, allowed := range s.cfEmails {
			if email == allowed {
				return authAdmin, email
			}
		}
		return authNone, ""
	}

	if s.trustCFAccess && isLoopbackRemoteAddr(r.RemoteAddr) {
		cfEmail := strings.ToLower(strings.TrimSpace(r.Header.Get("Cf-Access-Authenticated-User-Email")))
		if cfEmail != "" {
			if len(s.cfEmails) == 0 {
				return authAdmin, cfEmail
			}
			for _, allowed := range s.cfEmails {
				if cfEmail == allowed {
					return authAdmin, cfEmail
				}
			}
		}
	}

	return authNone, ""
}

func (s *Server) withAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		role, _ := s.authenticateRequest(r)
		if role == authNone {
			http.Error(w, `{"ok":false,"error":"unauthorized"}`, http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Server) withAdminAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		role, _ := s.authenticateRequest(r)
		switch role {
		case authAdmin:
			next(w, r)
		case authNode:
			http.Error(w, `{"ok":false,"error":"admin authentication required"}`, http.StatusForbidden)
		default:
			http.Error(w, `{"ok":false,"error":"unauthorized"}`, http.StatusUnauthorized)
		}
	}
}

func redactToken(tok string) string {
	if len(tok) <= 10 {
		return "••••••••"
	}
	return tok[:7] + "••••••••" + tok[len(tok)-4:]
}

func (s *Server) handleHubInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.RLock()
	espCount := len(s.esp32Relays)
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                  true,
		"version":             version.Version,
		"public_url":          s.publicURL,
		"cf_access_enabled":   s.trustCFAccess,
		"releases_available":  s.hasReleaseArtifacts(),
		"hub_token_redacted":  redactToken(s.token),
		"join_token_ttl_sec":  int(DefaultJoinTokenTTL.Seconds()),
		"esp32_relays_online": espCount,
	})
}

func (s *Server) handleCreateJoinToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	tok, exp := s.joinTokens.Create(DefaultJoinTokenTTL)
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":         true,
		"join_token": tok,
		"expires_at": exp,
		"ttl_sec":    int(DefaultJoinTokenTTL.Seconds()),
	})
}

func (s *Server) handleJoinExchange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.joinLimiter.Allow(r) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"ok": false, "error": "too many join attempts, try again later"})
		return
	}
	var body struct {
		JoinToken string `json:"join_token"`
		NodeID    string `json:"node_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
		return
	}
	nodeID := strings.TrimSpace(body.NodeID)
	if nodeID != "" {
		if err := ValidateNodeID(nodeID); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		s.mu.RLock()
		_, online := s.agents[nodeID]
		s.mu.RUnlock()
		if online {
			writeJSON(w, http.StatusConflict, map[string]any{
				"ok":    false,
				"error": "node_id is already online; disconnect or delete it first, or choose a different node_id",
			})
			return
		}
	}
	if !s.joinTokens.Consume(body.JoinToken) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "one-time join token is invalid, expired, or already used"})
		return
	}
	nodeTok := s.nodeCreds.Issue(nodeID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"node_token": nodeTok,
	})
}

func (s *Server) stateFilePath() string {
	if s.dataDir == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "hub-nodes.json")
}

func (s *Server) vaultFilePath() string {
	if s.dataDir == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "vault.enc")
}

func (s *Server) loadPersistedNodes() {
	p := s.stateFilePath()
	if p == "" {
		return
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return
	}
	var list []protocol.NodeInfo
	if err := json.Unmarshal(b, &list); err != nil {
		return
	}
	for i := range list {
		n := list[i]
		n.Online = false
		n.KeyringLocked = nil
		n.KeyringUnlockPending = false
		n.KeyringUnlockError = ""
		if n.PowerState != protocol.PowerSleeping {
			n.PowerState = protocol.PowerOffline
		}
		s.nodes[n.NodeID] = &n
	}
}

func (s *Server) persistNodesLocked() {
	p := s.stateFilePath()
	if p == "" {
		return
	}
	list := make([]protocol.NodeInfo, 0, len(s.nodes))
	for _, n := range s.nodes {
		cp := *n
		cp.KeyringUnlockPending = false
		cp.KeyringUnlockError = ""
		list = append(list, cp)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].NodeID < list[j].NodeID })
	b, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	_ = writeFileAtomic(p, append(b, '\n'), 0600)
}

func (s *Server) ListNodes() []protocol.NodeInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]protocol.NodeInfo, 0, len(s.nodes))
	for _, n := range s.nodes {
		cp := *n
		if st, ok := s.keyringStatus[n.NodeID]; ok {
			cp.KeyringUnlockPending = st.pending
			cp.KeyringUnlockError = st.err
		}
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Online != out[j].Online {
			return out[i].Online
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (s *Server) handleListNodes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"hub_version": version.Version,
		"nodes":       s.ListNodes(),
		"wake_relays": s.ListWakeRelays(),
	})
}

func (s *Server) ListWakeRelays() []protocol.WakeRelaySummary {
	recs := s.wakeReg.List()
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]protocol.WakeRelaySummary, 0, len(recs))
	for _, rec := range recs {
		_, online := s.esp32Relays[rec.ID]
		out = append(out, protocol.WakeRelaySummary{
			ID:              rec.ID,
			Name:            rec.Name,
			Online:          online,
			FirmwareVersion: rec.FirmwareVersion,
			CreatedAt:       rec.CreatedAt,
			LastSeenAt:      rec.LastSeenAt,
		})
	}
	return out
}

func (s *Server) handleWakeRelays(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":          true,
			"wake_relays": s.ListWakeRelays(),
		})
	case http.MethodPost:
		var body struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
			return
		}
		rec, tok, err := s.wakeReg.Create(body.Name)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"relay": protocol.WakeRelaySummary{
				ID:        rec.ID,
				Name:      rec.Name,
				Online:    false,
				CreatedAt: rec.CreatedAt,
			},
			"token":   tok,
			"ws_path": "/hub/ws/wake",
		})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleWakeRelayByID(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/api/v1/wake-relays/")
	parts := strings.Split(strings.Trim(trimmed, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		http.NotFound(w, r)
		return
	}
	id := parts[0]

	if len(parts) == 2 && parts[1] == "rotate" && r.Method == http.MethodPost {
		rec, tok, ok := s.wakeReg.Rotate(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "wake relay not found"})
			return
		}
		s.mu.Lock()
		if conn := s.esp32Relays[id]; conn != nil {
			delete(s.esp32Relays, id)
			conn.close()
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true,
			"relay": protocol.WakeRelaySummary{
				ID:              rec.ID,
				Name:            rec.Name,
				Online:          false,
				FirmwareVersion: rec.FirmwareVersion,
				CreatedAt:       rec.CreatedAt,
				LastSeenAt:      rec.LastSeenAt,
			},
			"token":   tok,
			"ws_path": "/hub/ws/wake",
		})
		return
	}

	if len(parts) == 1 && r.Method == http.MethodDelete {
		if !s.wakeReg.Delete(id) {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "wake relay not found"})
			return
		}
		s.mu.Lock()
		if conn := s.esp32Relays[id]; conn != nil {
			delete(s.esp32Relays, id)
			conn.close()
		}
		for _, n := range s.nodes {
			if n.WoL != nil && n.WoL.WakeRelayID == id {
				n.WoL.WakeRelayID = ""
			}
		}
		s.persistNodesLocked()
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}

	http.NotFound(w, r)
}

func (s *Server) handleVault(w http.ResponseWriter, r *http.Request) {
	vp := s.vaultFilePath()
	if vp == "" {
		http.Error(w, `{"ok":false,"error":"hub vault storage disabled"}`, http.StatusBadRequest)
		return
	}
	switch r.Method {
	case http.MethodGet:
		b, err := os.ReadFile(vp)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				http.Error(w, `{"ok":false,"error":"vault not found on hub"}`, http.StatusNotFound)
				return
			}
			http.Error(w, fmt.Sprintf(`{"ok":false,"error":%q}`, err.Error()), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(b)
	case http.MethodPut:
		body, err := io.ReadAll(io.LimitReader(r.Body, 8*1024*1024+1))
		if err != nil || len(body) == 0 {
			http.Error(w, `{"ok":false,"error":"empty vault payload"}`, http.StatusBadRequest)
			return
		}
		if len(body) > 8*1024*1024 {
			http.Error(w, `{"ok":false,"error":"vault payload exceeds 8MB limit"}`, http.StatusRequestEntityTooLarge)
			return
		}
		var env struct {
			Magic      string `json:"magic"`
			Ciphertext string `json:"ciphertext"`
		}
		if err := json.Unmarshal(body, &env); err != nil || env.Magic != "SFV1" || strings.TrimSpace(env.Ciphertext) == "" {
			http.Error(w, `{"ok":false,"error":"invalid vault envelope: expected SFV1 JSON with ciphertext"}`, http.StatusBadRequest)
			return
		}
		if oldBytes, rErr := os.ReadFile(vp); rErr == nil && len(oldBytes) > 0 {
			_ = writeFileAtomic(vp+".bak", oldBytes, 0600)
		}
		if err := writeFileAtomic(vp, body, 0600); err != nil {
			http.Error(w, fmt.Sprintf(`{"ok":false,"error":%q}`, err.Error()), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleNodeAction(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/nodes/"), "/")
	if trimmed == "" {
		http.NotFound(w, r)
		return
	}
	parts := strings.Split(trimmed, "/")
	nodeID := parts[0]
	role, _ := s.authenticateRequest(r)

	if len(parts) == 1 {
		switch r.Method {
		case http.MethodPatch:
			if role != authAdmin {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "admin authentication required"})
				return
			}
			var body struct {
				Name string `json:"name"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
				return
			}
			clean := strings.TrimSpace(body.Name)
			if clean == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "machine name cannot be empty"})
				return
			}
			if runes := []rune(clean); len(runes) > 80 {
				clean = string(runes[:80])
			}
			s.mu.Lock()
			n, exists := s.nodes[nodeID]
			if !exists {
				s.mu.Unlock()
				writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "node not found"})
				return
			}
			n.Name = clean
			n.CustomName = true
			s.persistNodesLocked()
			cp := *n
			s.mu.Unlock()
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "node": cp})
			return
		case http.MethodDelete:
			if role != authAdmin {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "admin authentication required"})
				return
			}
			s.mu.Lock()
			if _, exists := s.nodes[nodeID]; !exists {
				s.mu.Unlock()
				writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "node not found"})
				return
			}
			active := s.agents[nodeID]
			delete(s.agents, nodeID)
			delete(s.nodes, nodeID)
			if p := s.pendingKeyringUnlocks[nodeID]; p != nil {
				if p.timer != nil {
					p.timer.Stop()
				}
				p.password = ""
				delete(s.pendingKeyringUnlocks, nodeID)
			}
			delete(s.keyringStatus, nodeID)
			s.persistNodesLocked()
			s.mu.Unlock()

			s.nodeCreds.Revoke(nodeID)
			if active != nil {
				active.close()
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "node_id": nodeID})
			return
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
	}

	if len(parts) != 2 {
		http.NotFound(w, r)
		return
	}

	if parts[1] == "wol" {
		if r.Method != http.MethodPatch {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if role != authAdmin {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "admin authentication required"})
			return
		}
		var body struct {
			WoL *protocol.NodeWolConfig `json:"wol"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
			return
		}
		s.mu.Lock()
		n, exists := s.nodes[nodeID]
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "node not found"})
			return
		}
		if n.IsVPS {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Wake-on-LAN cannot be bound to a VPS"})
			return
		}
		if body.WoL == nil || (strings.TrimSpace(body.WoL.MAC) == "" && strings.TrimSpace(body.WoL.WakeRelayID) == "") {
			n.WoL = nil
		} else {
			mac := strings.TrimSpace(body.WoL.MAC)
			relayID := strings.TrimSpace(body.WoL.WakeRelayID)
			if mac == "" || relayID == "" {
				s.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "both MAC address and wake_relay_id must be provided to bind Wake-on-LAN"})
				return
			}
			if _, isESP := s.wakeReg.Get(relayID); !isESP {
				s.mu.Unlock()
				writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": fmt.Sprintf("wake relay %q not found", relayID)})
				return
			}
			port := body.WoL.Port
			if port <= 0 {
				port = 9
			}
			n.WoL = &protocol.NodeWolConfig{
				MAC:         mac,
				BroadcastIP: strings.TrimSpace(body.WoL.BroadcastIP),
				Port:        port,
				WakeRelayID: relayID,
			}
		}
		s.persistNodesLocked()
		cp := *n
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "node": cp})
		return
	}

	if parts[1] == "unlock-keyring" {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if role != authAdmin {
			writeJSON(w, http.StatusForbidden, protocol.UnlockKeyringResponse{OK: false, NodeID: nodeID, Error: "admin authentication required"})
			return
		}
		var req protocol.UnlockKeyringRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, protocol.UnlockKeyringResponse{OK: false, NodeID: nodeID, Error: "invalid request body"})
			return
		}
		if req.Password == "" {
			writeJSON(w, http.StatusBadRequest, protocol.UnlockKeyringResponse{OK: false, NodeID: nodeID, Error: "please enter the keyring password"})
			return
		}

		s.mu.RLock()
		_, exists := s.nodes[nodeID]
		agent := s.agents[nodeID]
		s.mu.RUnlock()

		if !exists {
			writeJSON(w, http.StatusNotFound, protocol.UnlockKeyringResponse{OK: false, NodeID: nodeID, Error: "node not found"})
			return
		}
		if agent == nil {
			writeJSON(w, http.StatusServiceUnavailable, protocol.UnlockKeyringResponse{OK: false, NodeID: nodeID, Error: "target node is offline"})
			return
		}

		res, status := s.unlockWithAgent(nodeID, agent, req.Password, 8*time.Second)
		writeJSON(w, status, res)
		return
	}

	if parts[1] == "update" {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if role != authAdmin {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "admin authentication required"})
			return
		}
		s.mu.RLock()
		_, exists := s.nodes[nodeID]
		agent := s.agents[nodeID]
		s.mu.RUnlock()
		if !exists {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "node not found"})
			return
		}
		if agent == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "target node is offline"})
			return
		}
		ack, err := s.sendAndWait(agent, protocol.ControlFrame{Type: "self-update"}, 30*time.Second)
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "node_id": nodeID, "error": err.Error()})
			return
		}
		if !ack.OK {
			msg := ack.Error
			if msg == "" {
				msg = "remote update failed"
			}
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "node_id": nodeID, "error": msg})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"node_id": nodeID,
			"updated": ack.Updated,
			"version": ack.Version,
		})
		return
	}

	if parts[1] != "power" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req protocol.PowerRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, protocol.PowerResponse{OK: false, NodeID: nodeID, Error: "invalid request body"})
		return
	}
	if req.KeyringPassword != "" && role != authAdmin {
		writeJSON(w, http.StatusForbidden, protocol.PowerResponse{OK: false, NodeID: nodeID, Error: "admin authentication required"})
		return
	}

	resp, status := s.executePowerAction(nodeID, req)
	writeJSON(w, status, resp)
}

func (s *Server) executePowerAction(nodeID string, req protocol.PowerRequest) (protocol.PowerResponse, int) {
	s.mu.RLock()
	node, exists := s.nodes[nodeID]
	var nodeCopy protocol.NodeInfo
	if exists {
		nodeCopy = *node
	}
	agent := s.agents[nodeID]
	s.mu.RUnlock()

	if exists && nodeCopy.IsVPS && (req.Action == protocol.ActionSoftSleep || req.Action == protocol.ActionHardSleep || req.Action == protocol.ActionPowerOff) {
		return protocol.PowerResponse{
			OK:     false,
			NodeID: nodeID,
			Error:  "refusing to sleep or power off a VPS / virtual machine (would make it unreachable without provider console reboot)",
		}, http.StatusBadRequest
	}

	if req.Action == protocol.ActionWake {
		if agent != nil && nodeCopy.PowerState == protocol.PowerSleeping {
			s.evictAgent(nodeID, agent, true)
			agent = nil
		}

		var softWakeErr error
		if agent != nil {
			ack, err := s.sendAndWait(agent, protocol.ControlFrame{
				Type:   "power-cmd",
				Action: string(protocol.ActionWake),
			}, s.softWakeTimeout)
			if err == nil {
				if !ack.OK {
					return protocol.PowerResponse{OK: false, NodeID: nodeID, Error: ack.Error}, http.StatusServiceUnavailable
				}
				s.updateNodePowerState(nodeID, ack.PowerState)
				resp := protocol.PowerResponse{
					OK:         true,
					NodeID:     nodeID,
					Method:     "direct-soft-wake",
					PowerState: ack.PowerState,
				}
				if req.KeyringPassword != "" {
					uRes, _ := s.unlockWithAgent(nodeID, agent, req.KeyringPassword, 8*time.Second)
					resp.KeyringUnlocked = uRes.OK
					resp.KeyringError = uRes.Error
				}
				return resp, http.StatusOK
			}
			softWakeErr = err
			s.evictAgent(nodeID, agent, false)
			agent = nil
		}

		// Target is offline, sleeping, or had a dead zombie socket: route via bound ESP32 Wake-on-LAN relay.
		mac := strings.TrimSpace(req.MAC)
		bcast := strings.TrimSpace(req.BroadcastIP)
		relayID := strings.TrimSpace(req.RelayNodeID)
		port := 9

		if exists && nodeCopy.WoL != nil {
			if mac == "" {
				mac = strings.TrimSpace(nodeCopy.WoL.MAC)
			}
			if bcast == "" {
				bcast = strings.TrimSpace(nodeCopy.WoL.BroadcastIP)
			}
			if relayID == "" {
				relayID = strings.TrimSpace(nodeCopy.WoL.WakeRelayID)
			}
			if nodeCopy.WoL.Port > 0 {
				port = nodeCopy.WoL.Port
			}
		}

		if mac == "" || relayID == "" {
			status := http.StatusBadRequest
			msg := "Wake-on-LAN is not bound for this machine (bind MAC + Wake Relay manually first)"
			if softWakeErr != nil {
				status = http.StatusServiceUnavailable
				msg = fmt.Sprintf("soft-wake failed (%v) and Wake-on-LAN is not bound", softWakeErr)
			}
			return protocol.PowerResponse{
				OK:     false,
				NodeID: nodeID,
				Error:  msg,
			}, status
		}

		s.mu.RLock()
		espRelay := s.esp32Relays[relayID]
		s.mu.RUnlock()

		if espRelay == nil {
			return protocol.PowerResponse{
				OK:     false,
				NodeID: nodeID,
				Error:  fmt.Sprintf("bound wake relay %q is currently offline", relayID),
			}, http.StatusServiceUnavailable
		}

		if req.KeyringPassword != "" {
			s.queueWakeKeyringUnlock(nodeID, req.KeyringPassword)
		}

		if err := s.sendESP32Wake(espRelay, mac, bcast, port, 5*time.Second); err != nil {
			if req.KeyringPassword != "" {
				s.clearWakeKeyringUnlock(nodeID)
			}
			return protocol.PowerResponse{
				OK:     false,
				NodeID: nodeID,
				Error:  err.Error(),
			}, http.StatusServiceUnavailable
		}
		return protocol.PowerResponse{
			OK:           true,
			NodeID:       nodeID,
			Method:       "wol-esp32-relay",
			Relays:       []string{relayID},
			UnlockQueued: req.KeyringPassword != "",
		}, http.StatusOK
	}

	if agent == nil {
		return protocol.PowerResponse{
			OK:     false,
			NodeID: nodeID,
			Error:  "target node is offline",
		}, http.StatusServiceUnavailable
	}

	ack, err := s.sendAndWait(agent, protocol.ControlFrame{
		Type:   "power-cmd",
		Action: string(req.Action),
	}, 6*time.Second)
	if err != nil {
		if req.Action == protocol.ActionHardSleep || req.Action == protocol.ActionPowerOff {
			s.evictAgent(nodeID, agent, false)
		}
		return protocol.PowerResponse{OK: false, NodeID: nodeID, Error: err.Error()}, http.StatusServiceUnavailable
	}
	if !ack.OK {
		return protocol.PowerResponse{OK: false, NodeID: nodeID, Error: ack.Error}, http.StatusServiceUnavailable
	}
	if req.Action == protocol.ActionHardSleep {
		s.evictAgent(nodeID, agent, true)
	} else if req.Action == protocol.ActionPowerOff {
		s.evictAgent(nodeID, agent, false)
	} else if ack.PowerState != "" {
		s.updateNodePowerState(nodeID, ack.PowerState)
	}
	return protocol.PowerResponse{
		OK:         true,
		NodeID:     nodeID,
		Method:     "direct-agent",
		PowerState: ack.PowerState,
	}, http.StatusOK
}

func (s *Server) selectRelayAgents(targetID string, targetInfo *protocol.NodeInfo, preferredRelay string) []*activeAgent {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if preferredRelay != "" {
		if a := s.agents[preferredRelay]; a != nil {
			return []*activeAgent{a}
		}
	}

	targetSubnets := map[string]bool{}
	if targetInfo != nil {
		for _, cidr := range targetInfo.SubnetCIDRs {
			targetSubnets[cidr] = true
		}
	}

	var sameSubnet []*activeAgent
	var allOnline []*activeAgent

	for id, a := range s.agents {
		if id == targetID {
			continue
		}
		if n, ok := s.nodes[id]; ok {
			if n.IsVPS {
				// Cloud VPS agents cannot send Layer-2 WoL Magic Packets to a home LAN.
				continue
			}
			if len(targetSubnets) > 0 {
				for _, cidr := range n.SubnetCIDRs {
					if targetSubnets[cidr] {
						sameSubnet = append(sameSubnet, a)
						break
					}
				}
			}
		}
		allOnline = append(allOnline, a)
	}

	if len(sameSubnet) > 0 {
		return sameSubnet
	}
	return allOnline
}

func (s *Server) updateNodePowerState(nodeID string, state protocol.PowerState) {
	if state == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.nodes[nodeID]; ok {
		n.PowerState = state
		n.LastSeen = time.Now().UTC()
		s.persistNodesLocked()
	}
}

func (s *Server) evictAgent(nodeID string, agent *activeAgent, sleeping bool) {
	if agent == nil {
		return
	}
	s.mu.Lock()
	if s.agents[nodeID] == agent {
		delete(s.agents, nodeID)
		if n, exists := s.nodes[nodeID]; exists {
			n.Online = false
			n.KeyringLocked = nil
			n.LastSeen = time.Now().UTC()
			if sleeping {
				n.PowerState = protocol.PowerSleeping
			} else if n.PowerState != protocol.PowerSleeping {
				n.PowerState = protocol.PowerOffline
			}
			s.persistNodesLocked()
		}
	}
	s.mu.Unlock()
	agent.close()
}

func (s *Server) queueWakeKeyringUnlock(nodeID, password string) {
	if password == "" {
		return
	}
	ttl := s.keyringUnlockTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	entry := &pendingKeyringUnlock{
		password:  password,
		expiresAt: time.Now().Add(ttl),
	}

	s.mu.Lock()
	if prev := s.pendingKeyringUnlocks[nodeID]; prev != nil {
		if prev.timer != nil {
			prev.timer.Stop()
		}
		prev.password = ""
	}
	entry.timer = time.AfterFunc(ttl, func() {
		s.expirePendingKeyringUnlock(nodeID, entry)
	})
	s.pendingKeyringUnlocks[nodeID] = entry
	s.keyringStatus[nodeID] = keyringUnlockStatus{pending: true}
	s.mu.Unlock()
}

func (s *Server) expirePendingKeyringUnlock(nodeID string, expected *pendingKeyringUnlock) {
	s.mu.Lock()
	if cur := s.pendingKeyringUnlocks[nodeID]; cur == expected {
		cur.password = ""
		delete(s.pendingKeyringUnlocks, nodeID)
		delete(s.keyringStatus, nodeID)
	}
	s.mu.Unlock()
}

func (s *Server) clearWakeKeyringUnlock(nodeID string) {
	s.mu.Lock()
	if cur := s.pendingKeyringUnlocks[nodeID]; cur != nil {
		if cur.timer != nil {
			cur.timer.Stop()
		}
		cur.password = ""
		delete(s.pendingKeyringUnlocks, nodeID)
	}
	delete(s.keyringStatus, nodeID)
	s.mu.Unlock()
}

func (s *Server) consumePendingKeyringUnlock(nodeID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.pendingKeyringUnlocks[nodeID]
	if cur == nil {
		return "", false
	}
	if cur.timer != nil {
		cur.timer.Stop()
	}
	pw := cur.password
	exp := cur.expiresAt
	cur.password = ""
	delete(s.pendingKeyringUnlocks, nodeID)
	if pw == "" || !time.Now().Before(exp) {
		delete(s.keyringStatus, nodeID)
		return "", false
	}
	return pw, true
}

func (s *Server) runAutoKeyringUnlock(nodeID string, agent *activeAgent, password string) {
	_, _ = s.unlockWithAgent(nodeID, agent, password, 10*time.Second)
}

func (s *Server) unlockWithAgent(nodeID string, agent *activeAgent, password string, timeout time.Duration) (protocol.UnlockKeyringResponse, int) {
	s.mu.Lock()
	s.keyringStatus[nodeID] = keyringUnlockStatus{pending: true}
	s.mu.Unlock()

	ack, err := s.sendAndWait(agent, protocol.ControlFrame{
		Type:     "unlock-keyring",
		Password: password,
	}, timeout)
	if err != nil {
		s.mu.Lock()
		s.keyringStatus[nodeID] = keyringUnlockStatus{pending: false, err: err.Error()}
		s.mu.Unlock()
		return protocol.UnlockKeyringResponse{
			OK:     false,
			NodeID: nodeID,
			Error:  err.Error(),
		}, http.StatusServiceUnavailable
	}

	if !ack.OK {
		errMsg := ack.Error
		if errMsg == "" {
			errMsg = "failed to unlock keyring"
		}
		s.mu.Lock()
		if n, ok := s.nodes[nodeID]; ok && ack.KeyringLocked != nil {
			kl := *ack.KeyringLocked
			n.KeyringLocked = &kl
		}
		s.keyringStatus[nodeID] = keyringUnlockStatus{pending: false, err: errMsg}
		s.mu.Unlock()
		return protocol.UnlockKeyringResponse{
			OK:            false,
			NodeID:        nodeID,
			KeyringLocked: ack.KeyringLocked,
			Error:         errMsg,
		}, http.StatusUnauthorized
	}

	locked := false
	if ack.KeyringLocked != nil {
		locked = *ack.KeyringLocked
	}
	s.mu.Lock()
	if n, ok := s.nodes[nodeID]; ok {
		kl := locked
		n.KeyringLocked = &kl
	}
	delete(s.keyringStatus, nodeID)
	s.mu.Unlock()
	return protocol.UnlockKeyringResponse{
		OK:            true,
		NodeID:        nodeID,
		KeyringLocked: &locked,
	}, http.StatusOK
}

func (s *Server) sendAndWait(agent *activeAgent, frame protocol.ControlFrame, timeout time.Duration) (protocol.ControlFrame, error) {
	reqID := newRandomID(8)
	frame.ReqID = reqID
	ch := make(chan protocol.ControlFrame, 1)

	agent.pendingMu.Lock()
	if agent.pendingReq == nil {
		agent.pendingReq = make(map[string]chan protocol.ControlFrame)
	}
	agent.pendingReq[reqID] = ch
	agent.pendingMu.Unlock()

	defer func() {
		agent.pendingMu.Lock()
		delete(agent.pendingReq, reqID)
		agent.pendingMu.Unlock()
	}()

	if err := agent.send(frame); err != nil {
		return protocol.ControlFrame{}, err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case resp := <-ch:
		return resp, nil
	case <-timer.C:
		select {
		case resp := <-ch:
			return resp, nil
		default:
		}
		return protocol.ControlFrame{}, errors.New("agent timed out acknowledging command")
	case <-agent.closed:
		select {
		case resp := <-ch:
			return resp, nil
		default:
		}
		return protocol.ControlFrame{}, errors.New("agent disconnected before acknowledging command")
	}
}

func upgradeTunnelConn(w http.ResponseWriter, r *http.Request, customProto string) (net.Conn, error) {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return ws.UpgradeServer(w, r)
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return nil, errors.New("hijacking not supported")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: " + customProto + "\r\nConnection: Upgrade\r\n\r\n")
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return wrapHijackedConn(conn, rw), nil
}

func (s *Server) handleControlTunnel(w http.ResponseWriter, r *http.Request) {
	role, boundNodeID := s.authenticateRequest(r)
	hConn, err := upgradeTunnelConn(w, r, "ssh-fleet-control")
	if err != nil {
		return
	}
	scanner := bufio.NewScanner(hConn)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	handshakeTimeout := s.agentReadTimeout
	if handshakeTimeout <= 0 || handshakeTimeout > 15*time.Second {
		handshakeTimeout = 15 * time.Second
	}
	if handshakeTimeout < 2*time.Second {
		handshakeTimeout = 2 * time.Second
	}
	_ = hConn.SetReadDeadline(time.Now().Add(handshakeTimeout))

	if !scanner.Scan() {
		_ = hConn.Close()
		return
	}

	var reg protocol.ControlFrame
	if err := json.Unmarshal(scanner.Bytes(), &reg); err != nil || reg.Type != "register" || reg.Node == nil || strings.TrimSpace(reg.Node.NodeID) == "" {
		_ = hConn.Close()
		return
	}

	regNodeID := strings.TrimSpace(reg.Node.NodeID)
	if err := ValidateNodeID(regNodeID); err != nil {
		_ = hConn.Close()
		return
	}
	if role == authNode && regNodeID != boundNodeID {
		_ = hConn.Close()
		return
	}

	now := time.Now().UTC()
	node := *reg.Node
	node.NodeID = regNodeID
	node.Online = true
	node.KeyringUnlockPending = false
	node.KeyringUnlockError = ""
	if node.PowerState == "" || node.PowerState == protocol.PowerOffline || node.PowerState == protocol.PowerSleeping {
		node.PowerState = protocol.PowerActive
	}
	node.ConnectedAt = now
	node.LastSeen = now

	agent := &activeAgent{
		nodeID:     node.NodeID,
		conn:       hConn,
		pendingReq: make(map[string]chan protocol.ControlFrame),
		closed:     make(chan struct{}),
	}

	s.mu.Lock()
	old := s.agents[node.NodeID]
	if prevNode := s.nodes[node.NodeID]; prevNode != nil {
		if prevNode.WoL != nil {
			node.WoL = prevNode.WoL
		}
		if prevNode.CustomName && strings.TrimSpace(prevNode.Name) != "" {
			node.Name = prevNode.Name
			node.CustomName = true
		}
	}
	s.agents[node.NodeID] = agent
	s.nodes[node.NodeID] = &node
	s.persistNodesLocked()
	s.mu.Unlock()

	if old != nil {
		_ = old.send(protocol.ControlFrame{
			Type:  "replaced",
			Error: "replaced by newer connection for same node_id",
		})
		old.close()
	}

	_ = agent.send(protocol.ControlFrame{Type: "register-ack", OK: true})

	if pw, ok := s.consumePendingKeyringUnlock(node.NodeID); ok {
		if node.KeyringLocked != nil && !*node.KeyringLocked {
			s.mu.Lock()
			delete(s.keyringStatus, node.NodeID)
			s.mu.Unlock()
		} else {
			go s.runAutoKeyringUnlock(node.NodeID, agent, pw)
		}
	}

	defer func() {
		agent.close()
		s.mu.Lock()
		if s.agents[node.NodeID] == agent {
			delete(s.agents, node.NodeID)
			if n, exists := s.nodes[node.NodeID]; exists {
				n.Online = false
				n.KeyringLocked = nil
				n.LastSeen = time.Now().UTC()
				if n.PowerState != protocol.PowerSleeping {
					n.PowerState = protocol.PowerOffline
				}
				s.persistNodesLocked()
			}
		}
		s.mu.Unlock()
	}()

	for {
		_ = hConn.SetReadDeadline(time.Now().Add(s.agentReadTimeout))
		if !scanner.Scan() {
			break
		}
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var frame protocol.ControlFrame
		if err := json.Unmarshal(line, &frame); err != nil {
			continue
		}

		switch frame.Type {
		case "ping":
			s.mu.Lock()
			if n, exists := s.nodes[node.NodeID]; exists {
				n.LastSeen = time.Now().UTC()
				if frame.PowerState != "" {
					n.PowerState = frame.PowerState
				}
				if frame.KeyringLocked != nil {
					kl := *frame.KeyringLocked
					n.KeyringLocked = &kl
					if !kl {
						if st, ok := s.keyringStatus[node.NodeID]; ok && !st.pending {
							delete(s.keyringStatus, node.NodeID)
						}
					}
				}
			}
			s.mu.Unlock()
			_ = agent.send(protocol.ControlFrame{Type: "pong"})
		case "state-update":
			s.mu.Lock()
			if n, exists := s.nodes[node.NodeID]; exists {
				if frame.Node != nil {
					upd := *frame.Node
					upd.NodeID = node.NodeID
					upd.Online = true
					upd.ConnectedAt = n.ConnectedAt
					upd.LastSeen = time.Now().UTC()
					upd.WoL = n.WoL
					if n.CustomName && strings.TrimSpace(n.Name) != "" {
						upd.Name = n.Name
						upd.CustomName = true
					}
					upd.KeyringUnlockPending = false
					upd.KeyringUnlockError = ""
					if upd.KeyringLocked == nil {
						upd.KeyringLocked = n.KeyringLocked
					}
					s.nodes[node.NodeID] = &upd
				} else if frame.PowerState != "" {
					n.PowerState = frame.PowerState
					n.LastSeen = time.Now().UTC()
				}
				s.persistNodesLocked()
			}
			s.mu.Unlock()
		case "power-ack", "wol-ack", "unlock-keyring-ack", "self-update-ack":
			if frame.Type == "unlock-keyring-ack" && frame.KeyringLocked != nil {
				s.mu.Lock()
				if n, exists := s.nodes[node.NodeID]; exists {
					kl := *frame.KeyringLocked
					n.KeyringLocked = &kl
				}
				s.mu.Unlock()
			}
			if frame.ReqID != "" {
				agent.pendingMu.Lock()
				ch := agent.pendingReq[frame.ReqID]
				agent.pendingMu.Unlock()
				if ch != nil {
					select {
					case ch <- frame:
					default:
					}
				}
			}
		case "stream-error":
			if frame.StreamID != "" {
				s.mu.RLock()
				ps := s.streams[frame.StreamID]
				s.mu.RUnlock()
				if ps != nil && ps.nodeID == node.NodeID {
					msg := strings.TrimSpace(frame.Error)
					if msg == "" {
						msg = "agent failed to open target stream"
					}
					select {
					case ps.errCh <- msg:
					default:
					}
				}
			}
		}
	}
}

func (s *Server) registerPendingStream(streamID, nodeID string) *pendingStream {
	ps := &pendingStream{
		nodeID: nodeID,
		ch:     make(chan net.Conn, 1),
		errCh:  make(chan string, 1),
	}
	s.mu.Lock()
	s.streams[streamID] = ps
	s.mu.Unlock()
	return ps
}

func (s *Server) cleanupPendingStream(streamID string, ps *pendingStream) {
	s.mu.Lock()
	if cur := s.streams[streamID]; cur == ps {
		delete(s.streams, streamID)
	}
	s.mu.Unlock()

	ps.mu.Lock()
	ps.closed = true
	for {
		select {
		case c := <-ps.ch:
			if c != nil {
				_ = c.Close()
			}
		default:
			ps.mu.Unlock()
			return
		}
	}
}

func (s *Server) handleAgentStream(w http.ResponseWriter, r *http.Request) {
	role, boundNodeID := s.authenticateRequest(r)
	if role == authNone {
		http.Error(w, `{"ok":false,"error":"unauthorized"}`, http.StatusUnauthorized)
		return
	}

	streamID := strings.TrimSpace(r.URL.Query().Get("stream_id"))
	if streamID == "" {
		http.Error(w, "missing stream_id", http.StatusBadRequest)
		return
	}

	s.mu.RLock()
	ps := s.streams[streamID]
	s.mu.RUnlock()
	if ps == nil {
		http.Error(w, "unknown or expired stream_id", http.StatusNotFound)
		return
	}
	if role == authNode && boundNodeID != ps.nodeID {
		http.Error(w, "forbidden: stream belongs to another node", http.StatusForbidden)
		return
	}

	wrapped, err := upgradeTunnelConn(w, r, "ssh-fleet-stream")
	if err != nil {
		return
	}
	ps.mu.Lock()
	if ps.closed {
		ps.mu.Unlock()
		_ = wrapped.Close()
		return
	}
	select {
	case ps.ch <- wrapped:
		ps.mu.Unlock()
	default:
		ps.mu.Unlock()
		_ = wrapped.Close()
	}
}

func (s *Server) handleClientProxy(w http.ResponseWriter, r *http.Request) {
	s.handleClientTunnel(w, r, protocol.ControlFrame{Type: "open-ssh-stream"}, "ssh-fleet-proxy")
}

func (s *Server) handleClientShell(w http.ResponseWriter, r *http.Request) {
	cols, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("cols")))
	rows, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("rows")))
	dir := strings.TrimSpace(r.URL.Query().Get("dir"))
	s.handleClientTunnel(w, r, protocol.ControlFrame{
		Type: "open-shell-stream",
		Cols: cols,
		Rows: rows,
		Dir:  dir,
	}, "ssh-fleet-shell")
}

func (s *Server) handleClientExec(w http.ResponseWriter, r *http.Request) {
	s.handleClientTunnel(w, r, protocol.ControlFrame{Type: "open-exec-stream"}, "ssh-fleet-exec")
}

func (s *Server) handleClientFS(w http.ResponseWriter, r *http.Request) {
	s.handleClientTunnel(w, r, protocol.ControlFrame{Type: "open-fs-stream"}, "ssh-fleet-fs")
}

type streamOpenError struct {
	status int
	msg    string
}

func (e *streamOpenError) Error() string { return e.msg }

func (s *Server) openInternalStream(ctx context.Context, nodeID string, frame protocol.ControlFrame) (net.Conn, error) {
	s.mu.RLock()
	agent := s.agents[nodeID]
	s.mu.RUnlock()
	if agent == nil {
		return nil, &streamOpenError{status: http.StatusServiceUnavailable, msg: "node is offline"}
	}

	streamID := newRandomID(12)
	ps := s.registerPendingStream(streamID, nodeID)
	defer s.cleanupPendingStream(streamID, ps)

	frame.StreamID = streamID
	if err := agent.send(frame); err != nil {
		return nil, &streamOpenError{status: http.StatusBadGateway, msg: "failed to reach agent"}
	}

	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()

	select {
	case agentConn := <-ps.ch:
		return agentConn, nil
	case errMsg := <-ps.errCh:
		return nil, &streamOpenError{status: http.StatusBadGateway, msg: errMsg}
	case <-agent.closed:
		select {
		case agentConn := <-ps.ch:
			return agentConn, nil
		case errMsg := <-ps.errCh:
			return nil, &streamOpenError{status: http.StatusBadGateway, msg: errMsg}
		default:
			return nil, &streamOpenError{status: http.StatusBadGateway, msg: "agent disconnected"}
		}
	case <-timer.C:
		return nil, &streamOpenError{status: http.StatusGatewayTimeout, msg: "agent stream timeout"}
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Server) handleClientTunnel(w http.ResponseWriter, r *http.Request, frame protocol.ControlFrame, proto string) {
	nodeID := strings.TrimSpace(r.URL.Query().Get("node_id"))
	if nodeID == "" {
		http.Error(w, "missing node_id", http.StatusBadRequest)
		return
	}
	if err := ValidateNodeID(nodeID); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	agentConn, err := s.openInternalStream(r.Context(), nodeID, frame)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return
		}
		var se *streamOpenError
		if errors.As(err, &se) {
			http.Error(w, se.msg, se.status)
			return
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}

	wrappedClient, err := upgradeTunnelConn(w, r, proto)
	if err != nil {
		_ = agentConn.Close()
		return
	}
	s.spliceTunnelConns(wrappedClient, agentConn, nodeID, "", proto)
}

func (s *Server) handleESP32WakeTunnel(w http.ResponseWriter, r *http.Request) {
	relayID := ""
	registered := false
	if rec, ok := s.wakeReg.VerifyBearer(r.Header.Get("Authorization")); ok {
		relayID = rec.ID
		registered = true
	} else if role, _ := s.authenticateRequest(r); role == authAdmin {
		relayID = "esp32-" + newRandomID(4)
	} else {
		http.Error(w, `{"ok":false,"error":"invalid wake relay credential"}`, http.StatusUnauthorized)
		return
	}

	conn, err := ws.UpgradeServer(w, r)
	if err != nil {
		return
	}
	relay := &esp32WakeRelay{
		id: relayID,
		ws: conn,
		pending: make(map[string]chan struct {
			ok  bool
			err string
		}),
		closed: make(chan struct{}),
	}

	s.mu.Lock()
	if prev := s.esp32Relays[relayID]; prev != nil {
		prev.close()
	}
	s.esp32Relays[relayID] = relay
	s.mu.Unlock()

	if registered {
		s.wakeReg.MarkSeen(relayID, "")
	}

	defer func() {
		relay.close()
		s.mu.Lock()
		if s.esp32Relays[relayID] == relay {
			delete(s.esp32Relays, relayID)
		}
		s.mu.Unlock()
		if registered {
			s.wakeReg.MarkSeen(relayID, "")
		}
	}()

	for {
		_ = conn.SetReadDeadline(time.Now().Add(s.esp32ReadTimeout))
		_, payload, rErr := conn.ReadMessage()
		if rErr != nil {
			return
		}
		var msg struct {
			T               string `json:"t"`
			FirmwareVersion string `json:"firmwareVersion,omitempty"`
			RequestID       string `json:"requestId,omitempty"`
			OK              bool   `json:"ok,omitempty"`
			Error           string `json:"error,omitempty"`
		}
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		switch msg.T {
		case "hello":
			if registered {
				s.wakeReg.MarkSeen(relayID, strings.TrimSpace(msg.FirmwareVersion))
			}
			ack, _ := json.Marshal(map[string]any{"t": "hello-ack", "agentId": relayID})
			_ = conn.WriteText(string(ack))
		case "ping":
			if registered {
				s.wakeReg.MarkSeen(relayID, "")
			}
			pong, _ := json.Marshal(map[string]any{"t": "pong", "ts": time.Now().UnixMilli()})
			_ = conn.WriteText(string(pong))
		case "wake-ack":
			relay.mu.Lock()
			ch := relay.pending[msg.RequestID]
			delete(relay.pending, msg.RequestID)
			relay.mu.Unlock()
			if ch != nil {
				ch <- struct {
					ok  bool
					err string
				}{ok: msg.OK, err: msg.Error}
			}
		}
	}
}

func (s *Server) sendESP32Wake(relay *esp32WakeRelay, mac, broadcastIP string, port int, timeout time.Duration) error {
	if port <= 0 {
		port = 9
	}
	reqID := newRandomID(8)
	ch := make(chan struct {
		ok  bool
		err string
	}, 1)

	relay.mu.Lock()
	relay.pending[reqID] = ch
	relay.mu.Unlock()

	defer func() {
		relay.mu.Lock()
		delete(relay.pending, reqID)
		relay.mu.Unlock()
	}()

	payload := map[string]any{
		"t":         "wake",
		"requestId": reqID,
		"mac":       mac,
		"port":      port,
	}
	if broadcastIP != "" {
		payload["broadcastIp"] = broadcastIP
	}
	b, _ := json.Marshal(payload)
	if err := relay.ws.WriteText(string(b)); err != nil {
		return err
	}

	select {
	case res := <-ch:
		if !res.ok {
			if res.err == "" {
				return errors.New("esp32 wake failed")
			}
			return errors.New(res.err)
		}
		return nil
	case <-time.After(timeout):
		return errors.New("esp32 wake relay timed out")
	case <-relay.closed:
		return errors.New("esp32 wake relay disconnected")
	}
}

func (s *Server) spliceTunnelConns(clientConn, agentConn net.Conn, nodeID, streamID, proto string) {
	stopKeepalive := make(chan struct{})
	keepaliveDone := make(chan struct{})
	if agentWS, ok := agentConn.(*ws.Conn); ok && s.streamPingInterval > 0 {
		go func() {
			defer close(keepaliveDone)
			ticker := time.NewTicker(s.streamPingInterval)
			defer ticker.Stop()
			closeBoth := func(reason string) {
				if clientWS, ok := clientConn.(*ws.Conn); ok {
					_ = clientWS.CloseWriteWithCode(1011, reason)
					_ = clientWS.SetReadDeadline(time.Now().Add(2 * time.Second))
				} else {
					_ = clientConn.Close()
				}
				_ = agentWS.Close()
			}
			for {
				select {
				case <-stopKeepalive:
					return
				case <-ticker.C:
					if s.streamReadTimeout > 0 && time.Since(agentWS.LastReadTime()) > s.streamReadTimeout {
						fmt.Fprintf(os.Stderr, "[sf-hub] tunnel %s (node=%s, stream=%s) agent unresponsive for >%s, closing\n",
							proto, nodeID, streamID, s.streamReadTimeout)
						closeBoth("agent stream unresponsive")
						return
					}
					if pErr := agentWS.WritePing([]byte("sf-hb")); pErr != nil {
						if !errors.Is(pErr, net.ErrClosed) {
							fmt.Fprintf(os.Stderr, "[sf-hub] tunnel %s (node=%s, stream=%s) ping failed: %v\n",
								proto, nodeID, streamID, pErr)
							closeBoth("agent stream ping failed")
						}
						return
					}
				}
			}
		}()
	} else {
		close(keepaliveDone)
	}

	spliceConns(clientConn, agentConn)
	close(stopKeepalive)
	<-keepaliveDone
}

func spliceConns(a, b net.Conn) {
	var wg sync.WaitGroup
	var peerCleanEOF atomic.Bool
	wg.Add(2)
	copyOne := func(dst, src net.Conn) {
		defer wg.Done()
		_, copyErr := io.Copy(dst, src)
		if copyErr == nil {
			peerCleanEOF.Store(true)
			if tc, ok := dst.(interface{ CloseWrite() error }); ok {
				_ = tc.CloseWrite()
				if _, isWS := dst.(*ws.Conn); isWS {
					_ = dst.SetReadDeadline(time.Now().Add(2 * time.Second))
				}
			} else {
				_ = dst.Close()
			}
			return
		}
		if !peerCleanEOF.Load() && !errors.Is(copyErr, net.ErrClosed) && !errors.Is(copyErr, os.ErrDeadlineExceeded) {
			if dstWS, ok := dst.(*ws.Conn); ok {
				_ = dstWS.CloseWriteWithCode(1011, "upstream stream error")
				_ = dst.SetReadDeadline(time.Now().Add(2 * time.Second))
				return
			}
		}
		if tc, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
			if _, isWS := dst.(*ws.Conn); isWS {
				_ = dst.SetReadDeadline(time.Now().Add(2 * time.Second))
			}
		} else {
			_ = dst.Close()
		}
	}
	go copyOne(a, b)
	go copyOne(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func newRandomID(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
