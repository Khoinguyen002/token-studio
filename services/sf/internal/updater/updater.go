package updater

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const defaultMinBinarySize = 1024

type Options struct {
	HubURL          string
	Token           string
	CFClientID      string
	CFClientSecret  string
	CurrentVersion  string
	TargetPath      string
	Force           bool
	RequireChecksum bool
	HTTPClient      *http.Client
}

type Result struct {
	CurrentVersion string `json:"current_version"`
	LatestVersion  string `json:"latest_version"`
	Updated        bool   `json:"updated"`
	BinaryPath     string `json:"binary_path,omitempty"`
}

func parseSemver(v string) ([3]int, bool) {
	var out [3]int
	s := strings.TrimSpace(v)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	if s == "" {
		return out, false
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i := 0; i < 3; i++ {
		if parts[i] == "" {
			return out, false
		}
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// CompareSemver compares two vX.Y.Z strings, returning 1 if a > b, -1 if a < b,
// and 0 if equal or if either version is non-semver (such as "dev").
func CompareSemver(a, b string) int {
	pa, okA := parseSemver(a)
	pb, okB := parseSemver(b)
	if !okA || !okB {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa[i] > pb[i] {
			return 1
		}
		if pa[i] < pb[i] {
			return -1
		}
	}
	return 0
}

func AssetName(goos, goarch string) (string, error) {
	switch goos {
	case "linux", "darwin":
		if goarch == "amd64" || goarch == "arm64" {
			return fmt.Sprintf("sf-%s-%s", goos, goarch), nil
		}
	case "windows":
		if goarch == "amd64" {
			return "sf-windows-amd64.exe", nil
		}
	}
	return "", fmt.Errorf("unsupported platform %s/%s", goos, goarch)
}

func applyDownloadHeaders(req *http.Request, opts Options) {
	if tok := strings.TrimSpace(opts.Token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if id := strings.TrimSpace(opts.CFClientID); id != "" {
		req.Header.Set("CF-Access-Client-Id", id)
	}
	if sec := strings.TrimSpace(opts.CFClientSecret); sec != "" {
		req.Header.Set("CF-Access-Client-Secret", sec)
	}
}

func FetchLatestTag(ctx context.Context, opts Options) (string, error) {
	return fetchLatestTag(ctx, opts, opts.HTTPClient)
}

func fetchLatestTag(ctx context.Context, opts Options, baseClient *http.Client) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(opts.HubURL), "/")
	if base == "" {
		return "", errors.New("hub url is required to check version")
	}

	client := baseClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/dl/version", nil)
	if err != nil {
		return "", err
	}
	applyDownloadHeaders(req, opts)

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("version check failed: HTTP %s", resp.Status)
	}
	var payload struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
		Error   string `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&payload); err != nil {
		return "", fmt.Errorf("invalid /dl/version response: %w", err)
	}
	tag := strings.TrimSpace(payload.Version)
	if tag == "" {
		return "", errors.New("empty version returned by hub")
	}
	return tag, nil
}

func ParseChecksumFile(content, assetName string) (string, bool) {
	for _, line := range strings.Split(content, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 2 {
			continue
		}
		sum := strings.ToLower(fields[0])
		name := strings.TrimPrefix(fields[1], "*")
		if len(sum) != 64 {
			continue
		}
		if name == assetName || filepath.Base(name) == assetName {
			return sum, true
		}
	}
	return "", false
}

func resolveTargetPath(targetPath string) (string, error) {
	if strings.TrimSpace(targetPath) != "" {
		return targetPath, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, rErr := filepath.EvalSymlinks(exe); rErr == nil && resolved != "" {
		return resolved, nil
	}
	return exe, nil
}

func CheckAndApply(ctx context.Context, opts Options) (Result, error) {
	targetPath, err := resolveTargetPath(opts.TargetPath)
	if err != nil {
		return Result{}, err
	}
	baseURL := strings.TrimRight(strings.TrimSpace(opts.HubURL), "/")
	if baseURL == "" {
		return Result{CurrentVersion: opts.CurrentVersion, BinaryPath: targetPath}, errors.New("hub url is required for update")
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}

	latestTag, err := fetchLatestTag(ctx, opts, client)
	if err != nil {
		return Result{CurrentVersion: opts.CurrentVersion, BinaryPath: targetPath}, err
	}

	if !opts.Force && CompareSemver(latestTag, opts.CurrentVersion) <= 0 {
		return Result{
			CurrentVersion: opts.CurrentVersion,
			LatestVersion:  latestTag,
			Updated:        false,
			BinaryPath:     targetPath,
		}, nil
	}

	asset, err := AssetName(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return Result{CurrentVersion: opts.CurrentVersion, LatestVersion: latestTag}, err
	}

	binURL := fmt.Sprintf("%s/dl/%s", baseURL, asset)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, binURL, nil)
	if err != nil {
		return Result{}, err
	}
	applyDownloadHeaders(req, opts)
	resp, err := client.Do(req)
	if err != nil {
		return Result{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf("download %s failed: HTTP %s", asset, resp.Status)
	}

	dir := filepath.Dir(targetPath)
	tmpFile, err := os.CreateTemp(dir, ".sf-update-*")
	if err != nil {
		return Result{}, err
	}
	tmpName := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpName)
	}

	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(resp.Body, 128*1024*1024))
	closeErr := tmpFile.Close()
	if copyErr != nil {
		cleanupTmp()
		return Result{}, copyErr
	}
	if closeErr != nil {
		cleanupTmp()
		return Result{}, closeErr
	}
	if written < defaultMinBinarySize {
		cleanupTmp()
		return Result{}, fmt.Errorf("downloaded binary %s unexpectedly small (%d bytes)", asset, written)
	}
	gotSum := hex.EncodeToString(hasher.Sum(nil))

	sumURL := fmt.Sprintf("%s/dl/SHA256SUMS.txt", baseURL)
	sumReq, err := http.NewRequestWithContext(ctx, http.MethodGet, sumURL, nil)
	if err != nil {
		cleanupTmp()
		return Result{}, err
	}
	applyDownloadHeaders(sumReq, opts)
	sumResp, err := client.Do(sumReq)
	if err != nil {
		cleanupTmp()
		return Result{}, err
	}
	sumBody, sumReadErr := io.ReadAll(io.LimitReader(sumResp.Body, 1024*1024))
	_ = sumResp.Body.Close()

	switch sumResp.StatusCode {
	case http.StatusOK:
		if sumReadErr != nil {
			cleanupTmp()
			return Result{}, sumReadErr
		}
		wantSum, found := ParseChecksumFile(string(sumBody), asset)
		if !found {
			cleanupTmp()
			return Result{}, fmt.Errorf("checksum entry for %s missing from SHA256SUMS.txt", asset)
		}
		if subtle.ConstantTimeCompare([]byte(gotSum), []byte(wantSum)) != 1 {
			cleanupTmp()
			return Result{}, fmt.Errorf("checksum mismatch for %s (got %s, want %s)", asset, gotSum, wantSum)
		}
	case http.StatusNotFound:
		if opts.RequireChecksum {
			cleanupTmp()
			return Result{}, errors.New("SHA256SUMS.txt not found on hub (refusing unverified binary)")
		}
	default:
		cleanupTmp()
		return Result{}, fmt.Errorf("failed fetching SHA256SUMS.txt: HTTP %s", sumResp.Status)
	}

	if err := replaceBinary(tmpName, targetPath); err != nil {
		_ = os.Remove(tmpName)
		return Result{}, err
	}

	return Result{
		CurrentVersion: opts.CurrentVersion,
		LatestVersion:  latestTag,
		Updated:        true,
		BinaryPath:     targetPath,
	}, nil
}

func replaceBinary(tmpPath, targetPath string) error {
	if runtime.GOOS == "windows" {
		oldPath := targetPath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(targetPath, oldPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		if err := os.Rename(tmpPath, targetPath); err != nil {
			_ = os.Rename(oldPath, targetPath)
			return err
		}
		_ = os.Remove(oldPath)
		return nil
	}
	if err := os.Chmod(tmpPath, 0755); err != nil {
		return err
	}
	return os.Rename(tmpPath, targetPath)
}

// StartAutoLoop periodically checks the configured Hub `/dl/*` endpoints for a
// newer version and atomically replaces and re-execs the running binary.
// No-op for "dev" builds or when Hub credentials are incomplete.
func StartAutoLoop(ctx context.Context, opts Options, interval, initialDelay time.Duration, onBeforeRestart func()) {
	if opts.CurrentVersion == "" || opts.CurrentVersion == "dev" ||
		strings.TrimSpace(opts.HubURL) == "" || strings.TrimSpace(opts.Token) == "" {
		return
	}
	if initialDelay <= 0 {
		initialDelay = 1 * time.Minute
	}
	if interval <= 0 {
		interval = 30 * time.Minute
	}

	runOnce := func() bool {
		runCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		res, err := CheckAndApply(runCtx, opts)
		cancel()
		if err != nil || !res.Updated {
			return false
		}
		if onBeforeRestart != nil {
			onBeforeRestart()
		}
		_ = ReExec(res.BinaryPath)
		return true
	}

	select {
	case <-ctx.Done():
		return
	case <-time.After(initialDelay):
	}
	if runOnce() {
		return
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if runOnce() {
				return
			}
		}
	}
}
