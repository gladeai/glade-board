use serde_json::Value;
use std::{fs, path::Path, process::Command};
use tempfile::tempdir;

fn cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_glade-worker"))
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Test Author")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test Author")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git invocation failed");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn create_sample_repo(dir: &Path) -> String {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-b", "main"]);
    fs::write(dir.join("README.md"), "# Sample\n").unwrap();
    fs::write(dir.join("hello.txt"), "line 1\n").unwrap();
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("src/delete_me.txt"), "to be deleted\n").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-m", "initial commit"]);
    git(dir, &["rev-parse", "HEAD"])
}

fn run_json(args: &[&str]) -> Value {
    let out = cli().args(args).output().unwrap();
    assert!(
        out.status.success(),
        "glade-worker {:?} failed:\nstderr: {}\nstdout: {}",
        args,
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout),
    );
    serde_json::from_slice(&out.stdout).expect("valid JSON output")
}

fn assert_detached_worktree(attempt: &Path, expected_head: &str) {
    assert!(attempt.join(".git").is_dir());
    assert_eq!(git(attempt, &["rev-parse", "HEAD"]), expected_head);
    let symbolic = Command::new("git")
        .args(["symbolic-ref", "-q", "HEAD"])
        .current_dir(attempt)
        .output()
        .unwrap();
    assert!(!symbolic.status.success(), "HEAD must be detached");
}

fn assert_standalone_worktree(attempt: &Path, expected_head: &str, bare: &Path) {
    assert_detached_worktree(attempt, expected_head);
    assert_eq!(git(attempt, &["remote"]), "");
    assert!(!attempt.join(".git/objects/info/alternates").exists());
    assert!(!attempt.join(".git/commondir").exists());
    assert_eq!(
        git(attempt, &["config", "--local", "--get", "core.hooksPath"]),
        if cfg!(windows) { "NUL" } else { "/dev/null" }
    );
    for (key, value) in [
        ("core.fsmonitor", "false"),
        ("core.longpaths", "true"),
        ("core.autocrlf", "false"),
        ("commit.gpgsign", "false"),
        ("tag.gpgsign", "false"),
    ] {
        assert_eq!(git(attempt, &["config", "--local", "--get", key]), value);
    }
    let config = fs::read_to_string(attempt.join(".git/config")).unwrap();
    assert!(
        !config.contains(bare.to_str().unwrap()),
        "config must not point into cache"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mut directories = vec![attempt.join(".git")];
        while let Some(dir) = directories.pop() {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let metadata = entry.metadata().unwrap();
                if metadata.is_dir() {
                    directories.push(entry.path());
                } else {
                    assert!(metadata.is_file(), "unexpected link at {:?}", entry.path());
                    assert_eq!(metadata.nlink(), 1, "shared inode at {:?}", entry.path());
                }
            }
        }
    }
}

