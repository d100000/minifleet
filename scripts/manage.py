#!/usr/bin/env python3
"""Install and operate the Mac mini rental console for the current macOS user."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import string
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = ROOT / ".local"
ENV_FILE = PRIVATE / "backend.env"
FRONTEND_PORT = 5830
API_PORT = 5831
DOMAIN = f"gui/{os.getuid()}"
INSTANCE = hashlib.sha256(str(ROOT).encode()).hexdigest()[:10]
AGENTS = Path.home() / "Library/LaunchAgents"
URLS = {
    "api": f"http://127.0.0.1:{API_PORT}/api/health",
    "frontend": f"http://127.0.0.1:{FRONTEND_PORT}/",
}


def binary(name):
    executable = shutil.which(name)
    if not executable:
        raise RuntimeError(f"请先安装 {name} 并将它加入 PATH。")
    return executable


def mysql(sql, db=None):
    args = [binary("mysql"), "--protocol=SOCKET", "--connect-timeout=5", "--batch",
            "--skip-column-names", "--user=" + os.environ.get("MACMINI_DB_ADMIN", "root")]
    if db:
        args += ["--database=" + db]
    # Generated passwords travel through stdin, never command-line arguments.
    result = subprocess.run(args, input=sql, text=True, capture_output=True)
    if result.returncode:
        # MySQL can quote SQL fragments in errors. Do not echo generated secrets.
        code = re.search(r"ERROR (\d+)", result.stderr)
        raise RuntimeError("本机 MySQL 操作失败（错误码 " + (code[1] if code else "未知") +
                           "）。请检查服务、管理员授权和 MySQL 客户端配置。")
    return result.stdout.strip()


def save_new_env(values):
    with ENV_FILE.open("x", encoding="utf-8") as file:
        file.write("".join(f"{key}={value}\n" for key, value in values.items()))


def migrate_machine_codes(db):
    code_type = "CHAR(20) CHARACTER SET ascii COLLATE ascii_bin"
    nullable = mysql("SELECT IS_NULLABLE FROM information_schema.COLUMNS "
                     "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='machines' "
                     "AND COLUMN_NAME='uniqueCode'", db)
    if not nullable:
        mysql(f"ALTER TABLE machines ADD COLUMN uniqueCode {code_type} NULL", db)
    index = mysql("SELECT COUNT(*) FROM information_schema.STATISTICS "
                  "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='machines' "
                  "AND INDEX_NAME='uq_machines_unique_code' AND NON_UNIQUE=0 AND COLUMN_NAME='uniqueCode'", db)
    if index == "0":
        mysql("ALTER TABLE machines ADD UNIQUE KEY uq_machines_unique_code (uniqueCode)", db)
    if nullable == "NO":
        return
    used = set(mysql("SELECT uniqueCode FROM machines WHERE uniqueCode IS NOT NULL", db).splitlines())
    pending = mysql("SELECT id FROM machines WHERE uniqueCode IS NULL", db).splitlines()
    alphabet = string.ascii_uppercase + string.digits
    for offset in range(0, len(pending), 250):
        updates = []
        for machine_id in pending[offset:offset + 250]:
            while True:
                code = "".join(secrets.choice(alphabet) for _ in range(20))
                if not (code.isalpha() or code.isdigit() or code in used):
                    break
            used.add(code)
            updates.append(f"UPDATE machines SET uniqueCode='{code}' WHERE id={int(machine_id)} AND uniqueCode IS NULL;")
        mysql("START TRANSACTION;\n" + "\n".join(updates) + "\nCOMMIT;", db)
    mysql(f"ALTER TABLE machines MODIFY COLUMN uniqueCode {code_type} NOT NULL", db)


def read_env():
    return dict(line.split("=", 1) for line in ENV_FILE.read_text().splitlines() if "=" in line)


def mysql_cli(tool):
    return [binary(tool), "--protocol=SOCKET", "--user=" + os.environ.get("MACMINI_DB_ADMIN", "root")]


def node_cli(script, *args):
    return [binary("node"), "--env-file=" + str(ENV_FILE), str(ROOT / "backend" / script), *args]


def node_env():
    # Installation/recovery must always target the selected local installation.
    return {**os.environ, **read_env()}


def database_name():
    db = read_env()["DB_NAME"]
    if not re.fullmatch(r"macmini_rental_[a-f0-9]{10}", db):
        raise RuntimeError("业务库名称无效。")
    return db


def encrypted_backup(db):
    target = PRIVATE / "backups"
    target.mkdir(mode=0o700, exist_ok=True)
    path = target / (time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3) + ".mfdb")
    temp = path.with_suffix(".tmp")
    try:
        with temp.open("xb") as out:
            cmd = mysql_cli("mysqldump") + ["--single-transaction", "--no-tablespaces",
                                             "--set-gtid-purged=OFF", "--skip-triggers", db]
            with subprocess.Popen(cmd, stdout=subprocess.PIPE) as dump:
                try:
                    subprocess.run(node_cli("backup-crypt.js", "encrypt"), stdin=dump.stdout, stdout=out, env=node_env(), check=True)
                finally:
                    dump.stdout.close()
                if dump.wait():
                    raise RuntimeError("MySQL 导出失败。")
            out.flush()
            os.fsync(out.fileno())
        temp.rename(path)
    finally:
        temp.unlink(missing_ok=True)
    print(f"加密备份已保存 · {path}")
    return path


@contextmanager
def restored_archive(path):
    # Authenticate the full archive before passing any SQL to MySQL.
    db = "macmini_drill_" + secrets.token_hex(8)
    with tempfile.TemporaryFile(dir=PRIVATE) as plain:
        subprocess.run(node_cli("backup-crypt.js", "decrypt", str(path)), stdout=plain, env=node_env(), check=True)
        plain.seek(0)
        mysql(f"CREATE DATABASE `{db}` CHARACTER SET utf8mb4")
        try:
            subprocess.run(mysql_cli("mysql") + ["--database=" + db], stdin=plain, stdout=subprocess.DEVNULL, check=True)
            yield db
        finally:
            mysql(f"DROP DATABASE `{db}`")


def restore_check(path):
    with restored_archive(path) as db:
        count = mysql("SELECT COUNT(*) FROM machines", db)
        missing = mysql("SELECT COUNT(*) FROM leases l LEFT JOIN machines m ON m.id=l.machineId WHERE m.id IS NULL", db)
        if missing != "0":
            raise RuntimeError("备份中的租约缺少关联设备。")
        tables = set(mysql("SHOW TABLES", db).splitlines())
        protected = {
            "machines": {"uuSecret": "uu", "macLoginAccount": "mac-login-account",
                         "macLoginSecret": "mac-login-password", "claudeAccount": "account",
                         "claudeSecret": "info"},
            "machine_accounts": {"loginSecret": "account-login", "passwordSecret": "account-password",
                                 "infoSecret": "account-info"},
            "manual_renewal_receipts": {"receiptSecret":"renewal-receipt"},
            "ai_config": {"api_key_enc": "ai-api-key"},
            "renewal_provider_versions": {"apiKeyEnc": "renewal-provider-key"}
        }
        queries = []
        for table, fields in protected.items():
            if table not in tables:
                continue
            columns = set(mysql(f"SHOW COLUMNS FROM `{table}`", db).splitlines())
            present = {line.split("\t")[0] for line in columns}
            for column, purpose in fields.items():
                if column in present:
                    queries.append(f"SELECT '{purpose}',`{column}` FROM `{table}` WHERE `{column}` IS NOT NULL")
        if "machine_accounts" in tables:
            invalid = mysql("SELECT COUNT(*) FROM machine_accounts a LEFT JOIN machines m ON m.id=a.machineId "
                            "LEFT JOIN account_types t ON t.id=a.typeId WHERE m.id IS NULL OR t.id IS NULL", db)
            if invalid != "0":
                raise RuntimeError("备份中的机器账号缺少关联设备或类型。")
        if "lease_accounts" in tables:
            # Older archives contain only a required accountId foreign key. In a new
            # archive accountId is the delivery snapshot and liveAccountId can be NULL.
            has_live = mysql("SHOW COLUMNS FROM lease_accounts LIKE 'liveAccountId'", db)
            link = "liveAccountId" if has_live else "accountId"
            invalid = mysql(f"SELECT COUNT(*) FROM lease_accounts b LEFT JOIN leases l ON l.id=b.leaseId "
                            f"LEFT JOIN machine_accounts a ON a.id=b.{link} WHERE l.id IS NULL OR "
                            f"(b.{link} IS NOT NULL AND (a.id IS NULL OR a.machineId<>l.machineId OR a.id<>b.accountId))", db)
            if invalid != "0":
                raise RuntimeError("备份中的随租账号与租约或设备关联不匹配。")
        # Pipe ciphertext directly to the verifier; no credential values are printed.
        with subprocess.Popen(mysql_cli("mysql") + ["--batch", "--skip-column-names", "--database=" + db,
                              "-e", " UNION ALL ".join(queries)], stdout=subprocess.PIPE) as rows:
            try:
                subprocess.run(node_cli("check-secrets.js"), stdin=rows.stdout, env=node_env(), check=True)
            finally:
                rows.stdout.close()
            if rows.wait():
                raise RuntimeError("无法核对恢复库凭据。")
        audits = accounts = 0
        if "audit_events" in tables:
            invalid = mysql("SELECT COUNT(*) FROM audit_events e LEFT JOIN users u ON u.id=e.actorId "
                            "LEFT JOIN machines m ON m.id=e.machineId WHERE e.requestId='' "
                            "OR (e.actorId IS NOT NULL AND u.id IS NULL) OR (e.result='success' AND e.machineId IS NOT NULL AND m.id IS NULL)", db)
            refs = mysql("SELECT COUNT(*) FROM audit_machines x LEFT JOIN audit_events e ON e.id=x.eventId "
                         "LEFT JOIN machines m ON m.id=x.machineId WHERE m.id IS NULL OR e.id IS NULL", db)
            if invalid != "0" or refs != "0":
                raise RuntimeError("审计事件或设备审计关联校验失败。")
            audits = mysql("SELECT COUNT(*) FROM audit_events", db)
        if "machine_accounts" in tables:
            accounts = mysql("SELECT COUNT(*) FROM machine_accounts", db)
        print(f"已在独立库核对 {count} 台设备、{accounts} 个账号、{audits} 条审计事件、关联及加密凭据。")


def archive_history(path, machine_id, request_id):
    if (machine_id is None) == (request_id is None):
        raise RuntimeError("请指定 --machine 内部设备 ID 或 --request 请求 ID。")
    if machine_id is not None:
        if not 1 <= machine_id <= 4294967295:
            raise RuntimeError("设备 ID 无效。")
        condition = (f"e.machineId={machine_id} OR EXISTS (SELECT 1 FROM audit_machines x "
                     f"WHERE x.eventId=e.id AND x.machineId={machine_id})")
    else:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", request_id):
            raise RuntimeError("请求 ID 无效。")
        condition = f"e.requestId='{request_id}'"
    with restored_archive(path) as db:
        if "audit_events" not in mysql("SHOW TABLES", db).splitlines():
            raise RuntimeError("此备份早于审计模块上线，请在升级后的备份中检索。")
        # Display only the same redacted fields made available in the admin panel.
        sql = ("SELECT JSON_OBJECT('id',e.id,'requestId',e.requestId,'machineId',e.machineId,"
               "'timeUtc',e.createdAt,'actorId',e.actorId,'ownerId',e.ownerId,'action',e.action,"
               "'objectType',e.objectType,'objectId',e.objectId,'source',e.source,'result',e.result,"
               "'changes',e.changes) FROM audit_events e WHERE " + condition + " ORDER BY e.id")
        subprocess.run(mysql_cli("mysql") + ["--batch", "--raw", "--skip-column-names", "--database="+db,
                       "-e", "SET time_zone='+00:00'; " + sql], check=True)



def manage_admin(action):
    path = PRIVATE / "admin-initial.txt"
    pwd = secrets.token_urlsafe(24)
    # Write a protected candidate before committing the password change.
    with tempfile.NamedTemporaryFile(dir=PRIVATE, prefix=".admin-", delete=False, mode="w") as temp:
        temp.write("登录名：admin\n临时密码：" + pwd + "\n首次登录后请立即更换。\n")
        temp.flush()
        os.fsync(temp.fileno())
    try:
        subprocess.run(node_cli("admin-cli.js", action), input=pwd, text=True, env=node_env(), check=True)
        os.replace(temp.name, path)
        print(f"管理员临时凭据已写入 · {path}")
    finally:
        Path(temp.name).unlink(missing_ok=True)


def migrate_structure(db):
    tables = {
        "machines": {"macExpiresOn": "DATE NULL", "claudeExpiresOn": "DATE NULL",
                     "macLoginAccount": "TEXT NULL", "macLoginSecret": "TEXT NULL",
                     "ownerId": "INT UNSIGNED NULL", "creatorId": "INT UNSIGNED NULL",
                     "categoryId": "INT UNSIGNED NULL", "version": "INT UNSIGNED NOT NULL DEFAULT 1"},
        "machine_accounts": {"billingCycle": "ENUM('monthly','yearly') NULL",
                             "autoRenew": "BOOLEAN NOT NULL DEFAULT FALSE", "billingAnchorOn": "DATE NULL",
                             "subscriptionRef": "VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL",
                             "productCode":"VARCHAR(160) NULL", "renewalAmount":"DECIMAL(12,2) NULL",
                             "renewalCurrency":"CHAR(3) CHARACTER SET ascii NULL",
                             "autoRenewRevision": "INT UNSIGNED NULL"},
        "leases": {"deliveredAt": "DATE NULL", "version": "INT UNSIGNED NOT NULL DEFAULT 1",
                   "coverageNote": "VARCHAR(512) NOT NULL DEFAULT ''"}
    }
    for table, wanted in tables.items():
        columns = set(mysql("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()"
                            f" AND TABLE_NAME='{table}'", db).splitlines())
        clauses = [f"ADD COLUMN `{name}` {kind}" for name, kind in wanted.items() if name not in columns]
        if clauses:
            mysql(f"ALTER TABLE `{table}` " + ", ".join(clauses), db)
    if mysql("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() "
             "AND TABLE_NAME='lease_accounts'", db) != "0":
        migrate_lease_account_links(db)
    if mysql("SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() "
             "AND TABLE_NAME='machine_accounts' AND INDEX_NAME='uq_renewal_subscription'", db) == "0":
        mysql("ALTER TABLE machine_accounts ADD UNIQUE KEY uq_renewal_subscription(subscriptionRef)", db)
    # A legacy ledger preference never authorizes a paid renewal.
    mysql("UPDATE machine_accounts SET autoRenew=0 WHERE autoRenew=1 "
          "AND (autoRenewRevision IS NULL OR subscriptionRef IS NULL)", db)


def migrate_lease_account_links(db):
    # Keep the original ID/name as the delivery record. Once the FK switches,
    # deleting a credential clears only the live reference, not its history.
    if not mysql("SHOW COLUMNS FROM lease_accounts LIKE 'liveAccountId'", db):
        mysql("ALTER TABLE lease_accounts ADD COLUMN liveAccountId INT UNSIGNED NULL AFTER accountId", db)
    refs = mysql("SELECT COLUMN_NAME,CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                 "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lease_accounts' "
                 "AND REFERENCED_TABLE_NAME='machine_accounts'", db).splitlines()
    keys = [line.split("\t") for line in refs]
    old = [key for col, key in keys if col == "accountId"]
    has_live = any(col == "liveAccountId" for col, key in keys)
    if has_live and not old:
        return
    mysql("UPDATE lease_accounts b JOIN machine_accounts a ON a.id=b.accountId "
          "SET b.liveAccountId=a.id WHERE b.liveAccountId IS NULL", db)
    clauses = ["DROP FOREIGN KEY `" + key.replace("`", "``") + "`" for key in old]
    if not has_live:
        clauses.append("ADD CONSTRAINT fk_lease_live_account FOREIGN KEY (liveAccountId) "
                       "REFERENCES machine_accounts(id) ON DELETE SET NULL")
    mysql("ALTER TABLE lease_accounts " + ", ".join(clauses), db)


def enforce_links(db):
    parts = []
    for column, target in [("ownerId", "users"), ("creatorId", "users"), ("categoryId", "categories")]:
        nullable = mysql("SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()"
                         f" AND TABLE_NAME='machines' AND COLUMN_NAME='{column}'", db)
        if nullable == "YES" and column != "creatorId":
            parts.append(f"MODIFY COLUMN `{column}` INT UNSIGNED NOT NULL")
        found = mysql("SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()"
                      f" AND TABLE_NAME='machines' AND COLUMN_NAME='{column}' AND REFERENCED_TABLE_NAME='{target}'", db)
        if found == "0":
            parts.append(f"ADD FOREIGN KEY (`{column}`) REFERENCES {target}(id)")
    if parts:
        mysql("ALTER TABLE machines " + ", ".join(parts), db)


def provision():
    schema = (ROOT / "backend/schema.sql").read_text()
    if not ENV_FILE.exists():
        port, host = mysql("SELECT @@port, @@hostname").split("\t")
        if not port.isdigit() or not host:
            raise RuntimeError("无法读取 MySQL 连接信息。")
        suffix = secrets.token_hex(5)
        save_new_env({
            "DB_HOST": "127.0.0.1", "DB_PORT": port,
            "DB_NAME": "macmini_rental_" + suffix, "DB_USER": "macmini_app_" + suffix,
            "DB_PASSWORD": secrets.token_hex(32), "ENCRYPTION_KEY": secrets.token_hex(32),
            "PORT": API_PORT, "FRONTEND_PORT": FRONTEND_PORT, "FRONTEND_ORIGIN": URLS["frontend"].rstrip("/")
        })
    env = dict(line.split("=", 1) for line in ENV_FILE.read_text().splitlines() if "=" in line)
    db, user, password = env["DB_NAME"], env["DB_USER"], env["DB_PASSWORD"]
    if not (re.fullmatch(r"macmini_rental_[a-f0-9]{10}", db)
            and re.fullmatch(r"macmini_app_[a-f0-9]{10}", user)
            and re.fullmatch(r"[a-f0-9]{64}", password)):
        raise RuntimeError("本地数据库参数与安装器格式不一致，请检查 .local/backend.env。")
    # In MySQL pattern-based grants, each underscore is a wildcard unless escaped.
    grant_db = db if mysql("SELECT @@global.partial_revokes") == "1" else db.replace("_", r"\_")
    grant_to = f"'{user}'@'127.0.0.1'"
    mysql(f"CREATE DATABASE IF NOT EXISTS `{db}` CHARACTER SET utf8mb4; "
          f"CREATE USER IF NOT EXISTS {grant_to} IDENTIFIED BY '{password}'; "
          f"GRANT SELECT, INSERT, UPDATE, DELETE ON `{grant_db}`.* TO {grant_to};")
    exists = mysql("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='machines'", db)
    if exists != "0":
        backup = encrypted_backup(db)
        restore_check(backup)
    mysql(schema, db)
    ai_schema = ROOT / "backend/ai-schema.sql"
    if ai_schema.exists():
        mysql(ai_schema.read_text(), db)
    migrate_structure(db)
    migrate_machine_codes(db)
    if mysql("SELECT COUNT(*) FROM users WHERE role='admin'", db) == "0":
        manage_admin("init")
    subprocess.run(node_cli("admin-cli.js", "migrate"), env=node_env(), check=True)
    mysql("UPDATE machine_accounts a JOIN account_types t ON t.id=a.typeId "
          "SET a.billingCycle=COALESCE(a.billingCycle,'monthly'),a.billingAnchorOn=COALESCE(a.billingAnchorOn,a.expiresOn) "
          "WHERE t.systemKey='claude' AND (a.billingCycle IS NULL OR (a.billingAnchorOn IS NULL AND a.expiresOn IS NOT NULL))", db)
    enforce_links(db)
    # Grant writes per table so the application cannot rewrite audit history.
    mysql(f"REVOKE UPDATE, DELETE ON `{grant_db}`.* FROM {grant_to};")
    tables = mysql("SHOW TABLES", db).splitlines()
    for table in tables:
        if table in {"audit_events", "audit_machines"}:
            continue
        if not re.fullmatch(r"[a-zA-Z0-9_]+", table):
            raise RuntimeError("数据库表名无效。")
        mysql(f"GRANT UPDATE, DELETE ON `{db}`.`{table}` TO {grant_to}")
    print(f"MySQL 已就绪 · {db}")


def label(role):
    return f"local.macmini.rental.{INSTANCE}.{role}"


def plist_path(role):
    return AGENTS / (label(role) + ".plist")


def loaded(role):
    return subprocess.run(["launchctl", "print", f"{DOMAIN}/{label(role)}"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def agent_config(role):
    env = {"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", "TZ": "Asia/Shanghai"}
    if role == "api":
        args = [binary("node"), "--env-file=" + str(ENV_FILE), str(ROOT / "backend/server.js")]
    else:
        args = ["/usr/bin/python3", str(ROOT / "scripts/serve_frontend.py"), str(FRONTEND_PORT)]
    return {
        "Label": label(role), "ProgramArguments": args, "EnvironmentVariables": env,
        "WorkingDirectory": str(ROOT), "RunAtLoad": True, "KeepAlive": True,
        "ThrottleInterval": 10, "Umask": 0o077,
        "StandardOutPath": str(PRIVATE / f"{role}.log"),
        "StandardErrorPath": str(PRIVATE / f"{role}.err.log"),
    }


def install_services():
    if not ENV_FILE.exists():
        raise RuntimeError("请先运行 setup。")
    AGENTS.mkdir(parents=True, exist_ok=True)
    for role in URLS:
        target = plist_path(role)
        contents = plistlib.dumps(agent_config(role))
        changed = not target.exists() or target.read_bytes() != contents
        if changed and loaded(role):
            subprocess.run(["launchctl", "bootout", f"{DOMAIN}/{label(role)}"], check=True)
        if changed:
            target.write_bytes(contents)
        if not loaded(role):
            subprocess.run(["launchctl", "bootstrap", DOMAIN, str(target)], check=True)
    deadline = time.monotonic() + 18
    while time.monotonic() < deadline:
        if all(healthy(url) for url in URLS.values()):
            print("面板已启动 · " + URLS["frontend"])
            return
        time.sleep(0.5)
    raise RuntimeError("启动检查失败。请查看 .local/api.err.log 与 .local/frontend.err.log。")


def stop_services():
    for role in URLS:
        if loaded(role):
            subprocess.run(["launchctl", "bootout", f"{DOMAIN}/{label(role)}"], check=True)
        if plist_path(role).exists():
            plist_path(role).unlink()
    print("前后端已停止，已保留数据库及本地加密密钥。")


def healthy(url):
    try:
        with urllib.request.urlopen(url, timeout=2) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def status():
    ready = True
    for role, url in URLS.items():
        ok = loaded(role) and healthy(url)
        print(f"{role} · {'运行中' if ok else '未就绪'} · {url}")
        ready &= ok
    return 0 if ready else 1


@contextmanager
def management_lock():
    PRIVATE.mkdir(mode=0o700, exist_ok=True)
    with (PRIVATE / "manage.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["setup", "start", "stop", "restart", "status", "reset-admin", "backup", "verify-backup", "audit-history"])
    parser.add_argument("--file", type=Path, help="待验证的 .mfdb 加密备份")
    parser.add_argument("--machine", type=int, help="审计事件关联的内部设备 ID")
    parser.add_argument("--request", help="审计事件的请求 ID")
    args = parser.parse_args()
    action = args.action
    os.umask(0o077)
    if action == "status":
        return status()
    with management_lock():
        if action == "reset-admin":
            manage_admin("reset")
            return 0
        if action == "backup":
            encrypted_backup(database_name())
            return 0
        if action == "audit-history":
            if not args.file:
                raise RuntimeError("请用 --file 指定 .mfdb 审计归档。")
            archive_history(args.file, args.machine, args.request)
            return 0
        if action == "verify-backup":
            if not args.file:
                raise RuntimeError("请用 --file 指定 .mfdb 备份。")
            restore_check(args.file)
            return 0
        if action == "setup":
            # Pause the old writer while machine codes are assigned and made mandatory.
            had_api = loaded("api")
            if had_api:
                subprocess.run(["launchctl", "bootout", f"{DOMAIN}/{label('api')}"], check=True)
            subprocess.run([binary("npm"), "ci", "--omit=dev", "--no-audit", "--no-fund"],
                           cwd=ROOT / "backend", check=True)
            provision()
        if action in {"stop", "restart"}:
            stop_services()
        if action != "stop":
            install_services()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
