package app

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/tailscale/win"
)

const (
	seeMaskNoAsync = 0x00000100
	seeMaskNoUI    = 0x00000400
	swShowNormal   = 1
	coinitShellSTA = 0x2 | 0x4 // APARTMENTTHREADED | DISABLE_OLE1DDE
)

var (
	shell32        = syscall.NewLazyDLL("shell32.dll")
	ole32          = syscall.NewLazyDLL("ole32.dll")
	shellExecuteEx = shell32.NewProc("ShellExecuteExW")
	coInitializeEx = ole32.NewProc("CoInitializeEx")
	coUninitialize = ole32.NewProc("CoUninitialize")
)

// shellExecuteInfo matches SHELLEXECUTEINFOW on both 32-bit and 64-bit Windows.
type shellExecuteInfo struct {
	Size       uint32
	Mask       uint32
	Window     uintptr
	Verb       *uint16
	File       *uint16
	Parameters *uint16
	Directory  *uint16
	Show       int32
	Instance   uintptr
	IDList     uintptr
	Class      *uint16
	ClassKey   uintptr
	HotKey     uint32
	Icon       uintptr
	Process    uintptr
}

func openShellDirectory(directory string, execute func(*shellExecuteInfo) error) error {
	file, err := syscall.UTF16PtrFromString(directory)
	if err != nil {
		return fmt.Errorf("笔记库目录无效：%w", err)
	}
	verb, _ := syscall.UTF16PtrFromString("open")
	info := shellExecuteInfo{
		Mask: seeMaskNoAsync | seeMaskNoUI,
		Verb: verb,
		File: file,
		Show: swShowNormal,
	}
	info.Size = uint32(unsafe.Sizeof(info))
	if err := execute(&info); err != nil {
		return fmt.Errorf("无法打开文件浏览器：%w", err)
	}
	return nil
}

const (
	fosPickFolders      = 0x00000020
	fosForceFileSystem  = 0x00000040
	fosAllowMultiSelect = 0x00000200
	fosPathMustExist    = 0x00000800
	fosFileMustExist    = 0x00001000
	fosNoChangeDir      = 0x00000008
	sigdnFileSysPath    = 0x80058000
	hresultCancelled    = 0x800704C7
	rpcEChangedMode     = 0x80010106
	minFolderDialogArea = 200 * 150
)

// IFileOpenDialog vtable. Order matches the COM interface, including the
// inherited IFileDialog and IModalWindow methods.
type fileOpenDialogVtbl struct {
	QueryInterface      uintptr
	AddRef              uintptr
	Release             uintptr
	Show                uintptr
	SetFileTypes        uintptr
	SetFileTypeIndex    uintptr
	GetFileTypeIndex    uintptr
	Advise              uintptr
	Unadvise            uintptr
	SetOptions          uintptr
	GetOptions          uintptr
	SetDefaultFolder    uintptr
	SetFolder           uintptr
	GetFolder           uintptr
	GetCurrentSelection uintptr
	SetFileName         uintptr
	GetFileName         uintptr
	SetTitle            uintptr
	SetOkButtonLabel    uintptr
	SetFileNameLabel    uintptr
	GetResult           uintptr
	AddPlace            uintptr
	SetDefaultExtension uintptr
	Close               uintptr
	SetClientGuid       uintptr
	ClearClientData     uintptr
	SetFilter           uintptr
	GetResults          uintptr
	GetSelectedItems    uintptr
}

type fileOpenDialog struct {
	vtbl *fileOpenDialogVtbl
}

type shellItemVtbl struct {
	QueryInterface uintptr
	AddRef         uintptr
	Release        uintptr
	BindToHandler  uintptr
	GetParent      uintptr
	GetDisplayName uintptr
	GetAttributes  uintptr
	Compare        uintptr
}

type shellItem struct {
	vtbl *shellItemVtbl
}

var (
	user32EnumThreadWindows = syscall.NewLazyDLL("user32.dll").NewProc("EnumThreadWindows")
	enumWindowCB            = syscall.NewCallback(onEnumThreadWindow)
	enumWindowMu            sync.Mutex
	enumWindowBest          win.HWND
	enumWindowArea          int32
	clsidFileOpenDialog     = win.CLSID{Data1: 0xDC1C5A9C, Data2: 0xE88A, Data3: 0x4DDE, Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7}}
	iidFileOpenDialog       = win.IID{Data1: 0xD57C7288, Data2: 0xD4AD, Data3: 0x4768, Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60}}
)