#[test]
fn worktree_materialize_produces_standalone_hookless_repository_and_handles_empty_diff() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache = dir.path().join("cache");
    let attempt_dir = dir.path().join("attempt-1");
    let bundle_out = dir.path().join("out.bundle");
    let base_oid = create_sample_repo(&repo);

    // Plant a poison post-checkout hook in source repo to verify hookless execution.
    let hook_marker = dir.path().join("hook-ran.txt");
    let hooks_dir = repo.join(".git").join("hooks");
    fs::create_dir_all(&hooks_dir).unwrap();
    fs::write(
        hooks_dir.join("post-checkout"),
        format!("#!/bin/sh\necho pwned > \"{}\"\n", hook_marker.display()),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            hooks_dir.join("post-checkout"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }

    let mat = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/sample",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt_dir.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--json",
    ]);

    assert_eq!(mat["baseOid"], base_oid);
    assert_eq!(mat["worktreeDir"], attempt_dir.to_str().unwrap());
    assert_standalone_worktree(
        &attempt_dir,
        &base_oid,
        Path::new(mat["bareDir"].as_str().unwrap()),
    );
    assert_eq!(
        git(&attempt_dir, &["rev-parse", "--is-shallow-repository"]),
        "false"
    );
    assert_eq!(
        git(&attempt_dir, &["ls-files"]),
        "README.md\nhello.txt\nsrc/delete_me.txt"
    );
    assert_eq!(git(&attempt_dir, &["diff", "--stat"]), "");
    assert_eq!(git(&attempt_dir, &["status", "--porcelain"]), "");
    assert!(!hook_marker.exists(), "git hooks must not execute");
    assert_eq!(
        fs::read_to_string(attempt_dir.join("hello.txt")).unwrap(),
        "line 1\n"
    );

    // Empty diff returns changed=false and does not create bundle_out.
    let empty_export = run_json(&[
        "worktree",
        "export",
        "--project",
        "example-org/sample",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt_dir.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle_out.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(empty_export["changed"], false);
    assert!(empty_export["commitOid"].is_null());
    assert!(!bundle_out.exists());
}

#[test]
fn export_handles_modify_add_delete_nested_and_chains_into_target_branch() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("source");
    let target = dir.path().join("target");
    let cache = dir.path().join("cache");
    let attempt1 = dir.path().join("attempt-1");
    let attempt2 = dir.path().join("attempt-2");
    let bundle1 = dir.path().join("round1.bundle");
    let bundle2 = dir.path().join("round2.bundle");
    let base_oid = create_sample_repo(&source);

    let clone_status = Command::new("git")
        .args([
            "-c",
            "core.autocrlf=false",
            "clone",
            source.to_str().unwrap(),
            target.to_str().unwrap(),
        ])
        .status()
        .unwrap();
    assert!(clone_status.success());

    // Round 1: materialize, modify, add nested + binary, delete tracked file, export.
    let mat1 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/chain",
        "--repo",
        source.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt1.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(mat1["baseOid"], base_oid);
    assert_detached_worktree(&attempt1, &base_oid);

    fs::write(attempt1.join("hello.txt"), "line 1\nround 1 edit\n").unwrap();
    fs::create_dir_all(attempt1.join("nested/dir")).unwrap();
    fs::write(attempt1.join("nested/dir/new.txt"), "brand new\n").unwrap();
    fs::write(attempt1.join("data.bin"), [0x00u8, 0xff, 0x10, 0x80]).unwrap();
    fs::remove_file(attempt1.join("src/delete_me.txt")).unwrap();

    let exp1 = run_json(&[
        "worktree",
        "export",
        "--project",
        "example-org/chain",
        "--repo",
        source.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt1.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle1.to_str().unwrap(),
        "--message",
        "round 1 checkpoint",
        "--json",
    ]);
    assert_eq!(exp1["changed"], true);
    let snap1 = exp1["commitOid"].as_str().unwrap().to_owned();
    let sha1 = exp1["sha256"].as_str().unwrap().to_owned();
    let mut files1: Vec<String> = exp1["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    files1.sort();
    assert_eq!(
        files1,
        vec![
            "data.bin",
            "hello.txt",
            "nested/dir/new.txt",
            "src/delete_me.txt"
        ]
    );
    assert!(exp1["diffstat"].as_str().unwrap().contains("hello.txt"));
    assert!(bundle1.is_file());

    // Source repo must remain completely untouched.
    assert_eq!(
        fs::read_to_string(source.join("hello.txt")).unwrap(),
        "line 1\n"
    );
    assert!(source.join("src/delete_me.txt").is_file());

    // Round 2: materialize from Round 1 bundle -> edit -> export.
    let mat2 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/chain",
        "--repo",
        source.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt2.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-path",
        bundle1.to_str().unwrap(),
        "--bundle-sha256",
        &sha1,
        "--snapshot-commit",
        &snap1,
        "--json",
    ]);
    assert_eq!(mat2["baseOid"], snap1);
    assert_detached_worktree(&attempt2, &snap1);
    assert_eq!(
        fs::read_to_string(attempt2.join("hello.txt")).unwrap(),
        "line 1\nround 1 edit\n"
    );
    assert!(!attempt2.join("src/delete_me.txt").exists());
    assert_eq!(
        fs::read_to_string(attempt2.join("nested/dir/new.txt")).unwrap(),
        "brand new\n"
    );

    fs::write(
        attempt2.join("hello.txt"),
        "line 1\nround 1 edit\nround 2 edit\n",
    )
    .unwrap();

    let exp2 = run_json(&[
        "worktree",
        "export",
        "--project",
        "example-org/chain",
        "--repo",
        source.to_str().unwrap(),
        "--base-commit",
        &snap1,
        "--attempt-dir",
        attempt2.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle2.to_str().unwrap(),
        "--message",
        "round 2 checkpoint",
        "--json",
    ]);
    assert_eq!(exp2["changed"], true);
    let snap2 = exp2["commitOid"].as_str().unwrap().to_owned();
    let sha2 = exp2["sha256"].as_str().unwrap().to_owned();

    // Import Round 1 into target branch, then verify non-force refuses overwrite
    // and --force advances the branch to Round 2.
    let imp1 = run_json(&[
        "worktree",
        "import",
        "--repo",
        target.to_str().unwrap(),
        "--bundle-path",
        bundle1.to_str().unwrap(),
        "--bundle-sha256",
        &sha1,
        "--snapshot-commit",
        &snap1,
        "--branch",
        "glade/chained",
        "--json",
    ]);
    assert_eq!(imp1["commitOid"], snap1);
    assert_eq!(imp1["refName"], "refs/heads/glade/chained");
    // Target working tree stays untouched.
    assert_eq!(
        fs::read_to_string(target.join("hello.txt")).unwrap(),
        "line 1\n"
    );

    // Without --force, updating existing branch to a new commit fails.
    let imp2_no_force = cli()
        .args([
            "worktree",
            "import",
            "--repo",
            target.to_str().unwrap(),
            "--bundle-path",
            bundle2.to_str().unwrap(),
            "--bundle-sha256",
            &sha2,
            "--snapshot-commit",
            &snap2,
            "--branch",
            "glade/chained",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!imp2_no_force.status.success());
    assert!(String::from_utf8_lossy(&imp2_no_force.stderr).contains("--force"));

    // With --force, branch advances to Round 2 cleanly.
    let imp2 = run_json(&[
        "worktree",
        "import",
        "--repo",
        target.to_str().unwrap(),
        "--bundle-path",
        bundle2.to_str().unwrap(),
        "--bundle-sha256",
        &sha2,
        "--snapshot-commit",
        &snap2,
        "--branch",
        "glade/chained",
        "--force",
        "--json",
    ]);
    assert_eq!(imp2["commitOid"], snap2);
    assert_eq!(
        git(&target, &["show", "glade/chained:hello.txt"]),
        "line 1\nround 1 edit\nround 2 edit"
    );
    assert_eq!(
        git(&target, &["show", "glade/chained:nested/dir/new.txt"]),
        "brand new"
    );
}

