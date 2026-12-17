use serde_json::Value;
use std::{
    fs,
    path::Path,
    process::Command,
};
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

#[test]
fn materialize_produces_hookless_git_free_worktree_and_handles_empty_diff() {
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
    // Security invariant: NO `.git` directory or `.git` file inside attempt_dir.
    assert!(
        !attempt_dir.join(".git").exists(),
        "attempt_dir must not contain .git directory or file"
    );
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
    assert!(!attempt1.join(".git").exists());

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
        vec!["data.bin", "hello.txt", "nested/dir/new.txt", "src/delete_me.txt"]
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
    assert!(!attempt2.join(".git").exists());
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
        attempt_big.to_str().unwrap(),
        "--cache-dir",
        cache.to_str().unwrap(),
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
    git(&repo, &["remote", "add", "origin", "https://github.com/acme/demo.git"]);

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
