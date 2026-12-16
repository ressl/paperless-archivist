"""Regression tests for the development helpers. No Docker daemon or Paperless required."""

from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


SCRIPTS = Path(__file__).resolve().parents[1]


class DockerCleanupTests(unittest.TestCase):
    def test_failed_start_does_not_remove_an_existing_container(self):
        for script in ("perf/run_postgres_inventory_benchmark.sh", "verify/migration_smoke.sh"):
            with self.subTest(script=script), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                docker = directory / "docker"
                docker.write_text('#!/bin/sh\necho "$1" >> calls\nexit 125\n')
                docker.chmod(0o700)
                result = subprocess.run(
                    ["bash", str(SCRIPTS / script)],
                    cwd=directory,
                    env={"PATH": f"{directory}:/usr/bin:/bin", "POSTGRES_CONTAINER_NAME": "existing"},
                    timeout=10,
                )
                self.assertEqual(result.returncode, 125)
                self.assertEqual((directory / "calls").read_text().splitlines(), ["run"])


class BenchmarkTests(unittest.TestCase):
    def run_benchmark(self, docker_script, sizes="10 20"):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        directory = Path(temp.name)
        docker = directory / "docker"
        docker.write_text('#!/bin/sh\necho "$1" >> calls\n' + docker_script)
        docker.chmod(0o700)
        report = directory / "last good report.txt"
        report.write_text("previous")
        result = subprocess.run(
            ["bash", str(SCRIPTS / "perf/run_postgres_inventory_benchmark.sh")],
            cwd=directory,
            env={"PATH": f"{directory}:/usr/bin:/bin", "BENCH_SIZES": sizes, "REPORT_FILE": str(report)},
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(list(directory.glob("last good report.txt.*")), [])
        return result, report

    def test_invalid_size_stops_before_docker_and_leaves_the_report_intact(self):
        for sizes in ("0", "10 -5", "10 2.5", "2147483648", " ", "20 *"):
            with self.subTest(sizes=sizes):
                result, report = self.run_benchmark("exit 125", sizes)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((report.parent / "calls").exists())
                self.assertEqual(report.read_text(), "previous")

    def test_incomplete_run_preserves_the_last_report(self):
        result, report = self.run_benchmark("""
case "$*" in
  run*) echo new-container ;;
  *doc_count=20*) echo incomplete; exit 3 ;;
  *doc_count=10*) echo first ;;
esac
""")
        self.assertEqual(result.returncode, 3)
        self.assertIn("first", result.stdout)
        self.assertEqual(report.read_text(), "previous")
        self.assertEqual((report.parent / "calls").read_text().splitlines()[-1], "rm")

    def test_successful_run_publishes_all_sizes_from_any_directory(self):
        result, report = self.run_benchmark("""
case "$*" in
  run*) echo new-container ;;
  *doc_count=*) grep -q '^rollback;$' || exit 3; echo plan ;;
  *"select 1"*) exit 0 ;;
  *"vacuum (full)"*) echo compacted ;;
  exec*--single-transaction*) exit 0 ;;
  exec*) exit 4 ;;
esac
""", "10  20")
        self.assertEqual(result.returncode, 0, result.stderr)
        contents = report.read_text()
        self.assertIn("Applying migrations/0001", contents)
        self.assertIn("Benchmark size: 10 documents", contents)
        self.assertIn("Benchmark size: 20 documents", contents)
        phases = [line for line in contents.splitlines() if line in ("plan", "compacted")]
        self.assertEqual(phases, ["plan", "compacted", "plan"])


class SeedTests(unittest.TestCase):
    def setUp(self):
        self.requests = Mock()
        self.requests.exceptions.RequestException = OSError
        with patch.dict(sys.modules, {"requests": self.requests}):
            self.main = runpy.run_path(str(SCRIPTS / "seed-from-prod.py"))["main"]
        symbols = self.main.__globals__
        doc = symbols["ProdDoc"](7, "Invoice", "Supplier", None, [], None, 1, "invoice.pdf")
        state = Mock()
        state.read_text.return_value = '{"paperless_url":"http://local.test","paperless_token":"local"}'
        sample = Mock()
        sample.relative_to.return_value = "dev-samples/invoice.pdf"
        sample.stat.return_value.st_size = 10
        self.upload = Mock(return_value="task")
        self.wait = Mock(return_value={"task": 12})
        self.lookup = Mock(return_value=31)
        symbols.update(
            STATE_FILE=state,
            load_env=lambda: {"SOURCE_PAPERLESS_URL": "https://source.test"},
            list_prod_docs=Mock(return_value=[doc]),
            download=Mock(return_value=sample),
            upload_to_local=self.upload,
            wait_for_local_ingest=self.wait,
            ensure_lookup=self.lookup,
            log=Mock(),
        )
        self.argv = patch.object(sys, "argv", ["seed-from-prod.py", "--source-token", "source"])
        self.argv.start()
        self.addCleanup(self.argv.stop)

    def test_requires_successful_upload(self):
        self.upload.side_effect = OSError("upload failed")
        self.assertEqual(self.main(), 1)
        self.requests.patch.assert_not_called()

    def test_failure_and_timeout_are_incomplete(self):
        for mapping in ({"task": None}, {}):
            with self.subTest(mapping=mapping):
                self.wait.return_value = mapping
                self.assertEqual(self.main(), 1)
                self.requests.patch.assert_not_called()

    def test_failed_metadata_lookup_or_patch_is_incomplete(self):
        self.lookup.side_effect = OSError("lookup failed")
        self.assertEqual(self.main(), 1)
        self.requests.patch.assert_not_called()
        self.lookup.side_effect = None
        self.requests.patch.return_value.raise_for_status.side_effect = OSError("patch failed")
        self.assertEqual(self.main(), 1)

    def test_complete_transfer_exits_successfully(self):
        self.assertEqual(self.main(), 0)
        self.assertEqual(self.requests.patch.call_args.kwargs["json"], {"correspondent": 31})
        self.requests.patch.return_value.raise_for_status.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
