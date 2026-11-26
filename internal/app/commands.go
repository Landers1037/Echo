package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"path"
	"runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxCommandBytes   = 16 * 1024
	maxCommandOutput  = 256 * 1024
	maxCommandRules   = 200
	maxCommandRuleLen = 200
	commandTimeout    = 30 * time.Second
	maxCommandDepth   = 8
	maxCommandParts   = 64
)

// commandResult is the JSON body of POST /api/commands/run.
type commandResult struct {
	Allowed       bool   `json:"allowed"`
	BlockedReason string `json:"blockedReason"`
	Stdout        string `json:"stdout"`
	Stderr        string `json:"stderr"`
	ExitCode      int    `json:"exitCode"`
	DurationMs    int64  `json:"durationMs"`
	Truncated     bool   `json:"truncated"`
}

func defaultCommandBlacklist() []string {
	return []string{
		"rm",
		"rmdir",
		"unlink",
		"shred",
		"truncate",
		"dd",
		"mkfs",
		"mkfs.*",
		"wipefs",
		"del",
		"erase",
		"rd",
		"format",
		"diskpart",
		"Remove-Item",
		"ri",
		"Remove-ItemProperty",
		"rp",
		"Clear-Content",
		"clc",
		"Clear-Item",
		"cli",
	}
}

func normalizeCommandSettings(settings *Settings) error {
	blacklist, err := normalizeCommandRules(settings.CommandBlacklist, defaultCommandBlacklist())
	if err != nil {
		return fmt.Errorf("命令黑名单无效: %w", err)
	}
	whitelist, err := normalizeCommandRules(settings.CommandWhitelist, []string{})
	if err != nil {
		return fmt.Errorf("命令白名单无效: %w", err)
	}
	settings.CommandBlacklist = blacklist
	settings.CommandWhitelist = whitelist
	return nil
}

// normalizeCommandRules trims, drops blanks and comments, and checks glob syntax.
// A nil list uses fallback. An empty list stays empty so a saved "no rules" choice
// is not replaced by the fallback.
func normalizeCommandRules(lines []string, fallback []string) ([]string, error) {
	if lines == nil {
		if fallback == nil {
			return []string{}, nil
		}
		return append([]string{}, fallback...), nil
	}
	out := []string{}
	seen := map[string]bool{}
	for _, line := range lines {
		raw := strings.TrimSpace(line)
		if raw == "" || strings.HasPrefix(raw, "#") {
			continue
		}
		if strings.ContainsRune(raw, '\x00') || !utf8.ValidString(raw) {
			return nil, fmt.Errorf("命令规则包含无效字符")
		}
		if utf8.RuneCountInString(raw) > maxCommandRuleLen {
			return nil, fmt.Errorf("命令规则不能超过 %d 个字符", maxCommandRuleLen)
		}
		fields := strings.Fields(raw)
		if len(fields) == 0 {
			continue
		}
		for _, field := range fields {
			if _, err := path.Match(strings.ToLower(field), "x"); err != nil {
				return nil, fmt.Errorf("命令规则无效：%s", raw)
			}
		}
		canonical := strings.Join(fields, " ")
		key := strings.ToLower(canonical)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, canonical)
	}
	if len(out) > maxCommandRules {
		return nil, fmt.Errorf("命令规则最多 %d 条", maxCommandRules)
	}
	return out, nil
}

func checkCommandPolicy(line string, blacklist []string, whitelist []string) (bool, string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return false, "命令不能为空"
	}
	if len(line) > maxCommandBytes || strings.ContainsRune(line, '\x00') || !utf8.ValidString(line) {
		return false, "命令过长或包含无效字符"
	}
	rulesBlack, err := normalizeCommandRules(blacklist, defaultCommandBlacklist())
	if err != nil {
		return false, err.Error()
	}
	rulesWhite, err := normalizeCommandRules(whitelist, []string{})
	if err != nil {
		return false, err.Error()
	}
	invocations, err := analyzeCommand(line)
	if err != nil {
		return false, err.Error()
	}
	if len(invocations) == 0 {
		return false, "命令不能为空"
	}
	for _, argv := range invocations {
		for _, rule := range rulesBlack {
			if matchCommandRule(rule, argv) {
				return false, fmt.Sprintf("命令被黑名单拦截：%s", rule)
			}
		}
	}
	if len(rulesWhite) > 0 {
		for _, argv := range invocations {
			matched := false
			for _, rule := range rulesWhite {
				if matchCommandRule(rule, argv) {
					matched = true
					break
				}
			}
			if !matched {
				return false, fmt.Sprintf("命令不在白名单中：%s", commandBase(argv[0]))
			}
		}
	}
	return true, ""
}

