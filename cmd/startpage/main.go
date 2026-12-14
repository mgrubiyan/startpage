// Command startpage runs the personal start page server.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/mgrubiyan/startpage/internal/art"
	"github.com/mgrubiyan/startpage/internal/auth"
	"github.com/mgrubiyan/startpage/internal/cache"
	"github.com/mgrubiyan/startpage/internal/calendar"
	"github.com/mgrubiyan/startpage/internal/config"
	"github.com/mgrubiyan/startpage/internal/demo"
	"github.com/mgrubiyan/startpage/internal/digest"
	"github.com/mgrubiyan/startpage/internal/fetch"
	"github.com/mgrubiyan/startpage/internal/httpapi"
	"github.com/mgrubiyan/startpage/internal/live"
	"github.com/mgrubiyan/startpage/internal/markets"
	"github.com/mgrubiyan/startpage/internal/monitor"
	"github.com/mgrubiyan/startpage/internal/rates"
	"github.com/mgrubiyan/startpage/internal/store/postgres"
	"github.com/mgrubiyan/startpage/internal/suggest"
	"github.com/mgrubiyan/startpage/internal/telegram"
	"github.com/mgrubiyan/startpage/internal/weather"
	"github.com/mgrubiyan/startpage/web"
)

// maxStreams bounds the open /api/events streams: on the demo anyone may open one.
// A page that gets none polls instead.
const maxStreams = 200

