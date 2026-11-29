package core

import (
	"context"
	"sync"
	"time"

	"github.com/XRSec/Cslite/agent/internal/client"
	"github.com/XRSec/Cslite/agent/internal/exec"
	"github.com/XRSec/Cslite/agent/internal/protocol"
)

func (a *Agent) pollLoop(ctx context.Context, wg *sync.WaitGroup, taskCh chan<- protocol.CommandTask) {
	defer wg.Done()

	for {
		delay := a.nextPollDelay()
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-a.pollWakeCh:
			timer.Stop()
		case <-timer.C:
		}

		if ctx.Err() != nil {
			return
		}
		a.pollAndDispatch(ctx, taskCh)
	}
}

func (a *Agent) pollAndDispatch(ctx context.Context, taskCh chan<- protocol.CommandTask) {
	slots := a.availableSlots()
	if slots <= 0 {
		a.logger.Debug("all worker slots busy; skipping poll")
		return
	}

	agentID, _ := a.identity()
	tasks, err := a.pollWithRecovery(ctx, agentID, slots)
	if err != nil {
		if ctx.Err() == nil {
			a.logger.Error("poll commands failed", "err", err)
		}
		return
	}

	seen := make(map[string]struct{}, len(tasks))
	for _, task := range tasks {
		key := taskKey(task)
		if key != "" {
			if _, dup := seen[key]; dup {
				a.logger.Debug("skipping duplicate task in poll batch", "key", key)
				continue
			}
			seen[key] = struct{}{}
		}
		if !a.markInFlight(key) {
			a.logger.Debug("skipping duplicate in-flight task", "key", key)
			continue
		}
		select {
		case taskCh <- task:
			a.logger.Info("queued command task", "result_id", task.ResultID, "execution_id", task.ExecutionID, "command_id", task.CommandID)
		case <-ctx.Done():
			a.clearInFlight(key)
			return
		}
	}
}

func (a *Agent) pollWithRecovery(ctx context.Context, agentID string, limit int) ([]protocol.CommandTask, error) {
	lastSync := a.lastMetricsSyncNs.Load()
	includeMetrics := lastSync == 0 || time.Since(time.Unix(0, lastSync)) >= a.getHeartbeatInterval()
	if includeMetrics {
		a.metricsSyncMu.Lock()
		defer a.metricsSyncMu.Unlock()
		lastSync = a.lastMetricsSyncNs.Load()
		includeMetrics = lastSync == 0 || time.Since(time.Unix(0, lastSync)) >= a.getHeartbeatInterval()
	}

	req := protocol.PollCommandsRequest{
		AgentID: agentID,
		Limit:   limit,
	}
	if includeMetrics {
		req.Metrics = a.collector.Collect()
		req.Version = a.version
		req.OSVersion = a.platform.OSVersion
		req.Hostname = a.platform.Hostname
		req.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}

	resp, err := a.client.PollCommandsWithStatus(ctx, req)
	if err != nil && client.IsDeviceNotFound(err) {
		if regErr := a.reRegister(ctx, agentID); regErr != nil {
			return nil, regErr
		}
		newAgentID, _ := a.identity()
		req.AgentID = newAgentID
		if includeMetrics {
			req.Timestamp = time.Now().UTC().Format(time.RFC3339)
		}
		resp, err = a.client.PollCommandsWithStatus(ctx, req)
	}
	if err != nil {
		return nil, err
	}

	if includeMetrics {
		a.lastMetricsSyncNs.Store(time.Now().UnixNano())
	}
	if resp == nil {
		return nil, nil
	}
	a.applyServerIntervals(resp.NextHeartbeat, resp.PollInterval)
	return resp.Commands, nil
}

func (a *Agent) workerLoop(ctx context.Context, wg *sync.WaitGroup, taskCh <-chan protocol.CommandTask) {
	defer wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case task := <-taskCh:
			key := taskKey(task)
			a.executeAndReport(ctx, task)
			a.clearInFlight(key)
			a.triggerFastPoll()
		}
	}
}

func (a *Agent) executeAndReport(ctx context.Context, task protocol.CommandTask) {
	started := time.Now()
	a.logger.Info("executing command", "result_id", task.ResultID, "execution_id", task.ExecutionID, "command_id", task.CommandID, "timeout", task.Timeout)

	res := a.execFn(ctx, exec.Request{
		Content: task.Content,
		Timeout: task.Timeout,
		Shell:   task.Shell,
		EnvVars: task.EnvVars,
	})

	_, deviceID := a.identity()
	reportReq := protocol.ResultRequest{
		ResultID:    task.ResultID,
		ExecutionID: task.ExecutionID,
		DeviceID:    deviceID,
		Status:      res.Status,
		ExitCode:    res.ExitCode,
		Output:      res.Output,
		CompletedAt: time.Now().UTC().Format(time.RFC3339),
	}

	if _, err := a.client.ReportResult(ctx, reportReq); err != nil {
		if ctx.Err() == nil {
			a.logger.Error("failed to report result", "execution_id", task.ExecutionID, "err", err)
		}
		return
	}

	a.logger.Info("reported command result",
		"result_id", task.ResultID,
		"execution_id", task.ExecutionID,
		"status", res.Status,
		"exit_code", res.ExitCode,
		"duration_ms", time.Since(started).Milliseconds(),
	)
}

func (a *Agent) nextPollDelay() time.Duration {
	a.intervalMu.RLock()
	base := a.pollInterval
	a.intervalMu.RUnlock()

	a.fastMu.Lock()
	fastActive := time.Now().Before(a.fastPollUntil)
	a.fastMu.Unlock()

	if fastActive && base > fastPollInterval {
		return fastPollInterval
	}
	return base
}

func (a *Agent) triggerFastPoll() {
	a.fastMu.Lock()
	a.fastPollUntil = time.Now().Add(fastPollBurst)
	a.fastMu.Unlock()

	select {
	case a.pollWakeCh <- struct{}{}:
	default:
	}
}
