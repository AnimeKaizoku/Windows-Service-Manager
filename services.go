package main

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// ServiceInfo is the view of a Windows service sent to the frontend.
type ServiceInfo struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	State       string `json:"state"`
	StartType   string `json:"startType"`
	PID         uint32 `json:"pid"`
	Account     string `json:"account"`
	Description string `json:"description"`
}

// ActionResult reports the outcome of an operation on a single service.
type ActionResult struct {
	Name  string `json:"name"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

func stateString(s svc.State) string {
	switch s {
	case svc.Stopped:
		return "Stopped"
	case svc.StartPending:
		return "Starting"
	case svc.StopPending:
		return "Stopping"
	case svc.Running:
		return "Running"
	case svc.ContinuePending:
		return "Resuming"
	case svc.PausePending:
		return "Pausing"
	case svc.Paused:
		return "Paused"
	default:
		return "Unknown"
	}
}

func startTypeString(t uint32, delayed bool) string {
	switch t {
	case mgr.StartAutomatic:
		if delayed {
			return "Automatic (Delayed)"
		}
		return "Automatic"
	case mgr.StartManual:
		return "Manual"
	case mgr.StartDisabled:
		return "Disabled"
	case windows.SERVICE_BOOT_START:
		return "Boot"
	case windows.SERVICE_SYSTEM_START:
		return "System"
	default:
		return "Unknown"
	}
}

func startTypeValue(name string) (uint32, error) {
	switch strings.ToLower(name) {
	case "auto", "automatic":
		return mgr.StartAutomatic, nil
	case "manual", "demand":
		return mgr.StartManual, nil
	case "disabled":
		return mgr.StartDisabled, nil
	default:
		return 0, fmt.Errorf("unknown start type %q", name)
	}
}

// listServices enumerates every service using read-only access so that we can
// still report services that deny full access.
func listServices() ([]ServiceInfo, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, fmt.Errorf("connect to service manager: %w", err)
	}
	defer m.Disconnect()

	names, err := m.ListServices()
	if err != nil {
		return nil, fmt.Errorf("list services: %w", err)
	}

	out := make([]ServiceInfo, 0, len(names))
	for _, name := range names {
		info := ServiceInfo{Name: name}

		ptr, err := windows.UTF16PtrFromString(name)
		if err != nil {
			out = append(out, info)
			continue
		}
		h, err := windows.OpenService(m.Handle, ptr,
			windows.SERVICE_QUERY_CONFIG|windows.SERVICE_QUERY_STATUS)
		if err != nil {
			// Can't open it; still surface the name with an Unknown state.
			info.State = "Unknown"
			info.StartType = "Unknown"
			out = append(out, info)
			continue
		}

		s := &mgr.Service{Name: name, Handle: h}
		if cfg, err := s.Config(); err == nil {
			info.DisplayName = cfg.DisplayName
			info.Account = cfg.ServiceStartName
			info.Description = cfg.Description
			info.StartType = startTypeString(cfg.StartType, cfg.DelayedAutoStart)
		} else {
			info.StartType = "Unknown"
		}
		if st, err := s.Query(); err == nil {
			info.State = stateString(st.State)
			info.PID = st.ProcessId
		} else {
			info.State = "Unknown"
		}
		s.Close()

		if info.DisplayName == "" {
			info.DisplayName = name
		}
		out = append(out, info)
	}

	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func withService(name string, fn func(*mgr.Service) error) error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(name)
	if err != nil {
		return fmt.Errorf("open %s: %w", name, err)
	}
	defer s.Close()
	return fn(s)
}

func startService(name string) error {
	return withService(name, func(s *mgr.Service) error {
		return startHandle(name, s)
	})
}

func startHandle(name string, s *mgr.Service) error {
	if st, err := s.Query(); err == nil && st.State == svc.Running {
		return nil
	}
	if err := s.Start(); err != nil {
		return fmt.Errorf("start %s: %w", name, err)
	}
	return waitForState(name, s, svc.StartPending, svc.Running)
}

func stopService(name string) error {
	return withService(name, func(s *mgr.Service) error {
		return stopHandle(name, s)
	})
}

func stopHandle(name string, s *mgr.Service) error {
	if st, err := s.Query(); err == nil && st.State == svc.Stopped {
		return nil
	}
	if _, err := s.Control(svc.Stop); err != nil {
		return fmt.Errorf("stop %s: %w", name, err)
	}
	return waitForState(name, s, svc.StopPending, svc.Stopped)
}

// waitForState polls a service until it leaves the pending state, driven by the
// service's own WaitHint/CheckPoint (the pattern the Windows SCM documents)
// rather than a fixed timeout, so a slow-but-healthy service that keeps
// advancing its checkpoint is not reported as a failure. It returns nil once
// the service reaches final, an error if it settles in some other state, and a
// timeout error only if it stalls (no checkpoint progress within the service's
// hint) or exceeds the absolute cap. Transient Query errors are tolerated.
func waitForState(name string, s *mgr.Service, pending, final svc.State) error {
	const (
		absoluteCap    = 2 * time.Minute
		minGrace       = 10 * time.Second // no-progress window when WaitHint is 0
		maxQueryErrors = 5
	)
	deadline := time.Now().Add(absoluteCap)
	progressAt := time.Now()
	oldCheckPoint := uint32(0)
	queryErrors := 0

	for {
		status, err := s.Query()
		if err != nil {
			queryErrors++
			if queryErrors > maxQueryErrors || time.Now().After(deadline) {
				return fmt.Errorf("query %s: %w", name, err)
			}
			time.Sleep(300 * time.Millisecond)
			continue
		}
		queryErrors = 0

		if status.State == final {
			return nil
		}
		if status.State != pending {
			return fmt.Errorf("%s settled in state %q instead of %q",
				name, stateString(status.State), stateString(final))
		}

		if status.CheckPoint > oldCheckPoint {
			oldCheckPoint = status.CheckPoint
			progressAt = time.Now()
		} else {
			grace := time.Duration(status.WaitHint) * time.Millisecond
			if grace < minGrace {
				grace = minGrace
			}
			if time.Since(progressAt) > grace || time.Now().After(deadline) {
				return fmt.Errorf("timed out waiting for %s to reach %s",
					name, stateString(final))
			}
		}

		// Sleep a fraction of the service's hint, clamped to a sane range.
		wait := time.Duration(status.WaitHint) * time.Millisecond / 10
		if wait < 300*time.Millisecond {
			wait = 300 * time.Millisecond
		} else if wait > 10*time.Second {
			wait = 10 * time.Second
		}
		time.Sleep(wait)
	}
}

func restartService(name string) error {
	return withService(name, func(s *mgr.Service) error {
		if err := stopHandle(name, s); err != nil {
			return err
		}
		return startHandle(name, s)
	})
}

func setStartType(name string, startType uint32) error {
	return withService(name, func(s *mgr.Service) error {
		cfg, err := s.Config()
		if err != nil {
			return fmt.Errorf("read config %s: %w", name, err)
		}
		cfg.StartType = startType
		if startType != mgr.StartAutomatic {
			cfg.DelayedAutoStart = false
		}
		if err := s.UpdateConfig(cfg); err != nil {
			return fmt.Errorf("update config %s: %w", name, err)
		}
		return nil
	})
}

// runBatch applies fn to each service concurrently (bounded), so start/stop
// operations that each block waiting for a state transition don't add up
// serially. Results keep the input order (each goroutine writes its own index).
func runBatch(names []string, fn func(string) error) []ActionResult {
	const maxConcurrent = 8
	results := make([]ActionResult, len(names))
	sem := make(chan struct{}, maxConcurrent)
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func(i int, name string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			r := ActionResult{Name: name, OK: true}
			if err := fn(name); err != nil {
				r.OK = false
				r.Error = err.Error()
			}
			results[i] = r
		}(i, name)
	}
	wg.Wait()
	return results
}
