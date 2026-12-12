#!/usr/bin/env bash

test_describe "package layout distribution"

test_it "package sync and verification find explicit and user-level legacy entries" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  agent="$dir/agent"
  project="$dir/project/.pi"
  mkdir -p "$project" "$agent/extensions"
  export PI_CODING_AGENT_DIR="$agent" HOME="$dir"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$project" --ext pi-config; }
  verify() { node scripts/check-distribution.mjs --verify --verify-legacy "$project"; }
  sync
  verify
  cp -R "$project/nano-pi-agent-creator/pi-config" "$agent/extensions/pi-config"
  if sync >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局扩展.*agent/extensions/pi-config' "$dir/error"
  if verify >"$dir/error" 2>&1; then exit 1; fi
  grep -q '新旧扩展布局并存.*agent/extensions/pi-config' "$dir/error"
  mv "$agent/extensions/pi-config" "$project/explicit-copy"
  printf '%s' '{"extensions":["./explicit-copy/index.ts"],"packages":["./nano-pi-agent-creator/pi-config"]}' > "$project/settings.json"
  if sync >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局扩展.*explicit-copy/index.ts' "$dir/error"
  if verify >"$dir/error" 2>&1; then exit 1; fi
  grep -q '新旧扩展布局并存.*explicit-copy/index.ts' "$dir/error"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const loader = new DefaultResourceLoader({ cwd: `${dir}/project`, agentDir: `${dir}/agent` });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.filter(({commands}) => commands.has('config')).length, 2);
JS
TEST

test_it "local package convention entries are checked for duplicate extensions" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  agent="$PI_CODING_AGENT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$agent" --ext pi-config; }
  sync
  mkdir -p "$agent/local-bundle/extensions" "$dir/cwd"
  cp -R "$agent/nano-pi-agent-creator/pi-config" "$agent/local-bundle/extensions/pi-config"
  printf '%s' '{"packages":["./nano-pi-agent-creator/pi-config","./local-bundle"]}' > "$agent/settings.json"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir: dir + '/agent', cwd: dir + '/cwd' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.filter(({ commands }) => commands.has('config')).length, 2);
JS
  if sync >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局扩展.*local-bundle/extensions/pi-config' "$dir/error"
  for flag in --verify --verify-legacy; do
    if node scripts/check-distribution.mjs "$flag" "$agent" >"$dir/error" 2>&1; then exit 1; fi
    grep -q 'local-bundle/extensions/pi-config' "$dir/error"
  done
TEST

test_it "local package skill collisions are caught by sync and verify, with filters respected" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  mkdir -p "$dir/legacy/skills/uv" "$dir/cwd"
  cp skills/tooling/uv/SKILL.md "$dir/legacy/skills/uv/"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" --skill uv; }
  printf '%s' '{"packages":[{"source":"./legacy","skills":[]}]}' > "$dir/settings.json"
  sync
  node scripts/check-distribution.mjs --verify "$dir"
  printf '%s' '{"packages":["./legacy","./nano-pi-agent-creator/skill-uv"]}' > "$dir/settings.json"
  printf 'uv/\n' > "$dir/legacy/skills/.gitignore"
  node scripts/check-distribution.mjs --verify "$dir"
  rm "$dir/legacy/skills/.gitignore"
  for flag in --verify --verify-legacy; do
    if node scripts/check-distribution.mjs "$flag" "$dir" > "$dir/error" 2>&1; then exit 1; fi
    grep -q '/legacy/skills/uv/SKILL.md' "$dir/error"
  done
  if sync > "$dir/error" 2>&1; then exit 1; fi
  grep -q '/legacy/skills/uv/SKILL.md' "$dir/error"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const loader = new DefaultResourceLoader({ cwd: `${dir}/cwd`, agentDir: dir });
await loader.reload();
assert(loader.getSkills().diagnostics.some(({ collision }) => collision?.name === 'uv'));
JS
TEST

test_it "exported edit and sandbox load and e2e-test is discoverable by real Pi" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  node scripts/export-plugins.mjs --ext edit --ext sandbox --ext pi-analytics-export --skill e2e-test -o "$dir/agent"
  mkdir "$dir/cwd"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultPackageManager, DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const agentDir = join(dir, 'agent');
