import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// A private Docker stand-in can stop exactly between creation and receipt of
// the ID, and during attach, without leaving a real daemon resource on failure.
for (const [step, signal] of [
	["create", "HUP"], ["inspect", "INT"], ["start", "TERM"], ["rm", "INT"],
	["second", "TERM"], ["rollback", "HUP"], ["image", "INT"],
]) {
	test("interrupt during " + step + " quarantines state and completes cleanup", () => {
		const dir = mkdtempSync(join(tmpdir(), "supervisor-"));
		try {
			const id = "a".repeat(64);
			const rollback = "b".repeat(64);
			writeFileSync(join(dir, "docker"), `#!/bin/bash
set -eu
cd "$(dirname "$0")"
step=$1
if [[ $1 == create ]]; then
  if [[ $* == *rollback.mjs* ]]; then
    step=rollback
    echo ${rollback} > current
  else
    [[ ! -e created ]] || step=second
    touch created
    echo ${id} > current
  fi
fi
echo "$step" >> calls
if [[ $step == ${step} && ! -e sent ]]; then
  touch sent
  kill -${signal} "$PPID"
  case "$step" in create|inspect|start|second) exec sleep 10;; esac
fi
case "$1" in
  create) cat current;;
  ps) [[ $* == *label=* ]] && cat current;;
  inspect)
    if [[ $* == *State.Status* ]]; then echo "exited 0"
    elif [[ $(cat current) == ${rollback} ]]; then echo "none true false 0 no"
    else echo "none true false 0 no false"; fi;;
  start)
    if [[ $(cat current) == ${id} ]]; then
      mkdir -p "$HOME/../data/deemix-worker-provider"
      touch "$HOME/../data/deemix-worker-provider/jobs.sqlite"
    fi;;
  rm) [[ $3 == "$(cat current)" ]] && unlink current;;
esac
`, { mode: 0o700 });
			const child = spawnSync(process.execPath, [join(import.meta.dirname, "run.mjs")], {
				env: { PATH: dir + ":" + process.env.PATH, HOME: dir, TMPDIR: dir }, timeout: 6000,
			});
			assert(existsSync(join(dir, "sent")));
			assert.equal(child.status, 1);
			assert(child.stdout.includes("passed rollback"));
			assert(!existsSync(join(dir, "current")));
			const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
			assert.equal(calls.at(-1), "image");
			if (["create", "inspect", "start", "rm"].includes(step)) assert(!calls.includes("second"));
			const roots = readdirSync(dir).filter(name => name.startsWith("offline-integration-"));
			assert.equal(roots.length, 1);
			assert(!existsSync(join(dir, roots[0], "private")));
			assert(existsSync(join(dir, roots[0], "data")));
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
}
