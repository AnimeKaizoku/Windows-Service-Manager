package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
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

// ServiceStatus is the runtime state of one service, without its config.
type ServiceStatus struct {
	Name  string `json:"name"`
	State string `json:"state"`
	PID   uint32 `json:"pid"`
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

func connect() (*mgr.Mgr, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, fmt.Errorf("connect to service manager: %w", err)
	}
	return m, nil
}

// enumServices returns every Win32 service with its display name, state and
// PID from a single SCM call.
func enumServices(m *mgr.Mgr) ([]windows.ENUM_SERVICE_STATUS_PROCESS, error) {
	var bytesNeeded, returned uint32
	var buf []byte
	for {
		var p *byte
		if len(buf) > 0 {
			p = &buf[0]
		}
		err := windows.EnumServicesStatusEx(m.Handle, windows.SC_ENUM_PROCESS_INFO,
			windows.SERVICE_WIN32, windows.SERVICE_STATE_ALL,
			p, uint32(len(buf)), &bytesNeeded, &returned, nil, nil)
		if err == nil {
			break
		}
		if err != syscall.ERROR_MORE_DATA || bytesNeeded <= uint32(len(buf)) {
			return nil, fmt.Errorf("list services: %w", err)
		}
		buf = make([]byte, bytesNeeded)
	}
	if returned == 0 {
		return nil, nil
	}
	return unsafe.Slice((*windows.ENUM_SERVICE_STATUS_PROCESS)(unsafe.Pointer(&buf[0])), int(returned)), nil
}

// openAccess opens a service with only the given access rights; mgr.OpenService
// always asks for full access, which protected services refuse.
func openAccess(m *mgr.Mgr, name string, access uint32) (*mgr.Service, error) {
	ptr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	h, err := windows.OpenService(m.Handle, ptr, access)
	if err != nil {
		return nil, err
	}
	return &mgr.Service{Name: name, Handle: h}, nil
}