const cwd = join(dir, 'cwd');
const bundle = join(agentDir, 'nano-pi-agent-creator');
const instructions = readFileSync(join(bundle, 'README-取件说明.txt'), 'utf8');
const settings = JSON.parse(instructions.match(/^\{[\s\S]*?^\}/m)[0]);
assert(!settings.packages.some(({source}) => source.endsWith('/pi-analytics-export')));
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings));
execFileSync(process.execPath, ['scripts/check-distribution.mjs', '--verify', '--verify-catalog', '--verify-deps', agentDir]);
const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir) });
await manager.installAndPersist(join(bundle, 'pi-analytics-export'));
const loader = new DefaultResourceLoader({ cwd, agentDir });
await loader.reload();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
for (const id of ['edit', 'sandbox']) assert(extensions.some(({path}) => path === join(bundle, id, 'index.ts')), `missing ${id}`);
assert(!extensions.some(({path}) => path.startsWith(join(bundle, 'pi-analytics-export'))));
assert(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')).packages.some(
  (entry) => typeof entry === 'string' && entry.endsWith('/pi-analytics-export'),
));
assert(loader.getSkills().skills.some(({name}) => name === 'e2e-test'), 'missing e2e-test skill');
console.log('Verified: edit, sandbox and e2e-test discovered; pure library not loaded');
JS
TEST

test_it "Pi loads consumers and their bundled libraries from the stable install after export removal" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  node scripts/export-plugins.mjs --ext pi-time-journal --ext quit -o "$dir/out"
  mkdir "$dir/agent" "$dir/cwd"
  cp -R "$dir/out/nano-pi-agent-creator" "$dir/agent/"
  rm -r "$dir/out"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultPackageManager, DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const cwd = join(dir, 'cwd');
const agentDir = join(dir, 'agent');
const root = join(agentDir, 'nano-pi-agent-creator');
const settingsManager = SettingsManager.create(cwd, agentDir);
const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
for (const name of ['pi-time-journal', 'quit']) await manager.installAndPersist(join(root, name));
const loader = new DefaultResourceLoader({ cwd, agentDir });
await loader.reload();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
assert.deepEqual(extensions.map(({ path }) => path).sort(), ['pi-time-journal', 'quit'].map((id) => join(root, id, 'index.ts')));
for (const [consumer, lib] of [['pi-time-journal', 'pi-state'], ['pi-time-journal', 'pi-analytics-export'], ['quit', 'pi-tui-helpers']]) {
  assert(existsSync(join(root, consumer, 'node_modules/@zenone', lib, 'package.json')), `missing ${lib}`);
}
JS
TEST

test_it "filtered package sync preserves other declarations and rejects legacy overlap before writing" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --target "$dir" --layout package "$@"; }
  sync --ext todos --ext notify
  sync --ext todos
  sync --theme dayowl
  test -f "$dir/themes/dayowl.json"
  node scripts/check-distribution.mjs --verify --verify-catalog --verify-deps --target "$dir" --error
  grep -q '/notify' "$dir/settings.json"
  mkdir -p "$dir/extensions/todos"
  if sync --ext todos >"$dir/overlap.log" 2>&1; then echo 'allowed double loading'; exit 1; fi
  grep -q '检测到同名旧布局扩展' "$dir/overlap.log"
  if node scripts/check-distribution.mjs --verify-legacy --target "$dir" --error; then echo 'missed legacy directory'; exit 1; fi
TEST

