package app

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

type Settings struct {
	Theme              string            `json:"theme"`
	UIStyle            string            `json:"uiStyle"`
	UIFont             string            `json:"uiFont"`
	UIFontWeight       string            `json:"uiFontWeight"`
	Accent             string            `json:"accent"`
	Animations         bool              `json:"animations"`
	EditorFontSize     int               `json:"editorFontSize"`
	EditorLineNumbers  bool              `json:"editorLineNumbers"`
	PreviewLineNumbers bool              `json:"previewLineNumbers"`
	MultiTabs          bool              `json:"multiTabs"`
	MaxTabs            int               `json:"maxTabs"`
	SourceSplitPreview bool              `json:"sourceSplitPreview"`
	StrictLineBreaks   bool              `json:"strictLineBreaks"`
	AutoParseLinks     bool              `json:"autoParseLinks"`
	NoteWidth          string            `json:"noteWidth"`
	AssetsDir          string            `json:"assetsDir"`
	ScanExcludes       []string          `json:"scanExcludes"`
	Shortcuts          map[string]string `json:"shortcuts"`
	VersionRepoEnabled bool              `json:"versionRepoEnabled"`
	AutoVersionDaily   bool              `json:"autoVersionDaily"`
	CommandBlacklist   []string          `json:"commandBlacklist"`
	CommandWhitelist   []string          `json:"commandWhitelist"`
}
type Note struct {
	Path          string   `json:"path"`
	Title         string   `json:"title"`
	Metadata      Metadata `json:"metadata"`
	Revision      string   `json:"revision"`
	Modified      string   `json:"modified"`
	Created       string   `json:"created,omitempty"`
	Words         int      `json:"words"`
	Content       string   `json:"content"`
	MetadataError string   `json:"metadataError,omitempty"`
}
type TreeEntry struct {
	Path     string      `json:"path"`
	Name     string      `json:"name"`
	Type     string      `json:"type"`
	Children []TreeEntry `json:"children,omitempty"`
}
type TrashEntry struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	DeletedAt string `json:"deletedAt"`
	Created   string `json:"created,omitempty"`
}
type HistoryEntry struct {
	TaskID      string `json:"taskId"`
	NotePath    string `json:"notePath"`
	Due         string `json:"due"`
	CompletedAt string `json:"completedAt"`
}
type diskState struct {
	Settings    Settings          `json:"settings"`
	Groups      []string          `json:"groups"`
	Tags        []string          `json:"tags"`
	Trash       []TrashEntry      `json:"trash"`
	Reminders   []Reminder        `json:"reminders"`
	History     []HistoryEntry    `json:"history"`
	Plans       []Plan            `json:"plans,omitempty"`
	CustomTasks []CustomTask      `json:"customTasks,omitempty"`
	NoteCreated map[string]string `json:"noteCreated,omitempty"`
}
type librarySnapshot struct {
	notes       []Note
	tree        []TreeEntry
	groups      []string
	tags        []string
	tasks       []Task
	fingerprint string
}
type scanCall struct {
	done         chan struct{}
	snap         librarySnapshot
	freshCreated map[string]string
	err          error
}
type Store struct {
	mu                     sync.RWMutex
	cacheMu                sync.Mutex
	scanMu                 sync.Mutex
	root                   string
	state                  diskState
	broadcast              func(any)
	fingerprint            string
	lastStatSig            string
	compiledExcludes       []excludePattern
	compiledExcludesSource []string
	scanFlight             *scanCall
	agentMu                sync.Mutex
	agent                  *Agent
	agentClosed            bool
	annotationsMu          sync.Mutex
	annotations            *Annotations
	annotationsClosed      bool
	versionsMu             sync.Mutex
	versions               *NoteVersions
	versionsClosed         bool
	linkMu                 sync.Mutex
	linkFlight             map[string]*linkCall
	noteCache              map[string]cachedNote
}
type cachedNote struct {
	size    int64
	modNano int64
	note    Note
	tasks   []Task
}
type Drawing struct {
	Path     string `json:"path"`
	Revision string `json:"revision"`
	Modified string `json:"modified"`
	Content  string `json:"content"`
}
type Document struct {
	Path     string `json:"path"`
	Revision string `json:"revision"`
	Modified string `json:"modified"`
	Size     int64  `json:"size"`
}

const docxMediaType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const pptxMediaType = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
const xlsxMediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const htmlMediaType = "text/html; charset=utf-8"
const maxDocumentBytes = 50 * 1024 * 1024
const maxHtmlDocumentBytes = 5 * 1024 * 1024

type Conflict struct {
	Current Note
	message string
}

func (e *Conflict) Error() string {
	if e.message != "" {
		return e.message
	}
	return "笔记已被其他窗口或外部程序修改"
}

