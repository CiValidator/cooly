//go:build windows

// Package win holds the Windows calls the lane needs: the single-instance
// mutex now, process discovery once the launcher exists. Stdlib only.
package win

import (
	"sync"
	"syscall"
	"unsafe"
)

const errorAlreadyExists = syscall.Errno(183)

var (
	kernel32         = syscall.NewLazyDLL("kernel32.dll")
	procCreateMutexW = kernel32.NewProc("CreateMutexW")
	procCloseHandle  = kernel32.NewProc("CloseHandle")
	procSetLastError = kernel32.NewProc("SetLastError")
)

// Acquire creates or opens the named mutex. already reports that another
// process already owns it; release closes this handle exactly once.
func Acquire(name string) (release func(), already bool, err error) {
	p, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return nil, false, err
	}
	// CreateMutexW reads last error for ERROR_ALREADY_EXISTS, so clear a stale one.
	procSetLastError.Call(0)
	h, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(p)))
	if h == 0 {
		return nil, false, callErr
	}
	already = callErr == errorAlreadyExists
	var once sync.Once
	release = func() {
		once.Do(func() { procCloseHandle.Call(h) })
	}
	return release, already, nil
}

// OpenCodeServeRunning reports a running opencode-cli serve --service daemon.
// Placeholder: phase 8 fills it in from the launcher, which does the enumeration.
func OpenCodeServeRunning() (bool, int, error) {
	return false, 0, nil
}