test_it "user package prune preserves packages referenced by the current project" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  mkdir -p "$dir/project/.pi"
  cd "$dir/project"
  sync() { "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/scripts/sync-to-local-pi.ts" --layout package "$@"; }
  sync --target "$dir/agent" --ext quit --ext notify --ext btw
  printf '%s' '{"packages":["../../agent/nano-pi-agent-creator/quit"]}' > .pi/settings.json
  cp .pi/settings.json "$dir/before"
  printf 'profiles:\n  trial:\n    target: "%s/agent"\n    extensions: [notify]\n' "$dir" > "$dir/profile.yaml"
  sync --config "$dir/profile.yaml" --profile trial > "$dir/log" 2>&1
  grep -q '保留仍被引用.*quit.*project/.pi/settings.json' "$dir/log"
  cmp .pi/settings.json "$dir/before"
  test -f "$dir/agent/nano-pi-agent-creator/quit/index.ts"
  test ! -e "$dir/agent/nano-pi-agent-creator/btw"
  cd "$ROOT_DIR"
  node scripts/check-distribution.mjs --verify --verify-catalog "$dir/agent"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const root = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir: root + '/agent', cwd: root + '/project' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.deepEqual(loader.getExtensions().extensions.map(({path}) => path.split('/').at(-2)).sort(), ['notify', 'quit']);
JS
TEST

test_it "package sync retains and prunes undeclared pure libraries without enabling them" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package "$@"; }
  node scripts/export-plugins.mjs --ext quit --ext pi-analytics-export -o "$dir"
  printf '%s' '{"packages":["./nano-pi-agent-creator/quit"]}' > "$dir/settings.json"
  sync --target "$dir" --ext notify
  sync --target "$dir" --ext pi-analytics-export
  test -f "$dir/nano-pi-agent-creator/pi-analytics-export/package.json"
  ! grep -q pi-analytics-export "$dir/settings.json" || exit 1
  printf 'profiles:\n  trial:\n    target: "%s"\n    extensions: [quit, notify]\n' "$dir" > "$dir/profile.yaml"
  sync --config "$dir/profile.yaml" --profile trial
  test ! -e "$dir/nano-pi-agent-creator/pi-analytics-export"
  node scripts/check-distribution.mjs --verify --verify-catalog "$dir"
TEST

test_it "explicit declaration of the same managed entry registers only once and does not block sync" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  export HOME="$dir"
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" --ext pi-config; }
  sync
  printf '%s' '{"packages":["./nano-pi-agent-creator/pi-config"],"extensions":["./nano-pi-agent-creator/pi-config/index.ts"]}' > "$dir/settings.json"
  mkdir "$dir/cwd"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir, cwd: agentDir + '/cwd' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.filter(({commands}) => commands.has('config')).length, 1);
JS
  sync
  node scripts/check-distribution.mjs --verify --verify-legacy "$dir"
TEST

test_it "empty package profile prunes the last managed extension but not undeclared types" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package "$@"; }
  sync --target "$dir" --ext quit --skill tmux
  printf 'profiles:\n  empty:\n    target: "%s"\n    extensions: []\n' "$dir" > "$dir/profile.yaml"
  sync --config "$dir/profile.yaml" --profile empty
  test ! -e "$dir/nano-pi-agent-creator/quit"
  node scripts/check-distribution.mjs --verify "$dir"
  node - "$dir" <<'JS'
const assert = require('node:assert/strict');
const dir = process.argv[2];
assert.deepEqual(require(`${dir}/settings.json`).packages, [{ source: './nano-pi-agent-creator/skill-tmux' }]);
assert.deepEqual(require(`${dir}/nano-pi-agent-creator/catalog.json`).items.map(x => x.id), ['skill-tmux']);
JS
TEST

test_it "partial package sync reports untracked declarations without removing them" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" "$@"; }
  sync --ext quit
  mkdir "$dir/nano-pi-agent-creator/extra"
  cp "$dir/nano-pi-agent-creator/catalog.json" "$dir/catalog-before.json"
  if sync --ext notify > "$dir/result" 2>&1; then exit 1; fi
  grep -q '盘上有目录但 catalog 无条目：extra' "$dir/result"
  cmp "$dir/catalog-before.json" "$dir/nano-pi-agent-creator/catalog.json"
  test -d "$dir/nano-pi-agent-creator/extra"
  rmdir "$dir/nano-pi-agent-creator/extra"
  printf '%s' '{"packages":["./nano-pi-agent-creator/quit","./nano-pi-agent-creator/extra"]}' > "$dir/settings.json"
  cp "$dir/settings.json" "$dir/expected"
  if sync --ext notify > "$dir/result" 2>&1; then exit 1; fi
  grep -q 'settings 有声明但 catalog 无条目：extra' "$dir/result"
  cmp "$dir/settings.json" "$dir/expected"
  test ! -e "$dir/nano-pi-agent-creator/extra"
  test ! -e "$dir/nano-pi-agent-creator/notify"