func validUIStyle(value string) bool {
	switch value {
	case "sage", "paper", "mono", "soft", "glass", "ink":
		return true
	default:
		return false
	}
}
func validUIFont(value string) bool {
	switch value {
	case "source-han", "wenkai", "system":
		return true
	default:
		return false
	}
}
func validUIFontWeight(value string) bool {
	switch value {
	case "thin", "light", "regular", "bold", "heavy":
		return true
	default:
		return false
	}
}
func validNoteWidth(value string) bool {
	switch value {
	case "default", "medium", "large":
		return true
	default:
		return false
	}
}
func defaults() Settings {
	return Settings{Theme: "system", UIStyle: "sage", UIFont: "source-han", UIFontWeight: "regular", Accent: "#72967b", Animations: true, EditorFontSize: 14, EditorLineNumbers: true, PreviewLineNumbers: false, MultiTabs: false, MaxTabs: 10, SourceSplitPreview: false, StrictLineBreaks: false, AutoParseLinks: false, NoteWidth: "default", AssetsDir: ".assets", ScanExcludes: []string{}, Shortcuts: map[string]string{}, VersionRepoEnabled: false, AutoVersionDaily: true, CommandBlacklist: defaultCommandBlacklist(), CommandWhitelist: []string{}}
}
func newID() string { var b [12]byte; _, _ = rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func revision(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// OpenOptions controls work that must happen before the first notebook scan.
// When ApplyScanExcludes is set, ScanExcludes replaces the stored rules before
// notes are listed, and an existing notebook is updated immediately.
type OpenOptions struct {
	ApplyScanExcludes bool
	ScanExcludes      []string
}

func Open(root string) (*Store, error) {
	return OpenWithOptions(root, OpenOptions{})
}

func OpenWithOptions(root string, opts OpenOptions) (*Store, error) {
	absolute, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(absolute, 0755); err != nil {
		return nil, err
	}
	absolute, err = filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	s := &Store{root: absolute, state: diskState{Settings: defaults(), Groups: []string{}, Tags: []string{}, Trash: []TrashEntry{}, Reminders: []Reminder{}, History: []HistoryEntry{}}, noteCache: map[string]cachedNote{}}
	for _, name := range []string{".echo", filepath.Join(".echo", "trash"), filepath.Join(".echo", "state.json"), filepath.Join(".echo", "asset-migration.json"), filepath.Join(".echo", "agent.json"), filepath.Join(".echo", "agent.db"), filepath.Join(".echo", "annotations.db"), filepath.Join(".echo", "versions.db"), filepath.Join(".echo", "version-objects"), filepath.Join(".echo", "link-cache")} {
		if info, statErr := os.Lstat(filepath.Join(absolute, name)); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf(".echo 配置目录不能包含符号链接")
		}
	}
	if err = os.MkdirAll(filepath.Join(absolute, ".echo", "trash"), 0700); err != nil {
		return nil, err
	}
	statePath := filepath.Join(absolute, ".echo", "state.json")
	data, err := os.ReadFile(statePath)
	first := os.IsNotExist(err)
	if err == nil {
		if err = json.Unmarshal(data, &s.state); err != nil {
			return nil, fmt.Errorf("state.json 损坏，请从备份恢复: %w", err)
		}
	} else if !first {
		return nil, err
	}
	if s.state.Settings.AssetsDir == "" {
		s.state.Settings.AssetsDir = ".assets"
	}
	if s.state.Settings.Shortcuts == nil {
		s.state.Settings.Shortcuts = map[string]string{}
	}
	normalizedExcludes, diskExcludeErr := normalizeScanExcludes(s.state.Settings.ScanExcludes)
	if diskExcludeErr != nil && !opts.ApplyScanExcludes {
		return nil, fmt.Errorf("扫描排除规则无效: %w", diskExcludeErr)
	}
	if diskExcludeErr == nil {
		s.state.Settings.ScanExcludes = normalizedExcludes
	}
	if err = s.recoverMigration(); err != nil {
		return nil, err
	}
	if s.state.Settings.EditorFontSize < 12 || s.state.Settings.EditorFontSize > 32 {
		s.state.Settings.EditorFontSize = defaults().EditorFontSize
	}
	if s.state.Settings.MaxTabs < 5 || s.state.Settings.MaxTabs > 100 {
		s.state.Settings.MaxTabs = defaults().MaxTabs
	}
	if !validUIStyle(s.state.Settings.UIStyle) {
		s.state.Settings.UIStyle = defaults().UIStyle
	}
	if !validNoteWidth(s.state.Settings.NoteWidth) {
		s.state.Settings.NoteWidth = defaults().NoteWidth
	}
	if !validUIFont(s.state.Settings.UIFont) {
		s.state.Settings.UIFont = defaults().UIFont
	}
	if !validUIFontWeight(s.state.Settings.UIFontWeight) {
		s.state.Settings.UIFontWeight = defaults().UIFontWeight
	}
	if err = normalizeCommandSettings(&s.state.Settings); err != nil {
		return nil, err
	}
	if _, err = s.safePath(s.state.Settings.AssetsDir); err != nil {
		return nil, err
	}
	if opts.ApplyScanExcludes {
		next, normErr := normalizeScanExcludes(opts.ScanExcludes)
		if normErr != nil {
			return nil, fmt.Errorf("扫描排除规则无效: %w", normErr)
		}
		current, currentErr := normalizeScanExcludes(s.state.Settings.ScanExcludes)
		s.state.Settings.ScanExcludes = next
		if (currentErr != nil || !slices.Equal(current, next)) && !first {
			if err = s.persist(); err != nil {
				return nil, err
			}
		}
	}
	s.refreshCompiledExcludes()
	if first {
		notes, e := s.listNotes()
		if e != nil {
			return nil, e
		}
		if len(notes) == 0 {
			if _, err = s.createNote("欢迎使用 Echo.md", welcome); err != nil {
				return nil, err
			}
		}
		if err = s.persist(); err != nil {
			return nil, err
		}
	}
	s.fingerprint = s.makeFingerprint()
	if sig, err := computeStatSig(s.root, s.state.Settings.AssetsDir, s.excludePatterns()); err == nil {
		s.lastStatSig = sig
	}
	return s, nil
}
func (s *Store) Root() string { return s.root }
func cleanRelative(name string) (string, error) {
	name = strings.ReplaceAll(name, "\\", "/")
	if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, ":") || strings.ContainsRune(name, '\x00') {
		return "", fmt.Errorf("无效的相对路径")
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." || strings.EqualFold(part, ".echo") || strings.TrimRight(part, " .") != part {
			return "", fmt.Errorf("路径超出笔记库或使用保留名称")
		}
	}
	name = path.Clean(name)
	if name == "." || name == ".." || strings.HasPrefix(name, "../") {
		return "", fmt.Errorf("无效路径")
	}
	return name, nil
}
func (s *Store) safePath(name string) (string, error) {
	clean, err := cleanRelative(name)
	if err != nil {
		return "", err
	}
	current := s.root
	for _, part := range strings.Split(clean, "/") {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("不允许访问符号链接")
		}
		if err != nil && !os.IsNotExist(err) {
			return "", err
		}
	}
	return current, nil
}
func isDrawingName(name string) bool {
	ext := strings.ToLower(path.Ext(name))
	return ext == ".excalidraw" || ext == ".drawio"
}
func isDocxName(name string) bool {
	return strings.EqualFold(path.Ext(name), ".docx")
}
func isOfficeDocumentName(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".docx", ".pptx", ".xlsx":
		return true
	default:
		return false
	}
}
func isHtmlDocumentName(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".html", ".htm":
		return true
	default:
		return false
	}
}
func isLibraryDocumentName(name string) bool {
	return isOfficeDocumentName(name) || isHtmlDocumentName(name)
}
func officeDocumentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".docx":
		return "docx"
	case ".pptx":
		return "pptx"
	case ".xlsx":
		return "xlsx"
	case ".html", ".htm":
		return "html"
	default:
		return ""
	}
}
func officeDocumentMediaType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".docx":
		return docxMediaType
	case ".pptx":
		return pptxMediaType
	case ".xlsx":
		return xlsxMediaType
	case ".html", ".htm":
		return htmlMediaType
	default:
		return "application/octet-stream"
	}
}
func isDrawioName(name string) bool {
	return strings.EqualFold(path.Ext(name), ".drawio")
}
func drawingMediaType(name string) string {
	if isDrawioName(name) {
		return "application/vnd.jgraph.mxfile"
	}
	if strings.EqualFold(path.Ext(name), ".excalidraw") {
		return "application/vnd.excalidraw+json"
	}
	return ""
}
func (s *Store) drawingPath(name string) (string, error) {
	name, err := cleanRelative(name)
	if err != nil {
		return "", err
	}
	if !isDrawingName(name) {
		return "", fmt.Errorf("绘图必须使用 .excalidraw 或 .drawio 扩展名")
	}
	return s.safePath(name)
}
func (s *Store) documentPath(name string) (string, error) {
	name, err := cleanRelative(name)
	if err != nil {
		return "", err
	}
	if !isLibraryDocumentName(name) {
		return "", fmt.Errorf("文档必须使用 .docx、.pptx、.xlsx、.html 或 .htm 扩展名")
	}
	if name == s.state.Settings.AssetsDir || strings.HasPrefix(name, s.state.Settings.AssetsDir+"/") {
		return "", fmt.Errorf("不能在资源目录中保存文档")
	}
	return s.safePath(name)
}
func (s *Store) notePath(name string) (string, error) {
	name, err := cleanRelative(name)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(path.Ext(name), ".md") {
		return "", fmt.Errorf("笔记必须使用 .md 扩展名")
	}
	if name == s.state.Settings.AssetsDir || strings.HasPrefix(name, s.state.Settings.AssetsDir+"/") {
		return "", fmt.Errorf("不能在资源目录中保存笔记")
	}
	return s.safePath(name)
}
func atomicWrite(name string, data []byte, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(name), ".echo-write-*")
	if err != nil {
		return err
	}
	temp := f.Name()
	defer os.Remove(temp)
	if err = f.Chmod(mode); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(temp, name)
}

