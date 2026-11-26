package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"echo/internal/web"
)

type handler struct {
	ws            *Workspace
	dev           bool
	remote        bool
	web           http.Handler
	openDirectory func(string) error
	pickFolder    func(context.Context) (string, bool, error)
}

func NewHandler(ws *Workspace, dev bool) http.Handler {
	return NewHandlerEx(ws, dev, false)
}

// NewHandlerEx creates a handler. When remote is true, non-loopback Host and
// private-network Origins are accepted so a LAN frontend can call this API.
func NewHandlerEx(ws *Workspace, dev, remote bool) http.Handler {
	if ws.clients == nil {
		ws.clients = map[chan []byte]bool{}
	}
	if ws.store != nil && ws.store.broadcast == nil {
		ws.store.broadcast = ws.broadcast
	}
	return &handler{ws: ws, dev: dev, remote: remote, web: web.Handler(), openDirectory: openNotebookDirectory, pickFolder: pickFolderOnDesktop}
}
func jsonResponse(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func fail(w http.ResponseWriter, err error) {
	var conflict *Conflict
	if errors.As(err, &conflict) {
		jsonResponse(w, http.StatusConflict, map[string]any{"error": err.Error(), "current": conflict.Current})
		return
	}
	status := http.StatusBadRequest
	if errors.Is(err, errStorageChanged) {
		status = http.StatusConflict
	}
	if isNotFound(err) {
		status = http.StatusNotFound
	}
	jsonResponse(w, status, map[string]any{"error": err.Error()})
}
func decode(r *http.Request, value any) error {
	decoder := json.NewDecoder(io.LimitReader(r.Body, 32*1024*1024))
	if err := decoder.Decode(value); err != nil {
		return fmt.Errorf("请求 JSON 无效: %w", err)
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return fmt.Errorf("请求包含多余内容或超过大小限制")
	}
	return nil
}
func hostName(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return strings.Trim(host, "[]")
}
func localHost(host string) bool {
	host = hostName(host)
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}
func privateOrLocalHost(host string) bool {
	host = hostName(host)
	if localHost(host) {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return false
	}
	return ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLoopback()
}
func (h *handler) allowedOrigin(origin string, requestHost string) bool {
	parsed, err := url.Parse(origin)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return false
	}
	if parsed.Host == requestHost {
		return true
	}
	if h.dev && localHost(parsed.Host) && (parsed.Host == "localhost:5173" || parsed.Host == "127.0.0.1:5173") {
		return true
	}
	if localHost(parsed.Host) && localHost(requestHost) {
		return true
	}
	if h.remote && privateOrLocalHost(parsed.Host) {
		return true
	}
	return false
}
func writeCORS(w http.ResponseWriter, origin string) {
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Vary", "Origin")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
}
func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	if !localHost(r.Host) && !h.remote {
		jsonResponse(w, http.StatusForbidden, map[string]any{"error": "仅允许本机访问"})
		return
	}
	origin := r.Header.Get("Origin")
	originOK := false
	if origin != "" {
		if !h.allowedOrigin(origin, r.Host) {
			jsonResponse(w, http.StatusForbidden, map[string]any{"error": "请求来源不受信任"})
			return
		}
		originOK = true
		writeCORS(w, origin)
	}
	if r.Method == "OPTIONS" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("Sec-Fetch-Site") == "cross-site" && !originOK {
		jsonResponse(w, http.StatusForbidden, map[string]any{"error": "不允许跨站写入"})
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/") {
		h.web.ServeHTTP(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/api/events" {
		h.events(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/repositories") {
		if err := h.repositories(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/agent") {
		if err := h.agentRoutes(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/annotations") {
		if err := h.annotationRoutes(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/version-repo") || strings.HasPrefix(r.URL.Path, "/api/note-versions") {
		if err := h.versionRoutes(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	if r.URL.Path == "/api/link-previews" || r.URL.Path == "/api/link-previews/image" {
		if err := h.linkPreviews(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	// Command execution can take seconds. Dispatch it before the notebook lock so
	// saving a note is not blocked, and only hold the lock long enough to copy policy.
	if strings.HasPrefix(r.URL.Path, "/api/commands/") {
		if err := h.commandRoutes(w, r); err != nil {
			fail(w, err)
		}
		return
	}
	s := h.ws.current()
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if err := h.serveRead(s, w, r); err != nil {
			fail(w, err)
		}
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := h.api(s, w, r); err != nil {
		fail(w, err)
	}
}
func filterNotes(notes []Note, query url.Values) []Note {
	filtered := []Note{}
	q := strings.ToLower(query.Get("q"))
	group, groupFilter := query["group"]
	tags := []string{}
	for _, tag := range query["tags"] {
		tags = append(tags, strings.Split(tag, ",")...)
	}
	for _, note := range notes {
		if q != "" && !strings.Contains(strings.ToLower(note.Path+"\n"+note.Content), q) {
			continue
		}
		if groupFilter && len(group) > 0 && note.Metadata.Group != group[0] {
			continue
		}
		match := true
		for _, tag := range tags {
			if tag == "" {
				continue
			}
			found := false
			for _, actual := range note.Metadata.Tags {
				if actual == tag {
					found = true
					break
				}
			}
			if !found {
				match = false
				break
			}
		}
		if !match {
			continue
		}
		note.Content = ""
		filtered = append(filtered, note)
	}
	return filtered
}
func (s *Store) unacknowledgedReminders() []Reminder {
	reminders := []Reminder{}
	for _, reminder := range s.state.Reminders {
		if !reminder.Acknowledged {
			reminders = append(reminders, reminder)
		}
	}
	return reminders
}
func (h *handler) serveRead(s *Store, w http.ResponseWriter, r *http.Request) error {
	var pendingCreated map[string]string
	var payload any
	var hasPayload bool
	var freshNotePath string
	var needReminders bool

	err := func() error {
		s.mu.RLock()
		defer s.mu.RUnlock()

		query := r.URL.Query()
		switch r.URL.Path {
		case "/api/tree":
			snap, created, err := s.scanLibraryCoalesced(true)
			if err != nil {
				return err
			}
			pendingCreated = created
			payload = snap.tree
			hasPayload = true
			return nil
		case "/api/notes", "/api/search":
			if name := query.Get("path"); name != "" {
				note, fresh, err := s.readNoteRO(name)
				if err != nil {
					return err
				}
				if fresh {
					freshNotePath = name
					return nil
				}
				payload = note
				hasPayload = true
				return nil
			}
			snap, created, err := s.scanLibraryCoalesced(true)
			if err != nil {
				return err
			}
			pendingCreated = created
			payload = filterNotes(snap.notes, query)
			hasPayload = true
			return nil
		case "/api/groups", "/api/tags":
			snap, created, err := s.scanLibraryCoalesced(true)
			if err != nil {
				return err
			}
			pendingCreated = created
			if r.URL.Path == "/api/groups" {
				payload = snap.groups
			} else {
				payload = snap.tags
			}
			hasPayload = true
			return nil
		case "/api/tasks":
			snap, created, err := s.scanLibraryCoalesced(true)
			if err != nil {
				return err
			}
			pendingCreated = created
			payload = snap.tasks
			hasPayload = true
			return nil
		case "/api/reminders":
			if s.hasDueReminders(time.Now()) {
				needReminders = true
				return nil
			}
			payload = s.unacknowledgedReminders()
			hasPayload = true
			return nil
		default:
			return h.api(s, w, r)
		}
	}()
	if err != nil {
		return err
	}
	if len(pendingCreated) > 0 {
		if err := s.commitCreated(pendingCreated); err != nil {
			return err
		}
	}
	if hasPayload {
		jsonResponse(w, 200, payload)
		return nil
	}
	if freshNotePath != "" {
		s.mu.Lock()
		defer s.mu.Unlock()
		note, err := s.readNote(freshNotePath)
		if err != nil {
			return err
		}
		jsonResponse(w, 200, note)
		return nil
	}
	if needReminders {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.checkReminders(time.Now())
		jsonResponse(w, 200, s.unacknowledgedReminders())
		return nil
	}
	return nil
}
func (h *handler) api(s *Store, w http.ResponseWriter, r *http.Request) error {
	if r.Method != "GET" && r.Method != "HEAD" {
		if _, err := os.Stat(s.journalPath()); err == nil {
			return fmt.Errorf("资源迁移尚待恢复，已暂时停止写入以保护笔记。请备份数据后重启并查看恢复提示")
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	query := r.URL.Query()
	method := r.Method
	switch r.URL.Path {
	case "/api/health":
		jsonResponse(w, 200, map[string]any{"ok": true, "dataDir": s.root, "version": BuildVersion})
		return nil
	case "/api/tree":
		if method != "GET" {
			break
		}
		tree, err := s.tree()
		if err != nil {
			return err
		}
		jsonResponse(w, 200, tree)
		return nil
	case "/api/notes", "/api/search":
		switch method {
		case "GET":
			if name := query.Get("path"); name != "" {
				note, err := s.readNote(name)
				if err != nil {
					return err
				}
				jsonResponse(w, 200, note)
				return nil
			}
			notes, err := s.listNotes()
			if err != nil {
				return err
			}
			filtered := filterNotes(notes, query)
			jsonResponse(w, 200, filtered)
			return nil
		case "POST":
			var request struct {
				Path    string  `json:"path"`
				Content *string `json:"content"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			content := "# " + strings.TrimSuffix(path.Base(request.Path), path.Ext(request.Path)) + "\n\n"
			if request.Content != nil {
				content = *request.Content
			}
			note, err := s.createNote(request.Path, content)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 201, note)
			return nil
		case "PUT":
			var request struct {
				Path     string `json:"path"`
				Content  string `json:"content"`
				Revision string `json:"revision"`
				Force    bool   `json:"force"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			note, err := s.saveNote(request.Path, request.Content, request.Revision, request.Force)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, note)
			return nil
		case "DELETE":
			if err := s.recycle(query.Get("path")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/notes/move", "/api/folders/move":
		if method != "POST" {
			break
		}
		var request struct {
			Path     string `json:"path"`
			Target   string `json:"target"`
			Revision string `json:"revision"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		folder := r.URL.Path == "/api/folders/move"
		note, err := s.move(request.Path, request.Target, request.Revision, folder)
		if err != nil {
			return err
		}
		s.changed()
		if folder {
			jsonResponse(w, 200, map[string]bool{"ok": true})
		} else {
			jsonResponse(w, 200, note)
		}
		return nil
	case "/api/notes/batch":
		if method != "POST" {
			break
		}
		var request struct {
			Paths     []string          `json:"paths"`
			Tags      *[]string         `json:"tags"`
			Group     *string           `json:"group"`
			Revisions map[string]string `json:"revisions"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		notes, err := s.batchMetadata(request.Paths, request.Tags, request.Group, request.Revisions)
		if err != nil {
			return err
		}
		s.changed()
		jsonResponse(w, 200, notes)
		return nil
	case "/api/folders":
		if method == "POST" {
			var request struct {
				Path string `json:"path"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			name, err := cleanRelative(request.Path)
			if err != nil {
				return err
			}
			if err = s.ensureScanned(name, true); err != nil {
				return err
			}
			file, err := s.safePath(name)
			if err != nil {
				return err
			}
			if strings.HasPrefix(path.Base(name), ".") {
				return fmt.Errorf("文件夹名称不能以点开头")
			}
			if _, err = os.Stat(file); !os.IsNotExist(err) {
				return fmt.Errorf("目标已经存在")
			}
			if err = os.MkdirAll(file, 0755); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 201, map[string]bool{"ok": true})
			return nil
		}
		if method == "DELETE" {
			if err := s.recycle(query.Get("path")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/trash":
		if method != "GET" {
			break
		}
		entries := append([]TrashEntry{}, s.state.Trash...)
		jsonResponse(w, 200, entries)
		return nil
	case "/api/trash/restore":
		if method != "POST" {
			break
		}
		var request struct {
			ID string `json:"id"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		if err := s.restore(request.ID); err != nil {
			return err
		}
		s.changed()
		jsonResponse(w, 200, map[string]bool{"ok": true})
		return nil
	case "/api/groups", "/api/tags":
		kind := strings.TrimPrefix(r.URL.Path, "/api/")
		if method == "GET" {
			names, err := s.categories(kind)
			if err != nil {
				return err
			}
			jsonResponse(w, 200, names)
			return nil
		}
		if method == "POST" || method == "PUT" || method == "DELETE" {
			var request struct {
				Name    string `json:"name"`
				NewName string `json:"newName"`
			}
			if method == "DELETE" {
				request.Name = query.Get("name")
			} else if err := decode(r, &request); err != nil {
				return err
			}
			if err := s.categoryChange(kind, method, request.Name, request.NewName); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/storage/open":
		if method == "POST" {
			if err := h.openDirectory(s.root); err != nil {
				return err
			}
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/storage":
		if method == "GET" {
			usage, err := s.storageUsage()
			if err != nil {
				return err
			}
			jsonResponse(w, 200, usage)
			return nil
		}
	case "/api/storage/unused-assets":
		if method == "GET" {
			unused, err := s.unusedAssets()
			if err != nil {
				return err
			}
			jsonResponse(w, 200, unused)
			return nil
		}
	case "/api/storage/cleanup":
		if method == "POST" {
			var request struct {
				Token string `json:"token"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			result, err := s.cleanupAssets(request.Token)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, result)
			return nil
		}
	case "/api/storage/export":
		if method == "GET" {
			format := strings.ToLower(strings.TrimSpace(query.Get("format")))
			file, err := os.CreateTemp("", "echo-export-*")
			if err != nil {
				return err
			}
			defer func() {
				_ = file.Close()
				_ = os.Remove(file.Name())
			}()
			if err = s.writeRepositoryExport(format, file); err != nil {
				return err
			}
			info, err := file.Stat()
			if err != nil {
				return err
			}
			if _, err = file.Seek(0, io.SeekStart); err != nil {
				return err
			}
			w.Header().Set("Content-Type", repositoryExportType(format))
			w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": repositoryExportName(s.root, format)}))
			w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
			w.WriteHeader(http.StatusOK)
			_, _ = io.Copy(w, file)
			return nil
		}
	case "/api/settings":
		if method == "GET" {
			jsonResponse(w, 200, s.state.Settings)
			return nil
		}
		if method == "PUT" {
			settings := s.state.Settings
			previousShortcuts := settings.Shortcuts
			previousBlacklist := append([]string{}, settings.CommandBlacklist...)
			previousWhitelist := append([]string{}, settings.CommandWhitelist...)
			// Decoding into an existing map or slice can merge into the live value, so detach these fields first.
			settings.Shortcuts = nil
			settings.CommandBlacklist = nil
			settings.CommandWhitelist = nil
			if err := decode(r, &settings); err != nil {
				return err
			}
			if settings.Shortcuts == nil {
				settings.Shortcuts = previousShortcuts
			}
			if settings.CommandBlacklist == nil {
				settings.CommandBlacklist = previousBlacklist
			}
			if settings.CommandWhitelist == nil {
				settings.CommandWhitelist = previousWhitelist
			}
			libraryChanged, err := s.updateSettingsEx(settings)
			if err != nil {
				return err
			}
			if libraryChanged {
				s.changed()
			}
			jsonResponse(w, 200, s.state.Settings)
			return nil
		}
	case "/api/assets":
		if method == "GET" || method == "HEAD" {
			file, err := s.safePath(query.Get("path"))
			if err != nil {
				return err
			}
			data, err := os.ReadFile(file)
			if err != nil {
				return err
			}
			contentType := assetMIME(file, data)
			if !strings.HasPrefix(contentType, "image/") || contentType == "image/svg+xml" {
				return fmt.Errorf("只允许读取受支持的图片资源")
			}
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("Cache-Control", "private, max-age=300")
			http.ServeContent(w, r, path.Base(file), time.Time{}, strings.NewReader(string(data)))
			return nil
		}
		if method == "POST" {
			return h.upload(s, w, r)
		}
	case "/api/drawings":
		switch method {
		case "GET":
			drawing, err := s.readDrawing(query.Get("path"))
			if err != nil {
				return err
			}
			jsonResponse(w, 200, drawing)
			return nil
		case "POST":
			var request struct {
				Path     string  `json:"path"`
				NotePath string  `json:"notePath"`
				Content  *string `json:"content"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			content := ""
			if request.Content != nil {
				content = *request.Content
			}
			if request.Path != "" && request.NotePath != "" {
				return fmt.Errorf("请只提供绘图路径或笔记路径")
			}
			if request.NotePath != "" {
				note, err := s.readNote(request.NotePath)
				if err != nil {
					return err
				}
				name := path.Join(s.state.Settings.AssetsDir, newID()+".excalidraw")
				drawing, err := s.createDrawing(name, content)
				if err != nil {
					return err
				}
				s.changed()
				jsonResponse(w, 201, struct {
					Drawing
					MarkdownPath string `json:"markdownPath"`
				}{drawing, relativeLink(note.Path, drawing.Path, drawing.Path)})
				return nil
			}
			if request.Path == "" {
				return fmt.Errorf("请提供绘图路径或笔记路径")
			}
			name, err := cleanRelative(request.Path)
			if err != nil {
				return err
			}
			if name == s.state.Settings.AssetsDir || strings.HasPrefix(name, s.state.Settings.AssetsDir+"/") {
				return fmt.Errorf("不能在资源目录中保存绘图")
			}
			drawing, err := s.createDrawing(name, content)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 201, drawing)
			return nil
		case "PUT":
			var request struct {
				Path     string `json:"path"`
				Content  string `json:"content"`
				Revision string `json:"revision"`
				Force    bool   `json:"force"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			drawing, err := s.saveDrawing(request.Path, request.Content, request.Revision, request.Force)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, drawing)
			return nil
		case "DELETE":
			if _, err := s.readDrawing(query.Get("path")); err != nil {
				return err
			}
			if err := s.recycle(query.Get("path")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/drawings/move":
		if method != "POST" {
			break
		}
		var request struct {
			Path     string `json:"path"`
			Target   string `json:"target"`
			Revision string `json:"revision"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		if _, err := s.move(request.Path, request.Target, request.Revision, false); err != nil {
			return err
		}
		drawing, err := s.readDrawing(request.Target)
		if err != nil {
			return err
		}
		s.changed()
		jsonResponse(w, 200, drawing)
		return nil
	case "/api/documents":
		switch method {
		case "GET", "HEAD":
			doc, data, err := s.readDocument(query.Get("path"))
			if err != nil {
				return err
			}
			if query.Get("meta") == "1" {
				jsonResponse(w, 200, doc)
				return nil
			}
			w.Header().Set("Content-Type", officeDocumentMediaType(doc.Path))
			w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
			w.Header().Set("X-Echo-Revision", doc.Revision)
			w.Header().Set("X-Echo-Modified", doc.Modified)
			if method == "HEAD" {
				w.Header().Set("Content-Length", strconv.FormatInt(int64(len(data)), 10))
				w.WriteHeader(200)
				return nil
			}
			http.ServeContent(w, r, path.Base(doc.Path), time.Time{}, bytes.NewReader(data))
			return nil
		case "DELETE":
			if _, _, err := s.readDocument(query.Get("path")); err != nil {
				return err
			}
			if err := s.recycle(query.Get("path")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/documents/move":
		if method != "POST" {
			break
		}
		var request struct {
			Path     string `json:"path"`
			Target   string `json:"target"`
			Revision string `json:"revision"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		if _, err := s.move(request.Path, request.Target, request.Revision, false); err != nil {
			return err
		}
		doc, _, err := s.readDocument(request.Target)
		if err != nil {
			return err
		}
		s.changed()
		jsonResponse(w, 200, doc)
		return nil
	case "/api/plans":
		switch method {
		case "GET":
			plans := s.state.Plans
			if plans == nil {
				plans = []Plan{}
			}
			jsonResponse(w, 200, plans)
			return nil
		case "POST":
			var plan Plan
			if err := decode(r, &plan); err != nil {
				return err
			}
			created, err := s.createPlan(plan)
			if err != nil {
				return err
			}
			s.changed()
			s.checkReminders(time.Now())
			jsonResponse(w, 201, created)
			return nil
		case "PUT":
			var plan Plan
			if err := decode(r, &plan); err != nil {
				return err
			}
			updated, err := s.updatePlan(plan)
			if err != nil {
				return err
			}
			s.changed()
			s.checkReminders(time.Now())
			jsonResponse(w, 200, updated)
			return nil
		case "DELETE":
			if err := s.deletePlan(query.Get("id")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/custom-tasks":
		switch method {
		case "GET":
			tasks := s.state.CustomTasks
			if tasks == nil {
				tasks = []CustomTask{}
			}
			jsonResponse(w, 200, tasks)
			return nil
		case "POST":
			var task CustomTask
			if err := decode(r, &task); err != nil {
				return err
			}
			created, err := s.createCustomTask(task)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 201, created)
			return nil
		case "PUT":
			var task CustomTask
			if err := decode(r, &task); err != nil {
				return err
			}
			updated, err := s.updateCustomTask(task)
			if err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, updated)
			return nil
		case "DELETE":
			if err := s.deleteCustomTask(query.Get("id")); err != nil {
				return err
			}
			s.changed()
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return nil
		}
	case "/api/tasks":
		if method == "GET" {
			tasks, err := s.allTasks()
			if err != nil {
				return err
			}
			jsonResponse(w, 200, tasks)
			return nil
		}
		if method == "PUT" {
			var update TaskUpdate
			if err := decode(r, &update); err != nil {
				return err
			}
			note, err := s.updateTask(update)
			if err != nil {
				return err
			}
			s.changed()
			s.checkReminders(time.Now())
			jsonResponse(w, 200, note)
			return nil
		}
	case "/api/reminders":
		if method != "GET" {
			break
		}
		s.checkReminders(time.Now())
		jsonResponse(w, 200, s.unacknowledgedReminders())
		return nil
	case "/api/reminders/ack":
		if method != "POST" {
			break
		}
		var request struct {
			ID string `json:"id"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		claimed := false
		for i := range s.state.Reminders {
			if s.state.Reminders[i].ID == request.ID && !s.state.Reminders[i].Acknowledged {
				s.state.Reminders[i].Acknowledged = true
				if err := s.persist(); err != nil {
					s.state.Reminders[i].Acknowledged = false
					return err
				}
				claimed = true
				break
			}
		}
		jsonResponse(w, 200, map[string]bool{"claimed": claimed})
		return nil
	case "/api/exports":
		if method != "POST" {
			break
		}
		var request struct {
			Paths        []string `json:"paths"`
			Format       string   `json:"format"`
			AllowMissing bool     `json:"allowMissing"`
		}
		if err := decode(r, &request); err != nil {
			return err
		}
		if request.Format == "md" {
			if len(request.Paths) != 1 {
				return fmt.Errorf("直接 Markdown 导出需要选择一篇笔记")
			}
			note, err := s.readNote(request.Paths[0])
			if err != nil {
				return err
			}
			download(w, path.Base(note.Path), "text/markdown; charset=utf-8", []byte(note.Content))
			return nil
		}
		snapshot, assets, err := s.snapshot(request.Paths)
		if err != nil {
			return err
		}
		if len(snapshot.Missing) > 0 && !request.AllowMissing {
			jsonResponse(w, http.StatusUnprocessableEntity, map[string]any{"error": "部分图片资源缺失，请确认是否继续", "missing": snapshot.Missing, "external": snapshot.External})
			return nil
		}
		if request.Format == "snapshot" {
			jsonResponse(w, 200, snapshot)
			return nil
		}
		if request.Format == "bundle" {
			data, err := markdownBundle(snapshot, assets)
			if err != nil {
				return err
			}
			download(w, "Echo-notes.zip", "application/zip", data)
			return nil
		}
		return fmt.Errorf("不支持的导出格式")
	}
	jsonResponse(w, http.StatusNotFound, map[string]string{"error": "接口或请求方法不存在"})
	return nil
}
func download(w http.ResponseWriter, name, contentType string, data []byte) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.WriteHeader(200)
	_, _ = w.Write(data)
}
func (h *handler) upload(s *Store, w http.ResponseWriter, r *http.Request) error {
	r.Body = http.MaxBytesReader(w, r.Body, 21*1024*1024)
	if err := r.ParseMultipartForm(21 * 1024 * 1024); err != nil {
		return fmt.Errorf("图片上传失败或超过 20MB")
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		return fmt.Errorf("请提供 file 图片字段")
	}
	defer file.Close()
	note, err := s.readNote(r.URL.Query().Get("notePath"))
	if err != nil {
		return err
	}
	data, err := readLimited(file, 20*1024*1024)
	if err != nil {
		return err
	}
	typeName := http.DetectContentType(data)
	extension := ""
	switch typeName {
	case "image/png":
		extension = ".png"
	case "image/jpeg":
		extension = ".jpg"
	case "image/gif":
		extension = ".gif"
	case "image/webp":
		extension = ".webp"
	default:
		return fmt.Errorf("只支持 PNG、JPEG、GIF 和 WebP 图片")
	}
	if len(data) == 0 {
		return fmt.Errorf("图片不能为空")
	}
	name := path.Join(s.state.Settings.AssetsDir, newID()+extension)
	target, err := s.safePath(name)
	if err != nil {
		return err
	}
	if err = atomicWrite(target, data, 0644); err != nil {
		return err
	}
	_ = header
	jsonResponse(w, 201, map[string]string{"path": name, "url": "/api/assets?path=" + url.QueryEscape(name), "markdownPath": relativeLink(note.Path, name, name)})
	return nil
}
func (h *handler) repositories(w http.ResponseWriter, r *http.Request) error {
	switch r.URL.Path {
	case "/api/repositories":
		switch r.Method {
		case "GET":
			jsonResponse(w, 200, h.ws.List())
			return nil
		case "PUT":
			var request struct {
				Path string `json:"path"`
				Name string `json:"name"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			if err := h.ws.Rename(request.Path, request.Name); err != nil {
				return err
			}
			jsonResponse(w, 200, h.ws.List())
			return nil
		case "DELETE":
			if err := h.ws.Remove(r.URL.Query().Get("path")); err != nil {
				return err
			}
			jsonResponse(w, 200, h.ws.List())
			return nil
		}
	case "/api/repositories/switch":
		if r.Method == "POST" {
			var request struct {
				Path string `json:"path"`
			}
			if err := decode(r, &request); err != nil {
				return err
			}
			result, err := h.ws.Switch(request.Path)
			if err != nil {
				return err
			}
			jsonResponse(w, 200, result)
			return nil
		}
	case "/api/repositories/pick":
		if r.Method == "POST" {
			folder, canceled, err := h.pickFolder(r.Context())
			if err != nil {
				return err
			}
			if canceled {
				list := h.ws.List()
				list.Canceled = true
				jsonResponse(w, 200, list)
				return nil
			}
			result, err := h.ws.Switch(folder)
			if err != nil {
				return err
			}
			jsonResponse(w, 200, result)
			return nil
		}
	}
	jsonResponse(w, http.StatusNotFound, map[string]string{"error": "接口或请求方法不存在"})
	return nil
}
func (h *handler) events(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		jsonResponse(w, 405, map[string]string{"error": "需要 GET 请求"})
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", 500)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	client := make(chan []byte, 16)
	h.ws.addClient(client)
	defer h.ws.removeClient(client)
	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case data := <-client:
			if _, err := fmt.Fprintf(w, "data: %s\n\n", data); err != nil {
				return
			}
			flusher.Flush()
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": heartbeat\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
