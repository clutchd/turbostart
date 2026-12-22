package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMuxOpenParkReattachAndStaleReap(t *testing.T) {
	// Mock upstream T3 WebSocket server echoing frames + checking trusted headers.
	var gotHost, gotOrigin, gotIP string
	t3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
		gotOrigin = r.Header.Get("Origin")
		gotIP = r.Header.Get("X-Forwarded-For")
		ws, err := upgradeWS(w, r)
		if err != nil {
			return
		}
		defer ws.closeWith(1000, "")
		for {
			op, data, err := ws.readMessage()
			if err != nil {
				return
			}
			_ = ws.writeFrame(op, append([]byte("echo:"), data...))
		}
	}))
	defer t3Srv.Close()

	dir := t.TempDir()
	secretPath := filepath.Join(dir, "origin-secret")
	secret := strings.Repeat("a", 48)
	if err := os.WriteFile(secretPath, []byte(secret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	secrets := &secretStore{path: secretPath}
	hub := &relayHub{
		sessions:   make(map[string]*tenantSession),
		t3Addr:     strings.TrimPrefix(t3Srv.URL, "http://"),
		baseDomain: "canary.turbostart.dev",
		wc:         &workChecker{dbPath: filepath.Join(dir, "missing.sqlite")},
	}
	relaySrv := httptest.NewServer(newRelayHandler(hub, secrets))
	defer relaySrv.Close()
	relayAddr := strings.TrimPrefix(relaySrv.URL, "http://")

	// Reject bad origin secret.
	resp, err := http.Get(relaySrv.URL + "/ready")
	if err != nil || resp.StatusCode != 404 {
		t.Fatalf("expected 404 without secret, got %v %v", resp, err)
	}

	// Open first /mux tunnel.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	mux1, status, err := dialWS(ctx, relayAddr, "/mux", relayAddr, map[string]string{
		"X-Turbostart-Origin-Secret": secret,
		"X-Turbostart-Host":          "clutchd.canary.turbostart.dev",
	})
	if err != nil || status != 101 {
		t.Fatalf("mux1 dial failed: status=%d err=%v", status, err)
	}

	// Expect initial attached frame.
	_, raw, err := mux1.readMessage()
	if err != nil || !strings.HasPrefix(string(raw), `C{"t":"attached"`) {
		t.Fatalf("expected attached control frame, got %q err=%v", string(raw), err)
	}

	id1 := strings.Repeat("1", 64)
	openPayload, _ := json.Marshal(controlIn{
		T:  "open",
		ID: id1,
		Q:  "?orchestrationProtocol=2&wsTicket=testticket123",
		H: map[string]string{
			"x-turbostart-origin-same": "1",
			"x-turbostart-client-ip":   "203.0.113.9",
		},
	})
	if err := mux1.writeFrame(opText, append([]byte("C"), openPayload...)); err != nil {
		t.Fatal(err)
	}
	_, raw, err = mux1.readMessage()
	if err != nil || string(raw) != `C{"t":"opened","id":"`+id1+`"}` {
		t.Fatalf("expected opened frame, got %q err=%v", string(raw), err)
	}
	if gotHost != "clutchd.canary.turbostart.dev" || gotOrigin != "https://clutchd.canary.turbostart.dev" || gotIP != "203.0.113.9" {
		t.Fatalf("unexpected upstream headers host=%q origin=%q ip=%q", gotHost, gotOrigin, gotIP)
	}

	// Send data frame and verify echo.
	if err := mux1.writeFrame(opText, []byte("D"+id1+":hello")); err != nil {
		t.Fatal(err)
	}
	_, raw, err = mux1.readMessage()
	if err != nil || string(raw) != "D"+id1+":echo:hello" {
		t.Fatalf("expected echoed data frame, got %q err=%v", string(raw), err)
	}

	// Park all sessions atomically.
	if err := mux1.writeFrame(opText, []byte(`C{"t":"park"}`)); err != nil {
		t.Fatal(err)
	}
	_, raw, err = mux1.readMessage()
	if err != nil || string(raw) != `C{"t":"parked"}` {
		t.Fatalf("expected parked frame, got %q err=%v", string(raw), err)
	}
	mux1.closeWith(1000, "")

	// Reattach via new /mux carrying id1 + a missing/revoked id2.
	id2 := strings.Repeat("2", 64)
	mux2, status, err := dialWS(ctx, relayAddr, "/mux", relayAddr, map[string]string{
		"X-Turbostart-Origin-Secret": secret,
		"X-Turbostart-Host":          "clutchd.canary.turbostart.dev",
		"X-Turbostart-Live":          id1 + "," + id2,
	})
	if err != nil || status != 101 {
		t.Fatalf("mux2 dial failed: status=%d err=%v", status, err)
	}
	defer mux2.closeWith(1000, "")

	_, raw, err = mux2.readMessage()
	if err != nil {
		t.Fatal(err)
	}
	var attached controlOut
	if err := json.Unmarshal(raw[1:], &attached); err != nil {
		t.Fatalf("unmarshal attached: %v (%q)", err, string(raw))
	}
	if attached.T != "attached" || len(attached.IDs) != 1 || attached.IDs[0] != id1 || len(attached.Gone) != 1 || attached.Gone[0] != id2 {
		t.Fatalf("unexpected attached response: %+v", attached)
	}

	// Verify session survived park/reattach intact.
	if err := mux2.writeFrame(opText, []byte("D"+id1+":after-wake")); err != nil {
		t.Fatal(err)
	}
	_, raw, err = mux2.readMessage()
	if err != nil || string(raw) != "D"+id1+":echo:after-wake" {
		t.Fatalf("expected post-wake echo, got %q err=%v", string(raw), err)
	}
}