// New names must never replace a file concurrently created by another editor.
func exclusiveWrite(name string, data []byte, mode fs.FileMode) (err error) {
	if err = os.MkdirAll(filepath.Dir(name), 0755); err != nil {
		return err
	}
	file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer func() {
		_ = file.Close()
		if err != nil {
			_ = os.Remove(name)
		}
	}()
	if _, err = file.Write(data); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	return file.Close()
}
func (s *Store) persist() error {
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(s.root, ".echo", "state.json"), data, 0600)
}
func (s *Store) loadNoteWithInfo(name, file string, info os.FileInfo, readOnly bool) (Note, []Task, string, error) {
	key := filepath.ToSlash(name)
	s.cacheMu.Lock()
	if s.noteCache != nil {
		if hit, ok := s.noteCache[key]; ok && hit.size == info.Size() && hit.modNano == info.ModTime().UnixNano() {
			note := cloneNote(hit.note)
			tasks := append([]Task{}, hit.tasks...)
			s.cacheMu.Unlock()
			return note, tasks, "", nil
		}
	}
	s.cacheMu.Unlock()

	data, err := os.ReadFile(file)
	if err != nil {
		return Note{}, nil, "", err
	}
	content := string(data)
	meta, metaErr := readMetadata(content)
	title := strings.TrimSuffix(path.Base(key), path.Ext(key))
	_, body, _, _ := frontmatter(content)
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "# ") {
			title = strings.TrimSpace(strings.TrimPrefix(line, "# "))
			break
		}
	}
	note := Note{Path: key, Title: title, Metadata: meta, Revision: revision(data), Modified: info.ModTime().UTC().Format(time.RFC3339Nano), Content: content}
	if metaErr != nil {
		note.MetadataError = metaErr.Error()
	}
	freshCreated := ""
	created := ""
	if s.state.NoteCreated != nil {
		created = s.state.NoteCreated[note.Path]
	}
	if created == "" {
		created = createdTimestamp(info, time.Time{})
		freshCreated = created
		if !readOnly {
			if s.state.NoteCreated == nil {
				s.state.NoteCreated = map[string]string{}
			}
			s.state.NoteCreated[note.Path] = created
		}
	}
	note.Created = created
	note.Words = wordCount(note.Content)
	note.Metadata.Tags = append([]string{}, note.Metadata.Tags...)
	tasks := parseTasks(note)

	s.cacheMu.Lock()
	if s.noteCache == nil {
		s.noteCache = map[string]cachedNote{}
	}
	s.noteCache[note.Path] = cachedNote{
		size:    info.Size(),
		modNano: info.ModTime().UnixNano(),
		note:    cloneNote(note),
		tasks:   append([]Task{}, tasks...),
	}
	s.cacheMu.Unlock()
	return note, tasks, freshCreated, nil
}

