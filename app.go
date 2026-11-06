package main

import "golang.org/x/sys/windows/svc/mgr"

// version is the application version. It is overridden at build time via
// -ldflags "-X main.version=x.y.z"; CI stamps the same value into wails.json.
var version = "dev"

// App is the Wails-bound application object.
type App struct{}

// GetVersion returns the build version so the UI can display it instead of a
// hardcoded string that drifts from the released package/registry version.
func (a *App) GetVersion() string {
	return version
}

// NewApp creates a new App application struct.
func NewApp() *App {
	return &App{}
}

// ---- Service queries ----

// ListServices returns every Windows service with its current state.
func (a *App) ListServices() ([]ServiceInfo, error) {
	return listServices()
}

// QueryStatus returns just the state and PID of the named services, for polling.
func (a *App) QueryStatus(names []string) ([]ServiceStatus, error) {
	return queryStatus(names)
}

// ---- Service actions (batched) ----

func (a *App) StartServices(names []string) []ActionResult {
	return runBatch(names, startService)
}

func (a *App) StopServices(names []string) []ActionResult {
	return runBatch(names, stopService)
}

func (a *App) RestartServices(names []string) []ActionResult {
	return runBatch(names, restartService)
}

// SetStartType sets the startup type ("auto", "manual" or "disabled") for the
// given services.
func (a *App) SetStartType(names []string, startType string) []ActionResult {
	value, err := startTypeValue(startType)
	return runBatch(names, func(m *mgr.Mgr, name string) error {
		if err != nil {
			return err
		}
		return setStartType(m, name, value)
	})
}

// ---- Config / custom views ----

func (a *App) GetConfig() (Config, error) {
	return loadConfig()
}

func (a *App) SaveConfig(cfg Config) error {
	return saveConfig(cfg)
}

// ---- Details, recovery and logs ----

func (a *App) GetServiceDetails(name string) (ServiceDetails, error) {
	return getServiceDetails(name)
}

func (a *App) SetRecovery(name string, r Recovery) error {
	return setRecovery(name, r)
}

// OpenLogs opens the service's log file, or its folder when it has none, and
// returns the path it opened.
func (a *App) OpenLogs(name string) (string, error) {
	return openLogs(name)
}

// OpenEventViewer opens Event Viewer filtered to the service's events.
// displayName is how the Service Control Manager names it in its own events.
func (a *App) OpenEventViewer(name, displayName string) error {
	return openEventViewer(name, displayName)
}

// RevealPath shows a file selected in Explorer.
func (a *App) RevealPath(path string) error {
	return revealPath(path)
}

// OpenPath opens a file with its default program.
func (a *App) OpenPath(path string) error {
	return openPath(path)
}