// folderDialogOptions keeps a single existing directory. File-must-exist and
// multi-select are cleared so the dialog cannot return a file list.
func folderDialogOptions(current uint32) uint32 {
	current &^= fosFileMustExist | fosAllowMultiSelect
	current |= fosPickFolders | fosForceFileSystem | fosPathMustExist | fosNoChangeDir
	return current
}

// folderPickResult maps the dialog HRESULT. Cancel is not an error.
func folderPickResult(hr uint32) (bool, error) {
	if hr == hresultCancelled {
		return true, nil
	}
	if int32(hr) < 0 {
		return false, fmt.Errorf("无法打开文件夹选择器（0x%08X）", hr)
	}
	return false, nil
}

func pickFolderOnDesktop(ctx context.Context) (string, bool, error) {
	unlock, canceled, err := lockFolderPicker(ctx)
	if err != nil || canceled {
		return "", canceled, err
	}
	defer unlock()
	return showWindowsFolderDialog(ctx)
}

// showWindowsFolderDialog opens the modern folder dialog on an STA thread.
// owner HWND 0 gives the dialog its own taskbar button. A helper raises that
// window above the browser, and closes it when the request is canceled.
func showWindowsFolderDialog(ctx context.Context) (string, bool, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr := win.CoInitializeEx(nil, win.COINIT_APARTMENTTHREADED|win.COINIT_DISABLE_OLE1DDE)
	if win.SUCCEEDED(hr) {
		defer win.CoUninitialize()
	} else if uint32(hr) != rpcEChangedMode {
		return "", false, fmt.Errorf("无法初始化文件夹选择器（0x%08X）", uint32(hr))
	} else {
		return "", false, fmt.Errorf("无法打开文件夹选择器：当前线程的 COM 模式不受支持")
	}

	var raw unsafe.Pointer
	hr = win.CoCreateInstance(&clsidFileOpenDialog, nil, win.CLSCTX_INPROC_SERVER, &iidFileOpenDialog, &raw)
	if win.FAILED(hr) || raw == nil {
		return "", false, fmt.Errorf("无法创建文件夹选择器（0x%08X）", uint32(hr))
	}
	dialog := (*fileOpenDialog)(raw)
	defer releaseCOM(raw, dialog.vtbl.Release)

	var options uint32
	if hr = callCOM(dialog.vtbl.GetOptions, uintptr(raw), uintptr(unsafe.Pointer(&options))); win.FAILED(hr) {
		return "", false, fmt.Errorf("无法配置文件夹选择器（0x%08X）", uint32(hr))
	}
	options = folderDialogOptions(options)
	if hr = callCOM(dialog.vtbl.SetOptions, uintptr(raw), uintptr(options)); win.FAILED(hr) {
		return "", false, fmt.Errorf("无法配置文件夹选择器（0x%08X）", uint32(hr))
	}
	title, err := syscall.UTF16PtrFromString("选择一个笔记仓库文件夹")
	if err != nil {
		return "", false, err
	}
	if hr = callCOM(dialog.vtbl.SetTitle, uintptr(raw), uintptr(unsafe.Pointer(title))); win.FAILED(hr) {
		return "", false, fmt.Errorf("无法配置文件夹选择器（0x%08X）", uint32(hr))
	}

	stopRaise := make(chan struct{})
	defer close(stopRaise)
	go raiseFolderDialog(win.GetCurrentThreadId(), stopRaise, ctx)

	hr = callCOM(dialog.vtbl.Show, uintptr(raw), 0)
	if ctx.Err() != nil {
		return "", true, nil
	}
	if canceled, pickErr := folderPickResult(uint32(hr)); canceled || pickErr != nil {
		return "", canceled, pickErr
	}

	var item *shellItem
	if hr = callCOM(dialog.vtbl.GetResult, uintptr(raw), uintptr(unsafe.Pointer(&item))); win.FAILED(hr) || item == nil {
		return "", false, fmt.Errorf("无法读取所选目录（0x%08X）", uint32(hr))
	}
	defer releaseCOM(unsafe.Pointer(item), item.vtbl.Release)
	folder, err := shellItemPath(item)
	if err != nil {
		return "", false, err
	}
	if strings.TrimSpace(folder) == "" {
		return "", true, nil
	}
	return folder, false, nil
}

