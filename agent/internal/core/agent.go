// Package core orchestrates agent registration, heartbeats, adaptive polling, and worker execution.
package core

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/XRSec/Cslite/agent/internal/client"
	"github.com/XRSec/Cslite/agent/internal/config"
	"github.com/XRSec/Cslite/agent/internal/exec"
	"github.com/XRSec/Cslite/agent/internal/metrics"
	"github.com/XRSec/Cslite/agent/internal/protocol"
)

const (
	defaultMaxWorkers = 4
	fastPollInterval  = 1 * time.Second
	fastPollBurst     = 15 * time.Second
)

// Options configures optional runtime behaviors of the Agent.
type Options struct {
	Version    string
	MaxWorkers int
	Logger     *slog.Logger
	ClientOpts []client.Options
	ExecFunc   func(ctx context.Context, req exec.Request) exec.Result
}

// Agent runs the registration, heartbeat, command polling, and execution loops.
type Agent struct {
	cfg       *config.Config
	client    *client.Client
	collector *metrics.Collector
	platform  metrics.PlatformInfo
	logger    *slog.Logger
	version   string
	execFn    func(ctx context.Context, req exec.Request) exec.Result

	maxWorkers int

	idMu     sync.RWMutex
	regMu    sync.Mutex
	agentID  string
	deviceID string

	intervalMu        sync.RWMutex
	pollInterval      time.Duration
	heartbeatInterval time.Duration

	flightMu sync.Mutex
	inFlight map[string]struct{}

	fastMu        sync.Mutex
	fastPollUntil time.Time
	pollWakeCh    chan struct{}

	// Lock order: metricsSyncMu -> regMu -> idMu / intervalMu.
	metricsSyncMu     sync.Mutex
	lastMetricsSyncNs atomic.Int64
}

// New constructs an Agent ready to run.
func New(cfg *config.Config, opts ...Options) (*Agent, error) {
	if cfg == nil {
		return nil, errors.New("config is required")
	}
	var opt Options
	if len(opts) > 0 {
		opt = opts[0]
	}

	version := opt.Version
	if version == "" {
		version = "v1.2.3"
	}
	maxWorkers := opt.MaxWorkers
	if maxWorkers <= 0 {
		maxWorkers = defaultMaxWorkers
	}
	logger := opt.Logger
	if logger == nil {
		logger = slog.Default()
	}
	execFn := opt.ExecFunc
	if execFn == nil {
		execFn = exec.Execute
	}

	clientOpts := opt.ClientOpts
	if len(clientOpts) == 0 {
		ua := strings.TrimSpace(cfg.UserAgent)
		if ua == "" {
			ua = client.DefaultUserAgent(version)
		}
		clientOpts = []client.Options{{
			UserAgent: ua,
			Referer:   strings.TrimSpace(cfg.Referer),
		}}
	}
	c, err := client.New(cfg.Server, cfg.APIKey, clientOpts...)
	if err != nil {
		return nil, err
	}

	pollInt := time.Duration(cfg.PollInterval) * time.Second
	if pollInt <= 0 {
		pollInt = config.DefaultPollInterval * time.Second
	}
	hbInt := time.Duration(cfg.HeartbeatInterval) * time.Second
	if hbInt <= 0 {
		hbInt = config.DefaultHeartbeatInterval * time.Second
	}

	return &Agent{
		cfg:               cfg,
		client:            c,
		collector:         metrics.NewCollector(),
		platform:          metrics.DetectPlatform(),
		logger:            logger,
		version:           version,
		execFn:            execFn,
		maxWorkers:        maxWorkers,
		pollInterval:      pollInt,
		heartbeatInterval: hbInt,
		inFlight:          make(map[string]struct{}),
		pollWakeCh:        make(chan struct{}, 1),
	}, nil
}

