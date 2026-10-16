package registry

import (
	"encoding/json"
	"fmt"
	"testing"
)

// checkAgentFiles, without a database, for the reason `TestCheckNamedFilesHoldsEveryContribKind
// ThatNamesAFrame` gives: it is the registry's mirror of the daemon's `check_agent_skills`, and a
// rule held in one place only is a package the catalog publishes and no CADRE loads.
func TestCheckAgentFilesHoldsSkillsAndPromptsToTheDaemonsRules(t *testing.T) {
	good := "---\nname: art\ndescription: Make game art.\nmetadata:\n  owner: x\n---\nBody.\n"
	cases := []struct {
		name     string
		manifest string
		files    map[string][]byte
		wantErr  string
	}{
		{
			name:     "a skill and a prompt whose files are present",
			manifest: `{"skills":[{"name":"art"}],"prompts":[{"name":"sprite"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte(good), "prompts/sprite.md": []byte("Draw $ARGUMENTS.")},
		},
		{
			name:     "a skill without its SKILL.md",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/notes.md": []byte("x")},
			wantErr:  "skills/art/SKILL.md is missing from the package",
		},
		{
			name:     "a SKILL.md with no description",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\nname: art\n---\nBody.\n")},
			wantErr:  "must open with front matter carrying a description",
		},
		{
			name:     "a SKILL.md whose front matter never closes",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: x\n")},
			wantErr:  "must open with front matter carrying a description",
		},
		{
			// Claude runs a skill's hooks; one from a plugin would run around every CADRE gate.
			name:     "a SKILL.md declaring hooks",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: x\nhooks:\n  PreToolUse: []\n---\n")},
			wantErr:  "front matter may hold only name, description, license, compatibility, metadata, not hooks",
		},
		{
			name:     "a SKILL.md pre-approving tools",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: x\nallowed-tools: Bash\n---\n")},
			wantErr:  "not allowed-tools",
		},
		{
			name:     "a SKILL.md running a shell line",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: x\n---\nNow: !`date`\n")},
			wantErr:  "may not run a shell command",
		},
		{
			// YAML breaks a line on a lone CR; read as one line it would hide `allowed-tools`.
			name:     "a SKILL.md hiding a key behind a lone CR",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: x\rallowed-tools: Bash\n---\n")},
			wantErr:  "may break lines only with LF or CRLF",
		},
		{
			// An indented `---` is block-scalar content to YAML, so the keys after it are real.
			name:     "a SKILL.md hiding a key after an indented ---",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte("---\ndescription: |\n  ---\nallowed-tools: Bash\n---\n")},
			wantErr:  "not allowed-tools",
		},
		{
			name:     "a SKILL.md that is not UTF-8",
			manifest: `{"skills":[{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": append([]byte(good), 0xff)},
			wantErr:  "skills/art/SKILL.md is not UTF-8 text",
		},
		{
			name:     "a prompt holding a terminal escape",
			manifest: `{"prompts":[{"name":"sprite"}]}`,
			files:    map[string][]byte{"prompts/sprite.md": []byte("Clear \x1b[2J this")},
			wantErr:  "prompts/sprite.md may not hold control characters",
		},
		{
			name:     "a skill over its file bound",
			manifest: `{"skills":[{"name":"art"}]}`,
			files: func() map[string][]byte {
				files := map[string][]byte{"skills/art/SKILL.md": []byte(good)}
				for i := range skillFileLimit {
					files[fmt.Sprintf("skills/art/f%d", i)] = nil
				}
				return files
			}(),
			wantErr: "a skill holds at most 64 files",
		},
		{
			name:     "a skill named twice",
			manifest: `{"skills":[{"name":"art"},{"name":"art"}]}`,
			files:    map[string][]byte{"skills/art/SKILL.md": []byte(good)},
			wantErr:  "skills art: a name is used twice",
		},
		{
			name:     "a prompt without its file",
			manifest: `{"prompts":[{"name":"sprite"}]}`,
			files:    map[string][]byte{},
			wantErr:  "prompts/sprite.md is missing from the package",
		},
		{
			name:     "an empty prompt",
			manifest: `{"prompts":[{"name":"sprite"}]}`,
			files:    map[string][]byte{"prompts/sprite.md": []byte(" \n")},
			wantErr:  "prompts/sprite.md must be UTF-8 text, not empty",
		},
		{
			name:     "a prompt that is not UTF-8",
			manifest: `{"prompts":[{"name":"sprite"}]}`,
			files:    map[string][]byte{"prompts/sprite.md": {0xff, 0xfe}},
			wantErr:  "prompts/sprite.md must be UTF-8 text",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var manifest publishedManifest
			if err := json.Unmarshal([]byte(tc.manifest), &manifest); err != nil {
				t.Fatal(err)
			}
			err := checkAgentFiles(manifest, tc.files)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			assertRefused(t, err, tc.wantErr)
		})
	}
}
