//go:build windows

// Package win holds the Windows calls the launcher needs: the single-instance
// mutex, the kill-on-close job object and process identity checks. Stdlib only.
package win

import (
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	errorAlreadyExists = syscall.Errno(183)

	processQueryLimited = 0x1000
	processSetQuota     = 0x0100

	jobObjectExtendedLimitInformation = 9
	jobObjectLimitKillOnJobClose      = 0x2000

	// CreateNoWindow keeps the reaper from taking a console window.
	CreateNoWindow = 0x08000000
)

var (
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	procCreateMutexW             = kernel32.NewProc("CreateMutexW")
	procCreateJobObjectW         = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject  = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject = kernel32.NewProc("AssignProcessToJobObject")
	procSetLastError             = kernel32.NewProc("SetLastError")
)

// Acquire creates or opens a named mutex. already reports that another process
// already owns it; release closes this handle exactly once.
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
		once.Do(func() { syscall.CloseHandle(syscall.Handle(h)) })
	}
	return release, already, nil
}

// WaitFree polls a named mutex until no other process holds it or timeout ends.
func WaitFree(name string, timeout, interval time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		release, already, err := Acquire(name)
		if err == nil {
			if !already {
				release()
				return true
			}
			release()
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(interval)
	}
}

type jobBasicLimit struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobExtendedLimit struct {
	Basic                 jobBasicLimit
	Io                    ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

// Job is a kill-on-close job object; closing it kills every member process.
type Job struct {
	h    syscall.Handle
	once sync.Once
}

// NewJob creates a job object whose close kills everything still inside it.
func NewJob() (*Job, error) {
	h, _, callErr := procCreateJobObjectW.Call(0, 0)
	if h == 0 {
		return nil, callErr
	}
	j := &Job{h: syscall.Handle(h)}
	info := jobExtendedLimit{}
	info.Basic.LimitFlags = jobObjectLimitKillOnJobClose
	ok, _, err := procSetInformationJobObject.Call(
		uintptr(j.h),
		jobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if ok == 0 {
		j.Close()
		return nil, err
	}
	return j, nil
}

// Assign puts pid inside the job.
func (j *Job) Assign(pid int) error {
	h, err := syscall.OpenProcess(processSetQuota|syscall.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	ok, _, callErr := procAssignProcessToJobObject.Call(uintptr(j.h), uintptr(h))
	if ok == 0 {
		return callErr
	}
	return nil
}

// Close closes the job handle, which kills remaining members. It is idempotent.
func (j *Job) Close() error {
	var err error
	j.once.Do(func() {
		err = syscall.CloseHandle(j.h)
	})
	return err
}

// Process is one running process with the identity fields the journal records.
type Process struct {
	PID     int
	Image   string
	Started time.Time
}

// ListNamed returns processes whose image matches one of names.
func ListNamed(names []string) []Process {
	want := make(map[string]bool, len(names))
	for _, n := range names {
		want[strings.ToLower(n)] = true
	}
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(snap)
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := syscall.Process32First(snap, &entry); err != nil {
		return nil
	}
	var out []Process
	for {
		image := syscall.UTF16ToString(entry.ExeFile[:])
		if want[strings.ToLower(image)] {
			if started, ok := startOf(entry.ProcessID); ok {
				out = append(out, Process{
					PID:     int(entry.ProcessID),
					Image:   image,
					Started: started,
				})
			}
		}
		if err := syscall.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return out
}

// ProcessByPID returns the image and creation time for pid.
func ProcessByPID(pid int) (Process, bool) {
	if pid <= 0 {
		return Process{}, false
	}
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return Process{}, false
	}
	defer syscall.CloseHandle(snap)
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := syscall.Process32First(snap, &entry); err != nil {
		return Process{}, false
	}
	for {
		if int(entry.ProcessID) == pid {
			started, ok := startOf(entry.ProcessID)
			if !ok {
				return Process{}, false
			}
			return Process{
				PID:     pid,
				Image:   syscall.UTF16ToString(entry.ExeFile[:]),
				Started: started,
			}, true
		}
		if err := syscall.Process32Next(snap, &entry); err != nil {
			return Process{}, false
		}
	}
}

func startOf(pid uint32) (time.Time, bool) {
	h, err := syscall.OpenProcess(processQueryLimited, false, pid)
	if err != nil {
		h, err = syscall.OpenProcess(syscall.PROCESS_QUERY_INFORMATION, false, pid)
	}
	if err != nil {
		return time.Time{}, false
	}
	defer syscall.CloseHandle(h)
	var creation, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return time.Time{}, false
	}
	return time.Unix(0, creation.Nanoseconds()), true
}

// KillIfMatches kills pid only when image and creation time still match.
func KillIfMatches(pid int, image string, started time.Time, tolerance time.Duration) (bool, error) {
	if started.IsZero() || image == "" {
		return false, nil
	}
	p, ok := ProcessByPID(pid)
	if !ok {
		return false, nil
	}
	if !strings.EqualFold(filepath.Base(p.Image), filepath.Base(image)) {
		return false, nil
	}
	delta := p.Started.Sub(started)
	if delta < 0 {
		delta = -delta
	}
	if delta > tolerance {
		return false, nil
	}
	h, err := syscall.OpenProcess(syscall.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return false, err
	}
	defer syscall.CloseHandle(h)
	if err := syscall.TerminateProcess(h, 1); err != nil {
		return false, err
	}
	return true, nil
}

// WaitProcess reports whether pid exited, or is gone, within timeout.
func WaitProcess(pid int, timeout time.Duration) bool {
	if pid <= 0 {
		return true
	}
	h, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return true
	}
	defer syscall.CloseHandle(h)
	ms := int64(timeout / time.Millisecond)
	if ms < 0 {
		ms = 0
	}
	if ms > 0x7fffffff {
		ms = 0x7fffffff
	}
	event, err := syscall.WaitForSingleObject(h, uint32(ms))
	if err != nil {
		return false
	}
	return event == syscall.WAIT_OBJECT_0
}
