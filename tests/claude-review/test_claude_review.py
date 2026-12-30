#!/usr/bin/env python3
"""Offline tests for the scripts inside .github/workflows/claude-review.yml.

    python3 tests/claude-review/test_claude_review.py

Ported from ZeleMate/repo-template (tests/claude-review/, #151). The scripts are inline so that a PR
can't supply the code that checks its own review. These tests take them out of the workflow file and
run them as the jobs do. No test calls Claude or GitHub: the session log is written here.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "claude-review.yml"


def scripts(step):
    """The run: block of each step with this name, in file order."""
    bodies = WORKFLOW.read_text(encoding="utf-8").split(f"- name: {step}\n")[1:]
    blocks = (re.search(r"^        run: \|\n((?:          .*\n|\n)+)", body, re.M)[1] for body in bodies)
    return [textwrap.dedent(block).rstrip("\n") + "\n" for block in blocks]


def script(step):
    return scripts(step)[0]


SPLIT = script("Split the diff into readable parts")
CHECK = script("Check that the whole diff was read")


class ReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / ".review" / "diff").mkdir(parents=True)
        self.log = self.dir / "log.json"
        self.summary = self.dir / "summary.md"

    def run_script(self, text, **env):
        return subprocess.run([sys.executable, "-I", "-c", text], cwd=self.dir, capture_output=True, text=True,
                              env={**os.environ, "GITHUB_STEP_SUMMARY": str(self.summary), **env})

    def split(self, diff):
        """Split `diff`; the step's outputs and the text of each part."""
        (self.dir / "pr.diff").write_text(diff, encoding="utf-8")
        output = self.dir / "output"
        output.unlink(missing_ok=True)
        done = self.run_script(SPLIT, RUNNER_TEMP=str(self.dir), GITHUB_OUTPUT=str(output))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.out = dict(line.split("=", 1) for line in output.read_text().splitlines())
        paths = sorted((self.dir / ".review" / "diff").iterdir())
        self.assertEqual(len(paths), int(self.out["parts"]))
        self.assertEqual(paths[-1].name, self.out["last"])
        self.parts = [p.read_text(encoding="utf-8") for p in paths]
        return self.parts

    def check(self, messages, reader="claude"):
        """Run the check on this session log; its exit code and output."""
        if messages is not None:
            self.log.write_text(json.dumps(messages))
        done = self.run_script(CHECK, EXECUTION_FILE=str(self.log), PARTS=self.out["parts"],
                               MARKER=self.out["marker"], READER=reader)
        return done.returncode, done.stdout + done.stderr


def big_diff(lines=3000):
    added = "".join(f"+line {n} of the new file\n" for n in range(1, lines + 1))
    return ("diff --git a/docs/big.md b/docs/big.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/big.md\n"
            f"@@ -0,0 +1,{lines} @@\n{added}")


