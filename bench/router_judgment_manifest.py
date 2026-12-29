"""Validate the frozen formal matrix without starting Pi or contacting a provider."""
import argparse
import hashlib
import json
import re
import subprocess
from itertools import product
from pathlib import Path

from router_judgment_budget import ARMS

BENCH = Path(__file__).resolve().parent
MANIFEST = BENCH / "router-judgment-tasks.json"
TASK_FILES = {"task.json", "prompt.txt", "verify.sh"}


def slug_is_valid(slug):
    return isinstance(slug, str) and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug) is not None


def load_manifest(path):
    try:
        manifest = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise ValueError(f"cannot read frozen manifest: {error}") from error
    if not isinstance(manifest, dict):
        raise ValueError("expected a frozen manifest object")
    tasks = manifest.get("tasks")
    pilot = manifest.get("pilot")
    if manifest.get("version") != 1 or not slug_is_valid(pilot) or not isinstance(tasks, list) or len(tasks) != 4:
        raise ValueError("invalid frozen manifest header")
    slugs, strata = set(), set()
    for task in tasks:
        if not isinstance(task, dict):
            raise ValueError("expected a frozen task object")
        slug = task.get("slug")
        if not slug_is_valid(slug) or slug == pilot or slug in slugs:
            raise ValueError("invalid or duplicate formal task slug")
        slugs.add(slug)
        size, openness = task.get("repositorySize"), task.get("taskOpenness")
        if size not in ("small", "large") or openness not in ("clear", "open"):
            raise ValueError(f"{slug}: invalid task stratum")
        strata.add((size, openness))
        order = task.get("armOrder")
        if not isinstance(order, list) or len(order) != len(ARMS) or any(order.count(arm) != 1 for arm in ARMS):
            raise ValueError(f"{slug}: invalid arm rotation")
        base = task.get("base")
        if not isinstance(base, str) or not re.fullmatch(r"[0-9a-f]{40}", base):
            raise ValueError(f"{slug}: expected full Git SHA")
        files = task.get("files", {})
        if not isinstance(files, dict) or set(files) != TASK_FILES or any(
            not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest) for digest in files.values()
        ):
            raise ValueError(f"{slug}: invalid frozen file digests")
    if strata != set(product(("small", "large"), ("clear", "open"))):
        raise ValueError("expected exactly one formal task per stratum")
    if any({task["armOrder"][i] for task in tasks} != set(ARMS) for i in range(len(ARMS))):
        raise ValueError("arm rotation must cover every position once")
    return manifest


def verify_task_files(task, root):
    slug = task["slug"]
    if not slug_is_valid(slug):
        raise ValueError("invalid task slug")
    root = root.resolve()
    for name in sorted(TASK_FILES):
        path = root / slug / name
        if root not in path.resolve().parents:
            raise ValueError(f"{slug}/{name}: path outside task root")
        if hashlib.sha256(path.read_bytes()).hexdigest() != task["files"][name]:
            raise ValueError(f"{slug}/{name}: digest mismatch")


def verify_base(task, bench):
    slug = task["slug"]
    try:
        metadata = json.loads((bench / "tasks" / slug / "task.json").read_text())
        repo = metadata["repo"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise ValueError(f"{slug}: cannot read repository metadata: {error}") from error
    if not isinstance(repo, str) or (repo != "self" and not slug_is_valid(Path(repo).stem)):
        raise ValueError(f"{slug}: invalid repository cache name")
    # Use the same cache convention as run-cell.sh, but never populate it here.
    source = bench.parent if repo == "self" else bench / ".cache" / Path(repo).stem
    if repo != "self" and not (source / ".git").is_dir():
        raise ValueError(f"{slug}: missing repository cache: {source}")
    resolved = subprocess.run(
        ["git", "-C", str(source), "rev-parse", "--verify", f"{task['base']}^{{commit}}"],
        capture_output=True, text=True, timeout=10,
    )
    if resolved.returncode != 0 or resolved.stdout.strip() != task["base"]:
        raise ValueError(f"{slug}: frozen commit unavailable in {source}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-bases", action="store_true", help="Also verify commits in local Git repositories")
    args = parser.parse_args()
    try:
        manifest = load_manifest(MANIFEST)
        for task in manifest["tasks"]:
            verify_task_files(task, BENCH / "tasks")
            if args.check_bases:
                verify_base(task, BENCH)
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        parser.error(str(error))
    print(json.dumps({"verifiedTasks": [task["slug"] for task in manifest["tasks"]], "basesChecked": args.check_bases, "providerRequests": 0}))


if __name__ == "__main__":
    main()