#[test]
fn export_blocks_secret_files_and_oversized_bundles() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache = dir.path().join("cache");
    let base_oid = create_sample_repo(&repo);

    for (idx, secret_rel) in [
        ".env",
        "apps/web/.env.local",
        ".ssh/id_ed25519",
        "certs/server.pem",
        "certs/private.key",
        "certs/keystore.p12",
    ]
    .iter()
    .enumerate()
    {
        let attempt = dir.path().join(format!("attempt-secret-{idx}"));
        let bundle_out = dir.path().join(format!("secret-{idx}.bundle"));
        run_json(&[
            "worktree",
            "materialize",
            "--project",
            "example-org/secrets",
            "--repo",
            repo.to_str().unwrap(),
            "--base-commit",
            &base_oid,
            "--attempt-dir",
            attempt.to_str().unwrap(),
            "--cache-dir",
            cache.to_str().unwrap(),
            "--json",
        ]);
        let secret_path = attempt.join(secret_rel);
        if let Some(parent) = secret_path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&secret_path, "SUPER_SECRET=1\n").unwrap();

        let out = cli()
            .args([
                "worktree",
                "export",
                "--project",
                "example-org/secrets",
                "--repo",
                repo.to_str().unwrap(),
                "--base-commit",
                &base_oid,
                "--attempt-dir",
                attempt.to_str().unwrap(),
                "--cache-dir",
                cache.to_str().unwrap(),
                "--bundle-out",
                bundle_out.to_str().unwrap(),
                "--json",
            ])
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "expected secret file {secret_rel} to be rejected"
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("potential secret file(s)"),
            "unexpected stderr for {secret_rel}: {stderr}"
        );
        assert!(!bundle_out.exists());
    }

    // Oversized bundle guard (use --max-bytes to verify exact boundary cleanly, plus >4 MiB incompressible check).
    let attempt_big = dir.path().join("attempt-big");
    let bundle_big = dir.path().join("big.bundle");
    let pin = "refs/glade/checkpoints/oversize";
    let materialized = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/secrets",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt_big.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--pin-ref",
        pin,
        "--json",
    ]);
    // Write pseudo-random incompressible bytes (~4.2 MiB) so compressed bundle exceeds default 4 MiB limit.
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut big_buf = vec![0u8; 4_400_000];
    for chunk in big_buf.chunks_mut(8) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let bytes = state.to_le_bytes();
        let n = chunk.len();
        chunk.copy_from_slice(&bytes[..n]);
    }
    fs::write(attempt_big.join("blob.bin"), &big_buf).unwrap();
    fs::write(attempt_big.join(".gitignore"), "hello.txt\n").unwrap();

    let big_out = cli()
        .args([
            "worktree",
            "export",
            "--project",
            "example-org/secrets",
            "--repo",
            repo.to_str().unwrap(),
            "--base-commit",
            &base_oid,
            "--attempt-dir",
            attempt_big.to_str().unwrap(),
            "--cache-dir",
            cache.to_str().unwrap(),
            "--bundle-out",
            bundle_big.to_str().unwrap(),
            "--pin-ref",
            pin,
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!big_out.status.success());
    let big_stderr = String::from_utf8_lossy(&big_out.stderr);
    assert!(
        big_stderr.contains("exceeds v1 4 MB attachment limit"),
        "unexpected stderr: {big_stderr}"
    );
    assert!(!bundle_big.exists());
    let failure: Value = serde_json::from_slice(&big_out.stderr).unwrap();
    let error = failure["error"].as_str().unwrap();
    assert!(error.contains("blob.bin\" (4400000 bytes)"), "{error}");
    let observed = failure["failedExportTreeOid"].as_str().unwrap();
    assert_ne!(observed, materialized["treeOid"]);
    let bare = materialized["bareDir"].as_str().unwrap();
    assert_eq!(git(&repo, &["--git-dir", bare, "rev-parse", pin]), base_oid);
    let verify = || {
        run_json(&[
            "worktree",
            "verify-tree",
            "--bare-dir",
            bare,
            "--attempt-dir",
            attempt_big.to_str().unwrap(),
            "--base-commit",
            &base_oid,
            "--expected-tree",
            observed,
            "--json",
        ])
    };
    assert_eq!(verify()["matches"], true);
    fs::write(attempt_big.join("hello.txt"), "external mutation").unwrap();
    assert_eq!(verify()["matches"], false);
}

