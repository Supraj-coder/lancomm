// Package link puts one copy of WANComm on its owner's Tailscale network, as a device of its
// own that lives inside the app: nothing else has to be installed, and there is no server.
//
// It knows nothing about chats. The app gives it a port on 127.0.0.1 (the hub) and a secret, and
// it opens connections there: one for control, one JSON message a line, and one for each
// connection another device makes. The app reaches other devices through a second local port
// here. Calls go through a third: a TURN relay whose far side is this device's Tailscale
// address, because a browser engine cannot use a network that exists only inside a program.
package link

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pion/turn/v4"
	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netmon"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const (
	port   = 47800
	prefix = "wancomm-" // how these devices are told from the others on the same network
	realm  = "wancomm"
)

type Iface struct {
	Name  string   `json:"name"`
	Index int      `json:"index"`
	MTU   int      `json:"mtu"`
	Addrs []string `json:"addrs"` // 192.168.1.20/24
}

// Net is what Android tells an app about its network. Elsewhere the system is asked directly.
type Net struct {
	Ifaces  []Iface `json:"ifaces"`
	Default string  `json:"default"`
}

type Config struct {
	Hub     string `json:"hub"`
	Secret  string `json:"secret"`
	Dir     string `json:"dir"`
	Host    string `json:"host"`
	Control string `json:"control"` // another control server than Tailscale's, for tests
	Debug   bool   `json:"debug"`
	Net     *Net   `json:"net"`
}

type Who struct {
	Login string `json:"login"`
	Name  string `json:"name"`
}

type Peer struct {
	IP     string `json:"ip"`
	Host   string `json:"host"`
	Online bool   `json:"online"`
	Who
}

type State struct {
	T       string `json:"t"`
	State   string `json:"state"`
	URL     string `json:"url,omitempty"`
	Asked   int    `json:"asked"` // which sign-in request the page belongs to
	Up      bool   `json:"up"`    // Tailscale itself can be reached right now
	IP      string `json:"ip,omitempty"`
	Tailnet string `json:"tailnet,omitempty"`
	Expires int64  `json:"expires,omitempty"` // when Tailscale will ask to sign in again
	Who
	Peers []Peer `json:"peers"`
}

type link struct {
	cfg   Config
	srv   *tsnet.Server
	lc    *local.Client
	ctl   net.Conn
	write sync.Mutex
	mu    sync.Mutex
	peers map[string]bool // the addresses of other copies of the app
	net   *Net
	turn  sync.Mutex // so that a page from before a sign-in request is not taken for its answer
	asked int
}

// Run works until the app closes the control connection.
func Run(cfg Config) error {
	// Tailscale is not sent this app's logs.
	envknob.SetNoLogsNoSupport()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l := &link{cfg: cfg, net: cfg.Net}
	ctl, err := l.hub(map[string]any{"k": "control"})
	if err != nil {
		return err
	}
	defer ctl.Close()
	l.ctl = ctl
	if err := l.start(ctx); err != nil {
		l.say(map[string]any{"t": "failed", "error": err.Error()})
		return err
	}
	defer func() {
		// Without the internet this waits for answers that do not come, and the next start would
		// meet what is left of this one.
		closed := make(chan struct{})
		go func() { l.srv.Close(); close(closed) }()
		select {
		case <-closed:
		case <-time.After(2 * time.Second):
		}
	}()
	in := bufio.NewScanner(ctl)
	in.Buffer(nil, 1<<20)
	for in.Scan() {
		var m struct {
			T     string `json:"t"`
			Net   *Net   `json:"net"`
			Asked int    `json:"asked"`
		}
		if json.Unmarshal(in.Bytes(), &m) != nil {
			continue
		}
		switch m.T {
		case "login":
			// Signing out also forgets what this device is called and that it should be on, so it
			// starts afresh each time.
			p := ipn.NewPrefs()
			p.Hostname, p.WantRunning, p.ControlURL = l.srv.Hostname, true, l.controlURL()
			l.turn.Lock()
			l.asked = m.Asked
			if err = l.lc.Start(ctx, ipn.Options{UpdatePrefs: p}); err == nil {
				err = l.lc.StartLoginInteractive(ctx)
			}
			l.turn.Unlock()
		case "logout":
			c, done := context.WithTimeout(ctx, 10*time.Second)
			err = l.lc.Logout(c)
			done()
		case "net":
			err = nil
			l.setNet(m.Net)
		}
		if err != nil {
			l.say(map[string]any{"t": "problem", "error": err.Error()})
		}
	}
	// The app is gone. Its connections end with it, and the others are to hear of that.
	time.Sleep(700 * time.Millisecond)
	return nil
}

