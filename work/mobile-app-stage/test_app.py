import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import app


class AppPathTests(unittest.TestCase):
    def test_source_defaults_stay_with_the_project(self):
        project = Path("C:/project")
        with patch("app.ROOT", project):
            self.assertEqual(
                app.default_paths(),
                (project / "data" / "personal.sqlite", project / "campus.json"),
            )

    def test_frozen_defaults_use_persistent_user_data_and_editable_campus_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            executable_dir = root / "application"
            bundle_dir = executable_dir / "_internal"
            profile_dir = root / "profile"
            executable_dir.mkdir()
            bundle_dir.mkdir()
            (executable_dir / "campus.json").write_text("{}", encoding="utf-8")
            (bundle_dir / "campus.json").write_text("{}", encoding="utf-8")
            with (
                patch.dict(os.environ, {"LOCALAPPDATA": str(profile_dir)}),
                patch.object(sys, "frozen", True, create=True),
                patch.object(sys, "_MEIPASS", str(bundle_dir), create=True),
                patch.object(sys, "executable", str(executable_dir / "app.exe")),
            ):
                database, campus = app.default_paths()

            self.assertEqual(database, profile_dir / "下课顺路办" / "data" / "personal.sqlite")
            self.assertEqual(campus, executable_dir / "campus.json")

    def test_frozen_defaults_fall_back_to_bundled_campus_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            executable_dir = root / "application"
            bundle_dir = executable_dir / "_internal"
            profile_dir = root / "profile"
            executable_dir.mkdir()
            bundle_dir.mkdir()
            bundled_campus = bundle_dir / "campus.json"
            bundled_campus.write_text("{}", encoding="utf-8")
            with (
                patch.dict(os.environ, {"LOCALAPPDATA": str(profile_dir)}),
                patch.object(sys, "frozen", True, create=True),
                patch.object(sys, "_MEIPASS", str(bundle_dir), create=True),
                patch.object(sys, "executable", str(executable_dir / "app.exe")),
            ):
                _, campus = app.default_paths()

            self.assertEqual(campus, bundled_campus)


if __name__ == "__main__":
    unittest.main()
