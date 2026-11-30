package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// View is a user-defined grouping of services. A view can match services by
// logon account (substring, case-insensitive), by an explicit list of service
// names, or both. An empty view matches everything.
type View struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Account  string   `json:"account"`  // logon-account filter (substring)
	Services []string `json:"services"` // explicit service names
}

// Config is the persisted application state.
type Config struct {
	Views     []View   `json:"views"`
	Favorites []string `json:"favorites"`
	// AutoRefresh is the status poll interval in seconds; 0 turns it off.
	AutoRefresh int `json:"autoRefresh"`
}

func configPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	appDir := filepath.Join(dir, "KaizokuServiceManager")
	if err := os.MkdirAll(appDir, 0o755); err != nil {
		return "", err
	}
	return filepath.Join(appDir, "config.json"), nil
}

func loadConfig() (Config, error) {
	cfg := Config{Views: []View{}, Favorites: []string{}}
	path, err := configPath()
	if err != nil {
		return cfg, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		// Corrupt config (bad write, external edit): quarantine it so a later
		// save doesn't silently overwrite the user's data, then start clean.
		_ = os.Rename(path, path+".corrupt")
		return Config{Views: []View{}, Favorites: []string{}}, nil
	}
	if cfg.Views == nil {
		cfg.Views = []View{}
	}
	if cfg.Favorites == nil {
		cfg.Favorites = []string{}
	}
	return cfg, nil
}

func saveConfig(cfg Config) error {
	path, err := configPath()
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	// Write atomically: a temp file in the same directory, then rename over the
	// target. os.Rename replaces the destination on Windows (MoveFileEx), so an
	// interrupted or failed write can never truncate the existing config.
	tmp, err := os.CreateTemp(filepath.Dir(path), "config-*.json.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op once the rename succeeds
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
