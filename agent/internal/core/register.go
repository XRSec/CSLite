package core

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/XRSec/Cslite/agent/internal/protocol"
	"github.com/XRSec/Cslite/agent/internal/state"
)

func (a *Agent) ensureRegisteredWithRetry(ctx context.Context) error {
	backoff := time.Second
	for {
		err := a.ensureRegistered(ctx)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		a.logger.Error("agent registration failed; retrying", "err", err, "retry_in", backoff)
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		if backoff < 30*time.Second {
			backoff *= 2
			if backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}
	}
}

func (a *Agent) ensureRegistered(ctx context.Context) error {
	a.regMu.Lock()
	defer a.regMu.Unlock()

	if a.cfg.StatePath != "" {
		if st, err := state.Load(a.cfg.StatePath); err == nil {
			if st.ServerURL == a.client.BaseURL() && (a.cfg.DeviceID == "" || st.DeviceID == a.cfg.DeviceID) {
				a.setIdentity(st.AgentID, st.DeviceID)
				a.logger.Info("loaded persisted agent state", "agent_id", st.AgentID, "device_id", st.DeviceID)
				return nil
			}
		}
	}

	return a.registerLocked(ctx, a.cfg.DeviceID)
}

func (a *Agent) reRegister(ctx context.Context, failedAgentID string) error {
	a.regMu.Lock()
	defer a.regMu.Unlock()

	currentAgentID, _ := a.identity()
	if currentAgentID != "" && currentAgentID != failedAgentID {
		return nil
	}

	if a.cfg.StatePath != "" {
		_ = state.Clear(a.cfg.StatePath)
	}
	a.logger.Warn("device not found on server (40010); re-registering agent", "old_agent_id", failedAgentID)
	return a.registerLocked(ctx, a.cfg.DeviceID)
}

func (a *Agent) registerLocked(ctx context.Context, preboundDeviceID string) error {
	name := a.cfg.Name
	if name == "" {
		name = a.platform.Hostname
	}
	if name == "" {
		name, _ = os.Hostname()
	}
	if name == "" {
		name = "cslite-device"
	}

	req := protocol.RegisterRequest{
		Name:      name,
		Platform:  a.platform.Platform,
		Arch:      a.platform.Arch,
		OSVersion: a.platform.OSVersion,
		Hostname:  a.platform.Hostname,
		Version:   a.version,
		DeviceID:  preboundDeviceID,
	}

	resp, err := a.client.Register(ctx, req)
	if err != nil {
		return fmt.Errorf("register: %w", err)
	}
	if resp.AgentID == "" || resp.DeviceID == "" {
		return errors.New("register response missing agent_id or device_id")
	}

	a.setIdentity(resp.AgentID, resp.DeviceID)
	a.lastMetricsSyncNs.Store(0)
	a.applyServerIntervals(resp.HeartbeatInterval, resp.PollInterval)

	if a.cfg.StatePath != "" {
		if err := state.Save(a.cfg.StatePath, &state.State{
			AgentID:   resp.AgentID,
			DeviceID:  resp.DeviceID,
			ServerURL: a.client.BaseURL(),
		}); err != nil {
			a.logger.Warn("failed to persist agent state", "path", a.cfg.StatePath, "err", err)
		}
	}

	a.logger.Info("agent registered", "agent_id", resp.AgentID, "device_id", resp.DeviceID, "platform", a.platform.Platform)
	return nil
}
