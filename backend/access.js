import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool, RequestError, recordId, transaction as tx } from './domain-db.js';
import { readAudit } from './domain-audit.js';

const derive = promisify(scrypt);
const userFields = 'id,username,displayName,role,enabled,mustChangePassword';
const tokenDigest = token => createHash('sha256').update(token).digest();
const tokenValid = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
const safeUser = row => ({
  id: row.id, username: row.username, displayName: row.displayName, role: row.role,
  enabled: !!row.enabled, mustChangePassword: !!row.mustChangePassword
});

function passwordValue(value) {
  if (typeof value !== 'string' || value.trim().length < 10 || Buffer.byteLength(value) > 256) {
    throw new RequestError(400, '登录密码需要至少 10 个字符，且不超过 256 字节');
  }
  return value;
}

export async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(passwordValue(password),salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
  return 's1:' + salt + ':' + key.toString('hex');
}

async function matches(password, encoded) {
  const [, salt, hash] = encoded.split(':');
  const key = await derive(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
  return timingSafeEqual(key,Buffer.from(hash,'hex'));
}

export function requireAdmin(actor) {
  if (actor?.role !== 'admin') throw new RequestError(403,'仅管理员可执行此操作');
}

// Permit value history for structured business fields only. Extra fields, free-form
// text, model inputs, usernames and credentials are recorded as change markers.
const valueFields = new Set([
  'categoryId','typeId','ownerId','creatorId','enabled','active','maintenance','version',
  'billingCycle','autoRenew','autoRenewRevision','periods','orderId','detailCode','renewalAmount','renewalCurrency',
  'expiresOn','macExpiresOn','deliveredAt','activatedAt','startDate','endDate','returnedAt',
  'sortOrder','amount','role','machineId','accountId','leaseId','count','modelConfigId',
  'durationMs','draftId','status','model','chip','memory','storage','os','serial','accountIds','previousOwnerId','newOwnerId','name','field','fields','scope'
]);

function maskedChanges(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
  const output = Object.create(null);
  for (const [key, value] of Object.entries(changes).slice(0,64)) {
    if (!/^[a-zA-Z][\w.-]{0,63}$/.test(key)) continue;
    const marker = typeof value === 'string' && ['已设置','已替换','已更换','已清除'].includes(value);
    output[key] = valueFields.has(key) || marker ? value : '已变更';
  }
  return JSON.stringify(output);
}

export async function audit(db, actor, entry) {
  const { action, ownerId=null, machineId=null, objectType=null, objectId=null,
    source='panel', result='success', changes=null } = entry;
  const requestId = entry.requestId || actor?.requestId || randomUUID();
  const [row] = await db.execute(
    'INSERT INTO audit_events(requestId,actorId,ownerId,machineId,action,objectType,objectId,source,result,changes) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [requestId,actor?.id ?? null,ownerId,machineId,action,objectType,objectId == null ? null : String(objectId),source,result,maskedChanges(changes)]);
  return row.insertId;
}

export async function listAudit(actor, filters={}) {
  const {items} = await readAudit(actor,filters);
  return items;
}

const fakeHash = 's1:' + '0'.repeat(32) + ':' + '0'.repeat(128);
const loginAttempts = new Map();

function loginAllowed(loginName) {
  const now = Date.now();
  for (const [key,value] of loginAttempts) if (value.until<=now) loginAttempts.delete(key);
  if (loginAttempts.size>2000 || (loginAttempts.get(loginName)?.count || 0)>=12) throw new RequestError(429,'尝试次数过多，请在 5 分钟后重试');
  const record = loginAttempts.get(loginName) || {until:now+300000,count:0};
  record.count++; loginAttempts.set(loginName,record);
}

export async function login(input, requestId) {
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const password = input.password;
  if (!username || username.length>64 || typeof password!=='string' || Buffer.byteLength(password)>256) throw new RequestError(401,'账号或密码不正确');
  const loginName=username.toLowerCase();
  loginAllowed(loginName);
  const [[candidate]] = await pool.execute('SELECT id,passwordHash FROM users WHERE username=?',[username]);
  const correct = await matches(password,candidate?.passwordHash || fakeHash);
  const result = await tx(async db=>{
    const [[row]] = candidate ? await db.execute('SELECT '+userFields+',passwordHash FROM users WHERE id=? FOR UPDATE',[candidate.id]) : [[]];
    if (!correct || !row?.enabled || row.passwordHash!==candidate.passwordHash) {
      await audit(db,null,{action:'auth.login',objectType:'user',objectId:row?.id,result:'denied',requestId});
      return null;
    }
    const token=randomBytes(32).toString('base64url');
    await db.execute('DELETE FROM sessions WHERE expiresAt<=UTC_TIMESTAMP(3)');
    await db.execute('INSERT INTO sessions(tokenHash,userId,expiresAt) VALUES (?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 12 HOUR))',[tokenDigest(token),row.id]);
    await audit(db,row,{action:'auth.login',requestId});
    return {user:safeUser(row),token};
  });
  if (!result) throw new RequestError(401,'账号或密码不正确');
  loginAttempts.delete(loginName);
  return result;
}

export async function sessionUser(token) {
  if (!tokenValid(token)) return null;
  const [[row]] = await pool.execute('SELECT '+userFields.split(',').map(f=>'u.'+f).join(',')+' FROM users u JOIN sessions s ON s.userId=u.id WHERE s.tokenHash=? AND s.expiresAt>UTC_TIMESTAMP(3) AND u.enabled=1',[tokenDigest(token)]);
  return row ? safeUser(row) : null;
}

export async function logout(token,user,requestId) {
  await tx(async db=>{
    if (tokenValid(token)) await db.execute('DELETE FROM sessions WHERE tokenHash=?',[tokenDigest(token)]);
    if (user) await audit(db,user,{action:'auth.logout',requestId});
  });
  return {ok:true};
}

export async function changePassword(user,input,requestId) {
  if (typeof input.currentPassword !=='string' || Buffer.byteLength(input.currentPassword)>256) throw new RequestError(400,'请输入原密码');
  if (input.currentPassword===input.newPassword) throw new RequestError(400,'新密码须与原密码不同');
  const hash=await passwordHash(input.newPassword);
  const changed = await tx(async db=>{
    const [[row]]=await db.execute('SELECT passwordHash,enabled FROM users WHERE id=? FOR UPDATE',[user.id]);
    if (!row?.enabled || !await matches(input.currentPassword,row.passwordHash)) {
      await audit(db,user,{action:'auth.password',result:'denied',requestId}); return false;
    }
    await db.execute('UPDATE users SET passwordHash=?,mustChangePassword=0 WHERE id=?',[hash,user.id]);
    await db.execute('DELETE FROM sessions WHERE userId=?',[user.id]);
    await audit(db,user,{action:'auth.password',requestId});
    return true;
  });
  if (!changed) throw new RequestError(400,'原密码不正确');
  return {ok:true};
}

export async function listUsers(actor) {
  requireAdmin(actor);
  const [rows] = await pool.query('SELECT '+userFields+' FROM users ORDER BY id');
  return rows.map(safeUser);
}

export async function saveUser(actor,id,input,requestId) {
  requireAdmin(actor);
  if (input.role!==undefined && input.role!=='operator') throw new RequestError(400,'只能新增或管理运营者');
  const creating=id==null;
  const changes={};
  if (creating || Object.hasOwn(input,'username')) {
    if (typeof input.username!=='string' || !/^[\p{L}\p{N}._-]{1,64}$/u.test(input.username.trim())) throw new RequestError(400,'登录名须为 1–64 个字母、汉字、数字、点、下划线或短横线');
    changes.username=input.username.trim();
  }
  if (creating || Object.hasOwn(input,'displayName')) {
    const name=input.displayName ?? changes.username;
    if (typeof name!=='string' || !name.trim() || [...name.trim()].length>100) throw new RequestError(400,'请填写 1–100 个字符的人员名称');
    changes.displayName=name.trim();
  }
  if (Object.hasOwn(input,'enabled')) {
    if (typeof input.enabled!=='boolean') throw new RequestError(400,'启停状态无效');
    changes.enabled=input.enabled;
  }
  if (creating || Object.hasOwn(input,'password')) {
    changes.passwordHash=await passwordHash(input.password);
    changes.mustChangePassword=1;
  }
  if (!Object.keys(changes).length) throw new RequestError(400,'没有可保存的人员资料');
  try {
    return await tx(async db=>{
      let userId=id;
      if (creating) {
        const [r]=await db.query('INSERT INTO users SET ?',changes);
        userId=r.insertId;
      } else {
        const [[old]]=await db.execute('SELECT role FROM users WHERE id=? FOR UPDATE',[recordId(id)]);
        if (!old) throw new RequestError(404,'找不到该运营者');
        if (old.role==='admin') throw new RequestError(409,'唯一管理员受保护，请通过个人设置或本机恢复命令修改密码');
        await db.query('UPDATE users SET ? WHERE id=?',[changes,id]);
        if (changes.passwordHash || changes.enabled===false) await db.execute('DELETE FROM sessions WHERE userId=?',[id]);
      }
      const [[row]]=await db.execute('SELECT '+userFields+' FROM users WHERE id=?',[userId]);
      const details=Object.fromEntries(Object.keys(changes).filter(k=>k!=='passwordHash').map(k=>[k,k==='enabled'?!!changes[k]:'已变更']));
      if (changes.passwordHash) details.password='已更换';
      await audit(db,actor,{action:creating?'user.created':'user.updated',objectType:'user',objectId:userId,changes:details,requestId});
      return safeUser(row);
    });
  } catch(error) {
    if (error.code==='ER_DUP_ENTRY') throw new RequestError(409,'登录名已被使用');
    throw error;
  }
}
