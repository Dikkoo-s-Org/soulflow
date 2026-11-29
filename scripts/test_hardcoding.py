from pathlib import Path
import subprocess
import tempfile
import unittest


SCANNER = Path(__file__).with_name("check-hardcoding.mjs").resolve()


class HardcodingCheckTest(unittest.TestCase):
    def test_full_tree_and_new_files_block_without_printing_values(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            (root / "src/execution").mkdir(parents=True)
            (root / "tests").mkdir()
            (root / "docs").mkdir()
            (root / ".gitignore").write_text(".env\n")
            (root / ".env").write_text("TOKEN=ignored-private-placeholder\n")
            source = root / "src/execution/job.mts"
            source.write_text('const port = process.env.PORT ??\n  5173;\n'
                              'const escaped = "C:\\\\Users\\\\fixture\\\\repo";\n'
                              'const model = "gpt-42-sample";\n'
                              'const repo = "https://github.com/example/project";\n'
                              'setTimeout(stop, 3600);\n'
                              'server.listen(5432);\n'
                              'if (issue.number === 123) deliver();\n'
                              'execute({ timeout: 4000 });\n')
            subprocess.run(["git", "add", source], cwd=root, check=True)
            (root / "agent.py").write_text('endpoint = "https://fixture.internal/v1"\n')
            (root / "install.sh").write_text("host=192.168.123.45\n")
            (root / "service.json").write_text('{"service":{"token":"fixture-only"}}')
            secret = "ghp_" + "x" * 36
            (root / "docs/note.md").write_text(secret)
            (root / ".env.example").write_text("OPENAI_API_KEY=private-synthetic-value\n")
            (root / "tests/example.mts").write_text('const url = "https://fixture.invalid";\n')
            command = ["node", str(SCANNER)]
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            for finding in ["job.mts:1 [inline-env-default]", "job.mts:3 [machine-path]",
                            "job.mts:4 [fixed-model]", "job.mts:5 [fixed-repository]",
                            "job.mts:6 [literal-execution-timer]", "job.mts:7 [literal-listen-port]",
                            "job.mts:8 [fixed-ticket]", "job.mts:9 [literal-execution-timer]",
                            "agent.py:1 [fixed-endpoint]",
                            "install.sh:1 [fixed-ip]", ".env.example:1 [literal-credential]",
                            "service.json:1 [literal-credential]", "docs/note.md:1 [credential-signature]"]:
                self.assertIn(finding, result.stderr)
            for raw in [secret, "private-synthetic-value", "fixture.internal", "tests/example.mts"]:
                self.assertNotIn(raw, result.stderr + result.stdout)

            source.write_text('const port = runtimeInteger("SOULFLOW_DEMO_PORT", 0, 65535);\n'
                              'const url = "https://github.com/" + repo;\n'
                              'if (status === 200) show("已连接");\n')
            (root / "agent.py").write_text('token = os.environ["TOKEN"]\n')
            (root / "install.sh").write_text('host="$DEPLOY_HOST"\n')
            (root / "service.json").write_text('{"service":{"secretEnv":"SERVICE_TOKEN"}}')
            (root / ".env.example").write_text("OPENAI_API_KEY=\nSOULFLOW_DEMO_PORT=4173\n")
            (root / "docs/note.md").write_text("历史验收地址 https://fixture.invalid")
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

            subprocess.run(["git", "add", "-f", ".env"], cwd=root, check=True)
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr.strip(), ".env:1 [private-env-file]")