// listServices enumerates every service using read-only access so that we can
// still report services that deny full access.
func listServices() ([]ServiceInfo, error) {
	m, err := connect()
	if err != nil {
		return nil, err
	}
	defer m.Disconnect()

	entries, err := enumServices(m)
	if err != nil {
		return nil, err
	}
	out := make([]ServiceInfo, 0, len(entries))
	for _, e := range entries {
		st := e.ServiceStatusProcess
		info := ServiceInfo{
			Name:        windows.UTF16PtrToString(e.ServiceName),
			DisplayName: windows.UTF16PtrToString(e.DisplayName),
			State:       stateString(svc.State(st.CurrentState)),
			PID:         st.ProcessId,
			StartType:   "Unknown",
		}
		if s, err := openAccess(m, info.Name, windows.SERVICE_QUERY_CONFIG); err == nil {
			if cfg, err := s.Config(); err == nil {
				info.Account = cfg.ServiceStartName
				info.Description = cfg.Description
				info.StartType = startTypeString(cfg.StartType, cfg.DelayedAutoStart)
			}
			s.Close()
		}
		if info.DisplayName == "" {
			info.DisplayName = info.Name
		}
		out = append(out, info)
	}

	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// queryStatus returns the state and PID of the named services from one
// enumeration, skipping the per-service config reads listServices does, so it
// is cheap enough to poll. Names no longer present are left out.
func queryStatus(names []string) ([]ServiceStatus, error) {
	m, err := connect()
	if err != nil {
		return nil, err
	}
	defer m.Disconnect()

	entries, err := enumServices(m)
	if err != nil {
		return nil, err
	}
	want := make(map[string]bool, len(names))
	for _, n := range names {
		want[n] = true
	}
	out := make([]ServiceStatus, 0, len(names))
	for _, e := range entries {
		name := windows.UTF16PtrToString(e.ServiceName)
		if want[name] {
			st := e.ServiceStatusProcess
			out = append(out, ServiceStatus{Name: name, State: stateString(svc.State(st.CurrentState)), PID: st.ProcessId})
		}
	}
	return out, nil
}

func withService(name string, fn func(*mgr.Mgr, *mgr.Service) error) error {
	m, err := connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	return withOpen(m, name, func(s *mgr.Service) error { return fn(m, s) })
}

func withOpen(m *mgr.Mgr, name string, fn func(*mgr.Service) error) error {
	s, err := m.OpenService(name)
	if err != nil {
		return fmt.Errorf("open %s: %w", name, err)
	}
	defer s.Close()
	return fn(s)
}

// stallTimeout is how long to wait without progress. Services report their own
// estimate in WaitHint; slow ones get that, everything else gets 30 seconds.
func stallTimeout(st svc.Status) time.Duration {
	d := time.Duration(st.WaitHint) * time.Millisecond
	if d < 30*time.Second {
		d = 30 * time.Second
	}
	return d
}

// waitState polls until the service reaches want. Like the SCM sample code, it
// keeps waiting while the service advances its checkpoint and only gives up
// once a full wait hint passes without progress.
func waitState(name string, s *mgr.Service, want svc.State) error {
	st, err := s.Query()
	if err != nil {
		return fmt.Errorf("query %s: %w", name, err)
	}
	checkpoint := st.CheckPoint
	deadline := time.Now().Add(stallTimeout(st))
	for st.State != want {
		if want == svc.Running && st.State == svc.Stopped {
			code := st.Win32ExitCode
			if code == uint32(windows.ERROR_SERVICE_SPECIFIC_ERROR) {
				code = st.ServiceSpecificExitCode
			}
			return fmt.Errorf("%s stopped while starting (exit code %d)", name, code)
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out waiting for %s to reach %s", name, stateString(want))
		}
		time.Sleep(300 * time.Millisecond)
		if st, err = s.Query(); err != nil {
			return fmt.Errorf("query %s: %w", name, err)
		}
		if st.CheckPoint != checkpoint {
			checkpoint = st.CheckPoint
			deadline = time.Now().Add(stallTimeout(st))
		}
	}
	return nil
}

func startService(m *mgr.Mgr, name string) error {
	return withOpen(m, name, func(s *mgr.Service) error { return startHandle(name, s) })
}

// startHandle starts s and waits for it to run. A service already part-way
// through starting is waited on; one part-way through stopping is let finish
// first, since the SCM rejects Start until it has.
func startHandle(name string, s *mgr.Service) error {
	st, err := s.Query()
	if err != nil {
		return fmt.Errorf("query %s: %w", name, err)
	}
	switch st.State {
	case svc.Running:
		return nil
	case svc.StartPending:
		return waitState(name, s, svc.Running)
	case svc.StopPending:
		if err := waitState(name, s, svc.Stopped); err != nil {
			return err
		}
	}
	if err := s.Start(); err != nil {
		return fmt.Errorf("start %s: %w", name, err)
	}
	return waitState(name, s, svc.Running)
}

func stopService(m *mgr.Mgr, name string) error {
	return withOpen(m, name, func(s *mgr.Service) error {
		_, err := stopWithDependents(m, name, s)
		return err
	})
}

// stopWithDependents stops the running services that depend on s, then s,
// since the SCM refuses to stop a service while its dependents run. The SCM
// lists direct and indirect dependents together, already in stop order. It
// returns the dependents it stopped, in that order.
func stopWithDependents(m *mgr.Mgr, name string, s *mgr.Service) ([]string, error) {
	deps, err := s.ListDependentServices(svc.Active)
	if err != nil {
		return nil, fmt.Errorf("list dependents of %s: %w", name, err)
	}
	var stopped []string
	for _, d := range deps {
		if err := withOpen(m, d, func(ds *mgr.Service) error { return stopHandle(d, ds) }); err != nil {
			return stopped, err
		}
		stopped = append(stopped, d)
	}
	return stopped, stopHandle(name, s)
}

// stopHandle stops s and waits for it. A service part-way through starting
// can't accept Stop yet, so it is let reach Running first.
func stopHandle(name string, s *mgr.Service) error {
	st, err := s.Query()
	if err != nil {
		return fmt.Errorf("query %s: %w", name, err)
	}
	switch st.State {
	case svc.Stopped:
		return nil
	case svc.StopPending:
		return waitState(name, s, svc.Stopped)
	case svc.StartPending:
		if err := waitState(name, s, svc.Running); err != nil {
			if st, qerr := s.Query(); qerr == nil && st.State == svc.Stopped {
				return nil
			}
			return err
		}
	}
	if _, err := s.Control(svc.Stop); err != nil {
		return fmt.Errorf("stop %s: %w", name, err)
	}
	return waitState(name, s, svc.Stopped)
}

// restartService stops s along with any running dependents, starts s, then
// brings the dependents back in reverse stop order. Dependents are restarted
// even if s fails to stop or start, so a failed restart doesn't leave them down.
func restartService(m *mgr.Mgr, name string) error {
	return withOpen(m, name, func(s *mgr.Service) error {
		deps, err := stopWithDependents(m, name, s)
		if err == nil {
			err = startHandle(name, s)
		}
		for i := len(deps) - 1; i >= 0; i-- {
			d := deps[i]
			derr := withOpen(m, d, func(ds *mgr.Service) error { return startHandle(d, ds) })
			if err == nil && derr != nil {
				err = fmt.Errorf("restart dependent: %w", derr)
			}
		}
		return err
	})
}

func setStartType(m *mgr.Mgr, name string, startType uint32) error {
	return withOpen(m, name, func(s *mgr.Service) error {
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

// runBatch applies fn to each name over one SCM connection. If connecting
// fails, every name reports that error.
func runBatch(names []string, fn func(*mgr.Mgr, string) error) []ActionResult {
	m, connErr := connect()
	if connErr == nil {
		defer m.Disconnect()
	}
	results := make([]ActionResult, 0, len(names))
	for _, name := range names {
		r := ActionResult{Name: name, OK: true}
		err := connErr
		if err == nil {
			err = fn(m, name)
		}
		if err != nil {
			r.OK = false
			r.Error = err.Error()
		}
		results = append(results, r)
	}
	return results
}

// ---- Details, recovery and logs ----

// RecoveryStep is one failure action: "none", "restart", "reboot" or "run".
type RecoveryStep struct {
	Type    string `json:"type"`
	DelayMs uint32 `json:"delayMs"`
}

// Recovery is a service's failure-action settings. Steps[i] applies to the
// (i+1)th failure; the last step repeats for every failure after that.
type Recovery struct {
	Steps          []RecoveryStep `json:"steps"`
	ResetPeriodSec uint32         `json:"resetPeriodSec"`
	Command        string         `json:"command"`  // program for "run" steps; read-only here
	NonCrash       bool           `json:"nonCrash"` // also act when the service stops with an error
}

// ServiceDetails is the extra information shown when a row is expanded.
type ServiceDetails struct {
	Name         string   `json:"name"`
	Description  string   `json:"description"`
	BinaryPath   string   `json:"binaryPath"`
	ExePath      string   `json:"exePath"`
	Dependencies []string `json:"dependencies"`
	Dependents   []string `json:"dependents"`
	Recovery     Recovery `json:"recovery"`
	LogFiles     []string `json:"logFiles"`
}

var recoveryTypes = map[int]string{
	mgr.NoAction:       "none",
	mgr.ServiceRestart: "restart",
	mgr.ComputerReboot: "reboot",
	mgr.RunCommand:     "run",
}

func recoveryTypeValue(name string) int {
	switch name {
	case "restart":
		return mgr.ServiceRestart
	case "reboot":
		return mgr.ComputerReboot
	case "run":
		return mgr.RunCommand
	default:
		return mgr.NoAction
	}
}

func getServiceDetails(name string) (ServiceDetails, error) {
	d := ServiceDetails{Name: name, Dependencies: []string{}, Dependents: []string{}, LogFiles: []string{}}
	m, err := connect()
	if err != nil {
		return d, err
	}
	defer m.Disconnect()

	s, err := openAccess(m, name,
		windows.SERVICE_QUERY_CONFIG|windows.SERVICE_QUERY_STATUS|windows.SERVICE_ENUMERATE_DEPENDENTS)
	if err != nil {
		return d, fmt.Errorf("open %s: %w", name, err)
	}
	defer s.Close()

	cfg, err := s.Config()
	if err != nil {
		return d, fmt.Errorf("read config %s: %w", name, err)
	}
	d.Description = cfg.Description
	d.BinaryPath = cfg.BinaryPathName
	d.ExePath = exePath(cfg.BinaryPathName)
	if cfg.Dependencies != nil {
		d.Dependencies = cfg.Dependencies
	}
	if deps, err := s.ListDependentServices(svc.AnyActivity); err == nil && deps != nil {
		d.Dependents = deps
	}

	d.Recovery.Steps = []RecoveryStep{}
	if actions, err := s.RecoveryActions(); err == nil {
		for _, a := range actions {
			d.Recovery.Steps = append(d.Recovery.Steps, RecoveryStep{
				Type:    recoveryTypes[a.Type],
				DelayMs: uint32(a.Delay / time.Millisecond),
			})
		}
	}
	d.Recovery.ResetPeriodSec, _ = s.ResetPeriod()
	d.Recovery.Command, _ = s.RecoveryCommand()
	d.Recovery.NonCrash, _ = s.RecoveryActionsOnNonCrashFailures()
	d.LogFiles = nssmLogFiles(name)
	return d, nil
}

// setRecovery replaces the failure actions. The "run" command itself is left
// as configured.
func setRecovery(name string, r Recovery) error {
	return withService(name, func(_ *mgr.Mgr, s *mgr.Service) error {
		var actions []mgr.RecoveryAction
		anyAction := false
		for _, step := range r.Steps {
			t := recoveryTypeValue(step.Type)
			if t == mgr.ComputerReboot {
				if err := enableShutdownPrivilege(); err != nil {
					return fmt.Errorf("enable shutdown privilege: %w", err)
				}
			}
			anyAction = anyAction || t != mgr.NoAction
			actions = append(actions, mgr.RecoveryAction{Type: t, Delay: time.Duration(step.DelayMs) * time.Millisecond})
		}
		var err error
		if anyAction {
			err = s.SetRecoveryActions(actions, r.ResetPeriodSec)
		} else {
			err = s.ResetRecoveryActions()
		}
		if err != nil {
			return fmt.Errorf("set recovery %s: %w", name, err)
		}
		if err := s.SetRecoveryActionsOnNonCrashFailures(r.NonCrash); err != nil {
			return fmt.Errorf("set recovery %s: %w", name, err)
		}
		return nil
	})
}

// enableShutdownPrivilege turns on SeShutdownPrivilege for this process. The
// SCM requires it to set a "restart the computer" recovery action, and admin
// tokens hold it disabled by default.
func enableShutdownPrivilege() error {
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(),
		windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token); err != nil {
		return err
	}
	defer token.Close()
	var luid windows.LUID
	if err := windows.LookupPrivilegeValue(nil, windows.StringToUTF16Ptr("SeShutdownPrivilege"), &luid); err != nil {
		return err
	}
	tp := windows.Tokenprivileges{PrivilegeCount: 1}
	tp.Privileges[0] = windows.LUIDAndAttributes{Luid: luid, Attributes: windows.SE_PRIVILEGE_ENABLED}
	return windows.AdjustTokenPrivileges(token, false, &tp, 0, nil, nil)
}

// exePath pulls the executable out of an ImagePath such as
// `"C:\Program Files\x\x.exe" -arg` or `C:\Windows\system32\svchost.exe -k netsvcs`.
func exePath(binaryPath string) string {
	p := strings.TrimSpace(binaryPath)
	if strings.HasPrefix(p, `"`) {
		if end := strings.Index(p[1:], `"`); end >= 0 {
			return p[1 : end+1]
		}
		return strings.Trim(p, `"`)
	}
	for i := 0; i+4 <= len(p); i++ {
		if strings.EqualFold(p[i:i+4], ".exe") {
			return p[:i+4]
		}
	}
	if i := strings.Index(p, " "); i >= 0 {
		return p[:i]
	}
	return p
}

// nssmLogFiles returns the stdout/stderr files of a service wrapped by NSSM,
// which keeps them under the service's Parameters key.
func nssmLogFiles(name string) []string {
	files := []string{}
	k, err := registry.OpenKey(registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Services\`+name+`\Parameters`, registry.QUERY_VALUE)
	if err != nil {
		return files
	}
	defer k.Close()
	for _, v := range []string{"AppStdout", "AppStderr"} {
		f, _, err := k.GetStringValue(v)
		if err != nil || f == "" {
			continue
		}
		if expanded, err := registry.ExpandString(f); err == nil {
			f = expanded
		}
		if !slices.Contains(files, f) {
			files = append(files, f)
		}
	}
	return files
}

// openLogs opens the service's NSSM log file if it has one, otherwise shows
// its executable in Explorer. It returns what it opened.
func openLogs(name string) (string, error) {
	d, err := getServiceDetails(name)
	if err != nil {
		return "", err
	}
	for _, f := range d.LogFiles {
		if _, err := os.Stat(f); err == nil {
			return f, openPath(f)
		}
	}
	if d.ExePath == "" {
		return "", fmt.Errorf("%s has no log file or executable path", name)
	}
	return filepath.Dir(d.ExePath), revealPath(d.ExePath)
}

func openPath(path string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, file, nil, nil, windows.SW_SHOWNORMAL)
}

// startRaw runs exe with a literal command line. Explorer and Event Viewer
// parse `/flag,"path"` themselves and break on Go's usual argument quoting.
func startRaw(exe, args string) error {
	cmd := exec.Command(exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: exe + " " + args}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func revealPath(path string) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}
	return startRaw("explorer.exe", `/select,"`+path+`"`)
}

// openEventViewer opens Event Viewer on a custom view of the events logged by
// the service, plus the Service Control Manager's events about it (start,
// stop, crash), which name it by display name.
func openEventViewer(name, display string) error {
	if display == "" {
		display = name
	}
	cfgPath, err := configPath()
	if err != nil {
		return err
	}
	path := filepath.Join(filepath.Dir(cfgPath), "eventview.xml")
	if err := os.WriteFile(path, []byte(eventView(name, display)), 0o644); err != nil {
		return err
	}
	return startRaw("eventvwr.exe", `/v:"`+path+`"`)
}

// eventView builds an Event Viewer custom view file for the service.
func eventView(name, display string) string {
	match := display
	if strings.Contains(match, "'") && strings.Contains(match, `"`) {
		match = name // no XPath 1.0 literal can hold both quote characters
	}
	n, dn := xpathLiteral(name), xpathLiteral(match)
	query := `<QueryList><Query Id="0" Path="System">` +
		`<Select Path="System">*[System[Provider[@Name=` + n + `]]]</Select>` +
		`<Select Path="System">*[System[Provider[@Name='Service Control Manager']] and EventData[Data=` + dn + ` or Data=` + n + `]]</Select>` +
		`<Select Path="Application">*[System[Provider[@Name=` + n + ` or @Name=` + dn + `]]]</Select>` +
		`</Query></QueryList>`
	return `<ViewerConfig><QueryConfig><QueryParams><UserQuery/></QueryParams><QueryNode>` +
		`<Name>` + xmlEscape(display) + `</Name>` + query +
		`</QueryNode></QueryConfig></ViewerConfig>`
}

// xpathLiteral quotes s for XPath 1.0, which has no escapes: pick whichever
// quote character s doesn't contain. The result is XML-escaped for the file.
func xpathLiteral(s string) string {
	if strings.Contains(s, "'") {
		return `&quot;` + xmlEscape(s) + `&quot;`
	}
	return "'" + xmlEscape(s) + "'"
}

var xmlEscape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;").Replace