TEST

test_it "legacy probes catch linked extension roots and nested skill names" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  mkdir -p "$dir/agent/skills/team/renamed" "$dir/old"
  ln -s "$dir/old" "$dir/agent/extensions"
  ln -s "$ROOT_DIR/extensions/tui/quit/index.ts" "$dir/old/quit.ts"
  ln -s "$ROOT_DIR/skills/tooling/e2e-test/SKILL.md" "$dir/agent/skills/team/renamed/SKILL.md"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir/agent" "$@"; }
  if sync --ext quit > "$dir/result" 2>&1; then exit 1; fi
  grep -q '同名旧布局扩展.*quit.ts' "$dir/result"
  if sync --skill e2e-test > "$dir/result" 2>&1; then exit 1; fi
  grep -q '同名旧布局技能.*skills/team/renamed' "$dir/result"
  test ! -e "$dir/agent/nano-pi-agent-creator"
  if node scripts/check-distribution.mjs --verify-legacy "$dir/agent" > "$dir/result" 2>&1; then exit 1; fi
  grep -q '旧扩展文件或目录.*quit.ts' "$dir/result"
  grep -q '旧技能.*skills/team/renamed' "$dir/result"
TEST

test_it "package profiles leave themes and prompts outside the namespace intact" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package "$@"; }
  prompt=retired-prompt.md
  mkdir -p "$dir/themes" "$dir/prompts"
  printf 'local theme\n' > "$dir/themes/dayowl.json"
  touch "$dir/themes/unmanaged.json"
  printf 'local retired prompt\n' > "$dir/prompts/$prompt"
  printf 'retiredAssets:\n  prompts: [%s]\nprofiles:\n  trial:\n    target: "%s"\n    extensions: [quit]\n    themes: []\n' "$prompt" "$dir" > "$dir/profile.yaml"
  sync --config "$dir/profile.yaml" --profile trial --dry-run > "$dir/result" 2>&1
  ! grep -q 'would delete.*themes:dayowl' "$dir/result"
  test -f "$dir/themes/dayowl.json"
  sync --config "$dir/profile.yaml" --profile trial
  grep -qx 'local theme' "$dir/themes/dayowl.json"
  test -f "$dir/themes/unmanaged.json"
  test -e "$dir/prompts/$prompt"
  printf '    prompts: []\n' >> "$dir/profile.yaml"
  sync --config "$dir/profile.yaml" --profile trial
  grep -qx 'local retired prompt' "$dir/prompts/$prompt"
TEST

test_it "concurrent package sync keeps both installations and declarations" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --target "$dir" --layout package "$@"; }
  sync --ext edit & first=$!
  sync --ext sandbox & second=$!
  wait "$first"
  wait "$second"
  node scripts/check-distribution.mjs --verify --verify-catalog --verify-deps "$dir"
  grep -q '/edit' "$dir/settings.json"
  grep -q '/sandbox' "$dir/settings.json"
  test ! -e "$dir/.materialize.lock"
TEST

test_it "renamed legacy copy is detected by package identity before sync and by both checks" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" --ext pi-config; }
  sync
  mkdir "$dir/extensions" "$dir/cwd"
  cp -R "$dir/nano-pi-agent-creator/pi-config" "$dir/extensions/alternate"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir, cwd: agentDir + '/cwd' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.filter(({commands}) => commands.has('config')).length, 2);