func matchCommandRule(rule string, argv []string) bool {
	fields := strings.Fields(rule)
	if len(fields) == 0 || len(argv) == 0 || len(fields) > len(argv) {
		return false
	}
	if !matchCommandName(fields[0], argv[0]) {
		return false
	}
	for i := 1; i < len(fields); i++ {
		if !globMatch(strings.ToLower(fields[i]), strings.ToLower(argv[i])) {
			return false
		}
	}
	return true
}

func matchCommandName(pattern, token string) bool {
	needle := strings.ToLower(pattern)
	if strings.ContainsAny(pattern, `/\`) {
		full := strings.ToLower(strings.ReplaceAll(token, "\\", "/"))
		return globMatch(needle, full) || globMatch(strings.ToLower(strings.ReplaceAll(pattern, "\\", "/")), full)
	}
	return globMatch(needle, strings.ToLower(commandBase(token)))
}

func globMatch(pattern, value string) bool {
	ok, err := path.Match(pattern, value)
	return err == nil && ok
}

func commandBase(token string) string {
	token = unescapeCmd(strings.TrimSpace(token))
	token = strings.ReplaceAll(token, "\\", "/")
	base := path.Base(token)
	lower := strings.ToLower(base)
	for _, ext := range []string{".exe", ".cmd", ".bat", ".ps1", ".com"} {
		if strings.HasSuffix(lower, ext) {
			base = base[:len(base)-len(ext)]
			lower = strings.ToLower(base)
			break
		}
	}
	return base
}

func unescapeCmd(token string) string {
	if !strings.Contains(token, "^") {
		return token
	}
	var b strings.Builder
	for i := 0; i < len(token); i++ {
		if token[i] == '^' && i+1 < len(token) {
			i++
			b.WriteByte(token[i])
			continue
		}
		b.WriteByte(token[i])
	}
	return b.String()
}

func analyzeCommand(line string) ([][]string, error) {
	found := [][]string{}
	var visit func(string, int) error
	visit = func(text string, depth int) error {
		if depth > maxCommandDepth {
			return fmt.Errorf("无法安全解析命令")
		}
		parts, err := splitStatements(text)
		if err != nil {
			return err
		}
		for _, part := range parts {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			words, nested, err := parseWords(part)
			if err != nil {
				return err
			}
			for _, body := range nested {
				if err = visit(body, depth+1); err != nil {
					return err
				}
			}
			if err = walkArgs(words, depth, func(args []string) error {
				if len(found) >= maxCommandParts {
					return fmt.Errorf("命令过于复杂")
				}
				found = append(found, args)
				return nil
			}, visit); err != nil {
				return err
			}
		}
		return nil
	}
	if err := visit(line, 0); err != nil {
		return nil, err
	}
	return found, nil
}

func walkArgs(args []string, depth int, emit func([]string) error, visit func(string, int) error) error {
	if depth > maxCommandDepth {
		return fmt.Errorf("无法安全解析命令")
	}
	args = skipAssignments(args)
	if len(args) == 0 || strings.TrimSpace(args[0]) == "" {
		return nil
	}
	name := strings.ToLower(commandBase(args[0]))
	switch name {
	case "sudo":
		rest := skipSudo(args[1:])
		if len(rest) == 0 {
			return emit(args)
		}
		return walkArgs(rest, depth+1, emit, visit)
	case "env":
		rest := skipEnv(args)
		if len(rest) == 0 {
			return emit(args)
		}
		return walkArgs(rest, depth+1, emit, visit)
	case "command", "builtin", "nohup", "time", "nice":
		rest := skipFlags(args[1:])
		if len(rest) == 0 {
			return emit(args)
		}
		return walkArgs(rest, depth+1, emit, visit)
	case "cmd":
		if script, ok := cmdScript(args[1:]); ok {
			return visit(script, depth+1)
		}
		return emit(args)
	case "powershell", "pwsh":
		kind, payload, ok := powershellPayload(args[1:])
		if !ok {
			return emit(args)
		}
		if kind == "encoded" {
			text, err := decodePowerShellEncoded(payload)
			if err != nil {
				return fmt.Errorf("无法检查编码后的命令")
			}
			return visit(text, depth+1)
		}
		return visit(payload, depth+1)
	case "sh", "bash", "zsh", "dash", "ash", "ksh":
		if script, ok := posixShellScript(args[1:]); ok {
			return visit(script, depth+1)
		}
		return emit(args)
	default:
		return emit(args)
	}
}

func skipAssignments(args []string) []string {
	i := 0
	for i < len(args) && isAssignment(args[i]) {
		i++
	}
	return args[i:]
}

func isAssignment(value string) bool {
	eq := strings.IndexByte(value, '=')
	if eq <= 0 {
		return false
	}
	name := value[:eq]
	for i, r := range name {
		if i == 0 && !unicode.IsLetter(r) && r != '_' {
			return false
		}
		if i > 0 && !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' {
			return false
		}
	}
	return true
}

func skipFlags(args []string) []string {
	i := 0
	for i < len(args) {
		if args[i] == "--" {
			return args[i+1:]
		}
		if strings.HasPrefix(args[i], "-") {
			i++
			continue
		}
		break
	}
	return args[i:]
}

func skipSudo(args []string) []string {
	i := 0
	for i < len(args) {
		switch args[i] {
		case "--":
			return args[i+1:]
		case "-u", "-g", "--user", "--group":
			i += 2
			continue
		}
		if strings.HasPrefix(args[i], "-") {
			i++
			continue
		}
		break
	}
	if i > len(args) {
		return nil
	}
	return args[i:]
}

func skipEnv(args []string) []string {
	i := 1
	for i < len(args) {
		switch args[i] {
		case "--":
			return args[i+1:]
		case "-u", "--unset":
			i += 2
			continue
		case "-i", "-0", "-v":
			i++
			continue
		}
		if isAssignment(args[i]) || strings.HasPrefix(args[i], "-") {
			i++
			continue
		}
		break
	}
	if i > len(args) {
		return nil
	}
	return args[i:]
}

func cmdScript(args []string) (string, bool) {
	for i := 0; i < len(args); i++ {
		flag := strings.ToLower(args[i])
		if flag == "/c" || flag == "/k" || flag == "-c" || flag == "-k" {
			if i+1 >= len(args) {
				return "", false
			}
			return strings.Join(args[i+1:], " "), true
		}
		if strings.HasPrefix(flag, "/") || strings.HasPrefix(flag, "-") {
			continue
		}
		return "", false
	}
	return "", false
}

func posixShellScript(args []string) (string, bool) {
	for i := 0; i < len(args); i++ {
		flag := args[i]
		if flag == "--" {
			return "", false
		}
		if flag == "-c" || flag == "--command" || (strings.HasPrefix(flag, "-") && !strings.HasPrefix(flag, "--") && strings.ContainsRune(flag, 'c')) {
			if i+1 >= len(args) {
				return "", false
			}
			return args[i+1], true
		}
		if strings.HasPrefix(flag, "-") {
			continue
		}
		return "", false
	}
	return "", false
}

func powershellPayload(args []string) (kind string, payload string, ok bool) {
	for i := 0; i < len(args); i++ {
		raw := args[i]
		flag := strings.ToLower(raw)
		name, inline, hasInline := flag, "", false
		if colon := strings.IndexByte(flag, ':'); colon > 0 {
			name = flag[:colon]
			inline = raw[colon+1:]
			hasInline = true
		}
		switch name {
		case "-command", "-c":
			if hasInline {
				if i+1 < len(args) {
					if inline != "" {
						inline += " "
					}
					inline += strings.Join(args[i+1:], " ")
				}
				return "line", inline, true
			}
			if i+1 >= len(args) {
				return "", "", false
			}
			return "line", strings.Join(args[i+1:], " "), true
		case "-encodedcommand", "-enc", "-ec", "-e":
			if hasInline {
				return "encoded", inline, inline != ""
			}
			if i+1 >= len(args) {
				return "", "", false
			}
			return "encoded", args[i+1], true
		case "-executionpolicy", "-inputformat", "-outputformat", "-windowstyle", "-workingdirectory", "-version", "-configurationname", "-psconsolefile", "-file":
			if hasInline {
				continue
			}
			i++
			continue
		case "-noprofile", "-noninteractive", "-nologo", "-mta", "-sta", "-noexit", "-help", "-?":
			continue
		default:
			if strings.HasPrefix(flag, "-") {
				continue
			}
			return "", "", false
		}
	}
	return "", "", false
}

func decodePowerShellEncoded(value string) (string, error) {
	data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(value))
	if err != nil || len(data) == 0 || len(data)%2 != 0 {
		return "", fmt.Errorf("无法检查编码后的命令")
	}
	units := make([]uint16, len(data)/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(data[i*2:])
	}
	return string(utf16.Decode(units)), nil
}

func splitStatements(line string) ([]string, error) {
	var parts []string
	var b strings.Builder
	inSingle, inDouble := false, false
	flush := func() {
		parts = append(parts, b.String())
		b.Reset()
	}
	runes := []rune(line)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		if inSingle {
			b.WriteRune(r)
			if r == '\'' {
				inSingle = false
			}
			continue
		}
		if inDouble {
			b.WriteRune(r)
			if r == '\\' && i+1 < len(runes) {
				i++
				b.WriteRune(runes[i])
				continue
			}
			if r == '"' {
				inDouble = false
			}
			continue
		}
		if r == '\\' && i+1 < len(runes) {
			b.WriteRune(r)
			i++
			b.WriteRune(runes[i])
			continue
		}
		if r == '\'' {
			inSingle = true
			b.WriteRune(r)
			continue
		}
		if r == '"' {
			inDouble = true
			b.WriteRune(r)
			continue
		}
		if r == '`' {
			next, kind, err := consumeBacktick(runes, i)
			if err != nil {
				return nil, err
			}
			b.WriteString(string(runes[i : next+1]))
			i = next
			_ = kind
			continue
		}
		if r == '$' && i+1 < len(runes) && runes[i+1] == '(' {
			end, err := endDollar(runes, i)
			if err != nil {
				return nil, err
			}
			b.WriteString(string(runes[i : end+1]))
			i = end
			continue
		}
		if r == '\n' || r == ';' {
			flush()
			continue
		}
		if r == '&' && i+1 < len(runes) && runes[i+1] == '&' {
			flush()
			i++
			continue
		}
		if r == '|' && i+1 < len(runes) && runes[i+1] == '|' {
			flush()
			i++
			continue
		}
		if r == '|' {
			flush()
			continue
		}
		if r == '&' {
			if isRedirectAmpersand(b.String(), runes, i) {
				b.WriteRune(r)
				continue
			}
			flush()
			continue
		}
		b.WriteRune(r)
	}
	if inSingle || inDouble {
		return nil, fmt.Errorf("无法安全解析命令")
	}
	flush()
	return parts, nil
}

