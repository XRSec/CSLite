package core

import (
	"context"
	"sync"
	"time"

	"github.com/XRSec/Cslite/agent/internal/client"
	"github.com/XRSec/Cslite/agent/internal/protocol"
)

func heartbeatFallbackThreshold(interval, pollInt time.Duration) time.Duration {
	if pollInt > 0 && pollInt <= interval {
		grace := pollInt / 2
		if grace > 2*time.Second {
			grace = 2 * time.Second
		}
		if grace < 10*time.Millisecond {
			grace = 10 * time.Millisecond
		}
		return interval + pollInt + grace
	}
	return interval
}

func (a *Agent) heartbeatLoop(ctx context.Context, wg *sync.WaitGroup) {
	defer wg.Done()

	for {
		threshold := heartbeatFallbackThreshold(a.getHeartbeatInterval(), a.getPollInterval())
		wait := threshold
		if lastSync := a.lastMetricsSyncNs.Load(); lastSync > 0 {
			elapsed := time.Since(time.Unix(0, lastSync))
			if elapsed < 0 {
				elapsed = 0
			}
			if elapsed < threshold {
				wait = threshold - elapsed
			} else {
				wait = 0
			}
		}

		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			a.metricsSyncMu.Lock()
			if ctx.Err() != nil {
				a.metricsSyncMu.Unlock()
				return
			}
			threshold = heartbeatFallbackThreshold(a.getHeartbeatInterval(), a.getPollInterval())
			lastSync := a.lastMetricsSyncNs.Load()
			if lastSync > 0 && time.Since(time.Unix(0, lastSync)) < threshold {
				a.metricsSyncMu.Unlock()
				a.logger.Debug("skipping standalone heartbeat; telemetry synced via poll")
				continue
			}
			err := a.sendHeartbeatLocked(ctx)
			a.metricsSyncMu.Unlock()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				a.logger.Error("heartbeat failed", "err", err)
			}
		}
	}
}

func (a *Agent) sendHeartbeat(ctx context.Context) error {
	a.metricsSyncMu.Lock()
	defer a.metricsSyncMu.Unlock()
	return a.sendHeartbeatLocked(ctx)
}

func (a *Agent) sendHeartbeatLocked(ctx context.Context) error {
	agentID, deviceID := a.identity()
	m := a.collector.Collect()
	req := protocol.HeartbeatRequest{
		AgentID:   agentID,
		DeviceID:  deviceID,
		Metrics:   m,
		Version:   a.version,
		OSVersion: a.platform.OSVersion,
		Hostname:  a.platform.Hostname,
		Timestamp: time.Now().UTC().Format(time.RFC3339),
	}

	resp, err := a.client.Heartbeat(ctx, req)
	if err != nil {
		if client.IsDeviceNotFound(err) {
			if regErr := a.reRegister(ctx, agentID); regErr != nil {
				return regErr
			}
			newAgentID, newDeviceID := a.identity()
			req.AgentID = newAgentID
			req.DeviceID = newDeviceID
			resp, err = a.client.Heartbeat(ctx, req)
			if err != nil {
				return err
			}
		} else {
			return err
		}
	}

	a.lastMetricsSyncNs.Store(time.Now().UnixNano())
	if resp != nil {
		a.applyServerIntervals(resp.NextHeartbeat, resp.PollInterval)
	}
	a.logger.Debug("heartbeat ok", "agent_id", req.AgentID)
	return nil
}