JS
  cp "$dir/nano-pi-agent-creator/catalog.json" "$dir/catalog-before"
  if sync >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局扩展.*alternate' "$dir/error"
  cmp "$dir/catalog-before" "$dir/nano-pi-agent-creator/catalog.json"
  for variant in current-manifest different-manifest no-manifest; do
    case "$variant" in
      different-manifest) printf '%s' '{"name":"@zenone/unrelated","pi":{"extensions":["./index.ts"]}}' > "$dir/extensions/alternate/package.json" ;;
      no-manifest) rm "$dir/extensions/alternate/package.json" ;;
    esac
    if sync >"$dir/error" 2>&1; then exit 1; fi
    grep -q '同名旧布局扩展.*alternate' "$dir/error"
    for flag in --verify --verify-legacy; do
      if node scripts/check-distribution.mjs "$flag" "$dir" >"$dir/error" 2>&1; then exit 1; fi
      grep -q alternate "$dir/error"
    done
  done
  rm -r "$dir/extensions/alternate"
  sync
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir, cwd: agentDir + '/cwd' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.filter(({commands}) => commands.has('config')).length, 1);
JS
TEST

test_it "migration leaves the shared library needed by a retained extension loadable" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  mkdir -p "$dir/extensions" "$dir/cwd"
  source "$ROOT_DIR/test/e2e/helpers/zenone-links.sh"
  zenone_link_packages "$dir"
  printf "%s\n" "import {createLogger} from '@zenone/pi-logger'; export default (pi) => pi.registerCommand('custom', { handler: () => createLogger('custom') });" > "$dir/extensions/custom.ts"
  if node scripts/migrate-to-package-layout.mjs --target "$dir" --yes >"$dir/error" 2>&1; then exit 1; fi
  grep -q 'extensions/custom.ts' "$dir/error"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir, cwd: agentDir + '/cwd' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert(loader.getExtensions().extensions.some(({commands}) => commands.has('custom')));
JS
TEST

test_it "exported shortcut hub registers the documented default and backup keys" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  node scripts/export-plugins.mjs --ext pi-shortcuts -o "$dir/agent"
  mkdir "$dir/cwd"
  printf '%s' '{"packages":["./nano-pi-agent-creator/pi-shortcuts"]}' > "$dir/agent/settings.json"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir: dir + '/agent', cwd: dir + '/cwd' });
await loader.reload();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
assert.equal(extensions.length, 1);
assert.deepEqual([...extensions[0].shortcuts.keys()].sort(), ['alt+.', 'ctrl+shift+space']);
JS
TEST

test_it "invalid settings are rejected before any package or catalog changes" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  printf '{bad' > "$dir/settings.json"
  if ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --target "$dir" --layout package --ext todos > "$dir/sync.log" 2>&1; then
    echo 'invalid settings accepted'; exit 1
  fi
  grep -q 'settings.json:' "$dir/sync.log"
  test ! -e "$dir/nano-pi-agent-creator"
TEST

test_it "flat sync rejects package paths with or without dot prefix and hosted skills" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  # 本用例验 flat 语义（旧默认即 flat），默认布局切 package 后必须显式钉住。
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout flat --target "$dir" "$@"; }
  sync --layout package --ext quit --ext pi-logger --skill e2e-test
  printf '{"packages":["nano-pi-agent-creator/quit","%s/nano-pi-agent-creator/pi-logger","nano-pi-agent-creator/skill-e2e-test"]}' "$dir" > "$dir/settings.json"
  if sync --ext quit >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名 package 布局扩展' "$dir/error"
  if sync --ext pi-logger >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名 package 布局扩展' "$dir/error"
  if sync --skill e2e-test >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名 package 布局技能' "$dir/error"
  test ! -d "$dir/extensions"
  test ! -d "$dir/skills"
TEST

test_it "package sync rejects legacy standalone and embedded skill copies" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  mkdir -p "$dir/skills/e2e-test" "$dir/skills/pi-logger"
  touch "$dir/skills/e2e-test/SKILL.md"
  ln -s "$ROOT_DIR/extensions/meta/pi-logger/skills/pi-logger/SKILL.md" "$dir/skills/pi-logger/SKILL.md"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" "$@"; }
  if sync --skill e2e-test >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局技能.*e2e-test' "$dir/error"
  if sync --ext pi-logger >"$dir/error" 2>&1; then exit 1; fi
  grep -q '同名旧布局技能.*pi-logger' "$dir/error"
  test ! -d "$dir/nano-pi-agent-creator"
TEST