func isRedirectAmpersand(current string, runes []rune, index int) bool {
	if index+1 < len(runes) && runes[index+1] == '>' {
		return true
	}
	if current == "" {
		return false
	}
	last := current[len(current)-1]
	return last == '>' || (last >= '0' && last <= '9')
}

func parseWords(segment string) ([]string, []string, error) {
	var words []string
	var nested []string
	var cur strings.Builder
	inWord := false
	flush := func() {
		if !inWord {
			return
		}
		words = append(words, cur.String())
		cur.Reset()
		inWord = false
	}
	runes := []rune(segment)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		if r == ' ' || r == '\t' || r == '\r' {
			flush()
			continue
		}
		inWord = true
		if r == '\\' && i+1 < len(runes) {
			next := runes[i+1]
			// Keep Windows path separators. Only drop a backslash that escapes a shell metacharacter.
			if strings.ContainsRune(" \t\r\n\"'\\$`|&;()<>", next) {
				i++
				cur.WriteRune(next)
				continue
			}
			cur.WriteRune(r)
			continue
		}
		if r == '\'' {
			closed := false
			for i+1 < len(runes) {
				i++
				if runes[i] == '\'' {
					closed = true
					break
				}
				cur.WriteRune(runes[i])
			}
			if !closed {
				return nil, nil, fmt.Errorf("无法安全解析命令")
			}
			continue
		}
		if r == '"' {
			closed := false
			for i+1 < len(runes) {
				i++
				c := runes[i]
				if c == '\\' && i+1 < len(runes) {
					next := runes[i+1]
					if next == '"' || next == '\\' || next == '$' || next == '`' || next == '\n' {
						i++
						cur.WriteRune(runes[i])
						continue
					}
				}
				if c == '$' && i+1 < len(runes) && runes[i+1] == '(' {
					body, end, err := readDollar(runes, i)
					if err != nil {
						return nil, nil, err
					}
					nested = append(nested, body)
					i = end
					continue
				}
				if c == '`' {
					body, end, kind, err := readBacktick(runes, i)
					if err != nil {
						return nil, nil, err
					}
					if kind == backtickCommand {
						nested = append(nested, body)
					} else {
						cur.WriteString(body)
					}
					i = end
					continue
				}
				if c == '"' {
					closed = true
					break
				}
				cur.WriteRune(c)
			}
			if !closed {
				return nil, nil, fmt.Errorf("无法安全解析命令")
			}
			continue
		}
		if r == '$' && i+1 < len(runes) && runes[i+1] == '(' {
			body, end, err := readDollar(runes, i)
			if err != nil {
				return nil, nil, err
			}
			nested = append(nested, body)
			i = end
			continue
		}
		if r == '`' {
			body, end, kind, err := readBacktick(runes, i)
			if err != nil {
				return nil, nil, err
			}
			if kind == backtickCommand {
				nested = append(nested, body)
			} else {
				cur.WriteString(body)
			}
			i = end
			continue
		}
		cur.WriteRune(r)
	}
	flush()
	return words, nested, nil
}

