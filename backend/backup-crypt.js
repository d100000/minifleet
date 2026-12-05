// AES-GCM archive filter. No key or database row is ever passed on the command line.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const keyText=process.env.ENCRYPTION_KEY || '';
const master=Buffer.from(keyText,/^[a-f\d]{64}$/i.test(keyText)?'hex':'base64');
const header=Buffer.from('MiniFleetDB1');
async function main() {
  if (master.length!==32) throw new Error();
  const key=hkdfSync('sha256',master,'MiniFleet','mysql-backup-v1',32);
  const [action,path]=process.argv.slice(2);
  if (action==='encrypt') {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(header);
    process.stdout.write(Buffer.concat([header,iv]));
    await pipeline(process.stdin,cipher,process.stdout,{end:false});
    process.stdout.end(cipher.getAuthTag());
  } else if (action==='decrypt') {
    const input=await open(path,'r');
    try {
      const {size}=await input.stat();
      const prefix=Buffer.alloc(header.length+12), tag=Buffer.alloc(16);
      if (size <= prefix.length+tag.length) throw new Error();
      await input.read(prefix,0,prefix.length,0);
      if (!prefix.subarray(0,header.length).equals(header)) throw new Error();
      await input.read(tag,0,tag.length,size-16);
      const cipher=createDecipheriv('aes-256-gcm',key,prefix.subarray(header.length));
      cipher.setAuthTag(tag); cipher.setAAD(header);
      await pipeline(input.createReadStream({start:prefix.length,end:size-17,autoClose:false}),cipher,process.stdout);
    } finally {await input.close();}
  } else throw new Error();
}
try { await main(); }
catch { console.error('备份加密或完整性验证失败'); process.exitCode=1; }
