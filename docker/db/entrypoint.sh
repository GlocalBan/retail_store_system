#!/bin/sh
set -eu

db_dir=/var/lib/retailflow/db
backup_dir=/var/lib/retailflow/backups
ready_file=/tmp/retailflow-db-ready
filename=${DB_FILENAME:-retailflow.db}
interval=${BACKUP_INTERVAL_SECONDS:-3600}
retention=${BACKUP_RETENTION_DAYS:-7}

fail() {
    echo "$*" >&2
    exit 1
}

case "$filename" in
    .*|*[!a-zA-Z0-9_.-]*) fail 'DB_FILENAME must be a SQLite filename without a path.' ;;
    *.db|*.sqlite|*.sqlite3) ;;
    *) fail 'DB_FILENAME must end in .db, .sqlite or .sqlite3.' ;;
esac
case "$interval" in ''|*[!0-9]*) fail 'BACKUP_INTERVAL_SECONDS must be an integer.' ;; esac
case "$retention" in ''|*[!0-9]*) fail 'BACKUP_RETENTION_DAYS must be an integer.' ;; esac
[ "$retention" -ge 1 ] || fail 'BACKUP_RETENTION_DAYS must be at least one.'
database=$db_dir/$filename

sqlite() {
    sqlite3 -batch -bail -cmd '.timeout 3500' "$@"
}

check() {
    [ "$(sqlite -readonly "$1" "PRAGMA $2;" 2>/dev/null)" = ok ]
}

checkpoint() {
    result=$(sqlite "$database" 'PRAGMA wal_checkpoint(PASSIVE);')
    case "$result" in
        0\|*) ;;
        *) fail "SQLite WAL checkpoint failed ($result)." ;;
    esac
}

backup() {
    [ -f "$database" ] || fail 'Database file does not exist.'
    [ "$(sqlite -readonly "$database" "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'branches';")" = 1 ] ||
        fail 'ERP schema has not been initialized.'
    temporary=$(mktemp "$backup_dir/.backup.XXXXXXXX")
    if ! sqlite -readonly "$database" ".backup $temporary" || ! check "$temporary" integrity_check; then
        rm -f "$temporary"
        fail 'Backup failed SQLite verification.'
    fi
    suffix=${temporary##*.}
    snapshot="$backup_dir/retailflow-$(date -u +%Y%m%dT%H%M%SZ)-$suffix.sqlite"
    mv "$temporary" "$snapshot"
    find "$backup_dir" -maxdepth 1 -type f -name 'retailflow-*.sqlite' -mtime "+$retention" -exec rm -f {} \;
    echo "Backup verified: ${snapshot##*/}"
}

import_legacy() {
    source=/legacy/retailflow.db
    [ -f "$source" ] && [ ! -L "$source" ] || fail 'Mount the stopped legacy SQLite volume at /legacy.'
    [ ! -e "$database" ] && [ ! -L "$database" ] || fail 'The destination database already exists.'
    scratch=$(mktemp -d /tmp/retailflow-import.XXXXXXXX)
    staged=$(mktemp "$db_dir/.import.XXXXXXXX")
    trap 'rm -f "$scratch/legacy.db" "$scratch/legacy.db-wal" "$scratch/legacy.db-shm" "$scratch/legacy.db-journal" "$staged" "$staged-wal" "$staged-shm" "$staged-journal"; rmdir "$scratch"' EXIT
    cp "$source" "$scratch/legacy.db"
    for suffix in -wal -journal; do
        if [ -f "$source$suffix" ]; then cp "$source$suffix" "$scratch/legacy.db$suffix"; fi
    done
    # SQLite may need to create -shm or replay a journal even when the database is logically read-only.
    sqlite "$scratch/legacy.db" ".backup $staged"
    [ "$(sqlite "$staged" 'PRAGMA journal_mode=DELETE;')" = delete ] && check "$staged" integrity_check ||
        fail 'Imported snapshot failed SQLite verification.'
    ln "$staged" "$database" || fail 'The destination database could not be created without overwriting a file.'
    echo "Legacy volume copied and verified: $filename"
}

mounts() {
    mkdir -p "$db_dir" "$backup_dir"
    chown 1000:1000 "$db_dir" "$backup_dir"
    for file in "$database" "$database-wal" "$database-shm" "$database-journal"; do
        [ ! -L "$file" ] || fail 'SQLite files must not be symlinks.'
        if [ -f "$file" ]; then chown 1000:1000 "$file"; fi
    done
}

case "${1:-serve}" in
    health)
        if [ "$(id -u)" = 0 ]; then exec su-exec 1000:1000 "$0" health; fi
        [ -f "$ready_file" ] && check "$database" 'quick_check(1)'
        ;;
    serve|backup|restore|import-legacy)
        if [ "$(id -u)" = 0 ]; then
            mounts
            if [ "$#" -eq 0 ]; then set -- serve; fi
            exec su-exec 1000:1000 "$0" "$@"
        fi
        umask 077
        case "${1:-serve}" in
            backup)
                backup
                ;;
            import-legacy)
                import_legacy
                ;;
            restore)
                [ "$#" -eq 2 ] || fail 'Usage: restore SNAPSHOT_FILENAME'
                case "$2" in
                    *[!a-zA-Z0-9_.-]*) fail 'Restore requires a snapshot filename without a path.' ;;
                    retailflow-*.sqlite) ;;
                    *) fail 'Restore requires a retailflow-*.sqlite snapshot.' ;;
                esac
                source=$backup_dir/$2
                [ -f "$source" ] && [ ! -L "$source" ] && check "$source" integrity_check ||
                    fail 'Snapshot failed SQLite verification.'
                sqlite "$database" ".restore $source"
                check "$database" integrity_check || fail 'Restored database failed SQLite verification.'
                checkpoint
                echo "Restore verified: $2"
                ;;
            serve)
                [ "$(sqlite "$database" 'PRAGMA journal_mode=WAL;')" = wal ] || fail 'SQLite WAL is unavailable.'
                check "$database" integrity_check || fail 'SQLite integrity check failed.'
                checkpoint
                touch "$ready_file"
                echo 'SQLite ready: integrity check and WAL checkpoint passed.'
                pause=$interval
                if [ "$pause" -eq 0 ]; then pause=86400; fi
                sleeper=''
                trap '[ -z "$sleeper" ] || kill "$sleeper" 2>/dev/null || true; rm -f "$ready_file"; exit 0' TERM INT
                while :; do
                    sleep "$pause" &
                    sleeper=$!
                    wait "$sleeper"
                    sleeper=''
                    if [ "$interval" -gt 0 ]; then
                        (backup) || echo 'Scheduled backup failed; it will be retried next interval.' >&2
                    fi
                done
                ;;
        esac
        ;;
    *)
        fail 'Commands: serve, health, backup, restore SNAPSHOT_FILENAME, import-legacy'
        ;;
esac