type backtickKind int

const (
	backtickEscape backtickKind = iota
	backtickCommand
)

func consumeBacktick(runes []rune, start int) (int, backtickKind, error) {
	_, end, kind, err := readBacktick(runes, start)
	return end, kind, err
}

func readBacktick(runes []rune, start int) (string, int, backtickKind, error) {
	if start >= len(runes) || runes[start] != '`' {
		return "", 0, 0, fmt.Errorf("无法安全解析命令")
	}
	if start+1 >= len(runes) {
		return "", 0, 0, fmt.Errorf("无法安全解析命令")
	}
	if runes[start+1] == '`' {
		return "`", start + 1, backtickEscape, nil
	}
	for i := start + 1; i < len(runes); i++ {
		if runes[i] == '\\' && i+1 < len(runes) {
			i++
			continue
		}
		if runes[i] == '`' {
			body := string(runes[start+1 : i])
			if len([]rune(body)) <= 1 {
				return body, i, backtickEscape, nil
			}
			return body, i, backtickCommand, nil
		}
	}
	return string(runes[start+1 : start+2]), start + 1, backtickEscape, nil
}

func endDollar(runes []rune, start int) (int, error) {
	_, end, err := readDollar(runes, start)
	return end, err
}

func readDollar(runes []rune, start int) (string, int, error) {
	if start+1 >= len(runes) || runes[start] != '$' || runes[start+1] != '(' {
		return "", 0, fmt.Errorf("无法安全解析命令")
	}
	depth := 1
	inSingle, inDouble := false, false
	var b strings.Builder
	for i := start + 2; i < len(runes); i++ {
		r := runes[i]
		if inSingle {
			b.WriteRune(r)
			if r == '\'' {
				inSingle = false
			}
			continue
		}
		if r == '\\' && !inDouble && i+1 < len(runes) {
			b.WriteRune(r)
			i++
			b.WriteRune(runes[i])
			continue
		}
		if inDouble {
			b.WriteRune(r)
			if r == '"' {
				inDouble = false
			}
			continue
		}
		if r == '\'' {
			inSingle = true
			b.WriteRune(r)
			continue
		}
		if r == '"' {
			inDouble = true
			b.WriteRune(r)
			continue
		}
		if r == '(' {
			depth++
			b.WriteRune(r)
			continue
		}
		if r == ')' {
			depth--
			if depth == 0 {
				return b.String(), i, nil
			}
			b.WriteRune(r)
			continue
		}
		b.WriteRune(r)
	}
	return "", 0, fmt.Errorf("无法安全解析命令")
}

