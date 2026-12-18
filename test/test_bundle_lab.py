import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))
from bundle_base import (  # noqa: E402
    copy_lab,
    patch_conversation_service,
    patch_lab_pick_retention,
    patch_webview_sandbox,
)


class CopyLabTest(unittest.TestCase):
    def test_desktop_lab_resolves_every_sibling_module(self):
        for wsl_nat in (False, True):
            with self.subTest(wsl_nat=wsl_nat), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / "lab"
                copy_lab(PROJECT_ROOT / "lab", target, wsl_nat=wsl_nat)
                self.assertFalse(list(target.glob("cli-*.cjs")))
                self.assertEqual((target / "wsl-nat.cjs").is_file(), wsl_nat)

    def test_lab_pick_retention_uses_the_snapshot_before_applying_the_patch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'dist').mkdir()
            storage = root / 'dist' / 'storage.js'
            loop = "            for (const [key, value] of Object.entries(changes)) {"
            storage.write_text("const currentItems = await read();\n" + loop + "}", encoding="utf-8")
            patch_lab_pick_retention(root)
            source = storage.read_text(encoding="utf-8")
            self.assertLess(source.index(".retainPicks(currentItems, changes)"), source.index(loop))
            with self.assertRaises(RuntimeError):
                patch_lab_pick_retention(root)

    def test_module_requiring_an_excluded_cli_module_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            (source / "main.cjs").write_text("require('./cli-store.cjs');\n")
            (source / "cli-store.cjs").write_text("module.exports = {};\n")
            with self.assertRaisesRegex(RuntimeError, "main.cjs -> cli-store.cjs"):
                copy_lab(source, Path(directory) / "lab", wsl_nat=False)

    def test_webview_sandbox_patch_allows_only_shared_brain_link_and_skips_old_runtimes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            dist = root / "dist"
            dist.mkdir()
            # Older runtimes without the webview sandbox modules remain buildable.
            patch_webview_sandbox(root)

            download_anchor = (
                "        if (st) {\n"
                "            if (st.isSymbolicLink()) {\n"
                "                throw new Error(`brainDownloadsDir rejects symbolic link segment: \"${levelDir}\"`);\n"
                "            }\n"
                "            if (!st.isDirectory()) {\n"
                "                throw new Error(`brainDownloadsDir segment is not a directory: \"${levelDir}\"`);\n"
                "            }\n"
                "        }\n"
            )
            upload_anchor = (
                "        if (st.isSymbolicLink() || !st.isDirectory()) {\n"
                "            throw new Error(`sandboxUploadsDir rejects symlink or non-directory segment: \"${levelDir}\"`);\n"
                "        }\n"
            )
            download_file = dist / "webviewDownloadRouting.js"
            upload_file = dist / "webviewUploadValidation.js"
            download_file.write_text(download_anchor, encoding="utf-8")
            upload_file.write_text(upload_anchor, encoding="utf-8")

            patch_webview_sandbox(root)
            self.assertIn(
                "levelDir === hierarchyDirs[0] && require('./lab/history-sync.cjs').isSharedBrainLink(levelDir)",
                download_file.read_text(encoding="utf-8"),
            )
            upload_source = upload_file.read_text(encoding="utf-8")
            self.assertIn(
                "levelDir === brainDir && require('./lab/history-sync.cjs').isSharedBrainLink(levelDir)",
                upload_source,
            )
            self.assertIn("else if (st.isSymbolicLink() || !st.isDirectory())", upload_source)

            # Applying twice must fail fast rather than silently accepting stale anchors.
            with self.assertRaises(RuntimeError):
                patch_webview_sandbox(root)

            # A present module with an unrecognized anchor must also fail fast.
            download_file.unlink()
            upload_file.write_text("// changed upstream\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "shared brain upload validation"):
                patch_webview_sandbox(root)


class ConversationServicePatchTest(unittest.TestCase):
    def test_patch_conversation_service_forwards_local_http_and_clears_on_exit(self):
        synthetic = """const AUTH_URL_PATTERN = /https:\\/\\/accounts\\.google\\.com\\/o\\/oauth2\\/auth\\S+/;
let _lsProcess = null;
const calls = [];
function clearLsProcess() {
    _lsProcess = null;
}
function runSample(wsl, csrf, lines) {
    _lsProcess = { pid: 1 };
    for (const line of lines) {
            const authMatch = AUTH_URL_PATTERN.exec(line);
            if (authMatch) void authMatch;
    }
    clearLsProcess();
}
module.exports = { runSample };
"""
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            dist = app / "dist"
            lab_dir = dist / "lab"
            lab_dir.mkdir(parents=True)
            script = dist / "languageServer.js"
            script.write_text(synthetic, encoding="utf-8")
            (lab_dir / "companion-desktop.cjs").write_text(
                "const log = [];\n"
                "exports.setLocalConversationService = (port, csrf) => log.push({ port, csrf });\n"
                "exports.log = log;\n",
                encoding="utf-8",
            )
            patch_conversation_service(app)
            driver = (
                "const ls = require('./dist/languageServer.js');\n"
                "const cd = require('./dist/lab/companion-desktop.cjs');\n"
                "ls.runSample(null, 'test-csrf', [\n"
                "  'listening on random port at 49550 for HTTPS (gRPC)',\n"
                "  'listening on random port at 49551 for HTTP'\n"
                "]);\n"
                "ls.runSample({ distro: 'Ubuntu' }, 'wsl-csrf', [\n"
                "  'listening on random port at 49552 for HTTP'\n"
                "]);\n"
                "console.log(JSON.stringify(cd.log));\n"
            )
            result = subprocess.run(["node", "-e", driver], cwd=app, capture_output=True, text=True, check=True)
            self.assertEqual(
                json.loads(result.stdout.strip()),
                [
                    {"port": 49551, "csrf": "test-csrf"},
                    {"port": 0, "csrf": ""},
                    {"port": 0, "csrf": ""},
                ],
            )


if __name__ == "__main__":
    unittest.main()