func main() {
	// "startpage healthcheck" probes a running instance; the distroless image has
	// no curl, so Docker's HEALTHCHECK calls the binary itself.
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := healthcheck(os.Getenv("STARTPAGE_ADDR")); err != nil {
			fmt.Fprintln(os.Stderr, "unhealthy:", err)
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		slog.Error("startpage stopped", "err", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return fmt.Errorf("config: %w", err)
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: cfg.LogLevel}))
	slog.SetDefault(logger)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	openCtx, cancelOpen := context.WithTimeout(ctx, 30*time.Second)
	db, err := postgres.Open(openCtx, cfg.DatabaseURL)
	cancelOpen()
	if err != nil {
		return err
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		return fmt.Errorf("migrate: %w", err)
	}

	// Seed before the monitor starts, so its first round already probes the demo services.
	if cfg.Demo {
		selfURL, err := localURL(cfg.Addr)
		if err != nil {
			return err
		}
		if err := demo.Seed(ctx, db, selfURL); err != nil {
			return err
		}
	}

	var alerts monitor.Notifier // stays a nil interface when Telegram isn't configured
	var bot *telegram.Bot
	if cfg.TelegramToken != "" {
		bot = telegram.New(&http.Client{Timeout: 10 * time.Second}, cfg.TelegramToken, cfg.TelegramChatID)
		alerts = bot
		logger.Info("monitor alerts go to Telegram")
	}
	changes := live.NewHub(maxStreams)
	mon := monitor.New(db, logger, monitor.Config{
		Interval: cfg.MonitorInterval, Notifier: alerts, OnRound: changes.Publish,
	})
	monitorCtx, stopMonitor := context.WithCancel(ctx)
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		mon.Run(monitorCtx)
	}()
	// Deferred calls run in reverse order, so this stops the monitor and waits for
	// in-flight probes before db.Close — on signal and on any early error return alike.
	defer func() {
		stopMonitor()
		<-monitorDone
	}()

	// Demo mode has no login: leave Auth nil (the API never calls it then) and
	// throttle the public suggestions proxy.
	var authService httpapi.Authenticator
	var suggestLimiter httpapi.RateLimiter
	if cfg.Demo {
		suggestLimiter = auth.NewLimiter(60, time.Minute)
		logger.Info("demo mode: read-only, no login")
		if !cfg.TrustProxy {
			logger.Warn("demo mode without STARTPAGE_TRUST_PROXY: behind a reverse proxy all visitors share one suggestions rate limit")
		}
	} else {
		svc, err := auth.New(ctx, cfg.Password, db, cfg.SessionTTL)
		if err != nil {
			return err
		}
		authService = svc
	}

	upstream := fetch.NewClient()
	weatherClient := weather.New(upstream)
	ratesClient := rates.New(upstream)
	suggestClient := suggest.New(upstream)
	// Its own client: a 3–6 MB painting needs longer than the 10 s API timeout.
	// Per request; one whole load (up to 3 attempts) gets 2 min in art.Daily.
	// Quotes only on a personal instance: the exchanges' free data is for
	// personal use, not for showing on a public site (see httpapi.getMarkets).
	var cryptoBoard, stocksBoard httpapi.MarketSource
	if !cfg.Demo {
		// The key is the ticker list from the settings, so changing it is
		// simply another cache entry, and the old one ages out.
		cryptoBoard = cache.New(time.Minute, func(ctx context.Context, key string) (markets.Board, error) {
			coins := markets.Coins(tickers(key))
			return markets.Fallback(
				markets.WithTimeout(markets.NewBinance(upstream, coins).Board, 4*time.Second),
				markets.WithTimeout(markets.NewBybit(upstream, coins).Board, 4*time.Second),
			)(ctx)
		}, cache.WithLoadTimeout(9*time.Second), cache.WithMaxEntries(4))
		// MOEX's free data is 15 minutes late anyway; a few minutes more of cache costs nothing.
		stocksBoard = cache.New(3*time.Minute, func(ctx context.Context, key string) (markets.Board, error) {
			return markets.NewMOEX(upstream, markets.DefaultIndex, markets.Shares(tickers(key))).Board(ctx)
		}, cache.WithLoadTimeout(8*time.Second), cache.WithMaxEntries(4))
	}
	// What there is to pick from changes slowly: a listing now and then.
	var catalog httpapi.CatalogSource
	if !cfg.Demo {
		catalog = cache.New(12*time.Hour, func(ctx context.Context, board string) ([]markets.Listing, error) {
			if board == "crypto" {
				return markets.BinanceCoins(ctx, upstream)
			}
			return markets.MOEXShares(ctx, upstream)
		}, cache.WithLoadTimeout(9*time.Second), cache.WithMaxEntries(2))
	}
	// Keyed by feed URL. Parsed feeds are kept, and each request expands them
	// for the viewer's time zone, so the zone isn't part of the key.
	var calendars httpapi.CalendarSource
	if !cfg.Demo {
		feeds := calendar.NewFetcher(calendar.NewClient())
		calendars = cache.New(10*time.Minute, feeds.Load,
			cache.WithLoadTimeout(15*time.Second), cache.WithMaxEntries(8))
	}
	artwork := art.NewDaily(art.New(&http.Client{Timeout: 30 * time.Second}).Pick)
	go func() {
		// Load ahead of visitors, at startup and soon after each UTC midnight,
		// so nobody waits for the download. Today is a no-op once loaded.
		tick := time.NewTicker(30 * time.Minute)
		defer tick.Stop()
		for {
			if _, err := artwork.Today(ctx); err != nil && ctx.Err() == nil {
				logger.Warn("painting of the day not loaded", "err", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()

	weatherCache := cache.New(10*time.Minute, weatherClient.Current, cache.WithMaxEntries(50))
	ratesCache := cache.New(time.Hour, func(ctx context.Context, _ string) (rates.Rates, error) {
		return ratesClient.Latest(ctx)
	})

	// The morning digest reads the same caches as the page: no extra requests.
	if bot != nil && cfg.DigestAt >= 0 {
		src := digest.Sources{
			Settings: db.Settings,
			Weather: func(ctx context.Context, city string) (weather.Report, error) {
				r, err := weatherCache.Get(ctx, city)
				return r.Value, err
			},
			Rates: func(ctx context.Context) (rates.Rates, error) {
				r, err := ratesCache.Get(ctx, "")
				return r.Value, err
			},
			Services: db.ServiceStatuses,
		}
		if calendars != nil {
			src.Calendar = func(ctx context.Context, link string) (*calendar.Calendar, error) {
				r, err := calendars.Get(ctx, link)
				return r.Value, err
			}
		}
		go digest.New(src, bot, cfg.DigestAt, cfg.DigestZone, logger).Run(ctx)
		logger.Info("morning digest scheduled", "at", fmt.Sprintf("%02d:%02d", cfg.DigestAt/60, cfg.DigestAt%60), "zone", cfg.DigestZone.String())
	}

	handler := httpapi.New(httpapi.Deps{
		Logger:            logger,
		Static:            web.Static(),
		Store:             db,
		Ping:              db.Ping,
		Weather:           weatherCache,
		Rates:             ratesCache,
		Suggest:           cache.New(time.Hour, suggestClient.Suggest, cache.WithLoadTimeout(3*time.Second)),
		Art:               artwork,
		Crypto:            cryptoBoard,
		Stocks:            stocksBoard,
		Catalog:           catalog,
		Calendar:          calendars,
		Auth:              authService,
		LoginLimiter:      auth.NewLimiter(cfg.LoginRate, time.Minute),
		SecureCookie:      cfg.SecureCookie,
		TrustProxy:        cfg.TrustProxy,
		OnServicesChanged: mon.Trigger,
		Changes:           changes,
		Demo:              cfg.Demo,
		SuggestLimiter:    suggestLimiter,
	})

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	// Shutdown waits for open requests, and a stream never ends by itself.
	srv.RegisterOnShutdown(changes.Close)

	serveErr := make(chan error, 1)
	go func() {
		logger.Info("listening", "addr", cfg.Addr)
		serveErr <- srv.ListenAndServe()
	}()

	select {
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("http server: %w", err)
		}
	case <-ctx.Done():
		// Restore default signal handling: a second Ctrl-C kills a stuck drain.
		stop()
		logger.Info("shutting down")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("http shutdown: %w", err)
	}
	return nil
}

// localURL is the base URL of the local listener described by addr (STARTPAGE_ADDR).
// tickers splits a markets cache key back into the list it was joined from.
func tickers(key string) []string {
	if key == "" {
		return nil
	}
	return strings.Split(key, ",")
}

func localURL(addr string) (string, error) {
	if addr == "" {
		addr = ":8080"
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("bad STARTPAGE_ADDR %q: %w", addr, err)
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port), nil
}

// healthcheck GETs /healthz on the local listener described by addr (STARTPAGE_ADDR).
func healthcheck(addr string) error {
	base, err := localURL(addr)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/healthz", nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}
