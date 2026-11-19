package app

import (
	"context"
	"fmt"
	"os"
	"sync"
)

// folderPickMu keeps a single system folder dialog open. A second request
// returns an error instead of stacking another modal behind the browser.
var folderPickMu sync.Mutex

// lockFolderPicker reserves the dialog. A canceled context is reported as a
// user cancel so closing the page does not surface an error. The returned
// unlock function is nil when the pick should not continue.
func lockFolderPicker(ctx context.Context) (func(), bool, error) {
	if ctx.Err() != nil {
		return nil, true, nil
	}
	if !folderPickMu.TryLock() {
		return nil, false, fmt.Errorf("文件夹选择器已经打开")
	}
	if ctx.Err() != nil {
		folderPickMu.Unlock()
		return nil, true, nil
	}
	return folderPickMu.Unlock, false, nil
}

func directoryOpener(goos, directory string) (string, []string, error) {
	switch goos {
	case "darwin":
		return "open", []string{"--", directory}, nil
	case "linux":
		return "xdg-open", []string{directory}, nil
	default:
		return "", nil, fmt.Errorf("当前系统不支持自动打开文件浏览器，请手动打开：%s", directory)
	}
}

func openNotebookDirectory(directory string) error {
	info, err := os.Stat(directory)
	if err != nil {
		return fmt.Errorf("无法访问笔记库目录：%w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("笔记库路径不是文件夹：%s", directory)
	}
	return openDirectoryOnDesktop(directory)
}
