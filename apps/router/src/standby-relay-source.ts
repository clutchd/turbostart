// Embedded copy of apps/router/relay/guest.go for Cloudflare Worker deployment (verified by standby.test.ts).
export const STANDBY_RELAY_GO = `// Pure-stdlib Go multiplexed standby relay + scheduled-sleep keeper for Fly Sprites 2.
// Replaces both Bun idle-relay.js and Python scheduled-sleep.py with one ~4 MB RSS binary,
// multiplexing all client sessions over a single WebSocket tunnel (/mux) and dialing T3
// directly on 127.0.0.1:3774 (eliminating an extra loopback proxy hop through host-proxy).
package main

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	wsGUID            = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	maxFrameBytes     = 16 * 1024 * 1024
	maxPendingFrames  = 256
	maxPendingBytes   = 4 * 1024 * 1024
	maxOutQueue       = 128
	maxOutBytes       = 4 * 1024 * 1024
	wsWriteTimeout    = 5 * time.Second
	maxSessions       = 64
	maxDetachedAge    = 12 * time.Hour
	keepaliveInterval = 15 * time.Second
)

const t3BusySQL = \`SELECT 1 WHERE
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('preparing','starting','running'))
  OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS t,
      json_each(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END, '$.pullRequests') AS pr
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND pr.type='object'
      AND json_type(pr.value,'$.watch')='object'
      AND json_extract(pr.value,'$.source') IS NOT 'stack-dismissed'
      AND IFNULL(json_extract(pr.value,'$.watch.checksPending'),1)=1
  )
  OR EXISTS (SELECT 1 FROM workflow_runs WHERE ended_at IS NULL AND status IN ('running','starting','queued'))
  OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE last_run_status='running')
  OR EXISTS (SELECT 1 FROM scheduled_task_webhook_pending WHERE state IN ('dispatching','running'))\`

var ignoreComms = map[string]struct{}{
	"systemd":         {},
	"systemd-journal": {},
	"systemd-logind":  {},
	"dbus-daemon":     {},
	"t3-resource-mon": {},
	"keepalive.py":    {},
	"host-proxy":      {},
	"idle-relay":      {},
	"sqlite3":         {},
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func isHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func validTenantHost(raw, baseDomain string) string {
	h := strings.ToLower(strings.TrimSpace(raw))
	suffix := "." + strings.ToLower(strings.TrimSpace(baseDomain))
	if !strings.HasSuffix(h, suffix) {
		return ""
	}
	label := strings.TrimSuffix(h, suffix)
	if len(label) < 1 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
		return ""
	}
	for i := 0; i < len(label); i++ {
		c := label[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return ""
		}
	}
	return h
}

func validClientIP(raw string) string {
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return addr.Unmap().String()
}

func validCFRay(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 4 || len(s) > 64 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-') {
			return ""
		}
	}
	return s
}

func setTCPNoDelay(c net.Conn) {
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
}

type secretStore struct {
	mu        sync.RWMutex
	path      string
	secret    string
	modTime   time.Time
	checkedAt time.Time
}

func (s *secretStore) load(force bool) string {
	if s.path == "" {
		return ""
	}
	s.mu.RLock()
	if !force && s.secret != "" && time.Since(s.checkedAt) < 5*time.Second {
		v := s.secret
		s.mu.RUnlock()
		return v
	}
	s.mu.RUnlock()

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if !force && s.secret != "" && now.Sub(s.checkedAt) < 5*time.Second {
		return s.secret
	}
	info, err := os.Stat(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			s.secret = ""
			s.modTime = time.Time{}
			s.checkedAt = now
		}
		return s.secret
	}
	if force || s.secret == "" || !info.ModTime().Equal(s.modTime) {
		if raw, readErr := os.ReadFile(s.path); readErr == nil {
			s.secret = strings.TrimSpace(string(raw))
			s.modTime = info.ModTime()
		}
	}
	s.checkedAt = now
	return s.secret
}

func (s *secretStore) verify(presented string) bool {
	secret := s.load(false)
	offered := strings.TrimSpace(presented)
	return len(secret) >= 32 && len(secret) == len(offered) &&
		subtle.ConstantTimeCompare([]byte(secret), []byte(offered)) == 1
}

// --- Minimal RFC 6455 WebSocket ---

const (
	opCont   = 0x0
	opText   = 0x1
	opBinary = 0x2
	opClose  = 0x8
	opPing   = 0x9
	opPong   = 0xA
)

type wsConn struct {
	conn         net.Conn
	br           *bufio.Reader
	client       bool
	writeTimeout time.Duration
	wmu          sync.Mutex
	closed       bool
}

func wsAccept(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

func headerContainsToken(h http.Header, key, token string) bool {
	for _, val := range h.Values(key) {
		for _, part := range strings.Split(val, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func upgradeWS(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if !headerContainsToken(r.Header, "Upgrade", "websocket") ||
		!headerContainsToken(r.Header, "Connection", "upgrade") {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return nil, errors.New("not a websocket upgrade")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing websocket key", http.StatusBadRequest)
		return nil, errors.New("missing websocket key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return nil, errors.New("hijack unsupported")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	setTCPNoDelay(conn)
	resp := "HTTP/1.1 101 Switching Protocols\\r\\n" +
		"Upgrade: websocket\\r\\n" +
		"Connection: Upgrade\\r\\n" +
		"Sec-WebSocket-Accept: " + wsAccept(key) + "\\r\\n\\r\\n"
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return &wsConn{conn: conn, br: rw.Reader, client: false, writeTimeout: wsWriteTimeout}, nil
}

func dialWS(ctx context.Context, addr, pathWithQuery, hostHeader string, headers map[string]string) (*wsConn, int, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, 502, err
	}
	setTCPNoDelay(conn)
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = conn.Close()
		return nil, 500, err
	}
	wsKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	var sb strings.Builder
	sb.WriteString("GET ")
	sb.WriteString(pathWithQuery)
	sb.WriteString(" HTTP/1.1\\r\\nHost: ")
	sb.WriteString(hostHeader)
	sb.WriteString("\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: ")
	sb.WriteString(wsKey)
	sb.WriteString("\\r\\nSec-WebSocket-Version: 13\\r\\n")
	for k, v := range headers {
		if strings.ContainsAny(k, "\\r\\n:") || strings.ContainsAny(v, "\\r\\n") {
			continue
		}
		sb.WriteString(k)
		sb.WriteString(": ")
		sb.WriteString(v)
		sb.WriteString("\\r\\n")
	}
	sb.WriteString("\\r\\n")

	if _, err := io.WriteString(conn, sb.String()); err != nil {
		_ = conn.Close()
		return nil, 502, err
	}

	br := bufio.NewReaderSize(conn, 16*1024)
	dummyReq, _ := http.NewRequest("GET", "http://"+hostHeader+pathWithQuery, nil)
	resp, err := http.ReadResponse(br, dummyReq)
	if err != nil {
		_ = conn.Close()
		return nil, 502, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, resp.StatusCode, fmt.Errorf("upstream status %d", resp.StatusCode)
	}
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != wsAccept(wsKey) {
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, 502, errors.New("invalid Sec-WebSocket-Accept")
	}
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{conn: conn, br: br, client: true, writeTimeout: wsWriteTimeout}, 101, nil
}

func (ws *wsConn) writeFrame(opcode byte, payload []byte) error {
	ws.wmu.Lock()
	defer ws.wmu.Unlock()
	if ws.closed {
		return net.ErrClosed
	}
	if ws.writeTimeout > 0 {
		_ = ws.conn.SetWriteDeadline(time.Now().Add(ws.writeTimeout))
	}
	n := len(payload)
	var hdr [14]byte
	hdr[0] = 0x80 | (opcode & 0x0F)
	hlen := 2
	maskBit := byte(0)
	if ws.client {
		maskBit = 0x80
	}
	switch {
	case n < 126:
		hdr[1] = maskBit | byte(n)
	case n <= 65535:
		hdr[1] = maskBit | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hlen = 4
	default:
		hdr[1] = maskBit | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hlen = 10
	}

	if ws.client {
		var mask [4]byte
		_, _ = rand.Read(mask[:])
		copy(hdr[hlen:hlen+4], mask[:])
		hlen += 4
		masked := make([]byte, n)
		for i := 0; i < n; i++ {
			masked[i] = payload[i] ^ mask[i&3]
		}
		bufs := net.Buffers{hdr[:hlen], masked}
		_, err := bufs.WriteTo(ws.conn)
		return err
	}

	bufs := net.Buffers{hdr[:hlen], payload}
	_, err := bufs.WriteTo(ws.conn)
	return err
}

func (ws *wsConn) closeWith(code uint16, reason string) {
	ws.wmu.Lock()
	already := ws.closed
	ws.closed = true
	ws.wmu.Unlock()
	if !already {
		payload := make([]byte, 2+len(reason))
		binary.BigEndian.PutUint16(payload[:2], code)
		copy(payload[2:], reason)
		// Best-effort close frame before tearing down socket.
		var hdr [14]byte
		hdr[0] = 0x80 | opClose
		hlen := 2
		if ws.client {
			hdr[1] = 0x80 | byte(len(payload))
			var mask [4]byte
			_, _ = rand.Read(mask[:])
			copy(hdr[2:6], mask[:])
			hlen = 6
			for i := range payload {
				payload[i] ^= mask[i&3]
			}
		} else {
			hdr[1] = byte(len(payload))
		}
		_ = ws.conn.SetWriteDeadline(time.Now().Add(250 * time.Millisecond))
		bufs := net.Buffers{hdr[:hlen], payload}
		_, _ = bufs.WriteTo(ws.conn)
	}
	_ = ws.conn.Close()
}

func (ws *wsConn) readMessage() (byte, []byte, error) {
	var msgOp byte
	var acc []byte
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(ws.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		rsv := hdr[0] & 0x70
		opcode := hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		length := int64(hdr[1] & 0x7F)
		if rsv != 0 || (!ws.client && !masked) || (ws.client && masked) {
			ws.closeWith(1002, "protocol error")
			return 0, nil, errors.New("websocket protocol error")
		}
		if opcode >= 0x8 && (!fin || length > 125) {
			ws.closeWith(1002, "protocol error")
			return 0, nil, errors.New("invalid websocket control frame")
		}
		switch opcode {
		case opCont, opText, opBinary, opClose, opPing, opPong:
		default:
			ws.closeWith(1002, "protocol error")
			return 0, nil, fmt.Errorf("unsupported opcode %d", opcode)
		}
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(ws.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = int64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(ws.br, ext[:]); err != nil {
				return 0, nil, err
			}
			u := binary.BigEndian.Uint64(ext[:])
			if u > maxFrameBytes {
				return 0, nil, errors.New("frame too large")
			}
			length = int64(u)
		}
		if length > maxFrameBytes || int64(len(acc))+length > maxFrameBytes {
			return 0, nil, errors.New("message exceeds limit")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(ws.br, mask[:]); err != nil {
				return 0, nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(ws.br, payload); err != nil {
				return 0, nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= mask[i&3]
				}
			}
		}

		// Control frames may be interleaved inside fragmented messages.
		switch opcode {
		case opPing:
			_ = ws.writeFrame(opPong, payload)
			continue
		case opPong:
			continue
		case opClose:
			return opClose, payload, io.EOF
		case opText, opBinary:
			if msgOp != 0 {
				return 0, nil, errors.New("unexpected data opcode during continuation")
			}
			msgOp = opcode
			if fin {
				return msgOp, payload, nil
			}
			acc = append(acc, payload...)
		case opCont:
			if msgOp == 0 {
				return 0, nil, errors.New("unexpected continuation frame")
			}
			acc = append(acc, payload...)
			if fin {
				return msgOp, acc, nil
			}
		default:
			return 0, nil, fmt.Errorf("unsupported opcode %d", opcode)
		}
	}
}

// --- SQLite work-state checker & sleep keeper ---

type workChecker struct {
	dbPath string
}

func (wc *workChecker) readState(now int64) (busy bool, due *int64, err error) {
	if _, statErr := os.Stat(wc.dbPath); statErr != nil {
		if os.IsNotExist(statErr) {
			return false, nil, nil
		}
		return true, nil, statErr
	}
	query := fmt.Sprintf(
		\`SELECT COALESCE((%s), 0),
		        COALESCE((SELECT MIN(CAST(strftime('%%s', next_run_at) AS INTEGER))
		          FROM scheduled_tasks
		          WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
		            AND CAST(strftime('%%s', next_run_at) AS INTEGER) >= %d), ''),
		        COALESCE((SELECT MIN(due_at)
		          FROM scheduled_task_webhook_pending
		          WHERE state = 'pending' AND due_at >= %d), '');\`,
		t3BusySQL, now-600, (now-600)*1000,
	)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sqlite3", "-readonly", "-separator", "|", "-cmd", ".timeout 1000", wc.dbPath, query)
	out, runErr := cmd.Output()
	if runErr != nil {
		return true, nil, runErr
	}
	parts := strings.Split(strings.TrimSpace(string(out)), "|")
	if len(parts) < 3 {
		return true, nil, errors.New("unexpected sqlite3 output")
	}
	busy = parts[0] == "1"
	var best *int64
	if parts[1] != "" {
		if v, parseErr := strconv.ParseInt(parts[1], 10, 64); parseErr == nil {
			best = &v
		}
	}
	if parts[2] != "" {
		if ms, parseErr := strconv.ParseInt(parts[2], 10, 64); parseErr == nil {
			sec := ms / 1000
			if best == nil || sec < *best {
				best = &sec
			}
		}
	}
	return busy, best, nil
}

func (wc *workChecker) isBusy() bool {
	now := time.Now().Unix()
	busy, due, err := wc.readState(now)
	if err != nil {
		return true
	}
	if busy {
		return true
	}
	if due != nil && *due >= now-600 && *due <= now+105 {
		return true
	}
	return false
}

type procKey struct {
	pid       string
	startTime string
}

func sampleProcessTicks() map[procKey]uint64 {
	out := make(map[procKey]uint64)
	myPID := strconv.Itoa(os.Getpid())
	myUID := uint32(os.Getuid())
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return out
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == myPID || len(name) == 0 || name[0] < '0' || name[0] > '9' {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid != myUID {
			continue
		}
		rawBytes, err := os.ReadFile(filepath.Join("/proc", name, "stat"))
		if err != nil {
			continue
		}
		raw := string(rawBytes)
		lp := strings.IndexByte(raw, '(')
		rp := strings.LastIndexByte(raw, ')')
		if lp < 0 || rp <= lp || rp+2 >= len(raw) {
			continue
		}
		comm := raw[lp+1 : rp]
		if _, skip := ignoreComms[comm]; skip {
			continue
		}
		fields := strings.Fields(raw[rp+2:])
		if len(fields) < 20 {
			continue
		}
		utime, err1 := strconv.ParseUint(fields[11], 10, 64)
		stime, err2 := strconv.ParseUint(fields[12], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		out[procKey{pid: name, startTime: fields[19]}] = utime + stime
	}
	return out
}

func findSpriteEnv() string {
	if p, err := exec.LookPath("sprite-env"); err == nil {
		return p
	}
	return "/.sprite/bin/sprite-env"
}

func keepAwake(spriteEnv string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, spriteEnv, "keep-awake", "--for", "45s").Run()
}

func publishWake(secrets *secretStore, handle, domain string, due *int64, now int64) bool {
	secret := secrets.load(false)
	if len(secret) < 32 {
		return false
	}
	var dueVal int64
	if due != nil {
		dueVal = *due
	}
	msg := fmt.Sprintf("%s %d %d", handle, now, dueVal)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("wake-v1 " + msg))
	sig := hex.EncodeToString(mac.Sum(nil))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api."+domain+"/api/hosting/next-wake", nil)
	if err != nil {
		return false
	}
	req.Header.Set("X-Turbostart-Wake", msg+" "+sig)
	client := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusNoContent
}

func runKeepaliveLoop(ctx context.Context, wc *workChecker, secrets *secretStore, handle, domain string) {
	spriteEnv := findSpriteEnv()
	const unknownVal int64 = -1
	published := unknownVal
	attempted := unknownVal
	var retryAt int64
	backoff := int64(keepaliveInterval / time.Second)
	prevTicks := sampleProcessTicks()
	var lastWarn int64
	// 5% of one CPU core over 15s (assuming standard Linux USER_HZ=100 -> 75 ticks).
	const cpuThreshold uint64 = 75

	ticker := time.NewTicker(keepaliveInterval)
	defer ticker.Stop()

	tick := func() {
		now := time.Now().Unix()
		busy, due, err := wc.readState(now)
		currTicks := sampleProcessTicks()
		building := false
		for k, v := range currTicks {
			if prev, ok := prevTicks[k]; ok && v >= prev && v-prev >= cpuThreshold {
				building = true
				break
			}
		}
		prevTicks = currTicks

		if err != nil {
			if now-lastWarn >= 300 {
				fmt.Fprintf(os.Stderr, "idle-relay: could not verify agent activity: %v\\n", err)
				lastWarn = now
			}
			if _, statErr := os.Stat(wc.dbPath); statErr == nil {
				_ = keepAwake(spriteEnv)
			}
			return
		}

		dueNum := int64(0)
		if due != nil {
			dueNum = *due
		}
		if busy || building || (due != nil && *due >= now-600 && *due <= now+105) {
			_ = keepAwake(spriteEnv)
		}

		if handle != "" && domain != "" && dueNum != published {
			if dueNum != attempted {
				backoff = int64(keepaliveInterval / time.Second)
				retryAt = 0
			}
			if now >= retryAt {
				published = unknownVal
				attempted = dueNum
				retryAt = now + backoff
				backoff *= 2
				if backoff > 300 {
					backoff = 300
				}
				if publishWake(secrets, handle, domain, due, now) {
					published = dueNum
				} else if now-lastWarn >= 300 {
					fmt.Fprintln(os.Stderr, "idle-relay: schedule wake report not acknowledged")
					lastWarn = now
				}
			}
			if published == unknownVal && due != nil {
				_ = keepAwake(spriteEnv)
			}
		}
	}

	tick()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			tick()
		}
	}
}

// --- Multiplexed Session Hub ---

type pendingFrame struct {
	op   byte
	data []byte
}

type tenantSession struct {
	id       string
	t3       *wsConn
	out      chan pendingFrame
	outBytes int
	detached time.Time
	pending  []pendingFrame
	bytes    int
	closed   bool
}

type controlIn struct {
	T  string            \`json:"t"\`
	ID string            \`json:"id,omitempty"\`
	Q  string            \`json:"q,omitempty"\`
	H  map[string]string \`json:"h,omitempty"\`
}

type controlOut struct {
	T    string   \`json:"t"\`
	ID   string   \`json:"id,omitempty"\`
	IDs  []string \`json:"ids,omitempty"\`
	Gone []string \`json:"gone,omitempty"\`
	Code int      \`json:"code,omitempty"\`
}

type relayHub struct {
	outMu      sync.Mutex // Lock ordering: always acquire outMu before mu.
	mu         sync.Mutex
	sessions   map[string]*tenantSession
	mux        *wsConn
	muxHost    string
	t3Addr     string
	baseDomain string
	wc         *workChecker
}

func (h *relayHub) sendControl(conn *wsConn, msg controlOut) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	buf := make([]byte, 1+len(raw))
	buf[0] = 'C'
	copy(buf[1:], raw)
	return conn.writeFrame(opText, buf)
}

func (h *relayHub) sendData(conn *wsConn, id string, op byte, data []byte) error {
	if op == opBinary {
		buf := make([]byte, 64+len(data))
		copy(buf[:64], id)
		copy(buf[64:], data)
		return conn.writeFrame(opBinary, buf)
	}
	buf := make([]byte, 1+64+1+len(data))
	buf[0] = 'D'
	copy(buf[1:65], id)
	buf[65] = ':'
	copy(buf[66:], data)
	return conn.writeFrame(opText, buf)
}

func (h *relayHub) disposeSessionLocked(s *tenantSession, notifyMux bool, code int) {
	if s.closed {
		return
	}
	s.closed = true
	delete(h.sessions, s.id)
	s.pending = nil
	s.bytes = 0
	if s.out != nil {
		close(s.out)
	}
	t3 := s.t3
	mux := h.mux
	go func() {
		if t3 != nil {
			t3.closeWith(1000, "")
		}
		if notifyMux && mux != nil {
			h.outMu.Lock()
			h.mu.Lock()
			stillCurrent := h.mux == mux
			h.mu.Unlock()
			if stillCurrent {
				_ = h.sendControl(mux, controlOut{T: "closed", ID: s.id, Code: code})
			}
			h.outMu.Unlock()
		}
	}()
}

func (h *relayHub) enqueueToT3Locked(s *tenantSession, op byte, data []byte) {
	// Always allow a single protocol-sized payload when idle; enforce byte cap on queued backlog.
	if s.outBytes > 0 && s.outBytes+len(data) > maxOutBytes {
		h.disposeSessionLocked(s, true, 1012)
		return
	}
	select {
	case s.out <- pendingFrame{op: op, data: data}:
		s.outBytes += len(data)
	default:
		h.disposeSessionLocked(s, true, 1012)
	}
}

func (h *relayHub) writeToT3(s *tenantSession) {
	for f := range s.out {
		err := s.t3.writeFrame(f.op, f.data)
		h.mu.Lock()
		s.outBytes -= len(f.data)
		if s.outBytes < 0 {
			s.outBytes = 0
		}
		if err != nil {
			h.disposeSessionLocked(s, true, 1012)
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
	}
}

func (h *relayHub) deliverFromT3(s *tenantSession, op byte, data []byte) {
	h.outMu.Lock()
	defer h.outMu.Unlock()

	h.mu.Lock()
	if s.closed {
		h.mu.Unlock()
		return
	}
	mux := h.mux
	if mux == nil {
		if op == opText && string(data) == \`{"_tag":"Pong"}\` {
			h.mu.Unlock()
			return
		}
		s.bytes += len(data)
		if len(s.pending) >= maxPendingFrames || s.bytes > maxPendingBytes {
			h.disposeSessionLocked(s, false, 1012)
			h.mu.Unlock()
			return
		}
		s.pending = append(s.pending, pendingFrame{op: op, data: data})
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()

	if sendErr := h.sendData(mux, s.id, op, data); sendErr != nil {
		mux.closeWith(1012, "mux write failed")
	}
}

func (h *relayHub) readFromT3(s *tenantSession) {
	for {
		op, data, err := s.t3.readMessage()
		if err != nil {
			h.mu.Lock()
			h.disposeSessionLocked(s, true, 1012)
			h.mu.Unlock()
			return
		}
		h.deliverFromT3(s, op, data)
	}
}

func (h *relayHub) sendMuxControlLocked(mux *wsConn, msg controlOut) error {
	h.outMu.Lock()
	defer h.outMu.Unlock()
	h.mu.Lock()
	stillCurrent := h.mux == mux
	h.mu.Unlock()
	if !stillCurrent {
		return net.ErrClosed
	}
	return h.sendControl(mux, msg)
}

func (h *relayHub) openSession(mux *wsConn, host string, msg controlIn) {
	if !isHex64(msg.ID) {
		_ = h.sendMuxControlLocked(mux, controlOut{T: "closed", ID: msg.ID, Code: 400})
		return
	}
	parsedQ, err := url.Parse("/ws" + msg.Q)
	if err != nil || parsedQ.Path != "/ws" {
		_ = h.sendMuxControlLocked(mux, controlOut{T: "closed", ID: msg.ID, Code: 400})
		return
	}
	q := parsedQ.Query()
	sameOrigin := msg.H["x-turbostart-origin-same"] == "1"
	hasTicket := len(q.Get("wsTicket")) > 0
	hasCookie := sameOrigin && len(msg.H["cookie"]) > 0
	if q.Get("orchestrationProtocol") != "2" || (!hasTicket && !hasCookie) {
		_ = h.sendMuxControlLocked(mux, controlOut{T: "closed", ID: msg.ID, Code: 400})
		return
	}

	h.mu.Lock()
	if _, exists := h.sessions[msg.ID]; exists || len(h.sessions) >= maxSessions {
		h.mu.Unlock()
		_ = h.sendMuxControlLocked(mux, controlOut{T: "closed", ID: msg.ID, Code: 409})
		return
	}
	h.mu.Unlock()

	headers := map[string]string{
		"X-Forwarded-Proto": "https",
	}
	hostHeader := h.t3Addr
	if validHost := validTenantHost(host, h.baseDomain); validHost != "" {
		hostHeader = validHost
		headers["X-Forwarded-Host"] = validHost
		if sameOrigin {
			headers["Origin"] = "https://" + validHost
		} else if orig := msg.H["origin"]; orig != "" {
			headers["Origin"] = orig
		}
	} else if orig := msg.H["origin"]; orig != "" {
		headers["Origin"] = orig
	}
	if ip := validClientIP(msg.H["x-turbostart-client-ip"]); ip != "" {
		headers["X-Forwarded-For"] = ip
	}
	if ray := validCFRay(msg.H["x-turbostart-cf-ray"]); ray != "" {
		headers["CF-Ray"] = ray
	}
	for _, k := range []string{"cookie", "dpop", "user-agent"} {
		if v := msg.H[k]; v != "" {
			headers[http.CanonicalHeaderKey(k)] = v
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 9*time.Second)
	defer cancel()
	t3Conn, status, dialErr := dialWS(ctx, h.t3Addr, "/ws"+msg.Q, hostHeader, headers)
	if dialErr != nil {
		if status == 0 {
			status = 401
		}
		_ = h.sendMuxControlLocked(mux, controlOut{T: "closed", ID: msg.ID, Code: status})
		return
	}

	sess := &tenantSession{id: msg.ID, t3: t3Conn, out: make(chan pendingFrame, maxOutQueue)}
	h.outMu.Lock()
	h.mu.Lock()
	if h.mux != mux || len(h.sessions) >= maxSessions {
		h.mu.Unlock()
		h.outMu.Unlock()
		t3Conn.closeWith(1000, "")
		return
	}
	if _, exists := h.sessions[msg.ID]; exists {
		h.mu.Unlock()
		_ = h.sendControl(mux, controlOut{T: "closed", ID: msg.ID, Code: 409})
		h.outMu.Unlock()
		t3Conn.closeWith(1000, "")
		return
	}
	h.sessions[msg.ID] = sess
	h.mu.Unlock()

	if err := h.sendControl(mux, controlOut{T: "opened", ID: msg.ID}); err != nil {
		h.mu.Lock()
		h.disposeSessionLocked(sess, false, 1012)
		h.mu.Unlock()
		h.outMu.Unlock()
		return
	}
	h.outMu.Unlock()

	go h.writeToT3(sess)
	go h.readFromT3(sess)
}

func (h *relayHub) handleMux(w http.ResponseWriter, r *http.Request) {
	mux, err := upgradeWS(w, r)
	if err != nil {
		return
	}
	host := strings.TrimSpace(r.Header.Get("X-Turbostart-Host"))
	liveHeader := strings.TrimSpace(r.Header.Get("X-Turbostart-Live"))
	liveSet := make(map[string]struct{})
	var liveList []string
	if liveHeader != "" {
		for _, id := range strings.Split(liveHeader, ",") {
			id = strings.TrimSpace(id)
			if isHex64(id) {
				if _, seen := liveSet[id]; !seen {
					liveSet[id] = struct{}{}
					liveList = append(liveList, id)
				}
			}
		}
	}

	now := time.Now()
	var oldMux *wsConn
	var attachedIDs []string
	var goneIDs []string
	type flushItem struct {
		id     string
		frames []pendingFrame
	}
	var toFlush []flushItem

	h.outMu.Lock()
	h.mu.Lock()
	oldMux = h.mux
	h.mux = mux
	h.muxHost = host

	// Reap sessions missing from the edge roster or detached past maxDetachedAge.
	for _, s := range h.sessions {
		_, wanted := liveSet[s.id]
		if !wanted || (!s.detached.IsZero() && now.Sub(s.detached) >= maxDetachedAge) {
			h.disposeSessionLocked(s, false, 1000)
		}
	}

	for _, id := range liveList {
		s, ok := h.sessions[id]
		if !ok || s.closed {
			goneIDs = append(goneIDs, id)
			continue
		}
		s.detached = time.Time{}
		attachedIDs = append(attachedIDs, id)
		if len(s.pending) > 0 {
			toFlush = append(toFlush, flushItem{id: id, frames: s.pending})
			s.pending = nil
			s.bytes = 0
		}
	}
	h.mu.Unlock()

	if oldMux != nil {
		oldMux.closeWith(1000, "replaced")
	}

	// Hold outMu across attached + buffered flush so live T3 frames never overtake buffered frames.
	attachErr := h.sendControl(mux, controlOut{T: "attached", IDs: attachedIDs, Gone: goneIDs})
	if attachErr == nil {
		for _, item := range toFlush {
			for _, f := range item.frames {
				if attachErr = h.sendData(mux, item.id, f.op, f.data); attachErr != nil {
					break
				}
			}
			if attachErr != nil {
				break
			}
		}
	}
	if attachErr != nil {
		// Dispose sessions before releasing outMu so a replacement mux cannot attach them missing flushed frames.
		h.mu.Lock()
		if h.mux == mux {
			h.mux = nil
			for _, s := range h.sessions {
				if s.detached.IsZero() {
					h.disposeSessionLocked(s, false, 1012)
				}
			}
		}
		h.mu.Unlock()
		h.outMu.Unlock()
		mux.closeWith(1012, "")
		return
	}
	h.outMu.Unlock()

	defer func() {
		h.mu.Lock()
		if h.mux == mux {
			// Unexpected disconnect while not parked: mark sessions detached briefly or drop if unparked?
			// Preserve parity with guest.ts: an unparked mux drop tears down active attached sessions.
			h.mux = nil
			for _, s := range h.sessions {
				if s.detached.IsZero() {
					h.disposeSessionLocked(s, false, 1012)
				}
			}
		}
		h.mu.Unlock()
		mux.closeWith(1012, "")
	}()

	for {
		op, data, readErr := mux.readMessage()
		if readErr != nil {
			return
		}
		if op == opBinary {
			if len(data) < 64 {
				return
			}
			id := string(data[:64])
			h.mu.Lock()
			if s := h.sessions[id]; s != nil && !s.closed {
				h.enqueueToT3Locked(s, opBinary, data[64:])
			}
			h.mu.Unlock()
			continue
		}
		if len(data) == 0 {
			return
		}
		switch data[0] {
		case 'D':
			if len(data) < 66 || data[65] != ':' {
				return
			}
			id := string(data[1:65])
			h.mu.Lock()
			if s := h.sessions[id]; s != nil && !s.closed {
				h.enqueueToT3Locked(s, opText, data[66:])
			}
			h.mu.Unlock()
		case 'C':
			var msg controlIn
			if err := json.Unmarshal(data[1:], &msg); err != nil {
				return
			}
			switch msg.T {
			case "open":
				go h.openSession(mux, host, msg)
			case "close":
				if isHex64(msg.ID) {
					h.mu.Lock()
					if s := h.sessions[msg.ID]; s != nil {
						h.disposeSessionLocked(s, false, 1000)
					}
					h.mu.Unlock()
				}
			case "park":
				if h.wc.isBusy() {
					_ = h.sendMuxControlLocked(mux, controlOut{T: "busy"})
					continue
				}
				parkTime := time.Now()
				// Hold outMu across detach + parked close so in-flight T3 frames never write to a closing mux.
				h.outMu.Lock()
				h.mu.Lock()
				wasCurrent := h.mux == mux
				if wasCurrent {
					h.mux = nil
					for _, s := range h.sessions {
						if !s.closed {
							s.detached = parkTime
						}
					}
				}
				h.mu.Unlock()
				if wasCurrent {
					_ = h.sendControl(mux, controlOut{T: "parked"})
				}
				mux.closeWith(1000, "parked")
				h.outMu.Unlock()
				return
			default:
				return
			}
		default:
			return
		}
	}
}

func (h *relayHub) t3Reachable() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+h.t3Addr+"/.well-known/t3/environment", nil)
	if err != nil {
		return false
	}
	client := &http.Client{
		Timeout: 1500 * time.Millisecond,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (h *relayHub) snapshotStatus() map[string]any {
	h.mu.Lock()
	openCount := len(h.sessions)
	detachedCount := 0
	for _, s := range h.sessions {
		if !s.detached.IsZero() {
			detachedCount++
		}
	}
	muxConnected := h.mux != nil
	h.mu.Unlock()
	return map[string]any{
		"running":      true,
		"t3Ready":      h.t3Reachable(),
		"busy":         h.wc.isBusy(),
		"open":         openCount,
		"detached":     detachedCount,
		"muxConnected": muxConnected,
		"runtime":      "go",
	}
}

func (h *relayHub) reapExpiredLoop(ctx context.Context) {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := time.Now()
			h.mu.Lock()
			for _, s := range h.sessions {
				if !s.detached.IsZero() && now.Sub(s.detached) >= maxDetachedAge {
					h.disposeSessionLocked(s, false, 1000)
				}
			}
			h.mu.Unlock()
		}
	}
}

func newRelayHandler(hub *relayHub, secrets *secretStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !secrets.verify(r.Header.Get("X-Turbostart-Origin-Secret")) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch r.URL.Path {
		case "/ready":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(hub.snapshotStatus())
		case "/mux":
			hub.handleMux(w, r)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
}

func runSelfCheck(
	wc *workChecker,
	secrets *secretStore,
	wakeHandle, wakeDomain string,
	verifyWake bool,
	publishFn func(*secretStore, string, string, *int64, int64) bool,
) error {
	if len(secrets.load(true)) < 32 {
		return errors.New("missing or short origin-secret")
	}
	now := time.Now().Unix()
	_, due, err := wc.readState(now)
	if err != nil {
		return fmt.Errorf("could not read T3 state: %w", err)
	}
	if verifyWake {
		if wakeHandle == "" || wakeDomain == "" {
			return errors.New("missing wake handle or domain")
		}
		if !publishFn(secrets, wakeHandle, wakeDomain, due, now) {
			return errors.New("wake registration verification failed")
		}
	}
	return nil
}

func main() {
	home := envOr("HOME", "/home/sprite")
	listenPort := envOr("RELAY_PORT", "3792")
	t3Port := envOr("RELAY_T3_PORT", "3774")
	baseDomain := envOr("TURBOSTART_BASE_DOMAIN", "turbostart.dev")
	secretPath := envOr("TURBOSTART_ORIGIN_SECRET_FILE", filepath.Join(home, ".turbostart", "origin-secret"))
	dbPath := envOr("RELAY_DB", filepath.Join(home, ".t3", "userdata", "statev2.sqlite"))
	wakeHandle := strings.TrimSpace(os.Getenv("TURBOSTART_WAKE_HANDLE"))
	wakeDomain := strings.TrimSpace(os.Getenv("TURBOSTART_WAKE_DOMAIN"))

	secrets := &secretStore{path: secretPath}
	_ = secrets.load(true)

	wc := &workChecker{dbPath: dbPath}
	if len(os.Args) > 1 && (os.Args[1] == "--check" || os.Args[1] == "--verify") {
		if err := runSelfCheck(wc, secrets, wakeHandle, wakeDomain, os.Args[1] == "--verify", publishWake); err != nil {
			fmt.Fprintf(os.Stderr, "idle-relay: %v\\n", err)
			os.Exit(1)
		}
		return
	}
	hub := &relayHub{
		sessions:   make(map[string]*tenantSession),
		t3Addr:     "127.0.0.1:" + t3Port,
		baseDomain: baseDomain,
		wc:         wc,
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go hub.reapExpiredLoop(ctx)
	if wakeHandle != "" && wakeDomain != "" {
		go runKeepaliveLoop(ctx, wc, secrets, wakeHandle, wakeDomain)
	}

	srv := &http.Server{
		Addr:              "0.0.0.0:" + listenPort,
		Handler:           newRelayHandler(hub, secrets),
		ReadHeaderTimeout: 15 * time.Second,
	}
	ln, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "idle-relay: listen %s failed: %v\\n", srv.Addr, err)
		os.Exit(1)
	}

	go func() {
		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
		<-sigCh
		cancel()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv.Shutdown(shutCtx)
		shutCancel()
	}()

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "idle-relay: server error: %v\\n", err)
		os.Exit(1)
	}
}
`;
