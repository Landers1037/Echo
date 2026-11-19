package app

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestDefaultCommandBlacklistBlocksDeleteCommands(t *testing.T) {
	blacklist := defaultCommandBlacklist()
	blocked := []string{
		"rm -rf /tmp/echo-test",
		"/bin/rm -rf /tmp/echo-test",
		`C:\Windows\System32\rm.exe -rf notes`,
		"RM -rf notes",
		"rmdir empty",
		"unlink file",
		"shred -u file",
		"truncate -s 0 file",
		"dd if=/dev/zero of=disk",
		"mkfs.ext4 /dev/sdb",
		"wipefs -a /dev/sdb",
		"sudo rm -rf notes",
		"sudo -u root rm notes",
		"env rm notes",
		"FOO=1 rm notes",
		"echo keep && rm notes",
		"echo keep | rm notes",
		"echo keep; rm notes",
		"echo $(rm notes)",
		"echo `rm notes`",
		"sh -c \"rm notes\"",
		"bash -lc 'rmdir notes'",
		"cmd /c del notes.txt",
		"cmd.exe /c erase notes.txt",
		"d^el notes.txt",
		"powershell -NoProfile -Command Remove-Item notes.txt",
		"pwsh -c \"Remove-Item notes.txt\"",
		"powershell -Command ri notes.txt",
		"Remove-ItemProperty HKCU:\\Software\\Echo",
		"Clear-Content notes.txt",
		"clc notes.txt",
		"Clear-Item notes.txt",
		"format D:",
		"diskpart",
		"rd /s /q notes",
	}
	for _, line := range blocked {
		allowed, reason := checkCommandPolicy(line, blacklist, nil)
		if allowed {
			t.Errorf("allowed %q", line)
		}
		if !strings.Contains(reason, "黑名单") {
			t.Errorf("reason for %q = %q", line, reason)
		}
	}
	encoded := encodePowerShell("Remove-Item notes.txt")
	allowed, reason := checkCommandPolicy("powershell -EncodedCommand "+encoded, blacklist, nil)
	if allowed || !strings.Contains(reason, "黑名单") {
		t.Fatalf("encoded command: allowed=%v reason=%q", allowed, reason)
	}
}

func TestCommandPolicyAllowsOrdinaryCommandsAndHonorsWhitelist(t *testing.T) {
	blacklist := defaultCommandBlacklist()
	for _, line := range []string{"echo hello", "git status", "Format-Table", "formatter --check", "echo remove-item"} {
		allowed, reason := checkCommandPolicy(line, blacklist, nil)
		if !allowed {
			t.Fatalf("blocked %q: %s", line, reason)
		}
	}
	allowed, reason := checkCommandPolicy("echo hello && git status", blacklist, []string{"echo", "git"})
	if !allowed {
		t.Fatalf("whitelist should allow both parts: %s", reason)
	}
	allowed, reason = checkCommandPolicy("git diff", blacklist, []string{"git status"})
	if allowed || !strings.Contains(reason, "不在白名单") {
		t.Fatalf("prefix whitelist = %v %q", allowed, reason)
	}
	allowed, reason = checkCommandPolicy("printf hi", blacklist, []string{"echo"})
	if allowed || !strings.Contains(reason, "不在白名单") {
		t.Fatalf("whitelist miss = %v %q", allowed, reason)
	}
	allowed, reason = checkCommandPolicy("rm notes", blacklist, []string{"rm", "echo"})
	if allowed || !strings.Contains(reason, "黑名单") {
		t.Fatalf("blacklist must win over whitelist: %v %q", allowed, reason)
	}
	allowed, reason = checkCommandPolicy("   ", blacklist, nil)
	if allowed || !strings.Contains(reason, "不能为空") {
		t.Fatalf("blank = %v %q", allowed, reason)
	}
	allowed, reason = checkCommandPolicy(`echo "unterminated`, blacklist, nil)
	if allowed || !strings.Contains(reason, "无法安全解析") {
		t.Fatalf("unbalanced quote = %v %q", allowed, reason)
	}
}