#[test]
fn rejects_mismatched_sha256_on_import_and_materialize_and_inspects_head() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let target = dir.path().join("target");
    let cache = dir.path().join("cache");
    let attempt1 = dir.path().join("attempt-1");
    let attempt2 = dir.path().join("attempt-2");
    let bundle = dir.path().join("checkpoint.bundle");
    let base_oid = create_sample_repo(&repo);
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/acme/demo.git",
        ],
    );

    let clone_status = Command::new("git")
        .args(["clone", repo.to_str().unwrap(), target.to_str().unwrap()])
        .status()
        .unwrap();
    assert!(clone_status.success());

    // inspect-head returns repoRoot, headOid, branch, originUrl, project, dirty.
    let head = run_json(&[
        "worktree",
        "inspect-head",
        "--repo",
        repo.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(head["headOid"], base_oid);
    assert_eq!(head["branch"], "main");
    assert_eq!(head["project"], "acme/demo");
    assert_eq!(head["dirty"], false);

    run_json(&[
        "worktree",
        "materialize",
        "--project",
        "acme/demo",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt1.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--json",
    ]);
    fs::write(attempt1.join("hello.txt"), "edited\n").unwrap();
    let exp = run_json(&[
        "worktree",
        "export",
        "--project",
        "acme/demo",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        attempt1.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle.to_str().unwrap(),
        "--json",
    ]);
    let snap = exp["commitOid"].as_str().unwrap();
    let bad_sha = "0000000000000000000000000000000000000000000000000000000000000000";

    // Reject mismatched SHA-256 on import.
    let bad_import = cli()
        .args([
            "worktree",
            "import",
            "--repo",
            target.to_str().unwrap(),
            "--bundle-path",
            bundle.to_str().unwrap(),
            "--bundle-sha256",
            bad_sha,
            "--snapshot-commit",
            snap,
            "--branch",
            "glade/bad-sha",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!bad_import.status.success());
    assert!(String::from_utf8_lossy(&bad_import.stderr).contains("SHA-256 mismatch"));

    // Reject mismatched SHA-256 on materialize.
    let bad_mat = cli()
        .args([
            "worktree",
            "materialize",
            "--project",
            "acme/demo",
            "--repo",
            repo.to_str().unwrap(),
            "--base-commit",
            &base_oid,
            "--attempt-dir",
            attempt2.to_str().unwrap(),
            "--cache-dir",
            cache.to_str().unwrap(),
            "--bundle-path",
            bundle.to_str().unwrap(),
            "--bundle-sha256",
            bad_sha,
            "--snapshot-commit",
            snap,
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!bad_mat.status.success());
    assert!(String::from_utf8_lossy(&bad_mat.stderr).contains("SHA-256 mismatch"));
}

#[test]
fn snapshot_captures_dirty_edits_unpushed_commits_and_linked_worktrees_without_touching_index() {
    let dir = tempdir().unwrap();
    let bare_origin = dir.path().join("origin.git");
    let caller = dir.path().join("caller");
    let remote = dir.path().join("remote");
    let linked_wt = dir.path().join("caller-linked-wt");
    let cache = dir.path().join("cache");

    let init_bare = Command::new("git")
        .args([
            "init",
            "--bare",
            "-b",
            "main",
            bare_origin.to_str().unwrap(),
        ])
        .status()
        .unwrap();
    assert!(init_bare.success());

    let origin_oid = create_sample_repo(&caller);
    git(
        &caller,
        &["remote", "add", "origin", bare_origin.to_str().unwrap()],
    );
    git(&caller, &["push", "-u", "origin", "main"]);

    let clone_status = Command::new("git")
        .args([
            "-c",
            "core.autocrlf=false",
            "clone",
            bare_origin.to_str().unwrap(),
            remote.to_str().unwrap(),
        ])
        .status()
        .unwrap();
    assert!(clone_status.success());

    // 1. Clean repo at pushed origin/main -> changed=false, no bundle written.
    let clean_bundle = dir.path().join("clean.bundle");
    let clean = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        caller.to_str().unwrap(),
        "--bundle-out",
        clean_bundle.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(clean["changed"], false);
    assert_eq!(clean["baseOid"], origin_oid);
    assert_eq!(clean["headOid"], origin_oid);
    assert!(!clean_bundle.exists());

    // 2. Clean working tree with an unpushed local commit ahead of origin/main
    //    auto-resolves baseOid to origin/main and bundles the unpushed commit.
    fs::write(caller.join("unpushed.txt"), "local commit only\n").unwrap();
    git(&caller, &["add", "unpushed.txt"]);
    git(&caller, &["commit", "-m", "unpushed commit"]);
    let unpushed_head = git(&caller, &["rev-parse", "HEAD"]);

    let unpushed_bundle = dir.path().join("unpushed.bundle");
    let unpushed_snap = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        caller.to_str().unwrap(),
        "--bundle-out",
        unpushed_bundle.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(unpushed_snap["changed"], true);
    assert_eq!(unpushed_snap["baseOid"], origin_oid);
    assert_eq!(unpushed_snap["headOid"], unpushed_head);
    assert_eq!(unpushed_snap["commitOid"], unpushed_head);
    assert!(unpushed_bundle.is_file());

    // 3. Add staged edit + unstaged tracked edit + untracked file; verify
    //    full snapshot and --tracked-only leave caller's status untouched.
    fs::write(caller.join("README.md"), "# Sample\nstaged\n").unwrap();
    git(&caller, &["add", "README.md"]);
    fs::write(caller.join("hello.txt"), "line 1\ndirty edit\n").unwrap();
    fs::write(caller.join("draft.txt"), "untracked draft\n").unwrap();
    let status_before = git(&caller, &["status", "--porcelain"]);

    let full_bundle = dir.path().join("full.bundle");
    let full = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        caller.to_str().unwrap(),
        "--bundle-out",
        full_bundle.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(full["changed"], true);
    assert_eq!(full["baseOid"], origin_oid);
    let mut full_files: Vec<String> = full["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    full_files.sort();
    assert_eq!(
        full_files,
        vec!["README.md", "draft.txt", "hello.txt", "unpushed.txt"]
    );
    assert_eq!(git(&caller, &["status", "--porcelain"]), status_before);

    let tracked_bundle = dir.path().join("tracked.bundle");
    let tracked = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        caller.to_str().unwrap(),
        "--tracked-only",
        "--bundle-out",
        tracked_bundle.to_str().unwrap(),
        "--json",
    ]);
    let mut tracked_files: Vec<String> = tracked["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    tracked_files.sort();
    assert_eq!(
        tracked_files,
        vec!["README.md", "hello.txt", "unpushed.txt"]
    );

    // 4. Materialize the full snapshot onto remote (which only has origin_oid).
    let attempt_remote = dir.path().join("attempt-remote");
    let mat = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/dirty-snap",
        "--repo",
        remote.to_str().unwrap(),
        "--base-commit",
        &origin_oid,
        "--attempt-dir",
        attempt_remote.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-path",
        full_bundle.to_str().unwrap(),
        "--bundle-sha256",
        full["sha256"].as_str().unwrap(),
        "--snapshot-commit",
        full["commitOid"].as_str().unwrap(),
        "--json",
    ]);
    assert_eq!(mat["baseOid"], full["commitOid"]);
    assert_eq!(
        fs::read_to_string(attempt_remote.join("unpushed.txt")).unwrap(),
        "local commit only\n"
    );
    assert_eq!(
        fs::read_to_string(attempt_remote.join("draft.txt")).unwrap(),
        "untracked draft\n"
    );
    assert_eq!(
        fs::read_to_string(attempt_remote.join("hello.txt")).unwrap(),
        "line 1\ndirty edit\n"
    );

    // 5. Linked `git worktree` checkouts also snapshot cleanly, including when
    //    `core.autocrlf = true` checks out CRLF line endings (Windows default).
    git(&caller, &["config", "core.autocrlf", "true"]);
    git(
        &caller,
        &[
            "worktree",
            "add",
            "-b",
            "wt-branch",
            linked_wt.to_str().unwrap(),
            &origin_oid,
        ],
    );
    fs::write(linked_wt.join("linked.txt"), "from linked worktree\n").unwrap();
    let linked_bundle = dir.path().join("linked.bundle");
    let linked_snap = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        linked_wt.to_str().unwrap(),
        "--bundle-out",
        linked_bundle.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(linked_snap["changed"], true);
    assert_eq!(linked_snap["baseOid"], origin_oid);
    assert_eq!(
        linked_snap["files"].as_array().unwrap(),
        &vec![Value::String("linked.txt".into())]
    );
}

#[test]
fn snapshot_blocks_secret_files_and_oversized_bundles() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let _base_oid = create_sample_repo(&repo);

    // Secret file refusal.
    fs::write(repo.join(".env"), "API_KEY=secret\n").unwrap();
    let secret_bundle = dir.path().join("secret.bundle");
    let secret_out = cli()
        .args([
            "worktree",
            "snapshot",
            "--repo",
            repo.to_str().unwrap(),
            "--bundle-out",
            secret_bundle.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!secret_out.status.success());
    assert!(String::from_utf8_lossy(&secret_out.stderr).contains("potential secret file(s)"));
    assert!(!secret_bundle.exists());
    fs::remove_file(repo.join(".env")).unwrap();

    // Oversized bundle refusal via --max-bytes.
    fs::write(repo.join("hello.txt"), "line 1\nmore content\n").unwrap();
    let small_bundle = dir.path().join("small.bundle");
    let small_out = cli()
        .args([
            "worktree",
            "snapshot",
            "--repo",
            repo.to_str().unwrap(),
            "--bundle-out",
            small_bundle.to_str().unwrap(),
            "--max-bytes",
            "16",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!small_out.status.success());
    assert!(String::from_utf8_lossy(&small_out.stderr).contains("exceeds v1 4 MB attachment limit"));
    assert!(!small_bundle.exists());
}

#[test]
fn materialize_uses_collision_free_attempt_dirs_and_refuses_to_clobber_occupied_dirs() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let glade_root = dir.path().join("glade-root");
    let base_oid = create_sample_repo(&repo);

    // Same 36-char UUID assignment with two distinct attempt IDs previously
    // truncated to the exact same 32-char prefix and clobbered each other.
    let key_1 = "assign-12345678-90ab-cdef-1234-567890abcdef-att-11111111-aaaa";
    let key_2 = "assign-12345678-90ab-cdef-1234-567890abcdef-att-22222222-bbbb";

    let mat1 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/collision",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--glade-root",
        glade_root.to_str().unwrap(),
        "--attempt-key",
        key_1,
        "--json",
    ]);
    let mat2 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/collision",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--glade-root",
        glade_root.to_str().unwrap(),
        "--attempt-key",
        key_2,
        "--json",
    ]);

    let dir1 = mat1["worktreeDir"].as_str().unwrap();
    let dir2 = mat2["worktreeDir"].as_str().unwrap();
    assert_ne!(
        dir1, dir2,
        "distinct attempts must get distinct worktree dirs"
    );
    assert!(Path::new(dir1).join("hello.txt").is_file());
    assert!(Path::new(dir2).join("hello.txt").is_file());

    // Re-materializing into an already-occupied directory must fail instead of
    // recursively deleting live files.
    fs::write(Path::new(dir1).join("in-progress.txt"), "keep me\n").unwrap();
    let clobber = cli()
        .args([
            "worktree",
            "materialize",
            "--project",
            "example-org/collision",
            "--repo",
            repo.to_str().unwrap(),
            "--base-commit",
            &base_oid,
            "--glade-root",
            glade_root.to_str().unwrap(),
            "--attempt-key",
            key_1,
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        !clobber.status.success(),
        "materializing onto an occupied worktree dir must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&clobber.stderr).contains("already occupied"),
        "unexpected stderr: {}",
        String::from_utf8_lossy(&clobber.stderr)
    );
    assert_eq!(
        fs::read_to_string(Path::new(dir1).join("in-progress.txt")).unwrap(),
        "keep me\n"
    );
}

