// Verify recovered ciphertext with the installation key, without emitting any values.
import { createInterface } from 'node:readline';
import { createDecipheriv } from 'node:crypto';

try {
  const encoded=process.env.ENCRYPTION_KEY || '';
  const key=Buffer.from(encoded,/^[a-f\d]{64}$/i.test(encoded)?'hex':'base64');
  if (key.length!==32) throw new Error();
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
    const [purpose,encodedValue]=line.split('\t');
    const raw=Buffer.from(encodedValue,'base64');
    const cipher=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
    cipher.setAAD(Buffer.from(purpose));
    cipher.setAuthTag(raw.subarray(12,28));
    cipher.update(raw.subarray(28)); cipher.final();
  }
} catch {console.error('恢复库凭据校验失败');process.exitCode=1;}