func TestCommandRulesPersistAndRejectInvalid(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".echo"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".echo", "state.json"), []byte(`{"settings":{"theme":"dark","accent":"#9379b7","assetsDir":".assets"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(s.state.Settings.CommandBlacklist, "\n") != strings.Join(defaultCommandBlacklist(), "\n") || len(s.state.Settings.CommandWhitelist) != 0 {
		t.Fatalf("legacy rules: %#v %#v", s.state.Settings.CommandBlacklist, s.state.Settings.CommandWhitelist)
	}
	h := NewHandler(attachStore(s), false)
	rr := request(t, h, "GET", "/api/commands/defaults", nil)
	var defaultsBody struct {
		Blacklist []string `json:"blacklist"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &defaultsBody); err != nil || rr.Code != 200 || strings.Join(defaultsBody.Blacklist, "\n") != strings.Join(defaultCommandBlacklist(), "\n") {
		t.Fatalf("defaults: %d %s", rr.Code, rr.Body.String())
	}
	stateFile := filepath.Join(root, ".echo", "state.json")
	before, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	rr = request(t, h, "PUT", "/api/settings", map[string]any{"commandBlacklist": []string{"["}})
	if rr.Code != 400 {
		t.Fatalf("invalid rule: %d %s", rr.Code, rr.Body.String())
	}
	after, err := os.ReadFile(stateFile)
	if err != nil || string(before) != string(after) {
		t.Fatalf("invalid rule changed state: %v", err)
	}
	rr = request(t, h, "PUT", "/api/settings", map[string]any{"commandWhitelist": []string{"echo", "git status", "echo"}})
	if rr.Code != 200 || strings.Join(s.state.Settings.CommandWhitelist, ",") != "echo,git status" {
		t.Fatalf("save whitelist: %d %s", rr.Code, rr.Body.String())
	}
	rr = request(t, h, "PUT", "/api/settings", map[string]any{"commandBlacklist": []string{}})
	if rr.Code != 200 || len(s.state.Settings.CommandBlacklist) != 0 || len(s.state.Settings.CommandWhitelist) != 2 {
		t.Fatalf("clear blacklist: %d %#v", rr.Code, s.state.Settings)
	}
	rr = request(t, h, "PUT", "/api/settings", map[string]any{"editorLineNumbers": false})
	if rr.Code != 200 || s.state.Settings.EditorLineNumbers || len(s.state.Settings.CommandBlacklist) != 0 || s.state.Settings.CommandWhitelist[1] != "git status" {
		t.Fatalf("partial update lost rules: %d %#v", rr.Code, s.state.Settings)
	}
	reopened, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(reopened.state.Settings.CommandBlacklist) != 0 || strings.Join(reopened.state.Settings.CommandWhitelist, ",") != "echo,git status" {
		t.Fatalf("rules not persisted: %#v", reopened.state.Settings)
	}
}

func TestCommandRunEndpointExecutesAndBlocks(t *testing.T) {
	s := testStore(t)
	h := NewHandler(attachStore(s), false)
	keep := filepath.Join(s.root, "keep.txt")
	if err := os.WriteFile(keep, []byte("stay"), 0600); err != nil {
		t.Fatal(err)
	}
	rr := request(t, h, "POST", "/api/commands/run", map[string]any{"command": "echo hello-echo && rm keep.txt"})
	var blocked commandResult
	if err := json.Unmarshal(rr.Body.Bytes(), &blocked); err != nil {
		t.Fatal(err)
	}
	if rr.Code != 200 || blocked.Allowed || !strings.Contains(blocked.BlockedReason, "rm") || blocked.Stdout != "" {
		t.Fatalf("compound delete: %d %#v", rr.Code, blocked)
	}
	data, err := os.ReadFile(keep)
	if err != nil || string(data) != "stay" {
		t.Fatalf("blocked command touched the file: %q %v", data, err)
	}
	command := "printf hello-echo > ran.txt"
	if runtime.GOOS == "windows" {
		command = "Set-Content -Path ran.txt -Value hello-echo -Encoding ascii"
	}
	rr = request(t, h, "POST", "/api/commands/run", map[string]any{"command": command})
	var ran commandResult
	if err := json.Unmarshal(rr.Body.Bytes(), &ran); err != nil {
		t.Fatal(err)
	}
	if rr.Code != 200 || !ran.Allowed || ran.ExitCode != 0 {
		t.Fatalf("run: %d %#v", rr.Code, ran)
	}
	written, err := os.ReadFile(filepath.Join(s.root, "ran.txt"))
	if err != nil || !strings.Contains(string(written), "hello-echo") {
		t.Fatalf("output file: %q %v stderr=%q", written, err, ran.Stderr)
	}
	rr = request(t, h, "POST", "/api/commands/run", map[string]any{"command": "echo hello-echo"})
	var echoed commandResult
	if err := json.Unmarshal(rr.Body.Bytes(), &echoed); err != nil {
		t.Fatal(err)
	}
	if !echoed.Allowed || echoed.ExitCode != 0 || !strings.Contains(echoed.Stdout, "hello-echo") {
		t.Fatalf("echo: %#v", echoed)
	}
}

func encodePowerShell(value string) string {
	units := utf16.Encode([]rune(value))
	buf := make([]byte, len(units)*2)
	for i, unit := range units {
		binary.LittleEndian.PutUint16(buf[i*2:], unit)
	}
	return base64.StdEncoding.EncodeToString(buf)
}