type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.limit <= 0 {
		l.limit = maxCommandOutput
	}
	remain := l.limit - l.buf.Len()
	if remain <= 0 {
		l.truncated = true
		return len(p), nil
	}
	if len(p) > remain {
		_, _ = l.buf.Write(p[:remain])
		l.truncated = true
		return len(p), nil
	}
	return l.buf.Write(p)
}

func (l *limitedBuffer) String() string {
	return l.buf.String()
}

func runUserCommand(ctx context.Context, dir string, blacklist []string, whitelist []string, line string) commandResult {
	allowed, reason := checkCommandPolicy(line, blacklist, whitelist)
	if !allowed {
		return commandResult{Allowed: false, BlockedReason: reason, ExitCode: -1}
	}
	return executeCommand(ctx, dir, line)
}

func executeCommand(ctx context.Context, dir, line string) commandResult {
	started := time.Now()
	runCtx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	cmd := startCommand(runCtx, dir, line)
	var stdout, stderr limitedBuffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	result := commandResult{
		Allowed:    true,
		Stdout:     stdout.String(),
		Stderr:     stderr.String(),
		ExitCode:   0,
		DurationMs: time.Since(started).Milliseconds(),
		Truncated:  stdout.truncated || stderr.truncated,
	}
	if result.Truncated {
		if stdout.truncated {
			result.Stdout += "\n…输出已截断"
		}
		if stderr.truncated {
			result.Stderr += "\n…输出已截断"
		}
	}
	if err == nil {
		return result
	}
	var exitErr *exec.ExitError
	switch {
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		result.ExitCode = -1
		if result.Stderr != "" {
			result.Stderr += "\n"
		}
		result.Stderr += "命令执行超时"
	case errors.Is(runCtx.Err(), context.Canceled) || errors.Is(ctx.Err(), context.Canceled):
		result.ExitCode = -1
		if result.Stderr != "" {
			result.Stderr += "\n"
		}
		result.Stderr += "命令已取消"
	case errors.As(err, &exitErr):
		result.ExitCode = exitErr.ExitCode()
	default:
		result.ExitCode = -1
		if result.Stderr == "" {
			result.Stderr = err.Error()
		}
	}
	return result
}