test_it "flat sync refuses an extension already installed as a project package" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  mkdir -p "$dir/project/.pi" "$dir/agent"
  cd "$dir/project"
  # 同 case 019：第二次调用靠旧默认值取 flat，现显式钉住。
  # 明确传了 --layout 就用调用方的；没传则按本用例语义取 flat（默认已切 package）。
  sync() {
    local args=("$@")
    case " ${args[*]} " in *" --layout "*) ;; *) args+=(--layout flat) ;; esac
    "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/scripts/sync-to-local-pi.ts" "${args[@]}" --ext pi-config
  }
  sync --layout package --target "$dir/project/.pi"
  if sync --target "$dir/agent" > "$dir/error" 2>&1; then exit 1; fi
  grep -q '同名 package 布局扩展.*pi-config' "$dir/error"
  test ! -e "$dir/agent/extensions/pi-config"
TEST

test_it "skill preflight checks user and ancestor .agents discovery" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  export HOME="$dir/home" PI_CODING_AGENT_DIR="$dir/agent"
  mkdir -p "$HOME" "$dir/project/sub/.pi"
  git -C "$dir/project" init -q
  cd "$dir/project/sub"
  sync() { "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/scripts/sync-to-local-pi.ts" --layout package --target "$PWD/.pi" --skill uv; }
  sync
  for skill in "$HOME/.agents/skills/uv/SKILL.md" "$dir/project/.agents/skills/nested/uv.md"; do
    mkdir -p "$(dirname "$skill")"
    cp "$ROOT_DIR/skills/tooling/uv/SKILL.md" "$skill"
    if sync > "$dir/error" 2>&1; then exit 1; fi
    grep -q '同名旧布局技能.*\.agents/skills/' "$dir/error"
    if node "$ROOT_DIR/scripts/check-distribution.mjs" --namespace nano-pi-agent-creator --verify "$PWD/.pi" > "$dir/error" 2>&1; then exit 1; fi
    grep -q '新旧技能布局并存.*\.agents/skills/' "$dir/error"
    rm "$skill"
  done
TEST

test_it "skill preflight checks the agent scope and explicit settings paths" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  project="$dir/project/.pi"
  mkdir -p "$project" "$dir/agent/skills/e2e-test"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$project" --skill e2e-test; }
  sync
  cp skills/tooling/e2e-test/SKILL.md "$dir/agent/skills/e2e-test/"
  for path in skills/e2e-test manual-skill; do
    if [ "$path" = manual-skill ]; then
      mv "$dir/agent/skills/e2e-test" "$dir/agent/$path"
      printf '%s' '{"skills":["./manual-skill/SKILL.md"]}' > "$dir/agent/settings.json"
    fi
    if sync > "$dir/error" 2>&1; then exit 1; fi
    grep -q "同名旧布局技能.*$path" "$dir/error"
    for flag in --verify --verify-legacy; do
      if node scripts/check-distribution.mjs "$flag" "$project" > "$dir/error" 2>&1; then exit 1; fi
      grep -q "$path" "$dir/error"
    done
  done
TEST

test_it "user hard dependency checks honor project package overrides and deltas" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  mkdir -p "$dir/project/.pi" "$dir/agent"
  cd "$dir/project"
  "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/scripts/sync-to-local-pi.ts" --layout package --target "$dir/agent" --ext control --ext org
  cd "$ROOT_DIR"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const agentDir = join(dir, 'agent');
