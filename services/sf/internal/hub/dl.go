package hub

import (
	"embed"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"ssh-fleet/internal/version"
)

//go:embed scripts/install.sh scripts/install.ps1
var embeddedScripts embed.FS

var allowedReleaseAssets = map[string]bool{
	"sf-linux-amd64":       true,
	"sf-linux-arm64":       true,
	"sf-darwin-amd64":      true,
	"sf-darwin-arm64":      true,
	"sf-windows-amd64.exe": true,
}

func (s *Server) hasReleaseArtifacts() bool {
	if s.releasesDir == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(s.releasesDir, "SHA256SUMS.txt"))
	return err == nil && !info.IsDir()
}

func (s *Server) currentReleaseVersion() string {
	if s.releasesDir != "" {
		if b, err := os.ReadFile(filepath.Join(s.releasesDir, "VERSION")); err == nil {
			if v := strings.TrimSpace(string(b)); v != "" {
				return v
			}
		}
	}
	return version.Version
}

func (s *Server) authenticateDownload(r *http.Request) bool {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	const prefix = "Bearer "
	if strings.HasPrefix(auth, prefix) {
		got := strings.TrimPrefix(auth, prefix)
		if role, _ := s.classifyToken(got); role == authAdmin || role == authNode {
			return true
		}
		if s.joinTokens.Verify(got) {
			return true
		}
	}
	role, _ := s.authenticateRequest(r)
	return role == authAdmin
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.authenticateDownload(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	name := strings.TrimPrefix(r.URL.Path, "/dl/")
	if name == "" || strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		http.NotFound(w, r)
		return
	}

	switch name {
	case "install.sh":
		b, err := embeddedScripts.ReadFile("scripts/install.sh")
		if err != nil {
			http.Error(w, "script missing", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/x-shellscript; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(b)
		}
		return
	case "install.ps1":
		b, err := embeddedScripts.ReadFile("scripts/install.ps1")
		if err != nil {
			http.Error(w, "script missing", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(b)
		}
		return
	case "version":
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"version": s.currentReleaseVersion(),
		})
		return
	case "SHA256SUMS.txt":
		if s.releasesDir == "" {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "releases directory not configured"})
			return
		}
		p := filepath.Join(s.releasesDir, "SHA256SUMS.txt")
		f, err := os.Open(p)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "SHA256SUMS.txt not found (run pnpm build:sf)"})
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || st.IsDir() {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "SHA256SUMS.txt not found"})
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		http.ServeContent(w, r, "SHA256SUMS.txt", st.ModTime(), f)
		return
	}

	if !allowedReleaseAssets[name] {
		http.NotFound(w, r)
		return
	}
	if s.releasesDir == "" {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "releases directory not configured"})
		return
	}
	p := filepath.Join(s.releasesDir, name)
	f, err := os.Open(p)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "release asset not found (run pnpm build:sf)"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "release asset not found"})
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, name, st.ModTime(), f)
}
