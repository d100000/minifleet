// Local installation entry point. The temporary password is accepted only on stdin.
import { randomUUID } from 'node:crypto';
import { pool, seal, openSecret } from './domain-db.js';
import { passwordHash, audit } from './access.js';

async function inputPassword() {
  let input='';
  for await (const chunk of process.stdin) input+=chunk;
  return passwordHash(input.trimEnd());
}

async function initialise(db, action) {
  const [[existing]]=await db.query("SELECT id FROM users WHERE role='admin' FOR UPDATE");
  if (action==='init' && existing) return;
  if (action==='reset' && !existing) throw new Error('管理员尚未初始化');
  const hash=await inputPassword();
  let id=existing?.id;
  if (existing) {
    await db.execute('UPDATE users SET passwordHash=?,mustChangePassword=1 WHERE id=?',[hash,id]);
    await db.execute('DELETE FROM sessions WHERE userId=?',[id]);
  } else {
    const [result]=await db.execute("INSERT INTO users(username,displayName,passwordHash,role) VALUES ('admin','管理员',?,'admin')",[hash]);
    id=result.insertId;
  }
  await audit(db,null,{action:existing?'system.admin.recovered':'system.admin.initialized',objectType:'user',objectId:id,source:'local'});
}

async function migrate(db) {
  const [[admin]]=await db.query("SELECT id FROM users WHERE role='admin'");
  if (!admin) throw new Error('先初始化管理员');
  for (const [table,items] of [['categories',[['Mac','mac'],['VM','vm']]],['account_types',[['macOS 登录','macos'],['Claude','claude']]]]) {
    for (const [name,systemKey] of items) {
      const [[found]]=await db.execute('SELECT id FROM '+table+' WHERE systemKey=?',[systemKey]);
      if (!found) await db.execute('INSERT INTO '+table+' (name,systemKey,sortOrder) VALUES (?,?,?)',[name,systemKey,items.findIndex(i=>i[1]===systemKey)*10]);
    }
  }
  await db.execute("UPDATE machines SET ownerId=COALESCE(ownerId,?),categoryId=COALESCE(categoryId,(SELECT id FROM categories WHERE systemKey='mac')) WHERE ownerId IS NULL OR categoryId IS NULL",[admin.id]);
  const [types]=await db.query("SELECT id,systemKey FROM account_types WHERE systemKey IN ('macos','claude')");
  const typeId=Object.fromEntries(types.map(row=>[row.systemKey,row.id]));
  const [old]=await db.query('SELECT id,macLoginAccount,macLoginSecret,claudeAccount,claudeSecret,claudeExpiresOn FROM machines WHERE macLoginAccount IS NOT NULL OR macLoginSecret IS NOT NULL OR claudeAccount IS NOT NULL OR claudeSecret IS NOT NULL OR claudeExpiresOn IS NOT NULL');
  let inserted=0;
  for (const m of old) {
    for (const kind of ['macos','claude']) {
      const isMac=kind==='macos';
      const login=openSecret(isMac?m.macLoginAccount:m.claudeAccount,isMac?'mac-login-account':'account');
      const secret=openSecret(isMac?m.macLoginSecret:m.claudeSecret,isMac?'mac-login-password':'info');
      if (!login && !secret && (isMac || !m.claudeExpiresOn)) continue;
      const [[existing]]=await db.execute('SELECT id FROM machine_accounts WHERE machineId=? AND legacyKey=?',[m.id,kind]);
      if (existing) continue;
      // Legacy Claude names may contain identifiers. Keep that value in the encrypted login field.
      const name=isMac?'macOS 登录':'Claude 账号';
      await db.execute('INSERT INTO machine_accounts (machineId,typeId,name,loginSecret,passwordSecret,infoSecret,expiresOn,legacyKey) VALUES (?,?,?,?,?,?,?,?)',
        [m.id,typeId[kind],name,seal(login,'account-login'),isMac?seal(secret,'account-password'):null,isMac?null:seal(secret,'account-info'),isMac?null:m.claudeExpiresOn,kind]);
      inserted++;
    }
  }
  await db.query('UPDATE categories c SET everUsed=1 WHERE everUsed=0 AND EXISTS(SELECT 1 FROM machines m WHERE m.categoryId=c.id)');
  await db.query('UPDATE account_types t SET everUsed=1 WHERE everUsed=0 AND EXISTS(SELECT 1 FROM machine_accounts a WHERE a.typeId=t.id)');
  // Before an owner existed these historical events cannot be attributed to a person.
  const requestId=randomUUID();
  const [history]=await db.execute(`INSERT INTO audit_events(requestId,machineId,action,objectType,objectId,result,source,createdAt,legacyActivityId)
    SELECT ?,a.machineId,CASE WHEN a.type IN ('machine.created','machine.updated','maintenance.changed','lease.created','lease.renewed','lease.returned','credentials.viewed') THEN a.type ELSE 'legacy.activity' END,
           'activity',CAST(a.id AS CHAR),'success','legacy',a.createdAt,a.id
    FROM activity a LEFT JOIN audit_events e ON a.id=e.legacyActivityId WHERE e.id IS NULL`,[requestId]);
  if (inserted || history.affectedRows) await audit(db,null,{requestId,action:'system.migrated',source:'local',changes:{count:inserted+history.affectedRows}});
}

async function main() {
  const action=process.argv[2];
  if (!['init','reset','migrate'].includes(action)) throw new Error('命令仅支持 init/reset/migrate');
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    if (action==='migrate') await migrate(db);
    else await initialise(db,action);
    await db.commit();
  } catch(error) {
    await db.rollback();
    throw error;
  } finally { db.release(); }
}
try { await main(); }
catch (error) {
  // Do not print SQL text, request bodies or encrypted values.
  console.error('本机管理操作失败：'+(error.code || error.name));
  process.exitCode=1;
} finally { await pool.end(); }