const cwd = join(dir, 'project');
const source = join(agentDir, 'nano-pi-agent-creator/control');
const checker = resolve('scripts/check-distribution.mjs');
for (const [filter, enabled] of [
  [{ extensions: [] }, false],
  [{ autoload: false, extensions: [] }, true],
  [{ autoload: false, extensions: ['-index.ts'] }, false],
]) {
  writeFileSync(join(cwd, '.pi/settings.json'), JSON.stringify({ packages: [{ source, ...filter }] }));
  const loader = new DefaultResourceLoader({ agentDir, cwd });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.equal(loader.getExtensions().extensions.some(({path}) => path === join(source, 'index.ts')), enabled);
  const result = spawnSync(process.execPath, [checker, '--namespace', 'nano-pi-agent-creator', '--verify-deps', agentDir], { cwd, encoding: 'utf8' });
  assert.equal(result.status, enabled ? 0 : 1, result.stdout + result.stderr);
  if (!enabled) assert.match(result.stderr, /org: 硬依赖 @zenone\/pi-control/);
}
const { symlinkSync } = await import('node:fs');
symlinkSync(source, join(cwd, '.pi/control-link'), 'dir');
writeFileSync(join(cwd, '.pi/settings.json'), JSON.stringify({ packages: [{ source: './control-link', extensions: [] }] }));
const loader = new DefaultResourceLoader({ agentDir, cwd });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.some(({ path }) => path.endsWith('/control/index.ts')), false);
const aliased = spawnSync(process.execPath, [checker, '--namespace', 'nano-pi-agent-creator', '--verify-deps', agentDir], { cwd, encoding: 'utf8' });
assert.equal(aliased.status, 1, aliased.stdout + aliased.stderr);
assert.match(aliased.stderr, /org: 硬依赖 @zenone\/pi-control/);
JS

  project="$dir/project/.pi"
  printf '%s' '{}' > "$dir/agent/settings.json"
  printf '%s' '{}' > "$project/settings.json"
  ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$project" --ext control --ext org
  printf '{"packages":["%s/nano-pi-agent-creator/control"]}' "$project" > "$dir/agent/settings.json"
  printf '%s' '{"packages":[{"source":"./nano-pi-agent-creator/control","autoload":false},"./nano-pi-agent-creator/org"]}' > "$project/settings.json"
  node scripts/check-distribution.mjs --verify-deps "$project"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const loader = new DefaultResourceLoader({ agentDir: dir + '/agent', cwd: dir + '/project' });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert(loader.getExtensions().extensions.some(({ path }) => path.endsWith('/control/index.ts')));
JS
TEST

test_it "exported rate limiter counts tokens without the source checkout dependencies" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  export HOME="$dir"
  node scripts/export-plugins.mjs --ext pi-rate-limiter -o "$dir/agent"
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const { createJiti } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('jiti');
const entry = join(process.argv[2], 'agent/nano-pi-agent-creator/pi-rate-limiter/token-counter.ts');
const { accurateTokenCount } = await createJiti(entry).import(entry);
assert.equal(await accurateTokenCount('Hello world', 'gpt-4o'), 2);
JS
TEST

test_it "an explicit extension can enable a hard dependency left undecided by package autoload" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  export HOME="$dir" PI_CODING_AGENT_DIR="$dir/agent"
  mkdir "$dir/cwd"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$PI_CODING_AGENT_DIR" "$@"; }
  sync --ext control --ext org
  node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const dir = process.argv[2];
const agentDir = dir + '/agent';
const source = './nano-pi-agent-creator/control';
const entry = source + '/index.ts';
for (const [filter, extensionRules, enabled] of [
  [{ autoload: false, extensions: [] }, [entry], true],
  [{ autoload: false, extensions: [] }, [entry, '-' + entry], false],
  [{ extensions: [] }, [entry], false],
]) {
  writeFileSync(agentDir + '/settings.json', JSON.stringify({
    packages: [{ source, ...filter }, './nano-pi-agent-creator/org'], extensions: extensionRules,
  }));
  const loader = new DefaultResourceLoader({ cwd: dir + '/cwd', agentDir });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.some(({ path }) => path.endsWith('/control/index.ts')), enabled);
  const result = spawnSync(process.execPath, ['scripts/check-distribution.mjs', '--verify-deps', agentDir], { encoding: 'utf8' });
  assert.equal(result.status, enabled ? 0 : 1, result.stdout + result.stderr);
}
writeFileSync(agentDir + '/settings.json', JSON.stringify({
  packages: [{ source, autoload: false, extensions: [] }, './nano-pi-agent-creator/org'], extensions: [entry],
}));
JS
  sync --ext control
  sync --ext org
TEST

