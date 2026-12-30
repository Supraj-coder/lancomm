// A whole Tailscale network of one's own on this computer, for the tests: nothing here talks to
// Tailscale, and opening a sign-in address signs in, each device as a new person.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

type tb struct{ testing.TB }

func (tb) Helper()                   {}
func (tb) Cleanup(func())            {}
func (tb) Logf(string, ...any)       {}
func (tb) Fatal(a ...any)            { log.Fatal(a...) }
func (tb) Fatalf(f string, a ...any) { log.Fatalf(f, a...) }

func main() {
	ip := "127.0.0.1"
	if len(os.Args) > 1 {
		ip = os.Args[1]
	}
	ln, err := net.Listen("tcp4", ip+":0")
	if err != nil {
		log.Fatal(err)
	}
	c := &testcontrol.Server{
		Logf: logger.Discard, DERPMap: integration.RunDERPAndSTUN(tb{}, logger.Discard, ip),
		RequireAuth: true, AllOnline: true, ExplicitBaseURL: "http://" + ln.Addr().String(), MagicDNSDomain: "test.ts.net",
	}
	fmt.Println(c.ExplicitBaseURL)
	log.Fatal(http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/auth/"):
			for _, n := range c.AllNodes() { // signing in again renews it
				if !n.KeyExpiry.IsZero() {
					n.KeyExpiry, n.Expired = time.Time{}, false
					c.UpdateNode(n)
				}
			}
			fmt.Fprintln(w, c.CompleteAuth(r.URL.Path))
		case r.URL.Path == "/favicon.ico":
			http.NotFound(w, r)
		case r.URL.Path == "/expire": // the sign-in of the device at this address has run out
			for _, n := range c.AllNodes() {
				if n.Addresses[0].Addr().String() == r.URL.Query().Get("ip") {
					n.KeyExpiry, n.Expired = time.Now().Add(-time.Minute), true // the others are told too
					c.UpdateNode(n)
				}
			}
		case r.URL.Path == "/as": // the device at this address belongs to this person from now on
			user, _ := strconv.Atoi(r.URL.Query().Get("user"))
			for _, n := range c.AllNodes() {
				if n.Addresses[0].Addr().String() == r.URL.Query().Get("ip") {
					n.User = tailcfg.UserID(user)
					c.UpdateNode(n)
				}
			}
		default:
			c.ServeHTTP(w, r)
		}
	})))
}
