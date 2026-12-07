package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/jsonx"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

const (
	// maxSelectionMemoryBody bounds one roaming selection memory upload (64 KiB).
	maxSelectionMemoryBody       = 64 * 1024
	selectionMemorySchemaVersion = 1
	maxRoamedProjects            = 64
	maxRoamedMachines            = 64
	maxRoamedSessions            = 256
	maxRoamedKeyLen              = 512
	maxRoamedValueLen            = 512
)

var errSelectionMemoryTooLarge = errors.New("selection memory payload exceeds limit")

type selectionMemoryStateDTO struct {
	Projects map[string]string `json:"projects"`
	Machines map[string]string `json:"machines"`
	Sessions map[string]string `json:"sessions"`
}

type selectionMemoryGetResponse struct {
	Version   int             `json:"version"`
	State     json.RawMessage `json:"state"`
	UpdatedAt string          `json:"updatedAt"`
}

type selectionMemoryPutResponse struct {
	Version   int    `json:"version"`
	UpdatedAt string `json:"updatedAt"`
}

type selectionMemoryConflictResponse struct {
	Error     string          `json:"error"`
	Version   int             `json:"version"`
	State     json.RawMessage `json:"state"`
	UpdatedAt *string         `json:"updatedAt"`
}

type selectionMemoryPutBody struct {
	version       int
	state         selectionMemoryStateDTO
	baseUpdatedAt *time.Time
}

func formatSelectionMemoryTimestamp(t time.Time) string {
	return t.UTC().Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
}

func parseSelectionMemoryPutBody(r *http.Request) (selectionMemoryPutBody, error) {
	if r.Body == nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	limited := io.LimitReader(r.Body, maxSelectionMemoryBody+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	if len(raw) > maxSelectionMemoryBody {
		return selectionMemoryPutBody{}, errSelectionMemoryTooLarge
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}

	members, err := jsonx.Object(raw)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}

	versionRaw, ok := members["version"]
	if !ok {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	var versionNum json.Number
	dec := json.NewDecoder(bytes.NewReader(versionRaw))
	dec.UseNumber()
	if err := dec.Decode(&versionNum); err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	versionInt, err := versionNum.Int64()
	if err != nil || versionInt != selectionMemorySchemaVersion {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}

	baseRaw, ok := members["baseUpdatedAt"]
	if !ok {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	var baseUpdatedAt *time.Time
	if !bytes.Equal(bytes.TrimSpace(baseRaw), []byte("null")) {
		s, ok := jsonx.StringValue(baseRaw)
		if !ok || s == "" {
			return selectionMemoryPutBody{}, errOrgBadRequest
		}
		parsed, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return selectionMemoryPutBody{}, errOrgBadRequest
		}
		utc := parsed.UTC().Truncate(time.Millisecond)
		baseUpdatedAt = &utc
	}

	stateRaw, ok := members["state"]
	if !ok {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	stateMembers, err := jsonx.Object(stateRaw)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}

	projects, err := parseSelectionStringMap(stateMembers["projects"], maxRoamedProjects, false)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	machines, err := parseSelectionStringMap(stateMembers["machines"], maxRoamedMachines, false)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}
	sessions, err := parseSelectionStringMap(stateMembers["sessions"], maxRoamedSessions, true)
	if err != nil {
		return selectionMemoryPutBody{}, errOrgBadRequest
	}

	return selectionMemoryPutBody{
		version: int(versionInt),
		state: selectionMemoryStateDTO{
			Projects: projects,
			Machines: machines,
			Sessions: sessions,
		},
		baseUpdatedAt: baseUpdatedAt,
	}, nil
}

func parseSelectionStringMap(raw json.RawMessage, limit int, allowSingleNewline bool) (map[string]string, error) {
	if len(raw) == 0 {
		return nil, errOrgBadRequest
	}
	entries, err := jsonx.Object(raw)
	if err != nil || len(entries) > limit {
		return nil, errOrgBadRequest
	}
	out := make(map[string]string, len(entries))
	for k, rawVal := range entries {
		s, ok := jsonx.StringValue(rawVal)
		if !ok {
			return nil, errOrgBadRequest
		}
		if len(k) == 0 || len(k) > maxRoamedKeyLen || len(s) == 0 || len(s) > maxRoamedValueLen {
			return nil, errOrgBadRequest
		}
		// Reject local scopes or malformed keys from ever roaming onto the relay.
		if k == "local" || strings.HasPrefix(k, "local\n") {
			return nil, errOrgBadRequest
		}
		newlines := strings.Count(k, "\n")
		if allowSingleNewline {
			if newlines != 1 || strings.HasPrefix(k, "\n") {
				return nil, errOrgBadRequest
			}
		} else if newlines != 0 {
			return nil, errOrgBadRequest
		}
		out[k] = s
	}
	return out, nil
}

func (h *orgHandlers) getSelectionMemory(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	row, found, err := h.routes.Org.GetUserSelectionMemory(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	if !found {
		writeNotFound(w)
		return
	}
	writeJSON(w, http.StatusOK, selectionMemoryGetResponse{
		Version:   row.Version,
		State:     row.State,
		UpdatedAt: formatSelectionMemoryTimestamp(row.UpdatedAt),
	})
}

func (h *orgWriteHandlers) putSelectionMemory(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := parseSelectionMemoryPutBody(r)
	var saved org.UserSelectionMemory
	h.write(w, r, func(ctx context.Context, s *org.Session) error {
		if parseErr != nil {
			return parseErr
		}
		encoded, err := json.Marshal(body.state)
		if err != nil {
			return errOrgBadRequest
		}
		row, err := s.PutUserSelectionMemory(
			ctx,
			principal.ID,
			body.version,
			json.RawMessage(encoded),
			body.baseUpdatedAt,
			h.now(),
		)
		if err != nil {
			return err
		}
		saved = row
		return nil
	}, func() {
		writeJSON(w, http.StatusOK, selectionMemoryPutResponse{
			Version:   saved.Version,
			UpdatedAt: formatSelectionMemoryTimestamp(saved.UpdatedAt),
		})
	})
}