func TestMuxReattachPreservesFIFOAndStalledPeerDoesNotBlockOthers(t *testing.T) {
	// Mock T3 server that can hold peer A's reader stalled while echoing peer B immediately,
	// and can push frames during detach/reattach to verify strict FIFO delivery.
	pushA := make(chan string, 16)
	stallA := make(chan struct{})
	t3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgradeWS(w, r)
		if err != nil {
			return
		}
		defer ws.closeWith(1000, "")
		ticket := r.URL.Query().Get("wsTicket")
		if ticket == "peerA" {
			go func() {
				for msg := range pushA {
					_ = ws.writeFrame(opText, []byte(msg))
				}
			}()
			// Stall reading until released so peer A's TCP buffer fills if flooded.
			<-stallA
			for {
				op, data, err := ws.readMessage()
				if err != nil {
					return
				}
				_ = ws.writeFrame(op, data)
			}
		}
		for {
			op, data, err := ws.readMessage()
			if err != nil {
				return
			}
			_ = ws.writeFrame(op, append([]byte("b:"), data...))
		}
	}))
	defer t3Srv.Close()
	defer close(stallA)
	defer close(pushA)

	dir := t.TempDir()
	secretPath := filepath.Join(dir, "origin-secret")
	secret := strings.Repeat("b", 48)
	if err := os.WriteFile(secretPath, []byte(secret), 0o600); err != nil {
		t.Fatal(err)
	}
	hub := &relayHub{
		sessions:   make(map[string]*tenantSession),
		t3Addr:     strings.TrimPrefix(t3Srv.URL, "http://"),
		baseDomain: "canary.turbostart.dev",
		wc:         &workChecker{dbPath: filepath.Join(dir, "missing.sqlite")},
	}
	relaySrv := httptest.NewServer(newRelayHandler(hub, &secretStore{path: secretPath}))
	defer relaySrv.Close()
	relayAddr := strings.TrimPrefix(relaySrv.URL, "http://")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	mux1, _, err := dialWS(ctx, relayAddr, "/mux", relayAddr, map[string]string{
		"X-Turbostart-Origin-Secret": secret,
		"X-Turbostart-Host":          "clutchd.canary.turbostart.dev",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _, _ = mux1.readMessage() // attached

	idA := strings.Repeat("a", 64)
	idB := strings.Repeat("b", 64)
	for _, item := range []struct{ id, ticket string }{{idA, "peerA"}, {idB, "peerB"}} {
		p, _ := json.Marshal(controlIn{T: "open", ID: item.id, Q: "?orchestrationProtocol=2&wsTicket=" + item.ticket})
		if err := mux1.writeFrame(opText, append([]byte("C"), p...)); err != nil {
			t.Fatal(err)
		}
		if _, raw, err := mux1.readMessage(); err != nil || !strings.Contains(string(raw), `"opened"`) {
			t.Fatalf("open %s failed: %q %v", item.ticket, string(raw), err)
		}
	}

	// Send several frames to stalled peerA, then verify peerB still echoes immediately (non-blocking).
	for i := 0; i < 4; i++ {
		if err := mux1.writeFrame(opText, []byte("D"+idA+":queued")); err != nil {
			t.Fatal(err)
		}
	}
	if err := mux1.writeFrame(opText, []byte("D"+idB+":fast")); err != nil {
		t.Fatal(err)
	}
	_, raw, err := mux1.readMessage()
	if err != nil || string(raw) != "D"+idB+":b:fast" {
		t.Fatalf("expected peerB immediate echo despite stalled peerA, got %q err=%v", string(raw), err)
	}

	// Park, push ordered updates while detached, then reattach and push another update concurrently.
	if err := mux1.writeFrame(opText, []byte(`C{"t":"park"}`)); err != nil {
		t.Fatal(err)
	}
	if _, raw, err := mux1.readMessage(); err != nil || string(raw) != `C{"t":"parked"}` {
		t.Fatalf("expected parked, got %q %v", string(raw), err)
	}
	mux1.closeWith(1000, "")

	pushA <- "upd-1"
	pushA <- "upd-2"
	time.Sleep(40 * time.Millisecond)

	mux2, _, err := dialWS(ctx, relayAddr, "/mux", relayAddr, map[string]string{
		"X-Turbostart-Origin-Secret": secret,
		"X-Turbostart-Host":          "clutchd.canary.turbostart.dev",
		"X-Turbostart-Live":          idA + "," + idB,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mux2.closeWith(1000, "")
	pushA <- "upd-3"

	_, _, _ = mux2.readMessage() // attached
	var got []string
	for i := 0; i < 3; i++ {
		_, msg, err := mux2.readMessage()
		if err != nil {
			t.Fatalf("read %d failed: %v", i, err)
		}
		got = append(got, string(msg))
	}
	want := []string{"D" + idA + ":upd-1", "D" + idA + ":upd-2", "D" + idA + ":upd-3"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("out-of-order delivery across reattach: got=%v want=%v", got, want)
		}
	}
}

func TestWSRejectsProtocolViolationsWith1002(t *testing.T) {
	cases := []struct {
		name  string
		frame []byte
	}{
		{"unmasked client text", []byte{0x81, 0x02, 'h', 'i'}},
		{"rsv1 set", []byte{0xC1, 0x80, 1, 2, 3, 4}},
		{"fragmented ping", []byte{0x09, 0x80, 1, 2, 3, 4}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srvConn, cliConn := net.Pipe()
			defer srvConn.Close()
			defer cliConn.Close()
			ws := &wsConn{conn: srvConn, br: bufio.NewReader(srvConn), client: false, writeTimeout: time.Second}
			gotClose := make(chan []byte, 1)
			go func() {
				buf := make([]byte, 4)
				_ = cliConn.SetReadDeadline(time.Now().Add(time.Second))
				_, _ = io.ReadFull(cliConn, buf)
				gotClose <- buf
			}()
			go func() {
				_ = cliConn.SetWriteDeadline(time.Now().Add(time.Second))
				_, _ = cliConn.Write(tc.frame)
			}()
			if _, _, err := ws.readMessage(); err == nil {
				t.Fatalf("expected protocol error for %s", tc.name)
			}
			buf := <-gotClose
			if len(buf) < 4 || (buf[0]&0x0F) != opClose || (uint16(buf[2])<<8|uint16(buf[3])) != 1002 {
				t.Fatalf("expected close 1002 frame for %s, got %x", tc.name, buf)
			}
		})
	}
}

func TestOutboundByteBudgetDisposesStalledPeerWithoutBlockingOthers(t *testing.T) {
	hub := &relayHub{
		sessions: make(map[string]*tenantSession),
	}
	srvA, cliA := net.Pipe()
	defer srvA.Close()
	defer cliA.Close()
	srvB, cliB := net.Pipe()
	defer srvB.Close()
	defer cliB.Close()

	sessA := &tenantSession{
		id:  strings.Repeat("9", 64),
		t3:  &wsConn{conn: srvA, br: bufio.NewReader(srvA), client: true, writeTimeout: 2 * time.Second},
		out: make(chan pendingFrame, maxOutQueue),
	}
	sessB := &tenantSession{
		id:  strings.Repeat("8", 64),
		t3:  &wsConn{conn: srvB, br: bufio.NewReader(srvB), client: true, writeTimeout: 2 * time.Second},
		out: make(chan pendingFrame, maxOutQueue),
	}
	hub.sessions[sessA.id] = sessA
	hub.sessions[sessB.id] = sessB
	go hub.writeToT3(sessA)
	go hub.writeToT3(sessB)

	// 1. A single >4 MiB payload is accepted when peer B's outbound queue is empty.
	big := make([]byte, 5*1024*1024)
	readB := make(chan error, 1)
	go func() {
		peerBWs := &wsConn{conn: cliB, br: bufio.NewReader(cliB), client: false, writeTimeout: 2 * time.Second}
		op, got, err := peerBWs.readMessage()
		if err == nil && (op != opBinary || len(got) != len(big)) {
			err = io.ErrUnexpectedEOF
		}
		readB <- err
	}()
	hub.mu.Lock()
	hub.enqueueToT3Locked(sessB, opBinary, big)
	hub.mu.Unlock()
	if err := <-readB; err != nil {
		t.Fatalf("expected single 5 MiB frame to succeed when queue is empty: %v", err)
	}

	// 2. Start an in-flight 1 MiB write on peer A and read only 2 bytes so writeToT3 stays blocked mid-write.
	chunk := make([]byte, 1024*1024)
	hub.mu.Lock()
	hub.enqueueToT3Locked(sessA, opBinary, chunk)
	hub.mu.Unlock()
	hdr := make([]byte, 2)
	_ = cliA.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := io.ReadFull(cliA, hdr); err != nil {
		t.Fatalf("expected peer A writer to start in-flight write: %v", err)
	}

	// Accumulate backlog past 4 MiB (1 MiB in-flight + 4 x 1 MiB) -> peer A must be disposed.
	hub.mu.Lock()
	for i := 0; i < 4; i++ {
		if sessA.closed {
			break
		}
		hub.enqueueToT3Locked(sessA, opBinary, chunk)
	}
	closedA := sessA.closed
	_, presentA := hub.sessions[sessA.id]
	hub.mu.Unlock()
	if !closedA || presentA {
		t.Fatalf("expected stalled peer A exceeding maxOutBytes to be disposed (closed=%v present=%v)", closedA, presentA)
	}

	// 3. Peer B remains healthy and receives its next frame immediately.
	gotB := make(chan string, 1)
	go func() {
		peerBWs := &wsConn{conn: cliB, br: bufio.NewReader(cliB), client: false, writeTimeout: 2 * time.Second}
		_, data, _ := peerBWs.readMessage()
		gotB <- string(data)
	}()
	hub.mu.Lock()
	hub.enqueueToT3Locked(sessB, opText, []byte("still-alive"))
	hub.mu.Unlock()
	if msg := <-gotB; msg != "still-alive" {
		t.Fatalf("expected peer B to stay alive after peer A overflow, got %q", msg)
	}
}

func TestRunSelfCheck(t *testing.T) {
	dir := t.TempDir()
	missingSecret := &secretStore{path: filepath.Join(dir, "missing")}
	wc := &workChecker{dbPath: filepath.Join(dir, "missing.sqlite")}
	noopPublish := func(*secretStore, string, string, *int64, int64) bool { return true }

	if err := runSelfCheck(wc, missingSecret, "alpha", "turbostart.dev", false, noopPublish); err == nil {
		t.Fatal("expected missing secret to fail self-check")
	}

	secretPath := filepath.Join(dir, "origin-secret")
	if err := os.WriteFile(secretPath, []byte(strings.Repeat("a", 64)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	secrets := &secretStore{path: secretPath}
	if err := runSelfCheck(wc, secrets, "alpha", "turbostart.dev", false, noopPublish); err != nil {
		t.Fatalf("expected --check with valid secret to pass: %v", err)
	}

	called := false
	failPublish := func(*secretStore, string, string, *int64, int64) bool {
		called = true
		return false
	}
	if err := runSelfCheck(wc, secrets, "alpha", "turbostart.dev", true, failPublish); err == nil || !called {
		t.Fatalf("expected --verify to invoke publish and fail when unacknowledged (err=%v called=%v)", err, called)
	}

	var gotHandle, gotDomain string
	okPublish := func(_ *secretStore, handle, domain string, _ *int64, _ int64) bool {
		gotHandle = handle
		gotDomain = domain
		return true
	}
	if err := runSelfCheck(wc, secrets, "alpha", "turbostart.dev", true, okPublish); err != nil {
		t.Fatalf("expected --verify to pass when acknowledged: %v", err)
	}
	if gotHandle != "alpha" || gotDomain != "turbostart.dev" {
		t.Fatalf("unexpected publish target: %q %q", gotHandle, gotDomain)
	}
}

func TestReadyReportsT3Reachability(t *testing.T) {
	dir := t.TempDir()
	t3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/t3/environment" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"serverVersion":"0.1.16"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	hub := &relayHub{
		sessions: make(map[string]*tenantSession),
		t3Addr:   strings.TrimPrefix(t3Srv.URL, "http://"),
		wc:       &workChecker{dbPath: filepath.Join(dir, "missing.sqlite")},
	}
	if ready, _ := hub.snapshotStatus()["t3Ready"].(bool); !ready {
		t.Fatal("expected t3Ready=true while T3 health endpoint responds 200")
	}
	t3Srv.Close()
	if ready, _ := hub.snapshotStatus()["t3Ready"].(bool); ready {
		t.Fatal("expected t3Ready=false once T3 health endpoint is unreachable")
	}
}