func startCommand(ctx context.Context, dir, line string) *exec.Cmd {
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		shell := "powershell"
		if _, err := exec.LookPath(shell); err != nil {
			shell = "pwsh"
		}
		script := "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n" + line
		cmd = exec.CommandContext(ctx, shell, "-NoProfile", "-NonInteractive", "-Command", script)
	} else {
		cmd = exec.CommandContext(ctx, "sh", "-c", line)
	}
	cmd.Dir = dir
	cmd.Stdin = bytes.NewReader(nil)
	configureCommand(cmd)
	return cmd
}

func (h *handler) commandRoutes(w http.ResponseWriter, r *http.Request) error {
	switch r.URL.Path {
	case "/api/commands/defaults":
		if r.Method != http.MethodGet {
			return fmt.Errorf("需要 GET 请求")
		}
		jsonResponse(w, http.StatusOK, map[string]any{"blacklist": defaultCommandBlacklist()})
		return nil
	case "/api/commands/run":
		if r.Method != http.MethodPost {
			return fmt.Errorf("需要 POST 请求")
		}
		var request struct {
			Command string `json:"command"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		store := h.ws.current()
		store.mu.RLock()
		root := store.root
		blacklist := append([]string{}, store.state.Settings.CommandBlacklist...)
		whitelist := append([]string{}, store.state.Settings.CommandWhitelist...)
		store.mu.RUnlock()
		jsonResponse(w, http.StatusOK, runUserCommand(r.Context(), root, blacklist, whitelist, request.Command))
		return nil
	default:
		jsonResponse(w, http.StatusNotFound, map[string]string{"error": "接口或请求方法不存在"})
		return nil
	}
}
