# DSH Skill Manager

A skill management plugin for DeepSeek Harness: view, enable/disable, organize, create and import skills, and discover or install skills from the SkillHub market.

- Project / GitHub repository: `dsh-skill-manager`
- npm package: `@snlwyyd-spec/dsh-skill-manager`
- DSH sidebar entry: **Skills** (Chinese UI: 技能)

## Features

- **Installed**: one list over `~/.dsh/skills`, `~/.agents/skills` and skills published by plugin providers; copies are merged by name and every copy and real path is listed on the detail page.
- **List / card views**: switch between list and card views on the Installed tab; both share search, grouping, enable/disable, details and delete/uninstall. Cards show artwork, name, badges, a two-line description, the enable switch and the `···` menu; clicking the card opens details.
- **Custom groups**: switch between "By source / By group"; custom groups are single-membership and can be created, renamed, reordered and deleted. Skills move through the row/card menu or the detail page; unassigned skills appear under "Ungrouped".
- **Toggles leave sources alone**: state lives in the plugin's own policy ledger; `SKILL.md` is never modified. Storage failure is fail-closed and read-only.
- **Detail**: rendered Markdown body, paths, all copies, market version, local modification state and group membership; symlinked skills are read-only and cannot be deleted.
- **Icons**: upload an image, choose a built-in glyph or reset; precedence is manual override → skill file → market record → inferred category glyph.
- **Create skill**: a one-line description opens a new session with the bundled `skill-manager-creator`, which calls the `skill_manager_create` tool to write under `$DSH_HOME/skills`; optional text files under `references/` and `scripts/` are supported.
- **Import**: `.zip`, a folder or a single `SKILL.md`; validates paths, file count, unpacked size and depth; asks before overwriting a name.
- **Market**: SkillHub download chart, search, `SKILL.md` body preview, install, update and uninstall.
- **Locale**: follows the DSH language setting immediately.

## Views and groups

- **View switch**: the Installed toolbar offers list / card icon buttons; list is the default and the Market keeps its card grid. The view preference is stored in browser `localStorage`.
- **Grouping mode**: the toolbar switches between "By source" (DSH / Shared / Provided by plugins) and "By group"; By source is the default and the choice is stored in `localStorage`.
- **Management**: "New group" creates a group (trimmed 1–40 characters; duplicates and the reserved name "Ungrouped" rejected). The group header `···` menu renames, moves up/down or deletes, and the row/card menu plus the detail page offer "Move to group".
- **Behaviour**: deleting a group returns its skills to Ungrouped without deleting them; deleting or uninstalling a skill clears its assignment; groups keep manual order; in group mode, empty groups show a placeholder when no search is active, and searching hides groups without matches.
- **Storage**: plugin state (policy, market install records, icon overrides and custom groups) lives in `$DSH_HOME/skill-manager/state.json` and does not sync across machines. View and grouping preferences stay local to the browser.

## Install

Requires DeepSeek Harness `^0.3.0-rc.5 || ^0.4.0-rc.1` (verified on `0.4.0-rc.2`) and Node.js `^22.19.0 || >=24.0.0`.

### GitHub Release tarball

```bash
dsh plugin --profile <profile> add https://github.com/snlwyyd-spec/dsh-skill-manager/releases/latest/download/dsh-skill-manager.tgz
```

### DSH Desktop local directory

1. `npm ci && npm run build`
2. Open **Settings → Plugins → Add plugin** and choose the local `dsh-skill-manager` directory.
3. Restart DSH if prompted, or install the Release tarball above instead.

### From source (dsh web)

```bash
npm ci
npm run build
dsh plugin --profile <profile> add link:<absolute path to this directory>
```

The sidebar then shows **Skills** (Chinese UI: 技能) with **Installed** and **Market** tabs.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | Writable skills root `$DSH_HOME/skills` |
| `DSH_AGENTS_HOME` | `~/.agents` | Shared skills root `$DSH_AGENTS_HOME/skills`; view, toggle, delete |

## Security boundary

- Routes are mounted only on the host web server with no extra port; writes are same-origin checked (`application/json`, `Sec-Fetch-Site`, `Origin`).
- The host rebuilds every path; the client only sends skill names and group ids. Skill scripts are never executed by the panel.
- Imports enforce relative paths, depth ≤ 8, file count ≤ 500 and unpacked size ≤ 64 MiB; overwriting symlinked targets is refused.
- SkillHub market content is third-party prompt material: the body is shown before install and nothing is installed automatically.
- Unavailable policy/icon/group storage is treated as read-only; policy state is fail-closed.

## Development

```bash
npm run typecheck   # host + client
npm run build       # tsc + esbuild
npm test            # core behaviour and HTTP route tests
npm run check       # all of the above
```

## License and third-party notices

This project is released under the MIT License; see [LICENSE](./LICENSE). Third-party components and notices are listed in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