// Run starts the agent and blocks until ctx is cancelled and all goroutines exit cleanly.
func (a *Agent) Run(ctx context.Context) error {
	if err := a.ensureRegisteredWithRetry(ctx); err != nil {
		return err
	}

	if err := a.sendHeartbeat(ctx); err != nil {
		a.logger.Warn("initial heartbeat failed", "err", err)
	}

	taskCh := make(chan protocol.CommandTask, a.maxWorkers)
	var wg sync.WaitGroup

	for i := 0; i < a.maxWorkers; i++ {
		wg.Add(1)
		go a.workerLoop(ctx, &wg, taskCh)
	}

	wg.Add(1)
	go a.heartbeatLoop(ctx, &wg)

	wg.Add(1)
	go a.pollLoop(ctx, &wg, taskCh)

	<-ctx.Done()
	wg.Wait()
	return nil
}

// RunOnce executes a single register -> heartbeat -> poll -> execute cycle cleanly.
func (a *Agent) RunOnce(ctx context.Context) error {
	if err := a.ensureRegistered(ctx); err != nil {
		return err
	}
	if err := a.sendHeartbeat(ctx); err != nil {
		return err
	}

	agentID, _ := a.identity()
	tasks, err := a.pollWithRecovery(ctx, agentID, a.maxWorkers)
	if err != nil {
		return err
	}
	if len(tasks) == 0 {
		return nil
	}

	var wg sync.WaitGroup
	sem := make(chan struct{}, a.maxWorkers)
	seen := make(map[string]struct{}, len(tasks))
	for _, task := range tasks {
		key := taskKey(task)
		if key != "" {
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
		}
		if !a.markInFlight(key) {
			continue
		}
		wg.Add(1)
		go func(t protocol.CommandTask, k string) {
			defer wg.Done()
			defer a.clearInFlight(k)
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			a.executeAndReport(ctx, t)
		}(task, key)
	}
	wg.Wait()
	return nil
}

func (a *Agent) identity() (string, string) {
	a.idMu.RLock()
	defer a.idMu.RUnlock()
	return a.agentID, a.deviceID
}

func (a *Agent) setIdentity(agentID, deviceID string) {
	a.idMu.Lock()
	defer a.idMu.Unlock()
	a.agentID = agentID
	a.deviceID = deviceID
}

func (a *Agent) applyServerIntervals(heartbeatSec, pollSec int) {
	a.intervalMu.Lock()
	defer a.intervalMu.Unlock()
	if !a.cfg.ExplicitHeartbeat && heartbeatSec > 0 {
		a.heartbeatInterval = time.Duration(heartbeatSec) * time.Second
	}
	if !a.cfg.ExplicitPoll && pollSec > 0 {
		a.pollInterval = time.Duration(pollSec) * time.Second
	}
}

func (a *Agent) getHeartbeatInterval() time.Duration {
	a.intervalMu.RLock()
	defer a.intervalMu.RUnlock()
	return a.heartbeatInterval
}

func (a *Agent) getPollInterval() time.Duration {
	a.intervalMu.RLock()
	defer a.intervalMu.RUnlock()
	return a.pollInterval
}

func (a *Agent) availableSlots() int {
	a.flightMu.Lock()
	defer a.flightMu.Unlock()
	free := a.maxWorkers - len(a.inFlight)
	if free < 0 {
		return 0
	}
	return free
}

func (a *Agent) markInFlight(key string) bool {
	if key == "" {
		return true
	}
	a.flightMu.Lock()
	defer a.flightMu.Unlock()
	if _, exists := a.inFlight[key]; exists {
		return false
	}
	a.inFlight[key] = struct{}{}
	return true
}

func (a *Agent) clearInFlight(key string) {
	if key == "" {
		return
	}
	a.flightMu.Lock()
	defer a.flightMu.Unlock()
	delete(a.inFlight, key)
}

func taskKey(t protocol.CommandTask) string {
	if t.ResultID != "" {
		return t.ResultID
	}
	return t.ExecutionID
}