def read(n, text, parent=None, **result):
    """The two messages of one Read call, by Claude itself or by the sub-agent `parent` started."""
    return [{"type": "assistant", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_use", "id": f"t{n}", "name": "Read", "input": {}}]}},
            {"type": "user", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_result", "tool_use_id": f"t{n}", "content": text, **result}]}}]


def agent(name, messages, parent=None, tool="Agent"):
    """A sub-agent started with call `name`: the call, the sub-agent's own messages, and its result."""
    return [{"type": "assistant", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_use", "id": name, "name": tool, "input": {}}]}},
            *({**m, "parent_tool_use_id": name} if m.get("parent_tool_use_id") is None else m for m in messages),
            {"type": "user", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_result", "tool_use_id": name, "content": "report"}]}}]


DONE = [{"type": "result", "subtype": "success", "is_error": False}]


class Workflow(ReviewTest):
    def _review_job(self):
        return WORKFLOW.read_text(encoding="utf-8").split("\n  claude-review:\n", 1)[1]

    def test_single_review_job_reads_diff_once_as_claude(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertNotIn("\n  claude-security:\n", text)
        self.assertNotIn("\n  claude-code-review:\n", text)
        for step in ("Hand Claude the diff", "Split the diff into readable parts", "Check that the whole diff was read"):
            self.assertEqual(len(scripts(step)), 1, step)
        job = self._review_job()
        self.assertIn("READER: claude\n", job)
        self.assertNotIn("READER: sub-agents\n", job)

    def test_review_has_no_shell_and_no_subagents(self):
        # The action keeps the job token in .git/config, and Claude Code runs read-only commands such
        # as `git remote -v` without an allow rule, even in dontAsk mode. So Claude gets no Bash at all.
        job = self._review_job()
        args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", job, re.M)[1]
        tools = re.search(r'--tools "([^"]*)"', args)
        self.assertIsNotNone(tools, "no --tools list")
        tools = tools[1].split(",")
        self.assertNotIn("Bash", tools)
        self.assertNotIn("Agent", tools)
        self.assertIn("--permission-mode dontAsk", args)
        self.assertNotIn("Bash", re.search(r'--allowedTools "([^"]*)"', args)[1])
        self.assertIn("Bash", re.search(r'--disallowedTools "([^"]*)"', args)[1].split(","))
        self.assertIn("Read(./.git/**)", args)
        # A bare file tool may read any path on the runner, and the review is posted in public.
        allowed = re.search(r'--allowedTools "([^"]*)"', args)[1].split(",")
        self.assertIn("Read(./**)", allowed)
        self.assertFalse({"Read", "Glob", "Grep", "Edit", "Write"} & set(allowed))
        prompt = re.search(r"^          prompt: \|\n((?:            .*\n|\n)+)", job, re.M)[1]
        self.assertNotRegex(prompt, r"\bgh\b")

    def test_a_pr_cannot_hide_a_change_from_the_reviews_with_gitattributes(self):
        copies = scripts("Hand Claude the diff")
        self.assertEqual(len(copies), 1)
        repo = self.dir / "repo"
        repo.mkdir()

        def git(*args):
            return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                                   "-c", f"core.hooksPath={self.dir / 'no-hooks'}", *args],
                                  cwd=repo, env=env, check=True, capture_output=True, text=True).stdout.strip()

        # Hooks that set GIT_DIR must not point these commands at the real repo.
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        git("init", "-q")
        git("commit", "-q", "--allow-empty", "-m", "base")
        base = git("rev-parse", "HEAD")
        (repo / ".gitattributes").write_text("*.js -diff\n")
        (repo / "x.js").write_text("hidden()\n")
        git("add", "-A")
        git("commit", "-qm", "change")
        subprocess.run(["bash", "-e", "-c", copies[0]], cwd=repo, check=True,
                       env={**env, "BASE": base, "RUNNER_TEMP": str(self.dir)})
        self.assertIn("+hidden()", (self.dir / "pr.diff").read_text(encoding="utf-8"))

    def test_review_does_not_load_the_prs_claude_settings(self):
        # The job checks out the PR's head, whose .claude/ hooks and .mcp.json servers would run in
        # the job. Only the settings the action writes to ~/.claude may load.
        job = self._review_job()
        args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", job, re.M)[1]
        self.assertEqual(re.findall(r"--setting-sources (\S+)", args), ["user"])
        self.assertNotIn("--settings", args)

    def test_the_owner_question_is_judged_by_the_base_branchs_rule(self):
        # The checkout is the PR's head, so a PR could loosen docs/agent-rules.md and be judged by that.
        job = self._review_job()
        self.assertIn('run: git show "$BASE:docs/agent-rules.md" > .review/agent-rules.md\n', job)
        prompt = re.search(r"^          prompt: \|\n((?:            .*\n|\n)+)", job, re.M)[1]
        self.assertIn(".review/agent-rules.md", prompt)
        self.assertIn("NEEDS OWNER: <the question>", prompt)
        # Claude once dropped a question because the PR said that the owner had agreed.
        self.assertIn("even if you would answer it", prompt)
        rules = (WORKFLOW.parents[2] / "docs" / "agent-rules.md").read_text(encoding="utf-8")
        self.assertIn("\n## Before you merge\n", rules)

    def test_claude_can_write_its_comment_but_not_the_diff_parts(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(text.count("Edit(./.review/comment.md)"), 1)
        self.assertNotIn("Edit(./.review/**)", text)
        self.assertNotIn(".review/pr.diff", text)


class Split(ReviewTest):
    def test_a_large_diff_is_whole_and_each_part_fits_one_read(self):
        diff = big_diff()
        parts = self.split(diff)
        self.assertGreater(len(parts), 1)
        for part in parts:
            lines = part.splitlines()
            self.assertLess(len(part.encode()), 25_000)
            self.assertLess(len(lines), 2_000)
            self.assertIn("=== BEGIN part ", lines[0])
            self.assertIn("=== END part ", lines[-1])
        body = [line for part in parts for line in part.splitlines()[1:-1] if not line.startswith("(continues ")]
        self.assertEqual("\n".join(body) + "\n", diff)

    def test_a_continued_part_names_the_file_and_line(self):
        second = self.split(big_diff())[1].splitlines()
        line = int(re.search(r"^\(continues diff --git a/docs/big\.md .*: (\d+)\)$", second[1])[1])
        self.assertEqual(second[2], f"+line {line} of the new file")

    def test_a_line_too_long_for_read_is_wrapped(self):
        parts = self.split("diff --git a/x b/x\n@@ -0,0 +1 @@\n+" + "é" * 30_000 + "\n")
        self.assertTrue(all(len(line) < 2_000 for part in parts for line in part.splitlines()))
        self.assertEqual(sum(part.count("é") for part in parts), 30_000)

    def test_an_empty_diff_is_one_empty_part(self):
        parts = self.split("")
        self.assertEqual(len(parts), 1)
        self.assertEqual(len(parts[0].splitlines()), 3)


class CheckTest(ReviewTest):
    def setUp(self):
        super().setUp()
        self.split(big_diff())

    def all_read(self, prefix="", parent=None):
        return [m for n, part in enumerate(self.parts) for m in read(f"{prefix}{n}", part, parent)]

    def assert_fails(self, messages, text, **kw):
        code, output = self.check(messages, **kw)
        self.assertEqual(code, 1, output)
        self.assertIn(text, output)
        self.assertIn("::error title=Claude review incomplete::", output)
        self.assertIn("Claude review incomplete", self.summary.read_text())


class Check(CheckTest):
    """The security review: Claude itself reviews the diff."""

    def test_every_part_read_passes(self):
        code, output = self.check(self.all_read() + DONE)
        self.assertEqual(code, 0, output)
        self.assertIn(f"Claude read {len(self.parts)} of {len(self.parts)} diff part(s) in full.", output)

    def test_an_unread_part_fails(self):
        self.assert_fails(self.all_read()[:-2] + DONE, f"did not read diff part(s) {len(self.parts)} of")

    def test_a_truncated_part_fails(self):
        self.assert_fails(read("x", self.parts[0][:2_000]) + self.all_read()[2:] + DONE, "did not read diff part(s) 1 of")

    def test_a_denied_read_fails(self):
        self.assert_fails(read("x", self.parts[0], is_error=True) + self.all_read()[2:] + DONE,
                          "did not read diff part(s) 1 of")

    def test_a_part_read_by_a_sub_agent_does_not_count_for_claude(self):
        self.assert_fails(agent("a1", read("x", self.parts[0])) + self.all_read()[2:] + DONE,
                          "Claude did not read diff part(s) 1 of")

    def test_a_usage_limit_fails_and_is_named(self):
        limit = {"type": "rate_limit_event", "rate_limit_info": {
            "status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_800_000_000}}
        self.assert_fails([limit, {"type": "result", "subtype": "success", "is_error": True, "api_error_status": 429}],
                          "usage_limit_reached, five_hour, resets 2027-01-15 08:00 UTC, http_429")

    def test_a_cut_off_session_fails(self):
        self.assert_fails(self.all_read(), "Claude stopped with an error")

    def test_no_session_log_fails(self):
        self.assert_fails(None, "stopped before Claude started")


class SubAgents(CheckTest):
    """The code review: the skill's sub-agents review the diff, so each of them must read all of it."""

    def test_every_sub_agent_read_every_part_passes(self):
        log = agent("a1", self.all_read("s")) + agent("a2", self.all_read("p"), tool="Task") + DONE
        code, output = self.check(log, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assertIn(f"Sub-agent 2 of 2 read {len(self.parts)} of", output)

    def test_a_sub_agent_that_missed_a_part_fails(self):
        log = agent("a1", self.all_read("s")) + agent("a2", self.all_read("p")[2:]) + DONE
        self.assert_fails(log, "Sub-agent 2 of 2 did not read diff part(s) 1 of", reader="sub-agents")

    def test_a_sub_agent_that_read_nothing_fails(self):
        log = agent("a1", self.all_read("s")) + agent("a2", [{"type": "assistant", "message": {"content": []}}]) + DONE
        self.assert_fails(log, "Sub-agent 2 of 2 did not read diff part(s) 1, 2", reader="sub-agents")

    def test_claude_reading_a_part_does_not_count_for_a_sub_agent(self):
        log = self.all_read() + agent("a1", self.all_read("s")[2:]) + DONE
        self.assert_fails(log, "Sub-agent 1 of 1 did not read diff part(s) 1 of", reader="sub-agents")

    def test_a_sub_agent_started_by_a_sub_agent_is_not_a_reviewer(self):
        nested = agent("n1", read("q", self.parts[0]), parent="a1")
        log = agent("a1", nested + self.all_read("s", parent="a1")) + DONE
        code, output = self.check(log, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assertIn("Sub-agent 1 of 1 read", output)

    def test_without_sub_agents_claude_must_read_every_part(self):
        code, output = self.check(self.all_read() + DONE, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assert_fails(self.all_read()[2:] + DONE, "Claude did not read diff part(s) 1 of", reader="sub-agents")


if __name__ == "__main__":
    unittest.main()