func (l *link) start(ctx context.Context) error {
	if err := os.MkdirAll(l.cfg.Dir, 0o700); err != nil {
		return err
	}
	os.Setenv("TS_LOGS_DIR", l.cfg.Dir) // it stops if it finds nowhere to keep its state, as on Android
	logf := logger.Discard
	if l.cfg.Debug {
		logf = log.New(os.Stderr, "ts: ", log.LstdFlags).Printf
	} else {
		log.SetOutput(io.Discard)
	}
	if l.net != nil {
		netmon.RegisterInterfaceGetter(l.interfaces)
		setDefaultRoute(l.net.Default)
	}
	l.srv = &tsnet.Server{
		Dir: filepath.Join(l.cfg.Dir), Hostname: prefix + label(l.cfg.Host), ControlURL: l.cfg.Control,
		Logf: logf, UserLogf: logf,
	}
	if err := l.srv.Start(); err != nil {
		return err
	}
	var err error
	if l.lc, err = l.srv.LocalClient(); err != nil {
		return err
	}
	in, err := l.srv.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		return err
	}
	out, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	context.AfterFunc(ctx, func() { out.Close() })
	relay, err := l.relay(ctx)
	if err != nil {
		return err
	}
	go serve(in, l.incoming)
	go serve(out, l.outgoing)
	l.say(map[string]any{"t": "ready", "dial": out.Addr().(*net.TCPAddr).Port, "relay": relay, "port": port})
	go l.watch(ctx)
	return nil
}

func (l *link) controlURL() string {
	if l.cfg.Control != "" {
		return l.cfg.Control
	}
	return ipn.DefaultControlURL
}

func label(host string) string {
	s := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			return r
		case r >= 'A' && r <= 'Z':
			return r + 32
		}
		return '-'
	}, host)
	if len(s) > 50 {
		s = s[:50]
	}
	if s = strings.Trim(s, "-"); s == "" {
		s = "device"
	}
	return s
}

func serve(ln net.Listener, handle func(net.Conn)) {
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			var ne net.Error
			if !errors.As(err, &ne) {
				return
			}
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go handle(c)
	}
}

func (l *link) say(v any) {
	b, _ := json.Marshal(v)
	l.write.Lock()
	defer l.write.Unlock()
	l.ctl.Write(append(b, '\n'))
}

// ---- connections -----------------------------------------------------------------------

// hub opens a connection to the app and says what it is for.
func (l *link) hub(first map[string]any) (net.Conn, error) {
	c, err := net.DialTimeout("tcp4", l.cfg.Hub, 5*time.Second)
	if err != nil {
		return nil, err
	}
	first["secret"] = l.cfg.Secret
	b, _ := json.Marshal(first)
	if _, err := c.Write(append(b, '\n')); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

// line reads up to a line end, a byte at a time so that nothing after it is taken.
func line(c net.Conn, max int) (string, error) {
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	defer c.SetReadDeadline(time.Time{})
	var out []byte
	b := make([]byte, 1)
	for len(out) < max {
		if _, err := c.Read(b); err != nil {
			return "", err
		}
		if b[0] == '\n' {
			return string(out), nil
		}
		out = append(out, b[0])
	}
	return "", errors.New("line too long")
}

func (l *link) incoming(far net.Conn) {
	from, err := netip.ParseAddrPort(far.RemoteAddr().String())
	if err != nil || !l.known(from.Addr().Unmap().String()) {
		far.Close()
		return
	}
	near, err := l.hub(map[string]any{"k": "in", "ip": from.Addr().Unmap().String()})
	if err != nil {
		far.Close()
		return
	}
	if s, err := line(near, 8); err != nil || s != "ok" {
		near.Close()
		far.Close()
		return
	}
	join(near, far)
}

func (l *link) outgoing(near net.Conn) {
	var m struct {
		Secret string `json:"secret"`
		IP     string `json:"ip"`
		Port   int    `json:"port"`
	}
	s, err := line(near, 512)
	if err != nil || json.Unmarshal([]byte(s), &m) != nil || m.Secret != l.cfg.Secret {
		near.Close()
		return
	}
	// Only to other copies of the app: an address outside this network would be looked for on
	// the ordinary one.
	if !l.known(m.IP) {
		near.Close()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	far, err := l.srv.Dial(ctx, "tcp", net.JoinHostPort(m.IP, fmt.Sprint(m.Port)))
	cancel()
	if err != nil {
		near.Close()
		return
	}
	join(near, far)
}

// known also refreshes what is known once, as a device may connect before it is announced here.
func (l *link) known(ip string) bool {
	has := func() bool { l.mu.Lock(); defer l.mu.Unlock(); return l.peers[ip] }
	if has() {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if st, err := l.lc.Status(ctx); err == nil {
		l.report(st)
	}
	return has()
}

func join(a, b net.Conn) {
	var wg sync.WaitGroup
	copy := func(to, from net.Conn) {
		defer wg.Done()
		_, err := io.Copy(to, from)
		w, ok := to.(interface{ CloseWrite() error })
		if err != nil || !ok || w.CloseWrite() != nil {
			a.Close()
			b.Close()
			return
		}
		// One side has said all it will. The other gets a while to do the same.
		to.SetReadDeadline(time.Now().Add(2 * time.Minute))
	}
	wg.Add(2)
	go copy(a, b)
	go copy(b, a)
	wg.Wait()
	a.Close()
	b.Close()
}

// ---- calls -----------------------------------------------------------------------------

type far struct{ l *link }

func (f far) Validate() error { return nil }
func (f far) AllocatePacketConn(string, int) (net.PacketConn, net.Addr, error) {
	ip, _ := f.l.srv.TailscaleIPs()
	if !ip.IsValid() {
		return nil, nil, errors.New("not connected")
	}
	c, err := f.l.srv.ListenPacket("udp4", netip.AddrPortFrom(ip, 0).String())
	if err != nil {
		return nil, nil, err
	}
	return c, c.LocalAddr(), nil
}
func (f far) AllocateConn(string, int) (net.Conn, net.Addr, error) {
	return nil, nil, errors.New("only UDP is relayed")
}

func (l *link) relay(ctx context.Context) (int, error) {
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	at := udp.LocalAddr().(*net.UDPAddr).Port
	// Also over TCP, on the same port: on Windows the browser part cannot send to it by UDP.
	tcp, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", at))
	if err != nil {
		udp.Close()
		return 0, err
	}
	allow := func(_ net.Addr, ip net.IP) bool {
		a, ok := netip.AddrFromSlice(ip)
		return ok && tsaddr.IsTailscaleIP(a.Unmap())
	}
	s, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(user, realm string, _ net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey(user, realm, l.cfg.Secret), user == "app"
		},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: far{l}, PermissionHandler: allow}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: tcp, RelayAddressGenerator: far{l}, PermissionHandler: allow}},
	})
	if err != nil {
		udp.Close()
		tcp.Close()
		return 0, err
	}
	context.AfterFunc(ctx, func() { s.Close() })
	return at, nil
}