func raiseFolderDialog(threadID uint32, stop <-chan struct{}, ctx context.Context) {
	ticker := time.NewTicker(30 * time.Millisecond)
	defer ticker.Stop()
	var hwnd win.HWND
	raised := false
	for {
		select {
		case <-stop:
			return
		case <-ctx.Done():
			dismissFolderDialog(threadID, hwnd, stop)
			return
		case <-ticker.C:
			if raised {
				continue
			}
			hwnd = visibleThreadWindow(threadID)
			if hwnd == 0 {
				continue
			}
			placeFolderDialogInFront(hwnd)
			raised = true
		}
	}
}

func dismissFolderDialog(threadID uint32, hwnd win.HWND, stop <-chan struct{}) {
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for hwnd == 0 {
		hwnd = visibleThreadWindow(threadID)
		if hwnd != 0 {
			break
		}
		select {
		case <-stop:
			return
		case <-timeout.C:
			return
		case <-ticker.C:
		}
	}
	win.PostMessage(hwnd, win.WM_CLOSE, 0, 0)
}

func placeFolderDialogInFront(hwnd win.HWND) {
	const flags = win.SWP_NOMOVE | win.SWP_NOSIZE | win.SWP_SHOWWINDOW
	win.SetWindowPos(hwnd, win.HWND_TOPMOST, 0, 0, 0, 0, flags)
	win.SetWindowPos(hwnd, win.HWND_NOTOPMOST, 0, 0, 0, 0, flags)
	win.SetForegroundWindow(hwnd)
}

func onEnumThreadWindow(hwnd, _ uintptr) uintptr {
	handle := win.HWND(hwnd)
	if !win.IsWindowVisible(handle) {
		return 1
	}
	var rect win.RECT
	if !win.GetWindowRect(handle, &rect) {
		return 1
	}
	area := rect.Width() * rect.Height()
	if area < minFolderDialogArea || area <= enumWindowArea {
		return 1
	}
	enumWindowArea = area
	enumWindowBest = handle
	return 1
}

func visibleThreadWindow(threadID uint32) win.HWND {
	enumWindowMu.Lock()
	defer enumWindowMu.Unlock()
	enumWindowBest = 0
	enumWindowArea = 0
	_, _, _ = user32EnumThreadWindows.Call(uintptr(threadID), enumWindowCB, 0)
	return enumWindowBest
}

func shellItemPath(item *shellItem) (string, error) {
	var name *uint16
	hr := callCOM(item.vtbl.GetDisplayName, uintptr(unsafe.Pointer(item)), sigdnFileSysPath, uintptr(unsafe.Pointer(&name)))
	if name != nil {
		defer win.CoTaskMemFree(uintptr(unsafe.Pointer(name)))
	}
	if win.FAILED(hr) {
		return "", fmt.Errorf("无法读取所选目录（0x%08X）", uint32(hr))
	}
	return win.UTF16PtrToString(name), nil
}

func callCOM(fn uintptr, args ...uintptr) win.HRESULT {
	result, _, _ := syscall.SyscallN(fn, args...)
	return win.HRESULT(int32(uint32(result)))
}

func releaseCOM(obj unsafe.Pointer, release uintptr) {
	if obj == nil || release == 0 {
		return
	}
	_, _, _ = syscall.SyscallN(release, uintptr(obj))
}

func openDirectoryOnDesktop(directory string) error {
	// Shell extensions can require STA COM. Keep initialization, execution and
	// cleanup on the same thread; this HTTP worker has no Windows message loop.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	result, _, _ := coInitializeEx.Call(0, coinitShellSTA)
	if int32(result) < 0 {
		return fmt.Errorf("无法初始化 Windows Shell：HRESULT 0x%08X", uint32(result))
	}
	defer coUninitialize.Call()
	return openShellDirectory(directory, func(info *shellExecuteInfo) error {
		// NOASYNC completes the shell handoff before returning; SW_SHOWNORMAL
		// explicitly requests a visible window even when Echo starts hidden.
		ok, _, callErr := shellExecuteEx.Call(uintptr(unsafe.Pointer(info)))
		if ok == 0 {
			if callErr != syscall.Errno(0) {
				return callErr
			}
			return fmt.Errorf("Windows Shell 拒绝打开目录（代码 %d）", info.Instance)
		}
		return nil
	})
}