#[test]
fn concurrent_materialize_on_shared_cold_and_warm_cache_avoids_index_and_clone_races() {
    use std::sync::{Arc, Barrier};
    use std::thread;

    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache = dir.path().join("cache");
    let commit1 = create_sample_repo(&repo);

    fs::write(repo.join("hello.txt"), "line 1\ncommit 2\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-m", "second commit"]);
    let commit2 = git(&repo, &["rev-parse", "HEAD"]);

    // Phase 1: 8 simultaneous subprocesses racing on a completely cold cache.
    let worker_count = 8usize;
    let cold_barrier = Arc::new(Barrier::new(worker_count));
    let mut cold_handles = Vec::with_capacity(worker_count);
    for idx in 0..worker_count {
        let barrier = Arc::clone(&cold_barrier);
        let repo = repo.clone();
        let cache = cache.clone();
        let attempt_dir = dir.path().join(format!("cold-attempt-{idx}"));
        let rev = commit1.clone();
        cold_handles.push(thread::spawn(move || {
            barrier.wait();
            let mat = run_json(&[
                "worktree",
                "materialize",
                "--project",
                "example-org/parallel",
                "--repo",
                repo.to_str().unwrap(),
                "--base-commit",
                &rev,
                "--attempt-dir",
                attempt_dir.to_str().unwrap(),
                "--cache-dir",
                cache.to_str().unwrap(),
                "--json",
            ]);
            assert_eq!(mat["baseOid"], rev);
            assert_detached_worktree(&attempt_dir, &rev);
            assert_eq!(
                fs::read_to_string(attempt_dir.join("hello.txt")).unwrap(),
                "line 1\n"
            );
        }));
    }
    for handle in cold_handles {
        handle.join().expect("cold concurrent materialize panicked");
    }

    let bare_dir = cache.join("example-org-parallel.git");
    assert!(
        !bare_dir.join("index").exists(),
        "bare cache must not retain a shared index file"
    );
    assert!(
        !bare_dir.join("index.lock").exists(),
        "bare cache must not retain index.lock"
    );

    // Phase 2: 8 simultaneous subprocesses on the warm cache checking out
    // different revisions in parallel.
    let warm_barrier = Arc::new(Barrier::new(worker_count));
    let mut warm_handles = Vec::with_capacity(worker_count);
    for idx in 0..worker_count {
        let barrier = Arc::clone(&warm_barrier);
        let repo = repo.clone();
        let cache = cache.clone();
        let attempt_dir = dir.path().join(format!("warm-attempt-{idx}"));
        let (rev, expected) = if idx % 2 == 0 {
            (commit1.clone(), "line 1\n")
        } else {
            (commit2.clone(), "line 1\ncommit 2\n")
        };
        warm_handles.push(thread::spawn(move || {
            barrier.wait();
            let mat = run_json(&[
                "worktree",
                "materialize",
                "--project",
                "example-org/parallel",
                "--repo",
                repo.to_str().unwrap(),
                "--base-commit",
                &rev,
                "--attempt-dir",
                attempt_dir.to_str().unwrap(),
                "--cache-dir",
                cache.to_str().unwrap(),
                "--json",
            ]);
            assert_eq!(mat["baseOid"], rev);
            assert_detached_worktree(&attempt_dir, &rev);
            assert_eq!(
                fs::read_to_string(attempt_dir.join("hello.txt")).unwrap(),
                expected
            );
        }));
    }
    for handle in warm_handles {
        handle.join().expect("warm concurrent materialize panicked");
    }

    assert!(!bare_dir.join("index").exists());
    assert!(!bare_dir.join("index.lock").exists());
}