// ---- who is there ----------------------------------------------------------------------

func (l *link) watch(ctx context.Context) {
	kick := make(chan struct{}, 1)
	go func() {
		for ctx.Err() == nil {
			w, err := l.lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyPeerChanges|ipn.NotifyNoNetMap)
			for err == nil {
				var n ipn.Notify
				if n, err = w.Next(); err == nil {
					if n.ErrMessage != nil {
						l.say(map[string]any{"t": "notice", "text": *n.ErrMessage})
					}
					select {
					case kick <- struct{}{}:
					default:
					}
				}
			}
			if w != nil {
				w.Close()
			}
			time.Sleep(time.Second)
		}
	}()
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	last := ""
	for {
		l.turn.Lock()
		if st, err := l.lc.Status(ctx); err == nil {
			s := l.report(st)
			s.Asked = l.asked
			if b, _ := json.Marshal(s); string(b) != last {
				last = string(b)
				l.say(s)
			}
		}
		l.turn.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-kick:
			time.Sleep(150 * time.Millisecond) // several changes come together
		case <-tick.C:
		}
	}
}

func (l *link) report(st *ipnstate.Status) State {
	s := State{T: "state", State: st.BackendState, URL: st.AuthURL, Peers: []Peer{}}
	who := func(p *ipnstate.PeerStatus) Who {
		u := st.User[p.UserID]
		return Who{Login: u.LoginName, Name: u.DisplayName}
	}
	ip4 := func(p *ipnstate.PeerStatus) string {
		for _, ip := range p.TailscaleIPs {
			if ip.Is4() {
				return ip.String()
			}
		}
		return ""
	}
	if st.Self != nil && st.BackendState == "Running" {
		s.Who, s.IP, s.Up = who(st.Self), ip4(st.Self), st.Self.Online
		if st.Self.KeyExpiry != nil {
			s.Expires = st.Self.KeyExpiry.UnixMilli()
		}
		if st.CurrentTailnet != nil {
			s.Tailnet = st.CurrentTailnet.Name
		}
	}
	all := map[string]bool{}
	for _, p := range st.Peer {
		ip := ip4(p)
		if ip == "" || !strings.HasPrefix(p.HostName, prefix) || p.Expired {
			continue
		}
		all[ip] = true
		s.Peers = append(s.Peers, Peer{IP: ip, Host: p.HostName, Online: p.Online, Who: who(p)})
	}
	sort.Slice(s.Peers, func(i, j int) bool { return s.Peers[i].IP < s.Peers[j].IP })
	l.mu.Lock()
	l.peers = all
	l.mu.Unlock()
	return s
}

// ---- Android's network -----------------------------------------------------------------

func (l *link) setNet(n *Net) {
	if n == nil {
		return
	}
	l.mu.Lock()
	l.net = n
	l.mu.Unlock()
	setDefaultRoute(n.Default)
	if m, ok := l.srv.Sys().NetMon.GetOK(); ok {
		m.InjectEvent()
	}
}

func (l *link) interfaces() ([]netmon.Interface, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []netmon.Interface
	for _, i := range l.net.Ifaces {
		x := netmon.Interface{Interface: &net.Interface{Index: i.Index, MTU: i.MTU, Name: i.Name, Flags: net.FlagUp | net.FlagRunning | net.FlagMulticast}, AltAddrs: []net.Addr{}}
		for _, a := range i.Addrs {
			if ip, n, err := net.ParseCIDR(a); err == nil {
				x.AltAddrs = append(x.AltAddrs, &net.IPNet{IP: ip, Mask: n.Mask})
				if ip.IsLoopback() {
					x.Interface.Flags |= net.FlagLoopback
				}
			}
		}
		out = append(out, x)
	}
	return out, nil
}
