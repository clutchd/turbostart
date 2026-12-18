package main

import (
	"context"
	"encoding/json"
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
