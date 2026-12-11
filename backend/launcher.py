"""Entry point used by the packaged local backend executable."""

import os
import sys


os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

def migrate_database(data_dir, template):
    """Update the installed SQLite database before NSIS can launch the app.

    No server or worker starts in this mode. Pending migrations require a
    completed SQLite backup; failures are recorded for the installer and user.
    """
    import shutil
    import sqlite3
    import tempfile
    import traceback
    from datetime import datetime, timezone
    from pathlib import Path

    folder = Path(data_dir).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    os.environ["NOTETAKER_DATA_DIR"] = str(folder)
    diagnostics = folder / "diagnostics"
    diagnostics.mkdir(exist_ok=True)
    database = folder / "notetaker.sqlite3"

    with (diagnostics / "database-migration.log").open("a", encoding="utf-8", buffering=1) as log:
        log.write(f"\n{datetime.now(timezone.utc).isoformat()} Database update: {database}\n")
        try:
            if not database.exists():
                # Stage the seed beside its destination; Windows rename does not
                # replace a database created by another process in the meantime.
                temporary = None
                try:
                    with tempfile.NamedTemporaryFile(dir=folder, prefix="database-seed-", suffix=".tmp", delete=False) as seed:
                        temporary = Path(seed.name)
                        with Path(template).open("rb") as source:
                            shutil.copyfileobj(source, seed)
                    try:
                        temporary.rename(database)
                    except FileExistsError:
                        log.write("An existing database was retained during initialization.\n")
                finally:
                    if temporary is not None:
                        temporary.unlink(missing_ok=True)

            from django import setup
            from django.core.management import call_command
            from django.db import connection
            from django.db.migrations.executor import MigrationExecutor

            setup()
            if connection.vendor != "sqlite" or Path(connection.settings_dict["NAME"]).resolve() != database:
                raise RuntimeError("The configured database is not the selected local SQLite database.")
            try:
                executor = MigrationExecutor(connection)
                if "notetaker" not in executor.loader.migrated_apps:
                    raise RuntimeError("The packaged backend does not contain the application migrations.")
                # Early installations recorded these retired search migrations.
                # Keep their history intact without treating them as a newer schema.
                retired_search_migrations = {
                    ("notetaker", "0002_add_search_fts"),
                    ("notetaker", "0003_add_search_fts_v2"),
                }
                unknown = {
                    migration for migration in executor.loader.applied_migrations
                    if migration[0] == "notetaker" and migration not in executor.loader.disk_migrations
                }
                historical = unknown & retired_search_migrations
                if historical:
                    log.write("Retired search migration history retained: " + ", ".join(sorted(name for _, name in historical)) + "\n")
                incompatible = unknown - retired_search_migrations
                if incompatible:
                    names = ", ".join(sorted(name for _, name in incompatible))
                    raise RuntimeError(f"The database contains application migrations missing from this version: {names}. Install an up-to-date application.")
                executor.loader.check_consistent_history(connection)
                plan = executor.migration_plan(executor.loader.graph.leaf_nodes())
                if not plan:
                    log.write("Database is already up to date.\n")
                    return 0
                if any(backwards for _, backwards in plan):
                    raise RuntimeError("Installation cannot downgrade the database.")

                backups = folder / "backups"
                backups.mkdir(exist_ok=True)
                stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
                backup = backups / f"notetaker-before-migration-{stamp}.sqlite3"
                # SQLite backup includes committed WAL data, unlike a file copy.
                with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as source:
                    with sqlite3.connect(backup) as target:
                        source.backup(target)
                        if target.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                            raise RuntimeError("The database backup did not pass its integrity check.")
                log.write(f"Backup completed: {backup}\n")
                log.write("Pending: " + ", ".join(f"{migration.app_label}.{migration.name}" for migration, _ in plan) + "\n")
                call_command("migrate", interactive=False, skip_checks=True, stdout=log, stderr=log)
                if MigrationExecutor(connection).migration_plan(executor.loader.graph.leaf_nodes()):
                    raise RuntimeError("Pending migrations remain after updating the database.")
                log.write("Database update completed successfully.\n")
                return 0
            finally:
                connection.close()
        except Exception:
            traceback.print_exc(file=log)
            return 1


if __name__ == "__main__":
    if "--migrate" in sys.argv:
        import argparse

        parser = argparse.ArgumentParser(description="Update the installed Nexus AI database.")
        parser.add_argument("--migrate", action="store_true", required=True)
        parser.add_argument("--data-dir", required=True)
        parser.add_argument("--template", required=True)
        options = parser.parse_args()
        sys.exit(migrate_database(options.data_dir, options.template))
    elif "--worker" in sys.argv:
        from django import setup
        from django.core.management import call_command

        setup()
        call_command("process_jobs")
    else:
        from config.server import run

        run()