func (s *Store) loadNote(name string) (Note, bool, error) {
	var err error
	name, err = cleanRelative(name)
	if err != nil {
		return Note{}, false, err
	}
	file, err := s.notePath(name)
	if err != nil {
		return Note{}, false, err
	}
	info, err := os.Stat(file)
	if err != nil {
		return Note{}, false, err
	}
	note, _, freshCreated, err := s.loadNoteWithInfo(name, file, info, false)
	return note, freshCreated != "", err
}
func cloneNote(note Note) Note {
	note.Metadata.Tags = append([]string{}, note.Metadata.Tags...)
	return note
}
func (s *Store) forgetNote(name string) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.noteCache == nil {
		return
	}
	delete(s.noteCache, name)
	delete(s.noteCache, filepath.ToSlash(name))
}
func (s *Store) forgetPrefix(prefix string) {
	clean := filepath.ToSlash(prefix)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.noteCache == nil {
		return
	}
	delete(s.noteCache, prefix)
	delete(s.noteCache, clean)
	slashPrefix := clean + "/"
	for key := range s.noteCache {
		if strings.HasPrefix(key, slashPrefix) {
			delete(s.noteCache, key)
		}
	}
}
func (s *Store) readNote(name string) (Note, error) {
	note, fresh, err := s.loadNote(name)
	if err != nil {
		return Note{}, err
	}
	if fresh {
		if err = s.persist(); err != nil {
			return Note{}, err
		}
	}
	return note, nil
}
func (s *Store) readNoteRO(name string) (Note, bool, error) {
	var err error
	name, err = cleanRelative(name)
	if err != nil {
		return Note{}, false, err
	}
	file, err := s.notePath(name)
	if err != nil {
		return Note{}, false, err
	}
	info, err := os.Stat(file)
	if err != nil {
		return Note{}, false, err
	}
	note, _, freshCreated, err := s.loadNoteWithInfo(name, file, info, true)
	return note, freshCreated != "", err
}
func (s *Store) commitCreated(created map[string]string) error {
	if len(created) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.NoteCreated == nil {
		s.state.NoteCreated = map[string]string{}
	}
	changed := false
	for k, v := range created {
		if s.state.NoteCreated[k] == "" {
			s.state.NoteCreated[k] = v
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.persist()
}
func (s *Store) scanLibrary(readOnly bool) (librarySnapshot, map[string]string, error) {
	assetsDir := s.state.Settings.AssetsDir
	patterns := s.excludePatterns()
	notes := []Note{}
	tasksByPath := map[string][]Task{}
	var freshCreated map[string]string

	var walk func(string, string) ([]TreeEntry, error)
	walk = func(dir, fullDir string) ([]TreeEntry, error) {
		entries, err := os.ReadDir(fullDir)
		if err != nil {
			return nil, err
		}
		result := []TreeEntry{}
		for _, entry := range entries {
			entryName := entry.Name()
			if strings.HasPrefix(entryName, ".") || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			p := entryName
			if dir != "" {
				p = dir + "/" + entryName
			}
			isDir := entry.IsDir()
			if p == assetsDir || excludeMatch(patterns, p, isDir) {
				continue
			}
			if isDir {
				children, e := walk(p, filepath.Join(fullDir, entryName))
				if e != nil {
					return nil, e
				}
				result = append(result, TreeEntry{Path: p, Name: entryName, Type: "folder", Children: children})
				continue
			}
			if strings.EqualFold(path.Ext(entryName), ".md") {
				info, e := entry.Info()
				if e != nil {
					return nil, e
				}
				note, noteTasks, createdAt, e := s.loadNoteWithInfo(p, filepath.Join(fullDir, entryName), info, readOnly)
				if e != nil {
					return nil, e
				}
				if createdAt != "" {
					if freshCreated == nil {
						freshCreated = map[string]string{}
					}
					freshCreated[note.Path] = createdAt
				}
				notes = append(notes, note)
				if len(noteTasks) > 0 {
					tasksByPath[note.Path] = noteTasks
				}
				result = append(result, TreeEntry{Path: p, Name: entryName, Type: "note"})
			} else if isDrawingName(entryName) {
				result = append(result, TreeEntry{Path: p, Name: entryName, Type: "drawing"})
			} else if kind := officeDocumentType(entryName); kind != "" {
				result = append(result, TreeEntry{Path: p, Name: entryName, Type: kind})
			}
		}
		sort.SliceStable(result, func(i, j int) bool {
			if result[i].Type != result[j].Type {
				return result[i].Type == "folder"
			}
			return result[i].Name < result[j].Name
		})
		return result, nil
	}

	tree, err := walk("", s.root)
	if err != nil {
		return librarySnapshot{}, nil, err
	}
	sort.Slice(notes, func(i, j int) bool { return notes[i].Path < notes[j].Path })

	seen := make(map[string]bool, len(notes))
	tasks := []Task{}
	groupList := append([]string{}, s.state.Groups...)
	tagList := append([]string{}, s.state.Tags...)
	var fpBuilder strings.Builder
	for _, note := range notes {
		seen[note.Path] = true
		fpBuilder.WriteString(note.Path)
		fpBuilder.WriteString(note.Revision)
		if noteTasks := tasksByPath[note.Path]; len(noteTasks) > 0 {
			tasks = append(tasks, noteTasks...)
		}
		if note.Metadata.Group != "" {
			groupList = append(groupList, note.Metadata.Group)
		}
		if len(note.Metadata.Tags) > 0 {
			tagList = append(tagList, note.Metadata.Tags...)
		}
	}
	if treeData, err := json.Marshal(tree); err == nil {
		fpBuilder.Write(treeData)
	}

	s.cacheMu.Lock()
	if s.noteCache != nil {
		for key := range s.noteCache {
			if !seen[key] {
				delete(s.noteCache, key)
			}
		}
	}
	s.cacheMu.Unlock()

	groups := normalizeNames(groupList)
	sort.Strings(groups)
	tags := normalizeNames(tagList)
	sort.Strings(tags)

	if !readOnly && len(freshCreated) > 0 {
		if err = s.persist(); err != nil {
			return librarySnapshot{}, nil, err
		}
	}
	snap := librarySnapshot{
		notes:       notes,
		tree:        tree,
		groups:      groups,
		tags:        tags,
		tasks:       tasks,
		fingerprint: revision([]byte(fpBuilder.String())),
	}
	return snap, freshCreated, nil
}
func (s *Store) scanLibraryCoalesced(readOnly bool) (librarySnapshot, map[string]string, error) {
	if !readOnly {
		return s.scanLibrary(false)
	}
	s.scanMu.Lock()
	if call := s.scanFlight; call != nil {
		s.scanMu.Unlock()
		<-call.done
		return call.snap, call.freshCreated, call.err
	}
	call := &scanCall{done: make(chan struct{})}
	s.scanFlight = call
	s.scanMu.Unlock()

	call.snap, call.freshCreated, call.err = s.scanLibrary(true)

	s.scanMu.Lock()
	if s.scanFlight == call {
		s.scanFlight = nil
	}
	s.scanMu.Unlock()
	close(call.done)
	return call.snap, call.freshCreated, call.err
}
func (s *Store) listNotes() ([]Note, error) {
	snap, _, err := s.scanLibrary(false)
	if err != nil {
		return nil, err
	}
	return snap.notes, nil
}
func (s *Store) createNote(name, content string) (Note, error) {
	name, err := cleanRelative(name)
	if err != nil {
		return Note{}, err
	}
	if err = s.ensureScanned(name, false); err != nil {
		return Note{}, err
	}
	file, err := s.notePath(name)
	if err != nil {
		return Note{}, err
	}
	if _, err = os.Lstat(file); err == nil {
		return Note{}, fmt.Errorf("目标笔记已经存在")
	}
	if !os.IsNotExist(err) {
		return Note{}, err
	}
	if err = exclusiveWrite(file, []byte(content), 0644); err != nil {
		return Note{}, err
	}
	if s.state.NoteCreated == nil {
		s.state.NoteCreated = map[string]string{}
	}
	s.state.NoteCreated[name] = time.Now().UTC().Format(time.RFC3339Nano)
	if err = s.persist(); err != nil {
		return Note{}, err
	}
	return s.readNote(name)
}
func (s *Store) saveNote(name, content, rev string, force bool) (Note, error) {
	current, err := s.readNote(name)
	if err != nil {
		return Note{}, err
	}
	if !force && (rev == "" || rev != current.Revision) {
		return Note{}, &Conflict{Current: current}
	}
	file, err := s.notePath(name)
	if err != nil {
		return Note{}, err
	}
	if err = atomicWrite(file, []byte(content), 0644); err != nil {
		return Note{}, err
	}
	s.forgetNote(name)
	return s.readNote(name)
}

const emptyDrawing = `{"type":"excalidraw","version":2,"source":"https://excalidraw.com","elements":[],"appState":{"gridSize":null,"viewBackgroundColor":"#ffffff"},"files":{}}`
const emptyDrawio = `<mxfile host="echo" version="1.0"><diagram id="page-1" name="第 1 页"><mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`
const maxDrawingBytes = 20 * 1024 * 1024

func validateDrawio(content string) error {
	decoder := xml.NewDecoder(strings.NewReader(strings.TrimPrefix(content, "\uFEFF")))
	for {
		token, err := decoder.Token()
		if err != nil {
			return fmt.Errorf("绘图内容必须是 Draw.io XML")
		}
		start, ok := token.(xml.StartElement)
		if !ok {
			continue
		}
		if start.Name.Local != "mxfile" {
			return fmt.Errorf("绘图内容必须是 Draw.io XML")
		}
		return nil
	}
}
func validateDrawing(name, content string) error {
	if len(content) == 0 || len(content) > maxDrawingBytes {
		return fmt.Errorf("绘图不能为空，且不能超过 20MB")
	}
	if isDrawioName(name) {
		return validateDrawio(content)
	}
	var document struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal([]byte(content), &document); err != nil || document.Type != "excalidraw" {
		return fmt.Errorf("绘图内容必须是 Excalidraw JSON")
	}
	return nil
}
func (s *Store) readDrawing(name string) (Drawing, error) {
	var err error
	name, err = cleanRelative(name)
	if err != nil {
		return Drawing{}, err
	}
	file, err := s.drawingPath(name)
	if err != nil {
		return Drawing{}, err
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return Drawing{}, err
	}
	info, err := os.Stat(file)
	if err != nil {
		return Drawing{}, err
	}
	return Drawing{Path: filepath.ToSlash(name), Revision: revision(data), Modified: info.ModTime().UTC().Format(time.RFC3339Nano), Content: string(data)}, nil
}
func (s *Store) readDocument(name string) (Document, []byte, error) {
	var err error
	name, err = cleanRelative(name)
	if err != nil {
		return Document{}, nil, err
	}
	file, err := s.documentPath(name)
	if err != nil {
		return Document{}, nil, err
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return Document{}, nil, err
	}
	limit := int64(maxDocumentBytes)
	limitLabel := "50MB"
	if isHtmlDocumentName(name) {
		limit = maxHtmlDocumentBytes
		limitLabel = "5MB"
	}
	if len(data) == 0 || int64(len(data)) > limit {
		return Document{}, nil, fmt.Errorf("文档不能为空，且不能超过 %s", limitLabel)
	}
	info, err := os.Stat(file)
	if err != nil {
		return Document{}, nil, err
	}
	return Document{
		Path:     filepath.ToSlash(name),
		Revision: revision(data),
		Modified: info.ModTime().UTC().Format(time.RFC3339Nano),
		Size:     info.Size(),
	}, data, nil
}
func (s *Store) createDrawing(name, content string) (Drawing, error) {
	name, err := cleanRelative(name)
	if err != nil {
		return Drawing{}, err
	}
	if content == "" {
		if isDrawioName(name) {
			content = emptyDrawio
		} else {
			content = emptyDrawing
		}
	}
	if err = validateDrawing(name, content); err != nil {
		return Drawing{}, err
	}
	if err = s.ensureScanned(name, false); err != nil {
		return Drawing{}, err
	}
	file, err := s.drawingPath(name)
	if err != nil {
		return Drawing{}, err
	}
	if _, err = os.Lstat(file); err == nil {
		return Drawing{}, fmt.Errorf("目标绘图已经存在")
	}
	if !os.IsNotExist(err) {
		return Drawing{}, err
	}
	if err = exclusiveWrite(file, []byte(content), 0644); err != nil {
		return Drawing{}, err
	}
	return s.readDrawing(name)
}
func (s *Store) saveDrawing(name, content, rev string, force bool) (Drawing, error) {
	if err := validateDrawing(name, content); err != nil {
		return Drawing{}, err
	}
	current, err := s.readDrawing(name)
	if err != nil {
		return Drawing{}, err
	}
	if !force && (rev == "" || rev != current.Revision) {
		return Drawing{}, &Conflict{Current: Note{Path: current.Path, Content: current.Content, Revision: current.Revision, Modified: current.Modified}, message: "绘图已被其他窗口或外部程序修改"}
	}
	file, err := s.drawingPath(current.Path)
	if err != nil {
		return Drawing{}, err
	}
	if err = atomicWrite(file, []byte(content), 0644); err != nil {
		return Drawing{}, err
	}
	return s.readDrawing(current.Path)
}
func (s *Store) tree() ([]TreeEntry, error) {
	snap, _, err := s.scanLibrary(false)
	if err != nil {
		return nil, err
	}
	return snap.tree, nil
}
func (s *Store) recycle(name string) error {
	file, err := s.safePath(name)
	if err != nil {
		return err
	}
	info, err := os.Stat(file)
	if err != nil {
		return err
	}
	if !info.IsDir() && !strings.EqualFold(path.Ext(name), ".md") && !isDrawingName(name) && !isLibraryDocumentName(name) {
		return fmt.Errorf("只能删除笔记、绘图、文档或文件夹")
	}
	if name == s.state.Settings.AssetsDir || strings.HasPrefix(s.state.Settings.AssetsDir, name+"/") {
		return fmt.Errorf("不能删除资源目录")
	}
	entry := TrashEntry{ID: newID(), Path: filepath.ToSlash(name), DeletedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	if !info.IsDir() && strings.EqualFold(path.Ext(name), ".md") {
		if clean, cleanErr := cleanRelative(name); cleanErr == nil && s.state.NoteCreated != nil {
			entry.Created = s.state.NoteCreated[clean]
		}
	}
	to := filepath.Join(s.root, ".echo", "trash", entry.ID)
	if err = os.Rename(file, to); err != nil {
		return err
	}
	s.state.Trash = append(s.state.Trash, entry)
	if err = s.persist(); err != nil {
		s.state.Trash = s.state.Trash[:len(s.state.Trash)-1]
		_ = os.Rename(to, file)
		return err
	}
	s.forgetPrefix(name)
	return nil
}
func (s *Store) restore(id string) error {
	for i, entry := range s.state.Trash {
		if entry.ID != id {
			continue
		}
		to, err := s.safePath(entry.Path)
		if err != nil {
			return err
		}
		if _, err = os.Stat(to); !os.IsNotExist(err) {
			return fmt.Errorf("原路径已有文件，请先移动同名文件")
		}
		if err = os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			return err
		}
		from := filepath.Join(s.root, ".echo", "trash", id)
		if err = os.Rename(from, to); err != nil {
			return err
		}
		old := append([]TrashEntry{}, s.state.Trash...)
		s.state.Trash = append(s.state.Trash[:i], s.state.Trash[i+1:]...)
		restoredKey := ""
		previousCreated := ""
		hadCreated := false
		if entry.Created != "" {
			if clean, cleanErr := cleanRelative(entry.Path); cleanErr == nil {
				restoredKey = clean
				if s.state.NoteCreated == nil {
					s.state.NoteCreated = map[string]string{}
				}
				previousCreated, hadCreated = s.state.NoteCreated[restoredKey]
				s.state.NoteCreated[restoredKey] = entry.Created
			}
		}
		if err = s.persist(); err != nil {
			s.state.Trash = old
			if restoredKey != "" {
				if hadCreated {
					s.state.NoteCreated[restoredKey] = previousCreated
				} else {
					delete(s.state.NoteCreated, restoredKey)
				}
			}
			_ = os.Rename(to, from)
			return err
		}
		s.forgetPrefix(entry.Path)
		return nil
	}
	return os.ErrNotExist
}
func (s *Store) publish(event any) {
	if s.broadcast != nil {
		s.broadcast(event)
	}
}
func (s *Store) changed() {
	s.fingerprint = s.makeFingerprint()
	if sig, err := computeStatSig(s.root, s.state.Settings.AssetsDir, s.excludePatterns()); err == nil {
		s.lastStatSig = sig
	}
	s.publish(map[string]any{"type": "changed"})
}
func (s *Store) makeFingerprint() string {
	snap, _, err := s.scanLibrary(false)
	if err != nil {
		return "error:" + err.Error()
	}
	return snap.fingerprint
}
func computeStatSig(root, assetsDir string, patterns []excludePattern) (string, error) {
	hasher := sha256.New()
	var buf [16]byte
	var walk func(string, string) error
	walk = func(dir, fullDir string) error {
		entries, err := os.ReadDir(fullDir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			entryName := entry.Name()
			if strings.HasPrefix(entryName, ".") || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			p := entryName
			if dir != "" {
				p = dir + "/" + entryName
			}
			isDir := entry.IsDir()
			if p == assetsDir || excludeMatch(patterns, p, isDir) {
				continue
			}
			if isDir {
				_, _ = hasher.Write([]byte{'D', 0})
				_, _ = hasher.Write([]byte(p))
				_, _ = hasher.Write([]byte{0})
				if err := walk(p, filepath.Join(fullDir, entryName)); err != nil {
					return err
				}
				continue
			}
			if strings.EqualFold(path.Ext(entryName), ".md") || isDrawingName(entryName) || officeDocumentType(entryName) != "" {
				info, err := entry.Info()
				if err != nil {
					return err
				}
				_, _ = hasher.Write([]byte{'F', 0})
				_, _ = hasher.Write([]byte(p))
				binary.LittleEndian.PutUint64(buf[:8], uint64(info.Size()))
				binary.LittleEndian.PutUint64(buf[8:], uint64(info.ModTime().UnixNano()))
				_, _ = hasher.Write(buf[:])
			}
		}
		return nil
	}
	if err := walk("", root); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}
func (s *Store) Run(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	versionTicker := time.NewTicker(time.Hour)
	defer versionTicker.Stop()
	s.runDailyVersions(time.Now())
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := time.Now()
			s.mu.RLock()
			root := s.root
			assetsDir := s.state.Settings.AssetsDir
			patterns := s.excludePatterns()
			prevSig := s.lastStatSig
			due := s.hasDueReminders(now)
			s.mu.RUnlock()

			sig, sigErr := computeStatSig(root, assetsDir, patterns)
			if sigErr == nil && sig == prevSig && !due {
				continue
			}

			s.mu.Lock()
			if sigErr != nil || sig != s.lastStatSig {
				if sigErr == nil {
					s.lastStatSig = sig
				}
				fingerprint := s.makeFingerprint()
				if fingerprint != s.fingerprint {
					s.fingerprint = fingerprint
					s.publish(map[string]any{"type": "changed"})
				}
			}
			s.checkReminders(now)
			s.mu.Unlock()
		case <-versionTicker.C:
			s.runDailyVersions(time.Now())
		}
	}
}
func isNotFound(err error) bool { return errors.Is(err, os.ErrNotExist) }

const welcome = `---
echo:
  tags: [开始使用, 灵感]
  group: 我的空间
---
# 在 Echo，留住每一个想法

这是属于你的安静书写空间。笔记以普通 Markdown 文件保存在本机，随时可以带走。

## 从一个小小的想法开始

用左侧的 **新建笔记** 开启写作，在顶部切换「源码」与「预览」。你也可以直接把图片粘贴进编辑器。

> 好记性不如一份随手可得的笔记。

## 今天想完成的事

- [ ] 写下今天的第一个想法
- [ ] 为笔记添加标签与分组
- [x] 找到一个让自己专注的地方

## Markdown 随手记

| 操作 | 快捷键 |
| --- | --- |
| 保存笔记 | Ctrl + S |
| 加粗文字 | Ctrl + B |
| 查找 | Ctrl + F |

` + "```typescript\nconst idea = '让记录变得简单';\nconsole.log(idea);\n```\n" + `
你可以在设置中切换外观、强调色和动画，让 Echo 更像你。
`