test_it "retained hard dependency must exist and be enabled in settings" <<'TEST'
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$ROOT_DIR"
  sync() { ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --layout package --target "$dir" "$@"; }
  sync --ext control --ext org
  verify() { node scripts/check-distribution.mjs --verify-deps "$dir"; }
  verify
  printf '%s' '{"packages":[{"source":"nano-pi-agent-creator/control","extensions":[]},"nano-pi-agent-creator/org"]}' > "$dir/settings.json"
  if verify >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  if sync --ext org >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  printf '%s' '{"packages":["nano-pi-agent-creator/org"]}' > "$dir/settings.json"
  cp "$dir/settings.json" "$dir/original.json"
  if sync --ext org >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  cmp "$dir/original.json" "$dir/settings.json"
  printf '%s' '{"packages":[{"source":"nano-pi-agent-creator/control","extensions":["+index.ts"]},"nano-pi-agent-creator/org"]}' > "$dir/settings.json"
  sync --ext org
  grep -Fq '"+index.ts"' "$dir/settings.json"
  verify
  mkdir "$dir/cwd"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const loader = new DefaultResourceLoader({ cwd: join(agentDir, 'cwd'), agentDir });
await loader.reload();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
assert.equal(extensions.length, 2);
for (const id of ['control', 'org']) assert(extensions.some(({path}) => path === join(agentDir, 'nano-pi-agent-creator', id, 'index.ts')));
JS
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
const path = join(agentDir, 'nano-pi-agent-creator/control/index.ts');
const url = pathToFileURL(path).href;
for (const filter of [`-${url}`, `!${url}`, '*.TS']) {
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({packages: [
    { source: './nano-pi-agent-creator/control', extensions: [filter] },
    './nano-pi-agent-creator/org',
  ]}));
  const loader = new DefaultResourceLoader({ cwd: join(agentDir, 'cwd'), agentDir });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.deepEqual(extensions.map(({path}) => path), [join(agentDir, 'nano-pi-agent-creator/org/index.ts')]);
  const result = spawnSync(process.execPath, ['scripts/check-distribution.mjs', '--verify-deps', agentDir], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /org: 硬依赖 @zenone\/pi-control/);
}
JS
  if verify >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  if sync --ext org >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  catalog="$dir/nano-pi-agent-creator/catalog.json"
  cp "$catalog" "$dir/original-catalog.json"
  node --input-type=module - "$catalog" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const path = process.argv[2];
const catalog = JSON.parse(readFileSync(path, 'utf8'));
catalog.items.find(({ id }) => id === 'org').runtimeRequires = [];
writeFileSync(path, JSON.stringify(catalog));
JS
  if sync --ext notify >"$dir/error" 2>&1; then exit 1; fi
  grep -q 'org: catalog runtimeRequires' "$dir/error"
  grep -q 'org: 硬依赖 @zenone/pi-control' "$dir/error"
  test ! -e "$dir/nano-pi-agent-creator/notify"
  cp "$dir/original-catalog.json" "$catalog"
  ln -s "$dir/nano-pi-agent-creator/control" "$dir/control-link"
  HOME="$dir" node --input-type=module - "$dir" <<'JS'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
const agentDir = process.argv[2];
for (const [path, expected] of [['control-link', false], ['nano-pi-agent-creator/control', true]]) {
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({packages: [
    { source: './control-link', extensions: [`-${join(agentDir, path, 'index.ts')}`] },
    './nano-pi-agent-creator/org',
  ]}));
  const loader = new DefaultResourceLoader({ cwd: join(agentDir, 'cwd'), agentDir });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.equal(loader.getExtensions().extensions.some(({path}) => path === join(agentDir, 'control-link/index.ts')), expected);
  const result = spawnSync(process.execPath, ['scripts/check-distribution.mjs', '--verify-deps', agentDir], { encoding: 'utf8' });
  assert.equal(result.status, expected ? 0 : 1, result.stdout + result.stderr);
}
JS
  printf '%s' '{"packages":["./nano-pi-agent-creator/control","./nano-pi-agent-creator/org"]}' > "$dir/settings.json"
  rm -r "$dir/nano-pi-agent-creator/control"
  if verify >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
  if sync --ext org >"$dir/error" 2>&1; then exit 1; fi
  grep -q '@zenone/pi-control' "$dir/error"
TEST