#[test]
fn multi_hop_bundle_chain_hydrates_empty_cache_pins_survive_gc_and_verify_tree_detects_drift() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache1 = dir.path().join("cache-machine-a");
    let cache2 = dir.path().join("cache-machine-b");
    let base_oid = create_sample_repo(&repo);

    // 1. Caller creates an inbound dirty snapshot above base_oid.
    fs::write(repo.join("hello.txt"), "line 1\ndirty inbound\n").unwrap();
    let dirty_bundle = dir.path().join("dirty.bundle");
    let dirty_snap = run_json(&[
        "worktree",
        "snapshot",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--bundle-out",
        dirty_bundle.to_str().unwrap(),
        "--json",
    ]);
    // Reset caller checkout back to base_oid so machine B only shares base_oid.
    git(&repo, &["checkout", "--", "hello.txt"]);

    let dirty_oid = dirty_snap["commitOid"].as_str().unwrap().to_owned();
    let dirty_sha = dirty_snap["sha256"].as_str().unwrap().to_owned();

    // 2. Round 1 on Machine A: materialize dirty snapshot, edit, export with --pin-ref.
    let wt1 = dir.path().join("wt-r1");
    let r1_bundle = dir.path().join("r1.bundle");
    let pin_ref = "refs/glade/checkpoints/res-r1";
    let mat1 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/multi-hop",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        wt1.to_str().unwrap(),
        "--cache-dir",
        cache1.to_str().unwrap(),
        "--bundle-path",
        dirty_bundle.to_str().unwrap(),
        "--bundle-sha256",
        &dirty_sha,
        "--snapshot-commit",
        &dirty_oid,
        "--pin-ref",
        pin_ref,
        "--json",
    ]);
    assert_eq!(mat1["baseOid"], dirty_oid);
    assert_detached_worktree(&wt1, &dirty_oid);
    assert_eq!(mat1["pinnedRef"], pin_ref);
    let mat1_tree = mat1["treeOid"].as_str().unwrap().to_owned();

    // verify-tree matches untouched checkout and fails closed after external mutation.
    let verified_ok = run_json(&[
        "worktree",
        "verify-tree",
        "--bare-dir",
        mat1["bareDir"].as_str().unwrap(),
        "--attempt-dir",
        wt1.to_str().unwrap(),
        "--expected-tree",
        &mat1_tree,
        "--json",
    ]);
    assert_eq!(verified_ok["matches"], true);

    fs::write(
        wt1.join("hello.txt"),
        "line 1\ndirty inbound\nround 1 edit\n",
    )
    .unwrap();
    let verified_drift = run_json(&[
        "worktree",
        "verify-tree",
        "--bare-dir",
        mat1["bareDir"].as_str().unwrap(),
        "--attempt-dir",
        wt1.to_str().unwrap(),
        "--expected-tree",
        &mat1_tree,
        "--json",
    ]);
    assert_eq!(verified_drift["matches"], false);

    let exp1 = run_json(&[
        "worktree",
        "export",
        "--bare-dir",
        mat1["bareDir"].as_str().unwrap(),
        "--base-commit",
        &dirty_oid,
        "--attempt-dir",
        wt1.to_str().unwrap(),
        "--bundle-out",
        r1_bundle.to_str().unwrap(),
        "--pin-ref",
        pin_ref,
        "--json",
    ]);
    let r1_oid = exp1["commitOid"].as_str().unwrap().to_owned();
    let r1_sha = exp1["sha256"].as_str().unwrap().to_owned();
    assert_eq!(exp1["pinnedRef"], pin_ref);

    // Pinned commit must survive aggressive `git gc --prune=now` on the bare cache.
    let bare1 = Path::new(mat1["bareDir"].as_str().unwrap());
    let gc_out = Command::new("git")
        .args(["--git-dir", bare1.to_str().unwrap(), "gc", "--prune=now"])
        .output()
        .unwrap();
    assert!(gc_out.status.success());
    let cat_out = Command::new("git")
        .args([
            "--git-dir",
            bare1.to_str().unwrap(),
            "cat-file",
            "-t",
            &r1_oid,
        ])
        .output()
        .unwrap();
    assert!(cat_out.status.success());
    assert_eq!(String::from_utf8_lossy(&cat_out.stdout).trim(), "commit");

    // 3. Round 2 on Machine A: edit + export incremental bundle (r1_oid..r2_oid).
    fs::write(
        wt1.join("hello.txt"),
        "line 1\ndirty inbound\nround 1 edit\nround 2 edit\n",
    )
    .unwrap();
    fs::write(wt1.join("r2.txt"), "round 2 file\n").unwrap();
    let r2_bundle = dir.path().join("r2.bundle");
    let exp2 = run_json(&[
        "worktree",
        "export",
        "--bare-dir",
        bare1.to_str().unwrap(),
        "--base-commit",
        &r1_oid,
        "--attempt-dir",
        wt1.to_str().unwrap(),
        "--bundle-out",
        r2_bundle.to_str().unwrap(),
        "--pin-ref",
        pin_ref,
        "--json",
    ]);
    let r2_oid = exp2["commitOid"].as_str().unwrap().to_owned();
    let r2_sha = exp2["sha256"].as_str().unwrap().to_owned();

    // Unpinning removes the ref cleanly and is idempotent on repeat calls.
    let unpin1 = run_json(&[
        "worktree",
        "unpin",
        "--bare-dir",
        bare1.to_str().unwrap(),
        "--ref",
        pin_ref,
        "--json",
    ]);
    assert_eq!(unpin1["unpinned"], true);
    let unpin2 = run_json(&[
        "worktree",
        "unpin",
        "--bare-dir",
        bare1.to_str().unwrap(),
        "--ref",
        pin_ref,
        "--json",
    ]);
    assert_eq!(unpin2["unpinned"], false);

    // Reject invalid pin ref outside refs/glade/checkpoints/.
    let bad_unpin = cli()
        .args([
            "worktree",
            "unpin",
            "--bare-dir",
            bare1.to_str().unwrap(),
            "--ref",
            "refs/heads/main",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!bad_unpin.status.success());

    // 4. Round 3 on Machine B with a completely empty git-cache:
    //    hydrates dirty -> r1 -> r2 via --bundle-chain cleanly!
    let chain_path = dir.path().join("chain.json");
    fs::write(
        &chain_path,
        serde_json::json!([
            { "bundlePath": dirty_bundle, "sha256": dirty_sha, "commitOid": dirty_oid },
            { "bundlePath": r1_bundle, "sha256": r1_sha, "commitOid": r1_oid },
            { "bundlePath": r2_bundle, "sha256": r2_sha, "commitOid": r2_oid }
        ])
        .to_string(),
    )
    .unwrap();
    let wt3 = dir.path().join("wt-r3-machine-b");
    let mat3 = run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/multi-hop",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base_oid,
        "--attempt-dir",
        wt3.to_str().unwrap(),
        "--cache-dir",
        cache2.to_str().unwrap(),
        "--bundle-chain",
        chain_path.to_str().unwrap(),
        "--pin-ref",
        "refs/glade/checkpoints/res-r3",
        "--json",
    ]);
    assert_eq!(mat3["baseOid"], r2_oid);
    assert_detached_worktree(&wt3, &r2_oid);
    assert_eq!(
        fs::read_to_string(wt3.join("hello.txt")).unwrap(),
        "line 1\ndirty inbound\nround 1 edit\nround 2 edit\n"
    );
    assert_eq!(
        fs::read_to_string(wt3.join("r2.txt")).unwrap(),
        "round 2 file\n"
    );
}

#[test]
fn worktree_export_squashes_local_commits_and_uncommitted_changes() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache = dir.path().join("cache");
    let attempt = dir.path().join("attempt");
    let bundle = dir.path().join("out.bundle");
    let base = create_sample_repo(&repo);
    run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/squash",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base,
        "--attempt-dir",
        attempt.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--json",
    ]);
    fs::write(attempt.join("committed.txt"), "committed locally\n").unwrap();
    fs::write(attempt.join("temporary.txt"), "removed before export\n").unwrap();
    git(&attempt, &["add", "committed.txt", "temporary.txt"]);
    git(&attempt, &["commit", "-m", "local worker commit"]);
    let local_commit = git(&attempt, &["rev-parse", "HEAD"]);
    git(&attempt, &["rm", "temporary.txt"]);
    let excludes = dir.path().join("worker-excludes");
    fs::write(&excludes, "untracked.txt\n").unwrap();
    git(
        &attempt,
        &[
            "config",
            "--local",
            "core.excludesFile",
            excludes.to_str().unwrap(),
        ],
    );
    fs::write(attempt.join("hello.txt"), "uncommitted edit\n").unwrap();
    fs::write(attempt.join("untracked.txt"), "untracked edit\n").unwrap();
    assert_eq!(git(&attempt, &["diff", "--name-only"]), "hello.txt");
    let status = git(
        &attempt,
        &["status", "--porcelain", "--untracked-files=all"],
    );
    assert!(status.contains("M hello.txt"));
    assert!(!status.contains("untracked.txt"));
    let result = run_json(&[
        "worktree",
        "export",
        "--project",
        "example-org/squash",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base,
        "--attempt-dir",
        attempt.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(result["changed"], true);
    let snapshot = result["commitOid"].as_str().unwrap();
    assert_ne!(snapshot, local_commit);
    git(&repo, &["fetch", bundle.to_str().unwrap(), snapshot]);
    assert_eq!(git(&repo, &["rev-parse", &format!("{snapshot}^")]), base);
    assert_eq!(
        git(
            &repo,
            &["rev-list", "--count", &format!("{base}..{snapshot}")]
        ),
        "1"
    );
    assert_eq!(
        git(&repo, &["show", &format!("{snapshot}:committed.txt")]),
        "committed locally"
    );
    assert_eq!(
        git(&repo, &["show", &format!("{snapshot}:hello.txt")]),
        "uncommitted edit"
    );
    assert_eq!(
        git(&repo, &["show", &format!("{snapshot}:untracked.txt")]),
        "untracked edit"
    );
    let paths = git(&repo, &["ls-tree", "-r", "--name-only", snapshot]);
    assert!(!paths.lines().any(|path| path == "temporary.txt"));
    assert!(
        !paths
            .lines()
            .any(|path| path == ".git" || path.starts_with(".git/"))
    );
}

#[test]
fn worktree_export_rejects_new_gitlinks_and_accepts_existing_gitlinks() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("source");
    let cache = dir.path().join("cache");
    let attempt = dir.path().join("attempt");
    let bundle = dir.path().join("out.bundle");
    let initial = create_sample_repo(&repo);
    // An existing gitlink is part of the base tree, even if its checkout is absent.
    git(
        &repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{initial},existing-submodule"),
        ],
    );
    git(&repo, &["commit", "-m", "add existing gitlink"]);
    let base = git(&repo, &["rev-parse", "HEAD"]);
    run_json(&[
        "worktree",
        "materialize",
        "--project",
        "example-org/gitlinks",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base,
        "--attempt-dir",
        attempt.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--json",
    ]);
    fs::write(attempt.join("hello.txt"), "ordinary change\n").unwrap();
    let export_args = [
        "worktree",
        "export",
        "--project",
        "example-org/gitlinks",
        "--repo",
        repo.to_str().unwrap(),
        "--base-commit",
        &base,
        "--attempt-dir",
        attempt.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
        "--bundle-out",
        bundle.to_str().unwrap(),
        "--json",
    ];
    let existing = attempt.join("existing-submodule");
    fs::create_dir_all(&existing).unwrap();
    git(&existing, &["init"]);
    fs::write(existing.join("file.txt"), "updated submodule\n").unwrap();
    git(&existing, &["add", "file.txt"]);
    git(&existing, &["commit", "-m", "updated submodule"]);
    let updated_submodule = git(&existing, &["rev-parse", "HEAD"]);
    let accepted = run_json(&export_args);
    assert_eq!(accepted["changed"], true);
    let snapshot = accepted["commitOid"].as_str().unwrap();
    git(&repo, &["fetch", bundle.to_str().unwrap(), snapshot]);
    assert_eq!(
        git(&repo, &["ls-tree", snapshot, "existing-submodule"]),
        format!("160000 commit {updated_submodule}\texisting-submodule")
    );
    fs::remove_file(&bundle).unwrap();

    let nested = attempt.join("new-nested-repo");
    fs::create_dir(&nested).unwrap();
    git(&nested, &["init"]);
    fs::write(nested.join("file.txt"), "nested\n").unwrap();
    git(&nested, &["add", "file.txt"]);
    git(&nested, &["commit", "-m", "nested"]);
    let rejected = cli().args(export_args).output().unwrap();
    assert!(!rejected.status.success(), "a new gitlink must be rejected");
    let error = String::from_utf8_lossy(&rejected.stderr);
    assert!(
        error.contains("Refusing to export unexpected gitlink"),
        "{error}"
    );
    assert!(error.contains("new-nested-repo"), "{error}");
    assert!(!bundle.exists(), "failed export must not create a bundle");
}
